import { hotBalance, transferFromHotRecorded, transferStanding } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import type { DisburseDeps } from './disburse';
import { lenderPaidIn, lenderWallet } from './lender-wallet';
import { loanStore } from './store';

type Audit = Pick<DealRepository, 'recordAudit'>;

/** Loan audit events are platform-level (dealId null): the loan outlives the deal's erasure. */
export const loanAudit = (repo: Audit) => async (type: string, payload: Record<string, unknown>) => {
  await repo.recordAudit(null, 'system', type, payload);
};

export function liveDisburseDeps(repo: Audit): DisburseDeps {
  const lw = lenderWallet();
  return {
    loan: (dealId) => loanStore.ofDeal(dealId),
    isPurchase: (dealId) => loanStore.isPurchaseDeal(dealId),
    claim: (id, now) => loanStore.claimDisbursement(id, now),
    unclaim: (id) => loanStore.unclaimDisbursement(id),
    record: (id, s) => loanStore.recordDisburseTx(id, s),
    lender: lw && {
      balance: () => hotBalance(lw),
      delivered: (tx, to) => lenderPaidIn(lw, tx, to),
      standing: (s) => transferStanding(lw, s),
      held: async (tx) => (await lw.provider.getTransaction(tx)) !== null,
      pendingNonce: () => lw.provider.getTransactionCount(lw.address, 'pending'),
      send: (to, amount, record, nonce) => transferFromHotRecorded(lw, to, amount, record, { nonce }),
    },
    audit: loanAudit(repo),
    now: () => new Date(),
    pause: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
}
