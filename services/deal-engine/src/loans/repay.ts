import { randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import { db } from '../db/client';
import { creditWithin, debitWithin, hasEntry, type Entry, type LedgerTx } from '../accounts/ledger';
import { displayToBase } from '../securex/actions';
import { allocateRepayment, autoRepayment, loanPosition, type LoanPosition } from './interest';
import { lenderPaidIn, lenderWallet } from './lender-wallet';
import { LoanRefused } from './refusals';
import {
  closeLoanIn, insertRepayment, loanForUpdate, loanStore, markLoanDelivered, repaymentByRef, repaymentsIn, repaymentWithDealByRef,
} from './store';
import { LOAN_STATUSES, OUTSTANDING, isStatus, type DealLoan, type LoanRepayment } from './types';

/**
 * Repaying a deal loan (spec §2.6). Each runs in one database transaction with
 * the loan's row locked, so two repayments of one loan are taken one after the
 * other against what is owed at that moment. The money reaches the lender
 * wallet afterwards (loans/transfers.ts), except a deposit, minted to it.
 *
 * Each is computed at one moment and stored at that same moment
 * (loan_repayments.created_at): the next computation replays the loan from
 * the stored rows (interest.ts loanPosition), so a repayment that closes the
 * loan leaves nothing owed after REPAID. Never before the latest repayment
 * (repaymentMoment), so a clock behind another process's never skips one.
 *
 * Money returning from the financed deal repays the loan only once the loan's
 * own transfer is seen on the buyer's deal address (loanDeliveredTo): a buyer
 * never repays a principal that did not reach them. That chain read is made
 * before the transaction, never inside it, and the transaction stops when the
 * loan changed in between. Once seen, it is written on the loan (delivered_at)
 * and never read from the chain again.
 *
 * An automatic repayment writes its LOAN_REPAID audit (platform-level: the
 * loan outlives the deal's erasure) in its own transaction: committed with it,
 * or not at all.
 */

/** The moment a repayment is taken at: now, or the latest repayment's own moment when the clock reads earlier. */
export function repaymentMoment(now: Date, earlier: ReadonlyArray<Pick<LoanRepayment, 'createdAt'>>): Date {
  let at = now.getTime();
  for (const r of earlier) at = Math.max(at, r.createdAt.getTime());
  return new Date(at);
}

/** Where the locked loan stands, at the moment the repayment is taken and stored. */
async function positionIn(tx: LedgerTx, loan: DealLoan, now: Date): Promise<{ pos: LoanPosition; at: Date }> {
  const repayments = await repaymentsIn(tx, loan.id);
  const at = repaymentMoment(now, repayments);
  return { pos: loanPosition(loan, repayments, at), at };
}

/** Whether the loan's principal reached the borrower's deal address: its own written-down transfer, read from its receipt. */
export type LoanDelivered = (loan: DealLoan) => Promise<boolean>;

/** Writes the LOAN_REPAID audit in the repayment's transaction (DealRepository.recordAuditWithin, dealId null). */
export type RepaymentAudit = (tx: LedgerTx, payload: Record<string, unknown>) => Promise<void>;

/** Writes a deposit's audit, LOAN_REPAID or LOAN_DEPOSIT_EXCESS, in its transaction (DealRepository.recordAuditWithin, dealId null). */
export type DepositAudit = (tx: LedgerTx, type: 'LOAN_REPAID' | 'LOAN_DEPOSIT_EXCESS', payload: Record<string, unknown>) => Promise<void>;

/** What an automatic repayment needs from its caller. */
export interface ReturnHooks {
  delivered: LoanDelivered;
  audit: RepaymentAudit;
}

/**
 * The live check against `address`, the buyer's deal address: true at once
 * for a loan already seen delivered (delivered_at, also written by the
 * disbursement), with or without a lender wallet; otherwise its own transfer's
 * receipt is read (loans/lender-wallet.ts lenderPaidIn), and written on the
 * loan when it paid. False when the loan has no transfer written down, or this
 * deployment has no lender wallet to read it with (the money waits). Throws
 * when the node cannot be read.
 */
export function loanDeliveredTo(address: string): LoanDelivered {
  return async (loan) => {
    if (loan.deliveredAt) return true;
    const lw = lenderWallet();
    if (!lw || !loan.disburseTx || !loan.principal) return false;
    if ((await lenderPaidIn(lw, loan.disburseTx, address)) < loan.principal) return false;
    await markLoanDelivered(loan.id, loan.disburseTx);
    return true;
  };
}

/** A return from the financed deal waits: the loan's own transfer is not seen on the deal address (yet). */
export class LoanReturnWaitingError extends Error {
  constructor(readonly loanId: string) {
    super("the deal's loan is not seen on the buyer's deal address yet: what comes back waits");
    this.name = 'LoanReturnWaitingError';
  }
}

/** A collection already repaid to another deal's loan: one deal address shared by two deals. Never paid twice. */
export class LoanReturnConflictError extends Error {
  constructor(readonly ref: string, readonly otherDealId: string) {
    super(`the collection ${ref} already repaid the loan of another deal (${otherDealId}): not repaid again`);
    this.name = 'LoanReturnConflictError';
  }
}

/** The outstanding loan of the deal that `userId` borrowed, as read before the transaction; null when none. */
async function owedBy(dealId: string | null | undefined, userId: string | null): Promise<DealLoan | null> {
  if (!dealId) return null;
  const loan = await loanStore.ofDeal(dealId);
  return loan && isStatus(loan.status, OUTSTANDING) && (userId === null || loan.borrowerId === userId) ? loan : null;
}

/** The locked loan is the one checked before the transaction: else stop, to be tried again (the transaction rolls back). */
function unchanged(locked: DealLoan, checked: DealLoan | null): void {
  if (!checked || checked.id !== locked.id || checked.disburseTx !== locked.disburseTx) {
    throw new Error('the loan changed while its repayment was being taken: tried again next pass');
  }
}

/** The secure buyer repays from their account: LOAN_REPAY (ref = the repayment's id), then the transfer is queued. */
export async function repayFromAccount(i: { loanId: string; userId: string; amount: bigint; decimals: number; now?: Date }): Promise<LoanRepayment> {
  const now = i.now ?? new Date();
  return db.transaction(async (tx) => {
    const loan = await loanForUpdate(tx, { id: i.loanId }, OUTSTANDING);
    if (!loan || loan.borrowerId !== i.userId) throw new LoanRefused(409, { error: 'this loan has nothing to repay' });
    const { pos, at } = await positionIn(tx, loan, now);
    const parts = allocateRepayment(pos, i.amount);
    const id = randomUUID();
    await debitWithin(tx, { userId: i.userId, kind: 'LOAN_REPAY', amount: ethers.formatUnits(i.amount, i.decimals), ref: id, dealId: loan.dealId });
    const row = await insertRepayment(tx, {
      id, loanId: loan.id, amount: i.amount, interestPart: parts.interestPart, principalPart: parts.principalPart, excess: 0n,
      source: 'ACCOUNT', ref: `account:${id}`, transfer: 'QUEUED', tx: null, at,
    });
    if (parts.closes) await closeLoanIn(tx, loan.id, at);
    return row;
  });
}

export interface ReturnCredit {
  /** The DEAL_RETURN credit was written now (false: already recorded, or waiting). */
  credited: boolean;
  /** Not credited: the deal's loan is not seen on the deal address yet; asked again next pass. */
  waiting?: true;
  /** What of it went to the loan. */
  repaid?: { loanId: string; amount: bigint; closes: boolean };
}

/**
 * A DEAL_RETURN credit to a secure party (accounts/sweep.ts), with the loan
 * repaid first when it is the borrower's money coming back from the financed
 * deal: the credit, LOAN_REPAY for the smaller of it and what is owed (ref
 * loan:<collect ref>), the repayment row and its audit, in one transaction. The sweep
 * hands only the deal's buyer here, never a seller nor a back-to-back sale's
 * trader or supplier split. A credit already recorded does nothing else; one
 * whose loan is not seen on the deal address (`hooks.delivered`) is not
 * credited yet (`waiting`).
 */
export async function creditReturnRepayingLoan(e: Entry, decimals: number, hooks: ReturnHooks, now = new Date()): Promise<ReturnCredit> {
  if (await hasEntry(e.kind, e.ref)) return { credited: false };
  const checked = await owedBy(e.dealId, e.userId);
  if (checked && !(await hooks.delivered(checked))) return { credited: false, waiting: true };
  return db.transaction(async (tx): Promise<ReturnCredit> => {
    if (!(await creditWithin(tx, e))) return { credited: false };
    if (!e.dealId) return { credited: true };
    const loan = await loanForUpdate(tx, { dealId: e.dealId }, OUTSTANDING);
    if (!loan || loan.borrowerId !== e.userId) return { credited: true };
    unchanged(loan, checked);
    const credited = displayToBase(e.amount, decimals);
    const { pos, at } = await positionIn(tx, loan, now);
    const plan = autoRepayment(pos, credited);
    if (!plan) return { credited: true };
    const ref = `loan:${e.ref}`;
    await debitWithin(tx, {
      userId: e.userId, kind: 'LOAN_REPAY', amount: ethers.formatUnits(plan.amount, decimals), ref, dealId: e.dealId, tx: e.tx ?? null,
    });
    await insertRepayment(tx, {
      loanId: loan.id, amount: plan.amount, interestPart: plan.interestPart, principalPart: plan.principalPart,
      excess: credited - plan.amount, source: 'DEAL_RETURN', ref, transfer: 'QUEUED', tx: e.tx ?? null, at,
    });
    if (plan.closes) await closeLoanIn(tx, loan.id, at);
    await hooks.audit(tx, { loanId: loan.id, dealId: e.dealId, source: 'DEAL_RETURN', amount: plan.amount.toString(), ref });
    return { credited: true, repaid: { loanId: loan.id, amount: plan.amount, closes: plan.closes } };
  });
}

/**
 * A public buyer's money collected from their deal address (rails/public-payouts.ts):
 * what is owed goes to the lender, once per collection (ref loan:<collect ref>);
 * the caller refunds the rest. A collection already recorded answers what it took then.
 * Throws LoanReturnWaitingError while the loan is not seen on the deal address (`hooks.delivered`):
 * the caller leaves the collection unrecorded and asks again next pass. A collection that repaid
 * another deal's loan (a shared deal address) throws LoanReturnConflictError: it is never repaid twice.
 */
export async function repayFromPublicReturn(
  dealId: string, collectRef: string, collected: bigint, hooks: ReturnHooks, now = new Date(),
): Promise<{ amount: bigint; loanId: string | null; fresh: boolean }> {
  const ref = `loan:${collectRef}`;
  // What this collection repaid before, of this deal's loan only: another deal's is a shared address, refused.
  const recorded = async (q: typeof db | LedgerTx) => {
    const r = await repaymentWithDealByRef(q, ref);
    if (r && r.dealId !== dealId) throw new LoanReturnConflictError(collectRef, r.dealId);
    return r?.repayment ?? null;
  };
  const before = await recorded(db);
  if (before) return { amount: before.amount, loanId: before.loanId, fresh: false };
  const checked = await owedBy(dealId, null);
  if (checked && !(await hooks.delivered(checked))) throw new LoanReturnWaitingError(checked.id);
  return db.transaction(async (tx) => {
    const done = await recorded(tx);
    if (done) return { amount: done.amount, loanId: done.loanId, fresh: false };
    const loan = await loanForUpdate(tx, { dealId }, OUTSTANDING);
    if (!loan) return { amount: 0n, loanId: null, fresh: false };
    unchanged(loan, checked);
    const { pos, at } = await positionIn(tx, loan, now);
    const plan = autoRepayment(pos, collected);
    if (!plan) return { amount: 0n, loanId: loan.id, fresh: false };
    await insertRepayment(tx, {
      loanId: loan.id, amount: plan.amount, interestPart: plan.interestPart, principalPart: plan.principalPart,
      excess: collected - plan.amount, source: 'PUBLIC_RETURN', ref, transfer: 'QUEUED', tx: null, at,
    });
    if (plan.closes) await closeLoanIn(tx, loan.id, at);
    await hooks.audit(tx, { loanId: loan.id, dealId, source: 'PUBLIC_RETURN', amount: plan.amount.toString(), ref });
    return { amount: plan.amount, loanId: loan.id, fresh: true };
  });
}

/**
 * A deposit minted to the lender wallet for a loan: recorded once (ref
 * deposit:<deposit ref>), capped at what is owed when it lands; the rest is
 * its excess, for an operator to return. Nothing to transfer: it is there.
 * Its LOAN_REPAID, and its LOAN_DEPOSIT_EXCESS when it brought more, are
 * written in its own transaction: committed with it, or not at all.
 */
export async function recordDepositRepayment(
  c: { loanId: string; depositRef: string; net: bigint; mintTx: string | null }, audit: DepositAudit, now = new Date(),
): Promise<{ amount: bigint; excess: bigint }> {
  return db.transaction(async (tx) => {
    const ref = `deposit:${c.depositRef}`;
    const loan = await loanForUpdate(tx, { id: c.loanId }, LOAN_STATUSES);
    if (!loan) throw new Error(`deposit ${c.depositRef} repays loan ${c.loanId}, which does not exist`);
    const done = await repaymentByRef(tx, ref);
    if (done) return { amount: done.amount, excess: done.excess };
    const owing = isStatus(loan.status, OUTSTANDING) ? await positionIn(tx, loan, now) : null;
    const plan = owing ? autoRepayment(owing.pos, c.net) : null;
    const at = owing?.at ?? now;
    const amount = plan?.amount ?? 0n;
    await insertRepayment(tx, {
      loanId: loan.id, amount, interestPart: plan?.interestPart ?? 0n, principalPart: plan?.principalPart ?? 0n,
      excess: c.net - amount, source: 'DEPOSIT', ref, transfer: 'NONE', tx: c.mintTx, at,
    });
    if (plan?.closes) await closeLoanIn(tx, loan.id, at);
    const excess = c.net - amount;
    if (amount > 0n) await audit(tx, 'LOAN_REPAID', { loanId: loan.id, dealId: loan.dealId, source: 'DEPOSIT', amount: amount.toString(), ref });
    if (excess > 0n) await audit(tx, 'LOAN_DEPOSIT_EXCESS', { loanId: loan.id, dealId: loan.dealId, depositRef: c.depositRef, excess: excess.toString() });
    return { amount, excess };
  });
}
