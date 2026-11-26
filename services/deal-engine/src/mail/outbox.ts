/**
 * The outbox (design D5): the engine queues mail in the database, sealed, and a pass sends it, so a Resend outage
 * loses nothing. A row is PENDING, SENDING (claimed by a pass, leased for SENDING_LEASE_MS), SENT, FAILED (to be
 * retried) or DEAD (given up after MAX_ATTEMPTS).
 *
 * No address ever reaches a log, an audit event or `last_error`: the address lives only in the sealed row.
 */
import type { MailSender } from './sender';

export type OutboundStatus = 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'DEAD';

/** An outbox row, opened (the store seals and opens). */
export interface OutboundEmail {
  id: string;
  kind: string;
  toEmail: string;
  subject: string;
  textBody: string;
  htmlBody: string;
  dedupeKey: string | null;
  status: OutboundStatus;
  attempts: number;
  nextAttemptAt: Date;
  sentAt: Date | null;
  lastError: string | null;
  createdAt: Date;
}

export interface NewEmail { kind: string; to: string; subject: string; text: string; html: string; dedupeKey?: string }

/** What the outbox needs of the repository (DealRepository implements it; tests use an in-memory one). */
export interface OutboxStore {
  /** Seals and inserts; a repeated `dedupeKey` returns the existing row's id. */
  queueOutboundEmail(m: NewEmail): Promise<string>;
  /**
   * Opened rows that are PENDING or FAILED, or SENDING with the lease run out, and due at `now`, oldest first. A row
   * that cannot be opened is marked DEAD ('unreadable') and left out.
   */
  dueOutboundEmails(now: Date, limit: number): Promise<OutboundEmail[]>;
  /**
   * Atomically takes a due row: SENDING, one more attempt, due again only after `leaseMs`. Returns the new attempt
   * count, or null when the row is no longer due or another pass took it first.
   */
  claimOutboundEmail(id: string, now: Date, leaseMs: number): Promise<number | null>;
  /** The address, subject and bodies in the patch are sealed. */
  updateOutboundEmail(id: string, patch: Partial<Pick<
    OutboundEmail, 'status' | 'attempts' | 'nextAttemptAt' | 'sentAt' | 'lastError' | 'toEmail' | 'subject' | 'textBody' | 'htmlBody'
  >>): Promise<void>;
  /** Opened rows, newest last, optionally of one kind. */
  outboundEmails(kind?: string): Promise<OutboundEmail[]>;
  recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<void>;
  /** Blanks the sealed token of invitations that ended without their email (DealRepository); run with each pass. */
  sweepInviteMailTokens?(): Promise<void>;
}

/** 1 minute, 5 minutes, 30 minutes, 2 hours, then 6 hours for every later retry. */
export const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
export const MAX_ATTEMPTS = 8;
/** A claimed row nobody finished (a crash, a failed write) is due again after this. */
export const SENDING_LEASE_MS = 10 * 60_000;
/** How many due rows one pass takes. */
export const PASS_LIMIT = 50;

export function backoffAfter(attempts: number): number {
  return BACKOFF_MS[Math.min(Math.max(attempts, 1), BACKOFF_MS.length) - 1];
}

export function enqueueEmail(store: Pick<OutboxStore, 'queueOutboundEmail'>, m: NewEmail): Promise<string> {
  return store.queueOutboundEmail(m);
}

/** What a failure may keep in `last_error`: the message cut short, with anything address-shaped removed. */
export function safeError(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/[^\s<>"',;]*@[^\s<>"',;]*/g, '[address]').replace(/[\r\n]+/g, ' ').slice(0, 200) || 'send failed';
}

export interface PassOptions {
  /** Blank the sealed address, subject and bodies once a row is SENT (not in capture mode: readCaptured needs them). */
  blankOnSent?: boolean;
  /** Where bookkeeping failures are said. Never given an address. */
  log?: (msg: string, detail?: unknown) => void;
}

/**
 * Sends every due row. `sender` null is the `none` transport: nothing is sent and no row changes (an attempt is not
 * counted), so the queue waits for a key. Rows are tried in turn; nothing about one row stops the next.
 *
 * Each row is claimed before it is sent (so two passes never send one), sent in a try of its own, and only then
 * marked SENT: a failed SENT write is not a failed send. It leaves the row SENDING, which is not due again until
 * the lease runs out, and the outbox id goes to Resend as the idempotency key so a reclaim cannot deliver twice.
 */
export async function runOutboxPass(
  store: OutboxStore, sender: MailSender | null, now: Date = new Date(), opts: PassOptions = {},
): Promise<{ sent: number; failed: number; gaveUp: number }> {
  const out = { sent: 0, failed: 0, gaveUp: 0 };
  if (!sender) return out;
  const log = opts.log ?? (() => {});
  for (const row of await store.dueOutboundEmails(now, PASS_LIMIT)) {
    let attempts: number | null;
    try { attempts = await store.claimOutboundEmail(row.id, now, SENDING_LEASE_MS); }
    catch { log('mail: a row could not be claimed', { outboxId: row.id }); continue; }
    if (attempts === null) continue;

    let sendError: unknown;
    let failed = false;
    try {
      await sender.send({ to: row.toEmail, subject: row.subject, text: row.textBody, html: row.htmlBody, idempotencyKey: row.id });
    } catch (e) { failed = true; sendError = e; }

    if (!failed) {
      out.sent += 1;
      try {
        await store.updateOutboundEmail(row.id, {
          status: 'SENT', attempts, sentAt: now, lastError: null,
          ...(opts.blankOnSent ? { toEmail: '', subject: '', textBody: '', htmlBody: '' } : {}),
        });
      } catch {
        // Resend has it. Leaving the row SENDING keeps it from being sent again before the lease runs out.
        log('mail: a sent message could not be marked sent', { outboxId: row.id });
      }
      continue;
    }

    const lastError = safeError(sendError);
    try {
      if (attempts >= MAX_ATTEMPTS) {
        await store.updateOutboundEmail(row.id, { status: 'DEAD', attempts, lastError });
        out.gaveUp += 1;
      } else {
        await store.updateOutboundEmail(row.id, {
          status: 'FAILED', attempts, lastError, nextAttemptAt: new Date(now.getTime() + backoffAfter(attempts)),
        });
        out.failed += 1;
        continue;
      }
    } catch {
      log('mail: a failed send could not be recorded', { outboxId: row.id });
      continue;
    }
    // Given up. That it happened, and nothing that identifies the person.
    try { await store.recordAudit(null, 'mail', 'EMAIL_FAILED', { outboxId: row.id, kind: row.kind, attempts, lastError }); }
    catch { log('mail: EMAIL_FAILED could not be logged', { outboxId: row.id }); }
  }
  return out;
}

/** Test and e2e helper: the queued rows, opened. In capture mode these are what "was sent". */
export function readCaptured(store: Pick<OutboxStore, 'outboundEmails'>, kind?: string): Promise<OutboundEmail[]> {
  return store.outboundEmails(kind);
}
