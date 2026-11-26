import { DISBURSE_RECHECK_MS } from './disburse';
import { settleRepaymentTransfers, type RepayTransferDeps } from './transfers';
import { FINANCEABLE_DEAL_STATES, type DealLoan } from './types';

export const OVERDUE_EVERY_MS = 3_600_000;
/** When the overdue mark last ran in this process (hourly, spec §2.7). */
export const overdueClock = { last: 0 };

type Deposit = { loanId: string; depositRef: string; net: bigint; mintTx: string | null };
type Sent = { tx: string; nonce: number };
type Standing = 'MINED' | 'PENDING' | 'FAILED';

export interface LoansTickDeps {
  markOverdue(now: Date): Promise<DealLoan[]>;
  cancelStale(now: Date): Promise<DealLoan[]>;
  /** Loans paid out (DISBURSED, OVERDUE) whose transfer is not seen delivered, each with its deal's state (null: no deal row). */
  undelivered(): Promise<Array<{ loan: DealLoan; dealState: string | null }>>;
  /**
   * How a written-down lender transfer stands (lender-wallet.ts lenderStanding: throws on one another lender key
   * signed); null without a lender wallet.
   */
  standing: ((s: Sent) => Promise<Standing>) | null;
  /**
   * The loan's transfer read paying the buyer's deal address and, when it did, written on the loan (delivered_at,
   * compare-and-set: loans/repay.ts loanDeliveredTo). False when it did not, or there is no deal address to read
   * (an erased deal's keys are gone).
   */
  markIfDelivered(loan: DealLoan): Promise<boolean>;
  /** The loan's repayment rows and what they took, whatever their source. */
  repaid(loanId: string): Promise<{ count: number; amount: bigint }>;
  /** The platform log holds an `type` event with these payload fields (DealRepository.platformAuditHas). */
  audited(type: string, match: Record<string, string>): Promise<boolean>;
  /**
   * Paid out -> CANCELLED with `note`, compare-and-set: still paid out, not seen delivered, never repaid on, and its
   * transfer still `tx` (null: still none written down); LOAN_DISBURSE_FAILED_CLOSED with `audit` is written in the
   * same transaction. Null when it did not apply.
   */
  closeUndelivered(loanId: string, tx: string | null, note: string, now: Date, audit: Record<string, unknown>): Promise<DealLoan | null>;
  /** Wait `ms` (DISBURSE_RECHECK_MS, before a FAILED transfer is read once more). */
  pause(ms: number): Promise<void>;
  unrecordedDeposits(): Promise<Deposit[]>;
  /** loans/repay.ts recordDepositRepayment: its LOAN_REPAID and LOAN_DEPOSIT_EXCESS are written in its transaction. */
  recordDeposit(c: Deposit, now: Date): Promise<{ amount: bigint; excess: bigint }>;
  /** Null when there is no hot wallet or no lender wallet. */
  transfers: RepayTransferDeps | null;
  audit(type: string, payload: Record<string, unknown>): Promise<void>;
  now(): Date;
  log(msg: string, detail?: unknown): void;
}

/** An audit written after the change it records: one that fails is said, and the rest of the pass goes on. */
async function auditOrSay(d: Pick<LoansTickDeps, 'audit' | 'log'>, type: string, payload: Record<string, unknown>): Promise<void> {
  try { await d.audit(type, payload); } catch (e) {
    d.log('loans pass: an audit could not be written', { type, payload, error: String(e) });
  }
}

/** DISBURSED loans past their due date become OVERDUE, each audited. Also run by the operator's loan queue. */
export async function markOverdueLoans(d: Pick<LoansTickDeps, 'markOverdue' | 'audit' | 'now' | 'log'>): Promise<number> {
  const loans = await d.markOverdue(d.now());
  for (const l of loans) await auditOrSay(d, 'LOAN_OVERDUE', { loanId: l.id, dealId: l.dealId, dueAt: l.dueAt?.toISOString() ?? null });
  return loans.length;
}

/**
 * How the paid-out loan's transfer stands, for the pass: FAILED when its money can never reach its deal address --
 * no transfer written down (it is written before the broadcast, so none ever left), or its transfer read FAILED
 * (reverted, or its nonce taken by another) and FAILED again after DISBURSE_RECHECK_MS, as the funding's retry reads
 * it before it sends afresh (loans/disburse.ts). Otherwise the standing read, or why it cannot be read: never
 * cancelled on a guess. A failed transfer paid nothing, so no deal address is needed to tell
 * (accounts/hot-wallet.ts walletPaidIn).
 */
async function howItStands(d: Pick<LoansTickDeps, 'standing' | 'pause'>, loan: DealLoan): Promise<Standing | { left: string }> {
  if (!loan.disburseTx) return 'FAILED';
  if (loan.disburseNonce == null) return { left: 'its transfer has no nonce written down to read it by' };
  if (!d.standing) return { left: 'there is no lender wallet on this deployment to read its transfer with' };
  const s = { tx: loan.disburseTx, nonce: loan.disburseNonce };
  const first = await d.standing(s);
  if (first !== 'FAILED') return first;
  await d.pause(DISBURSE_RECHECK_MS);
  return d.standing(s);
}

