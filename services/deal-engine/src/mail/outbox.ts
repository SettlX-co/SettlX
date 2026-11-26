/**
 * The outbox (design D5): the engine queues mail in the database, sealed, and a pass sends it, so a Resend outage
 * loses nothing. A row is PENDING, SENT, FAILED (to be retried) or DEAD (given up after MAX_ATTEMPTS).
 *
 * No address ever reaches a log, an audit event or `last_error`: the address lives only in the sealed row.
 */
import type { MailSender } from './sender';

export type OutboundStatus = 'PENDING' | 'SENT' | 'FAILED' | 'DEAD';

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
  /** Opened rows that are PENDING or FAILED and due at `now`, oldest first. */
  dueOutboundEmails(now: Date, limit: number): Promise<OutboundEmail[]>;
  updateOutboundEmail(id: string, patch: Partial<Pick<OutboundEmail, 'status' | 'attempts' | 'nextAttemptAt' | 'sentAt' | 'lastError'>>): Promise<void>;
  /** Opened rows, newest last, optionally of one kind. */
  outboundEmails(kind?: string): Promise<OutboundEmail[]>;
  recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<void>;
}

/** 1 minute, 5 minutes, 30 minutes, 2 hours, then 6 hours for every later retry. */
export const BACKOFF_MS = [60_000, 300_000, 1_800_000, 7_200_000, 21_600_000];
export const MAX_ATTEMPTS = 8;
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

/**
 * Sends every due row. `sender` null is the `none` transport: nothing is sent and no row changes (an attempt is not
 * counted), so the queue waits for a key. Rows are tried in turn; one failing never stops the next.
 */
export async function runOutboxPass(
  store: OutboxStore, sender: MailSender | null, now: Date = new Date(),
): Promise<{ sent: number; failed: number; gaveUp: number }> {
  const out = { sent: 0, failed: 0, gaveUp: 0 };
  if (!sender) return out;
  for (const row of await store.dueOutboundEmails(now, PASS_LIMIT)) {
    const attempts = row.attempts + 1;
    try {
      await sender.send({ to: row.toEmail, subject: row.subject, text: row.textBody, html: row.htmlBody });
      await store.updateOutboundEmail(row.id, { status: 'SENT', attempts, sentAt: now, lastError: null });
      out.sent += 1;
    } catch (e) {
      const lastError = safeError(e);
      if (attempts >= MAX_ATTEMPTS) {
        await store.updateOutboundEmail(row.id, { status: 'DEAD', attempts, lastError });
        // That it happened, and nothing that identifies the person.
        await store.recordAudit(null, 'mail', 'EMAIL_FAILED', { outboxId: row.id, kind: row.kind, attempts, lastError });
        out.gaveUp += 1;
      } else {
        await store.updateOutboundEmail(row.id, {
          status: 'FAILED', attempts, lastError, nextAttemptAt: new Date(now.getTime() + backoffAfter(attempts)),
        });
        out.failed += 1;
      }
    }
  }
  return out;
}

/** Test and e2e helper: the queued rows, opened. In capture mode these are what "was sent". */
export function readCaptured(store: Pick<OutboxStore, 'outboundEmails'>, kind?: string): Promise<OutboundEmail[]> {
  return store.outboundEmails(kind);
}
