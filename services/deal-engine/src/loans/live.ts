import { hotBalance, hotWallet, transferFromHotRecorded, transferStanding } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import type { DisburseDeps } from './disburse';
import { lenderPaidIn, lenderWallet } from './lender-wallet';
import { recordDepositRepayment } from './repay';
import {
  claimRepaymentTransfer, finishRepaymentTransfer, loanStore, markLoanDelivered, recordRepaymentTransfer, repaymentsToTransfer,
  requeueRepaymentTransfer, unrecordedLoanDeposits,
} from './store';
import type { LoansTickDeps } from './tick';
import type { RepayTransferDeps } from './transfers';

type Audit = Pick<DealRepository, 'recordAudit'>;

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
    record: (id, s) => loanStore.recordDisburseTx(id, s),
    markDelivered: (id, tx) => markLoanDelivered(id, tx),
    warn,
    lender: lw && {
      balance: () => hotBalance(lw),
      delivered: (tx, to) => lenderPaidIn(lw, tx, to),
      standing: (s) => transferStanding(lw, s),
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
 * wallet; without one, nothing can be read and it is left as it is.
 */
export function liveLoansTickDeps(repo: Audit, log: (m: string, d?: unknown) => void): LoansTickDeps {
  const lw = lenderWallet();
  return {
    markOverdue: (now) => loanStore.markOverdue(now),
    cancelStale: () => loanStore.cancelStale(),
    undelivered: () => loanStore.undelivered(),
    standing: lw && ((s) => transferStanding(lw, s)),
    closeUndelivered: (id, tx, note, now) => loanStore.closeUndelivered(id, tx, note, now),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
    unrecordedDeposits: () => unrecordedLoanDeposits(),
    recordDeposit: (c, now) => recordDepositRepayment(c, now),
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
