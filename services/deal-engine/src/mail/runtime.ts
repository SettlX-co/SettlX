import { captureSender, mailConfig, resendSender, type MailConfig, type MailSender } from './sender';
import { runOutboxPass, type OutboxStore } from './outbox';

type Log = (msg: string, detail?: unknown) => void;

/** How often the outbox is looked at. */
export const MAIL_EVERY_MS = 15_000;

/** null for the `none` transport: nothing is sent and the queue waits. */
export function mailSenderFor(cfg: MailConfig): MailSender | null {
  if (cfg.transport === 'resend') return resendSender(cfg);
  if (cfg.transport === 'capture') return captureSender();
  return null;
}

/** One pass. Logs counts, never an address. */
export async function mailTick(store: OutboxStore, cfg: MailConfig, log: Log): Promise<void> {
  const r = await runOutboxPass(store, mailSenderFor(cfg), new Date(), { blankOnSent: cfg.transport === 'resend', log });
  if (r.sent || r.failed || r.gaveUp) log('mail pass', { sent: r.sent, failed: r.failed, gaveUp: r.gaveUp });
  // An invitation that was accepted or ran out before its email keeps no sealed token.
  if (store.sweepInviteMailTokens) {
    await store.sweepInviteMailTokens().catch((e) => log('invitation token sweep failed', e instanceof Error ? e.name : 'error'));
  }
}

/**
 * Runs the outbox every MAIL_EVERY_MS, one pass at a time. It always starts: with neither RESEND_API_KEY nor
 * MAIL_TRANSPORT=capture the engine keeps queueing and the rows wait (design D5). Returns a function that stops it.
 */
export function startMail(store: OutboxStore, log: Log, env: Record<string, string | undefined> = process.env): () => void {
  const cfg = mailConfig(env);
  if (cfg.transport === 'none') log('mail: neither RESEND_API_KEY nor MAIL_TRANSPORT=capture is set, queued email waits and nothing is sent');
  else log(`mail transport: ${cfg.transport}`);
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await mailTick(store, cfg, log); }
    catch (e) { log('mail pass failed', e instanceof Error ? e.name : 'error'); }
    finally { running = false; }
  };
  const timer = setInterval(() => { void tick(); }, MAIL_EVERY_MS);
  timer.unref();
  void tick();
  return () => clearInterval(timer);
}
