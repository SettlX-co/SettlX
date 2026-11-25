import { shortfallWithLoan } from './interest';
import {
  lenderShortfall, LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError, LoanNotCoveredError, type DisburseDeps,
} from './disburse';
import { DealFundMismatchError, DealFundUnconfirmedError } from '../accounts/deal-fund';
import { FundingPermitStaleError, RiderMismatchError, RiderUnavailableError } from '../securex/settlement';
import { RiderPlanError } from '../b2b/rider';

/**
 * A deal loan at the deal's funding, as server.ts answers it: what the buyer
 * still brings, the check at the buyer's approval of finalisation, and the
 * reply for an error out of the funding. The codes are written
 * `code: '...'` here, the one place they are built (error-code-coverage.test.ts).
 */

type Reply = { status: number; body: { error: string; code?: string } };

/**
 * The reply for an error out of the funding at finalise/cosign (activateDeal):
 * a stale funding permit asks the buyer to approve again (SIGNATURE_INVALID,
 * on which the app has them sign again, storing a new permit), and tells a
 * SettlX operator whose approval met the quorum that it is the buyer's to do;
 * a deal the account was debited for at another amount is DEAL_FUND_MISMATCH,
 * SettlX's to settle; a transfer from the account not confirmed yet is 502;
 * a back-to-back sale's rider refused (RiderPlanError, RiderMismatchError) is
 * 409 with its message, which names no amount; one that could not be read or
 * set is 502 in general terms (the caller logs its cause); the loan errors as
 * loanFundingReply. Null for any other error.
 */
export function fundingErrorReply(e: unknown, approver?: string): Reply | null {
  if (e instanceof FundingPermitStaleError) {
    const error = approver === 'SETTLX'
      ? `the buyer must approve the funding again (${e.message}); SettlX's approval is kept, and the funding runs once they have`
      : e.message;
    return { status: 409, body: { error, code: 'SIGNATURE_INVALID' } };
  }
  if (e instanceof DealFundMismatchError) return { status: 409, body: { error: e.message, code: 'DEAL_FUND_MISMATCH' } };
  if (e instanceof DealFundUnconfirmedError) return { status: 502, body: { error: e.message } };
  if (e instanceof RiderPlanError || e instanceof RiderMismatchError) return { status: 409, body: { error: e.message } };
  if (e instanceof RiderUnavailableError) return { status: 502, body: { error: e.message } };
  return loanFundingReply(e);
}

/**
 * What the buyer still brings (server.ts fundingPosition): the funding less
 * what the deal address holds and an accepted loan's principal not paid in
 * yet (`undisbursed`, loanStore.undisbursedPrincipal). Once paid in, the
 * principal is in `balance` and `undisbursed` is 0n: never counted twice.
 */
export function fundingPositionOf(toFund: bigint, balance: bigint, undisbursed: bigint): { undisbursed: bigint; shortfall: bigint } {
  return { undisbursed, shortfall: shortfallWithLoan(toFund, balance, undisbursed) };
}

/**
 * What GET /v1/deals/:id/securex/deposits shows, in base units. Every party
 * reads that route, so an accepted loan's principal counts as coming only for
 * a viewer who sees the loan (loans/routes.ts seesLoan: its buyer, SettlX):
 * the seller, and anyone else, read the figures as if there were none, and no
 * field names the loan. `onItsWay` is what open deposits still bring.
 */
export function depositsFigures(
  f: { toFund: bigint; balance: bigint; undisbursed: bigint; onItsWay: bigint }, seesLoan: boolean,
): { needed: bigint; balance: bigint; shortfall: bigint; missing: bigint } {
  const { shortfall } = fundingPositionOf(f.toFund, f.balance, seesLoan ? f.undisbursed : 0n);
  return { needed: f.toFund, balance: f.balance, shortfall, missing: shortfall > f.onItsWay ? shortfall - f.onItsWay : 0n };
}

/**
 * The buyer approving finalisation of a deal whose accepted loan cannot be
 * paid in now: the error to answer (LOAN_LENDER_SHORT, audited and logged,
 * so SettlX refills the lender wallet; LENDING_DISABLED), or null.
 */
export async function loanFundingRefusal(
  d: Pick<DisburseDeps, 'loan' | 'lender' | 'audit'>, dealId: string, warn: (ctx: object, msg: string) => void,
): Promise<LoanLenderShortError | LendingDisabledError | null> {
  const short = await lenderShortfall(d, dealId);
  if (!short) return null;
  if (short === 'disabled') return new LendingDisabledError();
  await d.audit('LOAN_LENDER_SHORT', {
    loanId: short.loanId, dealId, needed: short.needed.toString(), balance: short.balance.toString(),
  });
  warn({ loanId: short.loanId, dealId }, 'the lender wallet cannot pay an accepted loan in');
  return new LoanLenderShortError(short.balance, short.needed);
}

/** The reply for a loan error at the funding: 409 lender short, 503 lending off, 502 not confirmed; null for any other. */
export function loanFundingReply(e: unknown): { status: number; body: { error: string; code?: string } } | null {
  if (e instanceof LoanLenderShortError) return { status: 409, body: { error: e.message, code: 'LOAN_LENDER_SHORT' } };
  if (e instanceof LendingDisabledError) return { status: 503, body: { error: e.message, code: 'LENDING_DISABLED' } };
  if (e instanceof LoanDisburseUnconfirmedError) return { status: 502, body: { error: e.message } };
  // The deal address held less than the buyer's part when the loan was to be paid in: nothing lent, the message says so.
  if (e instanceof LoanNotCoveredError) return { status: 409, body: { error: e.message } };
  return null;
}
