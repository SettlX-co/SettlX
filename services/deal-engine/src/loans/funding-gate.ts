import { shortfallWithLoan } from './interest';
import {
  lenderShortfall, LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError, type DisburseDeps,
} from './disburse';

/**
 * A deal loan at the deal's funding, as server.ts answers it: what the buyer
 * still brings, the check at the buyer's approval of finalisation, and the
 * reply for a loan error out of the funding. The codes are written
 * `code: '...'` here, the one place they are built (error-code-coverage.test.ts).
 */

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
  return null;
}
