import type { LoanStatus } from './api';
import type { PillTone } from './components/StatusPill';

/**
 * Plain words for a refusal of the loan routes (and the funding that pays a
 * loan in), or null when the error is not one of these. Matching is on the
 * code, never the English message. Each code here is one the loan routes
 * (services/deal-engine/src/loans/) or the funding gate send, so the app
 * answers every one.
 */
const LOAN_CODES = [
  'LENDING_DISABLED', 'LOAN_FIAT_UNSUPPORTED', 'LOAN_TOO_LARGE', 'LOAN_TERM_INVALID', 'LOAN_EXISTS', 'LOAN_OVERDUE_BLOCKS',
  'LOAN_NOT_FOR_PURCHASE', 'LOAN_LENDER_SHORT', 'LOAN_OVERPAY', 'LOAN_OFFER_CHANGED',
  'LOAN_FUNDING_STARTED', 'LOAN_NOT_DELIVERED', 'LOAN_AMOUNT_INVALID',
] as const;

export function loanRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.body?.code;
  if (!(LOAN_CODES as readonly string[]).includes(code)) return null;
  return t(`loans.refusal.${code}`, { detail: e?.body?.error ?? '' });
}

/**
 * What a SettlX operator is told when their approval of a funding met the
 * quorum but the buyer's funding permit is stale (SIGNATURE_INVALID on the
 * co-sign of a finalisation): it is the buyer's to approve again. Null for
 * any other error.
 */
export function stalePermitForOperator(e: any, t: (key: string, options?: any) => string): string | null {
  return e?.body?.code === 'SIGNATURE_INVALID' ? t('loans.operatorStalePermit') : null;
}

export const LOAN_TONE: Record<LoanStatus, PillTone> = {
  REQUESTED: 'gold', OFFERED: 'steel', DECLINED: 'neutral', ACCEPTED: 'steel', DISBURSED: 'emerald',
  REPAID: 'neutral', OVERDUE: 'red', WRITTEN_OFF: 'red', CANCELLED: 'neutral',
};

/** A rate in basis points as a percentage a year, two decimals at most. */
export const rateOf = (aprBps: number | null) => (aprBps == null ? '—' : String(aprBps / 100));

/**
 * An amount the server sent as a decimal string, for the screen: grouped
 * thousands, at least two and at most six decimals, all by digits (never
 * through a float). Anything that is not a plain decimal is returned as is.
 */
export function moneyOf(raw: string): string {
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!m) return raw;
  const point = (1.1).toLocaleString().charAt(1);
  const frac = (m[3] ?? '').slice(0, 6).replace(/0+$/, '').padEnd(2, '0');
  return `${m[1]}${BigInt(m[2]).toLocaleString()}${point}${frac}`;
}

/** A positive amount of at most six decimals, as typed (a comma is read as the point). */
export function positiveAmount(v: string): string | null {
  const s = v.trim().replace(',', '.');
  return /^\d{1,14}(\.\d{1,6})?$/.test(s) && /[1-9]/.test(s) ? s : null;
}
