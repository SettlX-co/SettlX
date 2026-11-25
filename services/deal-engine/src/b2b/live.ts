import { hotWalletSendPending, type HotWallet } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import { liveSaleChain, readSaleChainView, releasedToSellerCursor } from './released';
import type { SaleSplitChain, SaleSplitRepo } from './sale-split';

/**
 * What each back-to-back sale's escrow released to its seller, kept between passes (b2b/released.ts): one cursor
 * per process for every pass, keyed by escrow, token, deal and seller.
 */
const releasedToSeller = releasedToSellerCursor();

/** A sale's split as the live passes wire it: the chain reads in the deal's `token`, through the hot wallet's node. */
export function liveSaleSplitChain(hw: HotWallet, escrow: string, token: string): SaleSplitChain {
  return {
    chainView: (seller, dealId) => readSaleChainView(liveSaleChain(hw.provider), { escrow, token, dealId, seller }, releasedToSeller),
    releasedToSellerAt: (seller, dealId, block) => releasedToSeller(hw.provider, { escrow, token, dealId, seller }, block),
    hotWalletSendPending: () => hotWalletSendPending(hw),
  };
}

/** The repository side of a sale's split, the same in every pass. */
export function liveSaleSplitRepo(repo: DealRepository): SaleSplitRepo {
  return {
    port: { context: (id, dec) => repo.b2bSplitContext(id, dec), split: (id, t, w) => repo.splitCollection(id, t, w) },
    // On the platform log (dealId null): the end buyer reads the sale's own chain.
    divertAlarm: (saleDealId, missing) => repo.recordAudit(null, 'system', 'B2B_TRANCHE_DIVERTED', { saleDealId, missing: missing.toString() }),
    // Base units of the deal token, as the divert alarm's. The pass's count is in memory, so after a restart it raises
    // the alarm again: one already logged for the same sale and amounts is not written twice.
    releaseUnrecordedAlarm: async (saleDealId, chainReleased, dbReleased) => {
      const payload = { saleDealId, chainReleased: chainReleased.toString(), dbReleased: dbReleased.toString() };
      if (await repo.platformAuditHas('B2B_RELEASE_UNRECORDED', payload)) return;
      await repo.recordAudit(null, 'system', 'B2B_RELEASE_UNRECORDED', payload);
    },
    completePurchase: (id) => repo.completePurchaseOfSale(id),
  };
}
