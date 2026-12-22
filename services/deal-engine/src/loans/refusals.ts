import { isBtcDeal } from '../modes-guards';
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

/** What a deal's context says of its funding (deals.context), as far as a loan cares. */
export interface FundingContext {
  fundingClaimed?: boolean;
  multisigThresholdMet?: boolean;
  escrowProvisioned?: boolean;
  escrowFunded?: boolean;
}

/**
 * Whether the deal's funding ever began: its funding was claimed (a claim
 * given back clears `fundingClaimed`, never the flags finalisation set after
 * it), its escrow was provisioned or funded, or the buyer's account was
 * debited for it (DEAL_FUND, ref = the deal). A loan then can no longer be
 * asked for, offered or accepted: an earlier attempt may have brought the
 * whole funding from the account already (loanStore.fundingStarted).
 */
export function fundingStarted(f: { context: FundingContext | null | undefined; dealFundDebited: boolean }): boolean {
  const c = f.context ?? {};
  return f.dealFundDebited || !!(c.fundingClaimed || c.multisigThresholdMet || c.escrowProvisioned || c.escrowFunded);
}

/** The refusal of a loan request, offer or acceptance once the deal's funding began; null before. */
export function fundingStartedRefusal(started: boolean): LoanRefused | null {
  return started
    ? new LoanRefused(409, { error: 'this deal\'s funding has begun: it can no longer be financed', code: 'LOAN_FUNDING_STARTED' })
    : null;
}

export interface RequestFacts {
  deal: { state: string; rail: string | null; currency?: string | null; settlementChain: string | null };
  isPurchase: boolean;
  kycApproved: boolean;
  /** fundingStarted(...) for the deal (loanStore.fundingStarted). */
  fundingStarted: boolean;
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
  // The lender wallet lends the USD mirror: its money would land on a deal address the BTC escrow never pulls it from.
  if (isBtcDeal(f.deal)) return new LoanRefused(409, { error: 'SettlX does not finance deals in BTC', code: 'CURRENCY_NOT_SUPPORTED' });
  if (f.deal.settlementChain !== 'securex') return new LoanRefused(409, { error: 'only a deal that settles on SecureX can be financed' });
  if (!FINANCEABLE_DEAL_STATES.includes(f.deal.state)) return new LoanRefused(409, { error: 'a deal can be financed until it is funded' });
  const started = fundingStartedRefusal(f.fundingStarted);
  if (started) return started;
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
  /** fundingStarted(...) for the loan's deal (loanStore.fundingStarted). */
  fundingStarted: boolean;
  /** The deal's price in base units: the offer is held to loanMaxPct of it as the setting reads now. */
  priceBase: bigint;
  settings: LendingSettings;
}

/** Why an operator may not make (or revise) this offer, or null. */
export function offerRefusal(f: OfferFacts): LoanRefused | null {
  if (f.status !== 'REQUESTED' && f.status !== 'OFFERED') return new LoanRefused(409, { error: `a loan that is ${f.status} cannot be offered` });
  const started = fundingStartedRefusal(f.fundingStarted);
  if (started) return started;
  if (f.principal <= 0n || f.principal > f.requested) {
    return new LoanRefused(400, { error: 'the amount offered is more than zero and at most what the buyer asked' });
  }
  // Read again at the offer: the most SettlX finances may have been lowered since the buyer asked.
  if (f.principal > maxPrincipal(f.priceBase, f.settings.loanMaxPct)) {
    return new LoanRefused(409, { error: `SettlX finances up to ${f.settings.loanMaxPct / 100}% of the price`, code: 'LOAN_TOO_LARGE' });
  }
  if (typeof f.aprBps !== 'number' || !Number.isInteger(f.aprBps) || f.aprBps < 0 || f.aprBps > 10_000) {
    return new LoanRefused(400, { error: 'the rate is a whole number of basis points from 0 to 10000' });
  }
  if (!termValid(f.termDays, f.settings)) return termRefused(f.settings);
  return null;
}
