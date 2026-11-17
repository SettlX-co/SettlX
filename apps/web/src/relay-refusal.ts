/**
 * Plain words for a refusal of the SecureX relay, or null when the error is
 * not one of these and its own message should be shown. The deal-engine's
 * relay routes (server.ts, /v1/securex/deals/:dealId/activate and /release,
 * through securex/relay.ts) send each code here. securex-api.ts puts the code
 * on the error itself.
 */
const RELAY_CODES = ['RELAY_NONCE_REFUSED', 'RELAY_RELEASE_MISMATCH'] as const;

export function relayRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.code;
  if (!(RELAY_CODES as readonly string[]).includes(code)) return null;
  return t(`relay.refusal.${code}`, { detail: e?.message ?? '' });
}
