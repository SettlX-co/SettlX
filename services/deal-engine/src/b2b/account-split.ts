import { splitLinkedSale, type LinkedSaleDeps, type LinkedSaleOutcome } from './sale-split';
import { accountTraderWriter } from './writers';

export type { CollectedAt } from './sale-split';

/** What the account sweep (accounts/sweep.ts) hands a secure back-to-back sale: its hot wallet, chain and split. */
export interface AccountSplitDeps extends LinkedSaleDeps {
  /** Which transfer refs the ledger already holds as DEAL_RETURN: credited (or split) before. */
  dealReturnRefsAmong(refs: string[]): Promise<Set<string>>;
}

/**
 * A secure sale of a pair (spec §4), split by b2b/sale-split.ts: the trader's part of each collected transfer is
 * credited to their account as DEAL_RETURN under the transfer, as accounts/sweep.ts credits any seller, and a
 * transfer the ledger already holds as DEAL_RETURN is never split.
 */
export function splitLinkedSaleAccount(
  d: AccountSplitDeps, sale: { dealId: string; traderId: string; escrowDealId: string | null; state: string }, address: string,
): Promise<LinkedSaleOutcome> {
  return splitLinkedSale(d, sale, address, {
    recordedAmong: (refs) => d.dealReturnRefsAmong(refs),
    writers: async (t) => accountTraderWriter({ traderId: sale.traderId, saleDealId: sale.dealId, t, decimals: d.decimals }, d.sink),
  });
}