/**
 * Why each paid-out loan the pass leaves was left, said when it changes, not on every pass (as rails/eraser.ts
 * toldWhy). In memory: a restart says each once more.
 */
export const toldUndelivered = new Map<string, string>();

/**
 * A loan paid out whose money never reached the buyer's deal address, on a deal that will not be funded with it:
 * cancelled (deal loans, controller additions to Task 5). Until then the buyer's returns wait on it (loans/repay.ts),
 * so it is not left paid out. A deal still to be funded is left alone: its funding's retry sends the loan afresh
 * (loans/disburse.ts). The rest: the deal was cancelled, or funded without it.
 *
 * Never cancelled: a loan seen delivered (a transfer read MINED is written delivered here, when it paid the deal
 * address), one whose transfer may still land or cannot be read, and one with any repayment on it -- that money
 * reached the lender for a loan never lent, so an operator is told (LOAN_UNDELIVERED_WITH_REPAYMENTS) and returns
 * it. The cancellation is a compare-and-set on what was read, so a transfer written down, a delivery seen, or a
 * repayment taken meanwhile keeps the loan as it is.
 */
export async function closeFailedDisbursements(
  d: Pick<LoansTickDeps,
    'undelivered' | 'standing' | 'markIfDelivered' | 'repaid' | 'audited' | 'closeUndelivered' | 'pause' | 'audit' | 'now' | 'log'>,
  told = toldUndelivered,
): Promise<number> {
  let closed = 0;
  const seen = new Set<string>();
  for (const { loan, dealState } of await d.undelivered()) {
    seen.add(loan.id);
    if (!dealState || FINANCEABLE_DEAL_STATES.includes(dealState)) continue;
    const at = { loanId: loan.id, dealId: loan.dealId };
    const tell = (why: string): boolean => {
      if (told.get(loan.id) === why) return false;
      told.set(loan.id, why);
      d.log(`loans pass: paid-out loan ${loan.id} not seen delivered: ${why}`, at);
      return true;
    };
    const reason = dealState === 'CANCELLED' ? 'the deal was cancelled' : 'the deal was funded without it';
    try {
      const standing = await howItStands(d, loan);
      if (standing === 'MINED') {
        if (await d.markIfDelivered(loan)) {
          told.delete(loan.id);
          d.log(`loans pass: paid-out loan ${loan.id}: its transfer is read delivered: written on the loan`, at);
        } else {
          tell('its transfer was mined and is not read paying the deal address: SettlX must look at it');
        }
        continue;
      }
      if (standing === 'PENDING') { tell('its transfer may still land'); continue; }
      if (standing !== 'FAILED') { tell(standing.left); continue; }
      const repaid = await d.repaid(loan.id);
      if (repaid.count > 0) {
        const amount = repaid.amount.toString();
        if (tell(`its transfer never landed and ${amount} was repaid on it: never cancelled, an operator returns it`)
          && !(await d.audited('LOAN_UNDELIVERED_WITH_REPAYMENTS', { loanId: loan.id, repaid: amount }))) {
          await d.audit('LOAN_UNDELIVERED_WITH_REPAYMENTS', { ...at, repaid: amount });
        }
        continue;
      }
      const note = `SettlX's transfer of this loan never reached the deal address and ${reason}: nothing was lent`;
      if (await d.closeUndelivered(loan.id, loan.disburseTx, note, d.now(), { ...at, tx: loan.disburseTx, reason })) {
        closed++;
        told.delete(loan.id);
      }
    } catch (e) {
      tell(`could not be resolved: ${String(e)}`);
    }
  }
  for (const id of [...told.keys()]) if (!seen.has(id)) told.delete(id);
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
  for (const l of cancelled) await auditOrSay(d, 'LOAN_CANCELLED', { loanId: l.id, dealId: l.dealId, reason: 'the deal moved on without it' });
  const failedClosed = await closeFailedDisbursements(d);
  let deposits = 0;
  for (const c of await d.unrecordedDeposits()) {
    // One that cannot be recorded is said and left for the next pass: it never holds up the others or the transfers.
    try { await d.recordDeposit(c, now); } catch (e) {
      d.log('loans pass: a deposit to the lender could not be recorded', { loanId: c.loanId, depositRef: c.depositRef, error: String(e) });
      continue;
    }
    deposits++;
  }
  const transferred = d.transfers ? await settleRepaymentTransfers(d.transfers) : 0;
  if (overdue || cancelled.length || failedClosed || deposits || transferred) {
    d.log('loans pass', { overdue, cancelled: cancelled.length, failedClosed, deposits, transferred });
  }
  return { overdue, cancelled: cancelled.length, failedClosed, deposits, transferred };
}
