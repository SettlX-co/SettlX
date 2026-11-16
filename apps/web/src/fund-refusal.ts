/**
 * Plain words for a refusal of a guaranty-fund top-up, or null when the error
 * is not one of these and its own message should be shown. The deal-engine's
 * top-up routes (server.ts, /v1/deals/:id/securex/top-ups) send each code here.
 */
const FUND_CODES = [
  'TOPUP_FUNDS_MISSING', 'TOPUP_STALE', 'TOPUP_PENDING', 'TOPUP_UNCONFIRMED', 'TOPUP_VOID', 'TOPUP_REFUSED',
] as const;

export function fundRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.body?.code;
  if (!(FUND_CODES as readonly string[]).includes(code)) return null;
  return t(`topUp.refusal.${code}`, { detail: e?.body?.error ?? '' });
}
