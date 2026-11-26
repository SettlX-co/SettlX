import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import nodemailer from 'nodemailer';
import { RPC_TIMEOUT_MS } from './timeout';

/**
 * Every page is also emailed to SettlX (ALERT_EMAIL_TO), so each vault
 * proposal, cancel, rescue and execution reaches a mailbox during its delay,
 * not only the webhook channel.
 *
 * The email must never hold the chain watch back: a page is written to a spool
 * on this host's disk (<COSIGNER_AUDIT_PATH>.mail-spool) before the webhook is
 * posted, and the spool is drained at the end of every monitor pass, one email
 * per page, oldest first. An SMTP outage therefore delays the emails but never
 * the webhook pages or the watch's cursor, and a webhook outage does not stop
 * the emails: the page was spooled before the webhook failed.
 *
 * A page the watch repeats (the webhook failed, so the poll is retried) is
 * spooled once: a text already pending, or sent within DEDUPE_MS, is not
 * spooled again. After a restart the record of what was sent is gone, so one
 * duplicate email is possible; a lost one is not.
 *
 * When emails keep failing for longer than the grace period
 * (MAIL_FAIL_MINUTES), that is paged to the webhook once, and once more when
 * they flow again. It does not stop the heartbeat: the watch itself is fine.
 */
export interface Mail { id: string; key: string; at: number; urgent: boolean; text: string }
export type SendMail = (m: Mail) => Promise<void>;

export const DEDUPE_MS = 60 * 60_000;
const SUBJECT_MAX = 140;

const keyOf = (text: string, urgent: boolean) => createHash('sha256').update(`${urgent ? 1 : 0}:${text}`).digest('hex');

export class MailSpool {
  private readonly recent = new Map<string, number>();
  private constructor(private readonly path: string, private pending: Mail[], private readonly now: () => number) {}

  /** Reads what a previous run left unsent; an unreadable line is skipped and logged, never fatal. */
  static open(path: string, now: () => number = Date.now): MailSpool {
    const pending: Mail[] = [];
    if (existsSync(path)) {
      for (const line of readFileSync(path, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line) as Mail;
          if (typeof m.text === 'string' && typeof m.id === 'string') pending.push(m);
        } catch { console.error(`mail spool: skipped an unreadable line in ${path}`); }
      }
    }
    return new MailSpool(path, pending, now);
  }

  get size(): number { return this.pending.length; }

  /** Spools a page for email. Written to disk before it returns; throws if the disk write fails. */
  add(text: string, urgent: boolean): void {
    const key = keyOf(text, urgent);
    const t = this.now();
    for (const [k, at] of this.recent) if (t - at > DEDUPE_MS) this.recent.delete(k);
    if (this.recent.has(key) || this.pending.some((m) => m.key === key && t - m.at <= DEDUPE_MS)) return;
    this.pending.push({ id: randomUUID(), key, at: t, urgent, text });
    this.save();
  }

  /**
   * Sends what is pending, oldest first, and stops at the first failure so the
   * order is kept. Pages spooled while it sends are sent on the next drain.
   */
  async drain(send: SendMail): Promise<{ sent: number; left: number; error: string | null }> {
    let sent = 0;
    for (const m of [...this.pending]) {
      try { await send(m); } catch (e) {
        return { sent, left: this.pending.length, error: e instanceof Error ? e.message : String(e) };
      }
      this.pending = this.pending.filter((p) => p.id !== m.id);
      this.recent.set(m.key, this.now());
      this.save();
      sent++;
    }
    return { sent, left: this.pending.length, error: null };
  }

  private save(): void {
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, this.pending.map((m) => JSON.stringify(m)).join('\n') + (this.pending.length ? '\n' : ''), { mode: 0o600 });
    renameSync(tmp, this.path);
  }
}

/**
 * A long address or hash shortened for the subject line only, so that a page's long line is not cut in the middle
 * of one: 0xBaD285724A7c...089894 becomes 0xBaD2…9894, a Stellar G... or C... key becomes GABCD…WXYZ.
 * The body keeps every one whole.
 */
const shorten = (s: string) => s
  .replace(/\b0x[0-9a-fA-F]{40,}\b/g, (x) => `${x.slice(0, 6)}…${x.slice(-4)}`)
  .replace(/\b[GC][A-Z2-7]{55}\b/g, (x) => `${x.slice(0, 5)}…${x.slice(-4)}`);

/** Subject and body of a page's email. */
export function mailContent(m: Mail, host = hostname()): { subject: string; text: string } {
  const first = shorten(m.text.split('\n')[0]);
  const short = first.length > SUBJECT_MAX ? `${first.slice(0, SUBJECT_MAX - 1)}…` : first;
  return {
    subject: `[SettlX custody] ${m.urgent ? 'URGENT ' : ''}${short}`,
    text: `${m.urgent ? 'URGENT\n\n' : ''}${m.text}\n\n`
      + `Paged by the SettlX co-signer monitor on ${host} at ${new Date(m.at).toISOString()}. `
      + 'The same alert went to the webhook channel. A vault transfer runs only after its delay; '
      + 'any one vault owner can cancel it until then (runbook docs/runbooks/reserve-custody.md §8).\n',
  };
}

export interface MailSettings { smtpUrl: string; from: string; to: string[] }

/** An SMTP sender; throws on a refused connection, a timeout or a rejected recipient. */
export function smtpSender(s: MailSettings): SendMail {
  const transport = nodemailer.createTransport(s.smtpUrl, {
    connectionTimeout: RPC_TIMEOUT_MS, greetingTimeout: RPC_TIMEOUT_MS, socketTimeout: RPC_TIMEOUT_MS,
  } as nodemailer.TransportOptions);
  return async (m) => {
    const { subject, text } = mailContent(m);
    const info = await transport.sendMail({
      from: s.from, to: s.to, subject, text,
      priority: m.urgent ? 'high' : 'normal',
      headers: { 'X-SettlX-Alert-Id': m.id },
    });
    if (info.rejected.length) throw new Error(`mail rejected for ${info.rejected.length} recipient(s)`);
  };
}

/**
 * The mail step of a monitor pass: drains the spool and never throws. A
 * failure lasting longer than `graceMs` is paged once to the webhook (`notify`),
 * and its end once more; a notice that cannot be delivered is tried again on
 * the next pass.
 */
export function mailStep(spool: MailSpool, send: SendMail, notify: (text: string) => Promise<void>,
  graceMs: number, now: () => number = Date.now): () => Promise<void> {
  let failingSince: number | null = null;
  let told = false;
  return async () => {
    const r = await spool.drain(send);
    let notice: string | null = null;
    if (r.error) {
      console.error(`mail not delivered (${r.left} waiting): ${r.error}`);
      failingSince ??= now();
      const mins = Math.round((now() - failingSince) / 60_000);
      if (!told && now() - failingSince >= graceMs) {
        notice = `Co-signer alert emails are failing for ${mins} min (${r.left} waiting): ${r.error}. `
          + 'Webhook pages still go out; fix ALERT_SMTP_URL_FILE / the mail provider (runbook §2.8).';
      }
    } else {
      failingSince = null;
      if (told) notice = `Co-signer alert emails are delivered again${r.sent ? ` (${r.sent} sent late)` : ''}.`;
    }
    if (!notice) return;
    try {
      await notify(notice);
      told = r.error !== null;
    } catch (e) {
      console.error('mail failure notice not delivered:', e instanceof Error ? e.message : e);
    }
  };
}
