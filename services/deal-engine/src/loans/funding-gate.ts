import { shortfallWithLoan } from './interest';
import {
  lenderShortfall, LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError, LoanNotCoveredError, type DisburseDeps,
} from './disburse';
import { DealFundMismatchError, DealFundUnconfirmedError } from '../accounts/deal-fund';
import { FundingPermitStaleError, PqBindingError, RiderMismatchError, RiderUnavailableError } from '../securex/settlement';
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
 * set is 502 in general terms (the caller logs it: logRiderFailure); the loan
 * errors as loanFundingReply. Null for any other error.
 */
export function fundingErrorReply(e: unknown, approver?: string): Reply | null {
  if (e instanceof FundingPermitStaleError) {
    const error = approver === 'SETTLX'
      ? `the buyer must approve the funding again (${e.message}); SettlX's approval is kept, and the funding runs once they have`
      : e.message;
    return { status: 409, body: { error, code: 'SIGNATURE_INVALID' } };
  }
  if (e instanceof PqBindingError) return { status: 409, body: { error: e.message, code: 'PQ_BINDING_MISMATCH' } };
  if (e instanceof DealFundMismatchError) return { status: 409, body: { error: e.message, code: 'DEAL_FUND_MISMATCH' } };
  if (e instanceof DealFundUnconfirmedError) return { status: 502, body: { error: e.message } };
  if (e instanceof RiderPlanError || e instanceof RiderMismatchError) return { status: 409, body: { error: e.message } };
  if (e instanceof RiderUnavailableError) return { status: 502, body: { error: e.message } };
  return loanFundingReply(e);
}

type Log = { warn(detail: Record<string, unknown>, message: string): void; error(detail: Record<string, unknown>, message: string): void };

/**
 * A back-to-back sale's rider failure in the server log. Never a message: an ethers revert's message carries the
 * transaction, whose calldata is the setRider table (the supplier's amounts), so of the failure under a
 * RiderUnavailableError only its code and short message are written. A mismatch is an error (an operator settles it;
 * its platform alarm is B2B_CARVEOUT_MISMATCH); a plan error is the trader's to repair and is not logged. Nothing for
 * any other error.
 */
export function logRiderFailure(log: Log, dealId: string, e: unknown): void {
  if (e instanceof RiderMismatchError) {
    log.error({ dealId, reason: e.reason }, "the escrow holds another rider than a back-to-back sale's purchase");
  } else if (e instanceof RiderUnavailableError) {
    const cause = e.cause as { code?: unknown; shortMessage?: unknown; name?: unknown } | undefined;
    const detail: Record<string, unknown> = { dealId };
    if (typeof cause?.code === 'string' || typeof cause?.code === 'number') detail.code = cause.code;
    if (typeof cause?.shortMessage === 'string') detail.shortMessage = cause.shortMessage;
    if (!('code' in detail) && !('shortMessage' in detail) && typeof cause?.name === 'string') detail.name = cause.name;
    log.warn(detail, "a back-to-back sale's rider could not be set");
  }
}

/**
 * Before an escrow is activated (the relay, server.ts POST /v1/securex/deals/:dealId/activate): a linked sale's rider
 * on it (SecurexSettlement.ensureRider, which sets a missing one while the escrow is Funded). Null when the activation
 * may go ahead; otherwise the reply, as the funding's errors are answered, and never an error's own message beyond
 * those (an unexpected one is 502 in general terms).
 */
export async function riderBeforeActivation(ensure: () => Promise<void>, log: Log, dealId: string): Promise<Reply | null> {
  try {
    await ensure();
    return null;
  } catch (e) {
    const known = e instanceof RiderPlanError || e instanceof RiderMismatchError || e instanceof RiderUnavailableError
      ? e : new RiderUnavailableError(e);
    logRiderFailure(log, dealId, known);
    return fundingErrorReply(known)!;
  }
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
