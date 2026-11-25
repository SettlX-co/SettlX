import { DISBURSE_RECHECK_MS } from './disburse';
import { settleRepaymentTransfers, type RepayTransferDeps } from './transfers';
import { FINANCEABLE_DEAL_STATES, type DealLoan } from './types';

export const OVERDUE_EVERY_MS = 3_600_000;
/** When the overdue mark last ran in this process (hourly, spec §2.7). */
export const overdueClock = { last: 0 };

type Deposit = { loanId: string; depositRef: string; net: bigint; mintTx: string | null };
type Sent = { tx: string; nonce: number };

export interface LoansTickDeps {
  markOverdue(now: Date): Promise<DealLoan[]>;
  cancelStale(now: Date): Promise<DealLoan[]>;
  /** Loans paid out (DISBURSED, OVERDUE) whose transfer is not seen delivered, each with its deal's state (null: no deal row). */
  undelivered(): Promise<Array<{ loan: DealLoan; dealState: string | null }>>;
  /** How a written-down lender transfer stands (transferStanding on the lender wallet); null without a lender wallet. */
  standing: ((s: Sent) => Promise<'MINED' | 'PENDING' | 'FAILED'>) | null;
  /**
   * Paid out -> CANCELLED with `note`, compare-and-set: still paid out, not seen delivered, and its transfer still
   * `tx` (null: still none written down). Null when it did not apply.
   */
  closeUndelivered(loanId: string, tx: string | null, note: string, now: Date): Promise<DealLoan | null>;
  /** Wait `ms` (DISBURSE_RECHECK_MS, before a FAILED transfer is read once more). */
  pause(ms: number): Promise<void>;
  unrecordedDeposits(): Promise<Deposit[]>;
  recordDeposit(c: Deposit, now: Date): Promise<{ amount: bigint; excess: bigint }>;
  /** Null when there is no hot wallet or no lender wallet. */
  transfers: RepayTransferDeps | null;
  audit(type: string, payload: Record<string, unknown>): Promise<void>;
  now(): Date;
  log(msg: string, detail?: unknown): void;
}

/** DISBURSED loans past their due date become OVERDUE, each audited. Also run by the operator's loan queue. */
export async function markOverdueLoans(d: Pick<LoansTickDeps, 'markOverdue' | 'audit' | 'now'>): Promise<number> {
  const loans = await d.markOverdue(d.now());
  for (const l of loans) await d.audit('LOAN_OVERDUE', { loanId: l.id, dealId: l.dealId, dueAt: l.dueAt?.toISOString() ?? null });
  return loans.length;
}

/**
 * Whether the paid-out loan's money can never reach its deal address: no transfer written down (it is written before
 * the broadcast, so none ever left), or its transfer read FAILED -- reverted, or its nonce taken by another -- and
 * read FAILED again after DISBURSE_RECHECK_MS, as the funding's retry reads it before it sends afresh
 * (loans/disburse.ts). False for anything else, and when it cannot be read: never cancelled on a guess. A failed
 * transfer paid nothing, so no deal address is needed to tell (accounts/hot-wallet.ts walletPaidIn).
 */
async function neverLands(d: Pick<LoansTickDeps, 'standing' | 'pause'>, loan: DealLoan): Promise<boolean> {
  if (!loan.disburseTx) return true;
  if (loan.disburseNonce == null || !d.standing) return false;
  const s = { tx: loan.disburseTx, nonce: loan.disburseNonce };
  if ((await d.standing(s)) !== 'FAILED') return false;
  await d.pause(DISBURSE_RECHECK_MS);
  return (await d.standing(s)) === 'FAILED';
}

/**
 * A loan paid out whose money never reached the buyer's deal address, on a deal that will not be funded with it:
 * cancelled (deal loans, controller additions to Task 5). Until then the buyer's returns wait on it (loans/repay.ts),
 * so it is not left paid out. A deal still to be funded is left alone: its funding's retry sends the loan afresh
 * (loans/disburse.ts). The rest: the deal was cancelled, or funded without it. Never one seen delivered, or whose
 * transfer may still land or cannot be read; the cancellation is a compare-and-set on what was read, so a transfer
 * written down or seen delivered meanwhile keeps the loan as it is.
 */
export async function closeFailedDisbursements(
  d: Pick<LoansTickDeps, 'undelivered' | 'standing' | 'closeUndelivered' | 'pause' | 'audit' | 'now' | 'log'>,
): Promise<number> {
  let closed = 0;
  for (const { loan, dealState } of await d.undelivered()) {
    if (!dealState || FINANCEABLE_DEAL_STATES.includes(dealState)) continue;
    const reason = dealState === 'CANCELLED' ? 'the deal was cancelled' : 'the deal was funded without it';
    try {
      if (!(await neverLands(d, loan))) continue;
      const note = `SettlX's transfer of this loan never reached the deal address and ${reason}: nothing was lent`;
      if (!(await d.closeUndelivered(loan.id, loan.disburseTx, note, d.now()))) continue;
      closed++;
      await d.audit('LOAN_DISBURSE_FAILED_CLOSED', { loanId: loan.id, dealId: loan.dealId, tx: loan.disburseTx, reason });
    } catch (e) {
      d.log('loans pass: a paid-out loan not seen delivered could not be resolved', { loanId: loan.id, error: String(e) });
    }
  }
  return closed;
}

/**
 * One pass, from railsTick every 15 s: the overdue mark (hourly), loans their
 * deal left behind, loans paid out whose transfer never landed, deposits
 * minted to the lender, and the hot wallet's transfers to the lender.
 */
export async function loansTick(d: LoansTickDeps, clock = overdueClock) {
  const now = d.now();
  let overdue = 0;
  if (now.getTime() - clock.last >= OVERDUE_EVERY_MS) {
    overdue = await markOverdueLoans(d);
    clock.last = now.getTime();
  }
  // Never a loan paid out (loans/store.ts cancelStale): that one is closeFailedDisbursements', once its transfer is
  // proven never to land.
  const cancelled = await d.cancelStale(now);
  for (const l of cancelled) await d.audit('LOAN_CANCELLED', { loanId: l.id, dealId: l.dealId, reason: 'the deal moved on without it' });
  const failedClosed = await closeFailedDisbursements(d);
  let deposits = 0;
  for (const c of await d.unrecordedDeposits()) {
    // One that cannot be recorded is said and left for the next pass: it never holds up the others or the transfers.
    let r: { amount: bigint; excess: bigint };
    try { r = await d.recordDeposit(c, now); } catch (e) {
      d.log('loans pass: a deposit to the lender could not be recorded', { loanId: c.loanId, depositRef: c.depositRef, error: String(e) });
      continue;
    }
    deposits++;
    if (r.amount > 0n) await d.audit('LOAN_REPAID', { loanId: c.loanId, source: 'DEPOSIT', amount: r.amount.toString() });
    if (r.excess > 0n) await d.audit('LOAN_DEPOSIT_EXCESS', { loanId: c.loanId, depositRef: c.depositRef, excess: r.excess.toString() });
  }
  const transferred = d.transfers ? await settleRepaymentTransfers(d.transfers) : 0;
  if (overdue || cancelled.length || failedClosed || deposits || transferred) {
    d.log('loans pass', { overdue, cancelled: cancelled.length, failedClosed, deposits, transferred });
  }
  return { overdue, cancelled: cancelled.length, failedClosed, deposits, transferred };
}
