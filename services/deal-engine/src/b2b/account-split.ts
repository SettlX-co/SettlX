import type { SaleChainView } from './released';
import { collectDecision, releasedInDb, type B2bSplitPort, type CollectedTransfer } from './split';
import { accountTraderWriter, supplierRedemptions, supplierWriter, type RedemptionOf, type TxSink } from './writers';

/** What the account sweep (accounts/sweep.ts) hands a secure back-to-back sale: its hot wallet, chain and split. */
export interface AccountSplitDeps {
  port: B2bSplitPort;
  decimals: number;
  hotWalletAddress: string;
  collectedFrom(address: string): Promise<CollectedTransfer[]>;
  canCollect(address: string): Promise<boolean>;
  collect(address: string, amount: bigint): Promise<unknown>;
  /** The address's balance now: what is left once the pass collected. */
  balance(address: string): Promise<bigint>;
  /**
   * The address's balance and what the escrow released to it, at one block (b2b/released.ts readSaleChainView).
   * Throws when either cannot be read or they do not add up.
   */
  chainView(address: string, escrowDealId: string): Promise<SaleChainView>;
  /** Which transfer refs the ledger already holds as DEAL_RETURN: credited (or split) before. */
  dealReturnRefsAmong(refs: string[]): Promise<Set<string>>;
  /** WALLET suppliers: their payout's redemption (rails/runtime.ts publicPayoutDeps.redemption). */
  redemption: RedemptionOf;
  /** The purchase of a COMPLETED sale completes if its supplier was paid for every milestone (repo.completePurchaseOfSale). */
  completePurchase(saleDealId: string): Promise<unknown>;
  log(msg: string, detail?: unknown): void;
  now?: () => number;
  /** The database by default; the tests' recorder (b2b/fake-port.ts). */
  sink?: TxSink;
}

const said = new Set<string>();
const once = (key: string, say: () => void) => { if (!said.has(key)) { said.add(key); say(); } };

/**
 * A secure sale of a pair (spec §4): the trader's deal address is collected only as far as collectDecision allows,
 * and each collected transfer is split, the supplier first, instead of being credited whole to the trader as
 * accounts/sweep.ts credits any other seller. Every transfer is read back from the chain, so a crash between
 * collecting and splitting is repaired by the next pass.
 *
 * The decision reads the chain first (the balance and what the escrow released to the seller, at one block), then
 * the database, and collects exactly what it decided: a release that lands after the chain read stays on the address
 * for the next pass, whose database read will have its DUE row. A chain read that fails or does not add up collects
 * nothing: the guard cannot run without it. Answers what it recorded, collected, and the balance left, or null for
 * the balance when it was not read (the sweep then keeps the address open).
 */
export async function splitLinkedSaleAccount(
  d: AccountSplitDeps, sale: { dealId: string; traderId: string; escrowDealId: string | null; state: string }, address: string,
): Promise<{ credited: number; collected: number; balance: bigint | null }> {
  const now = d.now ?? (() => Date.now());
  const record = async (): Promise<number> => {
    let n = 0;
    let ctx = await d.port.context(sale.dealId, d.decimals);
    if (!ctx) return 0;
    const transfers = (await d.collectedFrom(address)).filter((t) => t.amount > 0n);
    const credited = transfers.length ? await d.dealReturnRefsAmong(transfers.map((t) => t.ref)) : new Set<string>();
    for (const t of transfers) {
      if (credited.has(t.ref) || ctx.splitRefs.includes(t.ref)) continue;
      const redemptions = await supplierRedemptions(ctx, t, d.redemption);
      try {
        const out = await d.port.split(sale.dealId, t, {
          ...accountTraderWriter({ traderId: sale.traderId, saleDealId: sale.dealId, t, decimals: d.decimals }, d.sink),
          supplier: supplierWriter(ctx, t, { decimals: d.decimals, hotWallet: d.hotWalletAddress, nowMs: now(), redemptions, wireProblem: null }, d.sink),
        });
        if (out) n += out.paid.length + (out.trader > 0n ? 1 : 0);
      } catch (e) {
        once(`split:${t.ref}`, () => d.log('back-to-back: a split did not go through; retried next pass', { dealId: sale.dealId, ref: t.ref, error: String(e) }));
      }
      ctx = (await d.port.context(sale.dealId, d.decimals)) ?? ctx;
    }
    return n;
  };

  let credited = await record();
  let collected = 0;

  // The sale's release completes its purchase best effort (milestone-released.ts); nothing else retries it.
  if (sale.state === 'COMPLETED' && (await d.port.context(sale.dealId, d.decimals))?.due.length === 0) {
    await d.completePurchase(sale.dealId).then(
      () => said.delete(`complete:${sale.dealId}`),
      (e) => once(`complete:${sale.dealId}`, () => d.log('back-to-back: the purchase of a completed sale did not complete; retried next pass', { dealId: sale.dealId, error: String(e) })),
    );
  }

  // No escrow deal yet: nothing was released, so nothing is collected; the balance only lets a cancelled sale close.
  if (!sale.escrowDealId) return { credited, collected, balance: await d.balance(address) };
  let view: SaleChainView;
  try {
    view = await d.chainView(address, sale.escrowDealId);
    said.delete(`chain:${sale.dealId}`);
  } catch (e) {
    once(`chain:${sale.dealId}`, () => d.log("back-to-back: the sale's chain read failed or did not add up; nothing collected until it does", { dealId: sale.dealId, error: String(e) }));
    return { credited, collected, balance: null };
  }
  const ctx = await d.port.context(sale.dealId, d.decimals);
  if (!ctx && view.balance > 0n) {
    once(`context:${sale.dealId}`, () => d.log('back-to-back: the sale has no split context (link channel or supplier missing); nothing collected', { dealId: sale.dealId }));
  }
  if (!ctx || view.balance === 0n) return { credited, collected, balance: view.balance };
  const decision = collectDecision({
    balance: view.balance, held: ctx.held, due: ctx.due, releasedOnChain: view.releasedToSeller, releasedInDb: releasedInDb(ctx.sale),
  });
  if (decision.hold) {
    once(`${sale.dealId}:${decision.hold}:${view.balance}`, () => d.log(decision.hold === 'CHAIN_AHEAD'
      ? 'back-to-back: the escrow released more than the database recorded; nothing collected until it catches up'
      : "back-to-back: the deal address cannot cover the supplier's next amount; the rest waits there", { dealId: sale.dealId }));
  }
  let balance = view.balance;
  if (decision.collect > 0n) {
    if (!(await d.canCollect(address))) {
      once(`permit:${address}`, () => d.log('deal address holds money but its owner has not let the account collect it', { dealId: sale.dealId }));
    } else {
      await d.collect(address, decision.collect);
      collected++;
      credited += await record();
      balance = await d.balance(address);
    }
  }
  return { credited, collected, balance };
}
