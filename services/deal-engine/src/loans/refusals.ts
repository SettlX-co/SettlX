import { FINANCEABLE_DEAL_STATES, type LoanStatus } from './types';

/**
 * The most SettlX finances of a price: loanMaxPct basis points of it, rounded
 * down. Here rather than in interest.ts so the two modules do not import each
 * other; interest.ts re-exports it.
 */
export function maxPrincipal(priceBase: bigint, loanMaxPct: number): bigint {
  return (priceBase * BigInt(loanMaxPct)) / 10_000n;
}

/** A refusal the routes send as is: `body` is the reply. Codes are written `code: '...'` for error-code-coverage.test.ts. */
export class LoanRefused extends Error {
  constructor(readonly status: number, readonly body: { error: string; code?: string }) {
    super(body.error);
    this.name = 'LoanRefused';
  }
}

export interface LendingSettings { loanMaxPct: number; loanMaxTermDays: number }

export function termValid(n: unknown, s: LendingSettings): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= s.loanMaxTermDays;
}

const termRefused = (s: LendingSettings) =>
  new LoanRefused(400, { error: `the term is a whole number of days from 1 to ${s.loanMaxTermDays}`, code: 'LOAN_TERM_INVALID' });

export interface RequestFacts {
  deal: { state: string; rail: string | null; settlementChain: string | null };
  isPurchase: boolean;
  kycApproved: boolean;
  /** The deal's price in base units (amountsOf(deal).total). */
  priceBase: bigint;
  amount: bigint;
  termDays: unknown;
  hasLiveLoan: boolean;
  hasOverdueLoan: boolean;
  settings: LendingSettings;
}

/** Why the buyer may not ask SettlX to finance this deal now, or null. Order: what the deal is, then the buyer, then the ask. */
export function requestRefusal(f: RequestFacts): LoanRefused | null {
  if (f.isPurchase) return new LoanRefused(409, { error: 'a purchase deal holds no money: it cannot be financed', code: 'LOAN_NOT_FOR_PURCHASE' });
  if (f.deal.rail === 'FIAT') return new LoanRefused(409, { error: 'SettlX finances crypto deals only for now', code: 'LOAN_FIAT_UNSUPPORTED' });
  if (f.deal.settlementChain !== 'securex') return new LoanRefused(409, { error: 'only a deal that settles on SecureX can be financed' });
  if (!FINANCEABLE_DEAL_STATES.includes(f.deal.state)) return new LoanRefused(409, { error: 'a deal can be financed until it is funded' });
  if (!f.kycApproved) return new LoanRefused(403, { error: 'verify your identity before asking for financing', code: 'KYC_REQUIRED' });
  if (f.amount <= 0n) return new LoanRefused(400, { error: 'the amount must be more than zero' });
  if (f.amount > maxPrincipal(f.priceBase, f.settings.loanMaxPct)) {
    return new LoanRefused(409, { error: `SettlX finances up to ${f.settings.loanMaxPct / 100}% of the price`, code: 'LOAN_TOO_LARGE' });
  }
  if (!termValid(f.termDays, f.settings)) return termRefused(f.settings);
  if (f.hasLiveLoan) return new LoanRefused(409, { error: 'this deal already has a loan', code: 'LOAN_EXISTS' });
  if (f.hasOverdueLoan) return new LoanRefused(409, { error: 'repay your overdue loan before asking for another', code: 'LOAN_OVERDUE_BLOCKS' });
  return null;
}

export interface OfferFacts {
  status: LoanStatus;
  requested: bigint;
  principal: bigint;
  aprBps: unknown;
  termDays: unknown;
  settings: LendingSettings;
}

/** Why an operator may not make (or revise) this offer, or null. */
export function offerRefusal(f: OfferFacts): LoanRefused | null {
  if (f.status !== 'REQUESTED' && f.status !== 'OFFERED') return new LoanRefused(409, { error: `a loan that is ${f.status} cannot be offered` });
  if (f.principal <= 0n || f.principal > f.requested) {
    return new LoanRefused(400, { error: 'the amount offered is more than zero and at most what the buyer asked' });
  }
  if (typeof f.aprBps !== 'number' || !Number.isInteger(f.aprBps) || f.aprBps < 0 || f.aprBps > 10_000) {
    return new LoanRefused(400, { error: 'the rate is a whole number of basis points from 0 to 10000' });
  }
  if (!termValid(f.termDays, f.settings)) return termRefused(f.settings);
  return null;
}
