/**
 * How the engine's email leaves it (docs/superpowers/specs/2026-11-26-invite-by-email-design.md D5): Resend's HTTPS
 * API through `fetch`, or, on the devnet, not at all ("capture": the outbox row is the capture).
 *
 * An error thrown here ends up in the outbox row's `last_error` and the logs, so it names the HTTP status and
 * Resend's error name and nothing else: never the key, never the address, never Resend's free-text message (which
 * echoes the address it refused).
 */
export interface MailMessage {
  to: string; subject: string; text: string; html: string;
  /** Sent to Resend as `Idempotency-Key`, so a message sent twice for one key is delivered once. */
  idempotencyKey?: string;
}

export interface MailSender {
  /** Throws on a refusal or a network error. */
  send(m: MailMessage): Promise<void>;
}

export type MailTransport = 'resend' | 'capture' | 'none';

export interface MailConfig { transport: MailTransport; apiKey?: string; from: string }

export const DEFAULT_MAIL_FROM = 'SettlX <no-reply@settlx.co>';
const RESEND_URL = 'https://api.resend.com/emails';

/** `none` when there is neither a key nor `MAIL_TRANSPORT=capture`; capture wins over a key, so the devnet never posts. */
export function mailConfig(env: Record<string, string | undefined>): MailConfig {
  const from = env.MAIL_FROM?.trim() || DEFAULT_MAIL_FROM;
  if (env.MAIL_TRANSPORT?.trim().toLowerCase() === 'capture') return { transport: 'capture', from };
  const apiKey = env.RESEND_API_KEY?.trim();
  if (apiKey) return { transport: 'resend', apiKey, from };
  return { transport: 'none', from };
}

/** How long one request to Resend may take. */
export const RESEND_TIMEOUT_MS = 10_000;

export function resendSender(cfg: MailConfig, fetchImpl: typeof fetch = fetch, timeoutMs: number = RESEND_TIMEOUT_MS): MailSender {
  const apiKey = cfg.apiKey;
  if (!apiKey) throw new Error('resendSender needs an API key');
  return {
    async send(m) {
      let res: Response;
      try {
        res = await fetchImpl(RESEND_URL, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json',
            ...(m.idempotencyKey ? { 'Idempotency-Key': m.idempotencyKey } : {}),
          },
          signal: AbortSignal.timeout(timeoutMs),
          body: JSON.stringify({ from: cfg.from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
        });
      } catch (e) {
        // The cause may carry the URL, a header or the body: keep only its kind.
        const kind = e instanceof Error && /^[A-Za-z]{1,40}$/.test(e.name) ? e.name : 'Error';
        throw new Error(`Resend could not be reached (${kind})`);
      }
      if (res.ok) return;
      let name = '';
      try {
        const body = (await res.json()) as { name?: unknown };
        if (typeof body?.name === 'string' && /^[A-Za-z0-9_]{1,60}$/.test(body.name)) name = body.name;
      } catch { /* a refusal that is not JSON: the status says it */ }
      throw new Error(`Resend refused the message: ${res.status}${name ? ` ${name}` : ''}`);
    },
  };
}

/** Does nothing: in capture mode the outbox row is the capture (outbox.ts readCaptured). */
export function captureSender(): MailSender {
  return { async send() {} };
}
