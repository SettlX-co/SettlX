import { hotBalance, hotWallet, transferFromHotRecorded, transferStanding } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import { keyAddress } from '../securex/seats';
import { LOAN_NOT_NEEDED, type DisburseDeps } from './disburse';
import type { DealLoan } from './types';
import { lenderPaidIn, lenderStanding, lenderWallet } from './lender-wallet';
import { loanDeliveredTo, recordDepositRepayment } from './repay';
import {
  claimRepaymentTransfer, finishRepaymentTransfer, loanStore, markLoanDelivered, recordRepaymentTransfer, repaymentsToTransfer,
  requeueRepaymentTransfer, unrecordedLoanDeposits,
} from './store';
import type { LoansTickDeps } from './tick';
import type { RepayTransferDeps } from './transfers';

type Audit = Pick<DealRepository, 'recordAudit'>;

/** An accepted loan's terms, for a compare-and-set that applies only while they are the ones read. */
const termsOf = (l: DealLoan) => ({ principal: l.principal ?? 0n, aprBps: l.aprBps ?? 0, termDays: l.termDays });

/** Loan audit events are platform-level (dealId null): the loan outlives the deal's erasure. */
export const loanAudit = (repo: Audit) => async (type: string, payload: Record<string, unknown>) => {
  await repo.recordAudit(null, 'system', type, payload);
};

export function liveDisburseDeps(
  repo: Pick<DealRepository, 'recordAudit' | 'platformAuditHas'>,
  warn: (msg: string, detail?: unknown) => void = (m, x) => console.warn(m, x),
): DisburseDeps {
  const lw = lenderWallet();
  return {
    loan: (dealId) => loanStore.ofDeal(dealId),
    isPurchase: (dealId) => loanStore.isPurchaseDeal(dealId),
    claim: (id, now) => loanStore.claimDisbursement(id, now),
    unclaim: (id) => loanStore.unclaimDisbursement(id),
    cancelUnneeded: async (l, now) => !!(await loanStore.transition(
      l.id, ['ACCEPTED'], { status: 'CANCELLED', closedAt: now, note: LOAN_NOT_NEEDED }, termsOf(l),
    )),
    reducePrincipal: async (l, to) => !!(await loanStore.transition(l.id, ['ACCEPTED'], { principal: to }, termsOf(l))),
    record: (id, s, previous, now) => loanStore.recordDisburseTx(id, s, previous, now),
    markDelivered: (id, tx) => markLoanDelivered(id, tx),
    warn,
    lender: lw && {
      balance: () => hotBalance(lw),
      delivered: (tx, to) => lenderPaidIn(lw, tx, to),
      standing: (s) => lenderStanding(lw, s),
      held: async (tx) => (await lw.provider.getTransaction(tx)) !== null,
      pendingNonce: () => lw.provider.getTransactionCount(lw.address, 'pending'),
      send: (to, amount, record, nonce) => transferFromHotRecorded(lw, to, amount, record, { nonce }),
    },
    audit: loanAudit(repo),
    disbursedAudited: (loanId) => repo.platformAuditHas('LOAN_DISBURSED', { loanId }),
    now: () => new Date(),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}

/**
 * The loans pass (loans/tick.ts), from railsTick. A loan paid out whose transfer never landed is read on the lender
 * wallet; without one, nothing can be read and it is left as it is. Its audits that go with a change are written in
 * that change's transaction (recordAuditWithin).
 */
export function liveLoansTickDeps(
  repo: Pick<DealRepository, 'recordAudit' | 'recordAuditWithin' | 'platformAuditHas' | 'dealSigningKey'>,
  log: (m: string, d?: unknown) => void,
): LoansTickDeps {
  const lw = lenderWallet();
  return {
    markOverdue: (now) => loanStore.markOverdue(now),
    cancelStale: () => loanStore.cancelStale(),
    undelivered: () => loanStore.undelivered(),
    standing: lw && ((s) => lenderStanding(lw, s)),
    // The buyer's deal address, read from their deal key: gone once the deal is erased, and then nothing is marked.
    markIfDelivered: async (loan) => {
      const address = keyAddress((await repo.dealSigningKey(loan.borrowerId, loan.dealId))?.publicKeyJwk as any);
      return address ? loanDeliveredTo(address)(loan) : false;
    },
    repaid: (loanId) => loanStore.repaid(loanId),
    audited: (type, match) => repo.platformAuditHas(type, match),
    closeUndelivered: (id, tx, note, now, audit) => loanStore.closeUndelivered(
      id, tx, note, now, (q) => repo.recordAuditWithin(q, null, 'system', 'LOAN_DISBURSE_FAILED_CLOSED', audit),
    ),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
    unrecordedDeposits: () => unrecordedLoanDeposits(),
    recordDeposit: (c, now) => recordDepositRepayment(c, (q, type, payload) => repo.recordAuditWithin(q, null, 'system', type, payload), now),
    transfers: liveTransferDeps(log),
    audit: loanAudit(repo),
    now: () => new Date(),
    log,
  };
}

/**
 * The hot wallet's transfers of repayments to the lender wallet (loans/transfers.ts); null on a deployment without
 * either wallet: the repayments then stay queued, in the hot wallet, counted in flight.
 */
export function liveTransferDeps(log: (m: string, d?: unknown) => void): RepayTransferDeps | null {
  const hw = hotWallet();
  const lw = lenderWallet();
  if (!hw || !lw) return null;
  return {
    pending: () => repaymentsToTransfer(),
    claim: (id) => claimRepaymentTransfer(id),
    record: (id, claim, s) => recordRepaymentTransfer(id, claim, s),
    done: (id, claim) => finishRepaymentTransfer(id, claim),
    requeue: (id, claim) => requeueRepaymentTransfer(id, claim),
    standing: (s) => transferStanding(hw, s),
    send: (amount, record) => transferFromHotRecorded(hw, lw.address, amount, record),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
    now: () => Date.now(),
    log,
  };
}
