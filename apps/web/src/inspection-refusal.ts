/**
 * Plain words for a refusal of an inspection step, or null when the error is
 * not one of these and its own message should be shown. Each code here is one
 * the inspection routes, the release gate or the order machine sends
 * (services/deal-engine/src/inspections/), so the app answers every one.
 */
const INSPECTION_CODES = [
  'INSPECTION_NEEDS_SECUREX',
  'INSPECTION_SITE_REQUIRED',
  'INSPECTION_TERMS_FROZEN',
  'OFFER_EXPIRED',
  'FUND_SHORT',
  'INSPECTION_WRONG_STATUS',
  'INSPECTION_CHARGE_FAILED',
  'INSPECTION_CHARGE_UNCONFIRMED',
  'INSPECTION_CHARGE_SETTLING',
  'INSPECTION_NOT_FOREIGN_PAYEE',
  'INSPECTION_CHARGE_TO_SETTLX',
  'INSPECTION_DEAL_NOT_ACTIVE',
  'INSPECTION_REOPEN_REFUSED',
  'INSPECTION_MILESTONE_WAIVED',
  'INSPECTION_OUTSTANDING',
  'INSPECTION_CONDITIONAL_OPEN',
  'INSPECTION_CONDITIONAL_UNANSWERED',
  'INSPECTION_FAILED',
] as const;

export function inspectionRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.body?.code;
  if (!(INSPECTION_CODES as readonly string[]).includes(code)) return null;
  // Only FUND_SHORT carries the figures in the server's sentence; the charge refusals say what is known, never the cause.
  return t(`inspections.refusal.${code}`, { detail: e?.body?.error ?? '' });
}
