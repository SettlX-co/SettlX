import { LoanRefused } from './refusals';
import type { DealLoan, LoanRepayment } from './types';

export { maxPrincipal } from './refusals';

/** Actual/365 on milliseconds. */
const YEAR_MS = 365n * 86_400_000n;

/** Simple interest on `principal` at `aprBps` for `ms`, rounded down. */
export function interestOn(principal: bigint, aprBps: number, ms: number | bigint): bigint {
  const t = BigInt(ms);
  if (principal <= 0n || aprBps <= 0 || t <= 0n) return 0n;
  return (principal * BigInt(aprBps) * t) / (10_000n * YEAR_MS);
}

/** The interest an offer costs if the whole principal runs to term: shown with the offer. */
export function interestAtTerm(principal: bigint, aprBps: number, termDays: number): bigint {
  return interestOn(principal, aprBps, BigInt(termDays) * 86_400_000n);
}

export interface LoanPosition {
  principalUnpaid: bigint;
  interestUnpaid: bigint;
  /** principalUnpaid + interestUnpaid: what the buyer owes at `now`. */
  owed: bigint;
  interestPaid: bigint;
  principalPaid: bigint;
}

type Terms = Pick<DealLoan, 'principal' | 'aprBps' | 'disbursedAt'>;
type Paid = Pick<LoanRepayment, 'createdAt' | 'interestPart' | 'principalPart'>;

/**
 * Where a loan stands at `now`: interest accrues on the principal still unpaid
 * from the disbursement, segment by segment between repayments; each
 * repayment's recorded parts are taken off. Nothing is owed before the
 * disbursement. Past the due date interest runs on at the same rate.
 */
export function loanPosition(loan: Terms, repayments: Paid[], now: Date): LoanPosition {
  const zero = { principalUnpaid: 0n, interestUnpaid: 0n, owed: 0n, interestPaid: 0n, principalPaid: 0n };
  if (!loan.disbursedAt || !loan.principal) return zero;
  const rate = loan.aprBps ?? 0;
  let p = loan.principal;
  let i = 0n;
  let ip = 0n;
  let pp = 0n;
  let t = loan.disbursedAt.getTime();
  const end = now.getTime();
  for (const r of [...repayments].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const when = Math.max(r.createdAt.getTime(), t);
    if (when > end) break;
    i += interestOn(p, rate, when - t);
    t = when;
    i -= r.interestPart;
    if (i < 0n) i = 0n;
    p -= r.principalPart;
    if (p < 0n) p = 0n;
    ip += r.interestPart;
    pp += r.principalPart;
  }
  if (end > t) i += interestOn(p, rate, end - t);
  return { principalUnpaid: p, interestUnpaid: i, owed: p + i, interestPaid: ip, principalPaid: pp };
}

export function accruedInterest(loan: Terms, repayments: Paid[], now: Date): bigint {
  return loanPosition(loan, repayments, now).interestUnpaid;
}

/** A repayment of `amount`, interest first. Refused above what is owed (LOAN_OVERPAY), and at zero. */
export function allocateRepayment(pos: LoanPosition, amount: bigint): { interestPart: bigint; principalPart: bigint; closes: boolean } {
  if (amount <= 0n) throw new LoanRefused(400, { error: 'a repayment is more than zero' });
  if (amount > pos.owed) throw new LoanRefused(409, { error: `that is more than the loan owes (${pos.owed} base units)`, code: 'LOAN_OVERPAY' });
  const interestPart = amount < pos.interestUnpaid ? amount : pos.interestUnpaid;
  return { interestPart, principalPart: amount - interestPart, closes: amount === pos.owed };
}

/** What money returning to the borrower repays: the smaller of it and what is owed; null when nothing. */
export function autoRepayment(pos: LoanPosition, returning: bigint): { amount: bigint; interestPart: bigint; principalPart: bigint; closes: boolean } | null {
  const amount = returning < pos.owed ? returning : pos.owed;
  if (amount <= 0n) return null;
  return { amount, ...allocateRepayment(pos, amount) };
}

/** What the buyer's deal address still needs when an accepted loan's principal is on its way. */
export function shortfallWithLoan(toFund: bigint, balance: bigint, undisbursed: bigint): bigint {
  const covered = balance + undisbursed;
  return toFund > covered ? toFund - covered : 0n;
}
