/**
 * Deal loans (docs/superpowers/specs/2026-11-24-deal-loans-design.md): SettlX
 * lends part of a crypto deal's price from its own lender wallet, never client
 * money. Amounts are the SecureX token's base units.
 */
export type LoanStatus =
  | 'REQUESTED' | 'OFFERED' | 'DECLINED' | 'ACCEPTED' | 'DISBURSED' | 'REPAID' | 'OVERDUE' | 'WRITTEN_OFF' | 'CANCELLED';

export const LOAN_STATUSES: readonly LoanStatus[] = [
  'REQUESTED', 'OFFERED', 'DECLINED', 'ACCEPTED', 'DISBURSED', 'REPAID', 'OVERDUE', 'WRITTEN_OFF', 'CANCELLED',
];
/** The loan a deal has: one at most (the partial unique index of migration 0040). */
export const HOLDS_DEAL: readonly LoanStatus[] = ['REQUESTED', 'OFFERED', 'ACCEPTED', 'DISBURSED', 'REPAID', 'OVERDUE', 'WRITTEN_OFF'];
/** Money is out and owed. */
export const OUTSTANDING: readonly LoanStatus[] = ['DISBURSED', 'OVERDUE'];
/** Nothing paid in yet: the buyer may still withdraw. */
export const CANCELLABLE: readonly LoanStatus[] = ['REQUESTED', 'OFFERED', 'ACCEPTED'];
/** Accepted or later: the buyer does not bring the principal. */
export const FINANCED: readonly LoanStatus[] = ['ACCEPTED', 'DISBURSED', 'OVERDUE', 'REPAID', 'WRITTEN_OFF'];
/** Deal states in which a loan can be asked for, accepted, or withdrawn: before the escrow is funded. */
export const FINANCEABLE_DEAL_STATES: readonly string[] = ['DRAFT', 'PROPOSED', 'ACCEPTED'];

export type RepaymentSource = 'ACCOUNT' | 'DEAL_RETURN' | 'DEPOSIT' | 'PUBLIC_RETURN';
/** The hot wallet's transfer to the lender wallet for a repayment; NONE when the money reached the lender directly. */
export type TransferState = 'QUEUED' | 'SENDING' | 'DONE' | 'NONE';

export interface DealLoan {
  id: string;
  dealId: string;
  borrowerId: string;
  requestedAmount: bigint;
  principal: bigint | null;
  aprBps: number | null;
  termDays: number;
  status: LoanStatus;
  requestedAt: Date;
  offeredAt: Date | null;
  offeredBy: string | null;
  acceptedAt: Date | null;
  disbursedAt: Date | null;
  dueAt: Date | null;
  closedAt: Date | null;
  disburseTx: string | null;
  disburseNonce: number | null;
  /** When disburseTx was read paying the buyer's deal address (its receipt); null until then. Never cleared. */
  deliveredAt: Date | null;
  note: string | null;
}

export interface LoanRepayment {
  id: string;
  loanId: string;
  amount: bigint;
  interestPart: bigint;
  principalPart: bigint;
  /** What of the money that came in did not go to the loan (interpretation 8 of the plan). */
  excess: bigint;
  source: RepaymentSource;
  ref: string;
  transfer: TransferState;
  tx: string | null;
  txNonce: number | null;
  claim: string | null;
  claimedAt: Date | null;
  createdAt: Date;
}

export const isStatus = (s: string, set: readonly LoanStatus[]): boolean => (set as readonly string[]).includes(s);
