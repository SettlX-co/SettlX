import type { SaleChainView } from './released';
import { collectDecision, releasedInDb, type B2bSplitPort, type CollectedTransfer, type SplitContext } from './split';
import { accountTraderWriter, supplierRedemptions, supplierWriter, type RedemptionOf, type TxSink } from './writers';

/** A transfer from the deal address into the hot wallet, with the block it was mined in. */
export type CollectedAt = CollectedTransfer & { block: number };

/** What the account sweep (accounts/sweep.ts) hands a secure back-to-back sale: its hot wallet, chain and split. */
export interface AccountSplitDeps {
  port: B2bSplitPort;
  decimals: number;
  hotWalletAddress: string;
  collectedFrom(address: string): Promise<CollectedAt[]>;
  canCollect(address: string): Promise<boolean>;
  collect(address: string, amount: bigint): Promise<unknown>;
  /** The address's balance now: what is left once the pass collected. */
  balance(address: string): Promise<bigint>;
  /**
   * The address's balance and what the escrow released to it, at one block (b2b/released.ts readSaleChainView).
   * Throws when either cannot be read or they do not add up.
   */
  chainView(address: string, escrowDealId: string): Promise<SaleChainView>;
  /** What the escrow had released to the address by `block` (b2b/released.ts): a collected transfer's own guard. */
  releasedToSellerAt(address: string, escrowDealId: string, block: number): Promise<bigint>;
  /** A hot-wallet send not mined yet (its pending nonce above the latest): a collect that may still land. */
  hotWalletSendPending(): Promise<boolean>;
  /** Released money left the address other than into the hot wallet: the platform audit event (B2B_TRANCHE_DIVERTED). */
  divertAlarm(saleDealId: string, missing: bigint): Promise<unknown>;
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

/** What each condition last said, by key: said again only once it cleared, or when what it says changed. */
const said = new Map<string, string>();
const sayOnce = (key: string, value: string, say: () => void) => { if (said.get(key) !== value) { said.set(key, value); say(); } };
const clear = (key: string) => { said.delete(key); };
/** The shortfall each sale's divert alarm was last written for. */
const diverted = new Map<string, bigint>();

/**
 * A secure sale of a pair (spec §4): the trader's deal address is collected only as far as collectDecision allows,
 * and each collected transfer is split, the supplier first, instead of being credited whole to the trader as
 * accounts/sweep.ts credits any other seller. Every transfer is read back from the chain, so a crash between
 * collecting and splitting is repaired by the next pass.
 *
 * The pass reads the chain first (the balance and what the escrow released to the seller, at one block), then the
 * database, and collects exactly what it decided. A chain read that fails or does not add up collects and splits
 * nothing: the guard cannot run without it.
 *
 * Each collected transfer has its own guard, at its own block: it is split only once the database has recorded
 * everything the escrow had released to the seller by then, else it waits (never credited another way). A collect
 * the pass decided earlier can land later than its decision -- sent again after a receipt timeout, it may take a
 * tranche released meanwhile -- and the transfer's block says what it can hold. No new collect starts while a
 * hot-wallet send is not mined, nor on a view older than a transfer already seen.
 *
 * The trader holds the deal address's key and could move released money elsewhere before the pass collects it: when
 * the balance and everything collected fall short of what was released, an alarm is raised for the operators.
 *
 * Answers what it recorded, collected, and the balance left, or null for the balance when it was not read (the
 * sweep then keeps the address open).
 */
export async function splitLinkedSaleAccount(
  d: AccountSplitDeps, sale: { dealId: string; traderId: string; escrowDealId: string | null; state: string }, address: string,
): Promise<{ credited: number; collected: number; balance: bigint | null }> {
  const now = d.now ?? (() => Date.now());
  const id = sale.dealId;

  // The sale's release completes its purchase best effort (milestone-released.ts); nothing else retries it.
  const completeIfPaid = async (ctx: SplitContext | null) => {
    if (sale.state !== 'COMPLETED' || !ctx || ctx.due.length) return;
    await d.completePurchase(id).then(
      () => clear(`complete:${id}`),
      (e) => sayOnce(`complete:${id}`, '', () => d.log('back-to-back: the purchase of a completed sale did not complete; retried next pass', { dealId: id, error: String(e) })),
    );
  };

  // No escrow deal yet: nothing was released, so nothing is collected; the balance only lets a cancelled sale close.
  if (!sale.escrowDealId) return { credited: 0, collected: 0, balance: await d.balance(address) };
  const escrowDealId = sale.escrowDealId;
  let view: SaleChainView;
  try {
    view = await d.chainView(address, escrowDealId);
    clear(`chain:${id}`);
  } catch (e) {
    sayOnce(`chain:${id}`, '', () => d.log("back-to-back: the sale's chain read failed or did not add up; nothing collected until it does", { dealId: id, error: String(e) }));
    if (sale.state === 'COMPLETED') await completeIfPaid(await d.port.context(id, d.decimals));
    return { credited: 0, collected: 0, balance: null };
  }

  const all = (await d.collectedFrom(address)).filter((t) => t.amount > 0n);
  const collectedByView = all.filter((t) => t.block <= view.block).reduce((s, t) => s + t.amount, 0n);
  const missing = view.releasedToSeller - view.balance - collectedByView;
  if (missing > 0n) {
    if (diverted.get(id) !== missing) {
      d.log('ALARM: released money left a back-to-back sale address other than into the hot wallet', { dealId: id, missing: missing.toString() });
      try {
        await d.divertAlarm(id, missing);
        diverted.set(id, missing);
      } catch (e) {
        d.log('back-to-back: the divert alarm was not recorded; tried again next pass', { dealId: id, error: String(e) });
      }
    }
  } else {
    diverted.delete(id);
  }

  let ctx = await d.port.context(id, d.decimals);
  if (!ctx) {
    sayOnce(`context:${id}`, '', () => d.log('back-to-back: the sale has no split context (link, its channel or supplier missing); nothing collected or split', { dealId: id }));
    return { credited: 0, collected: 0, balance: view.balance };
  }
  clear(`context:${id}`);
  await completeIfPaid(ctx);

  const done = new Set(ctx.splitRefs);
  /** Splits the collected transfers not split yet whose own guard holds; answers how many records it wrote. */
  const record = async (c: SplitContext, transfers: CollectedAt[]) => {
    let n = 0;
    let splits = 0;
    const open = transfers.filter((t) => !done.has(t.ref));
    if (!open.length) return { n, splits };
    const credited = await d.dealReturnRefsAmong(open.map((t) => t.ref));
    const inDb = releasedInDb(c.sale);
    for (const t of open) {
      if (credited.has(t.ref)) { done.add(t.ref); continue; }
      // Released to the seller only grows: the view vouches for every block up to its own.
      let ahead = !(t.block <= view.block && view.releasedToSeller <= inDb);
      if (ahead) {
        try {
          ahead = (await d.releasedToSellerAt(address, escrowDealId, t.block)) > inDb;
        } catch {
          ahead = true;
        }
      }
      if (ahead) {
        sayOnce(`pending:${t.ref}`, '', () => d.log('back-to-back: a collected transfer waits: the escrow had released more by its block than the database recorded', { dealId: id, ref: t.ref }));
        continue;
      }
      clear(`pending:${t.ref}`);
      const redemptions = await supplierRedemptions(c, t, d.redemption);
      try {
        const out = await d.port.split(id, t, {
          ...accountTraderWriter({ traderId: sale.traderId, saleDealId: id, t, decimals: d.decimals }, d.sink),
          supplier: supplierWriter(c, t, { decimals: d.decimals, hotWallet: d.hotWalletAddress, nowMs: now(), redemptions, wireProblem: null }, d.sink),
        });
        done.add(t.ref);
        clear(`split:${t.ref}`);
        if (out) { n += out.paid.length + (out.trader > 0n ? 1 : 0); splits++; }
      } catch (e) {
        sayOnce(`split:${t.ref}`, '', () => d.log('back-to-back: a split did not go through; retried next pass', { dealId: id, ref: t.ref, error: String(e) }));
      }
    }
    return { n, splits };
  };

  const before = await record(ctx, all);
  let credited = before.n;
  let collected = 0;
  // A split moved DUE rows or held money: the decision reads them again.
  if (before.splits) ctx = (await d.port.context(id, d.decimals)) ?? ctx;
  if (view.balance === 0n) return { credited, collected, balance: 0n };

  const decision = collectDecision({
    balance: view.balance, held: ctx.held, due: ctx.due, releasedOnChain: view.releasedToSeller, releasedInDb: releasedInDb(ctx.sale),
  });
  if (decision.hold) {
    sayOnce(`hold:${id}`, decision.hold, () => d.log(decision.hold === 'CHAIN_AHEAD'
      ? 'back-to-back: the escrow released more than the database recorded; nothing collected until it catches up'
      : "back-to-back: the deal address cannot cover the supplier's next amount; the rest waits there", { dealId: id }));
  } else {
    clear(`hold:${id}`);
  }
  let balance = view.balance;
  if (decision.collect === 0n) return { credited, collected, balance };
  // The view is older than a transfer already seen: the balance it read may be gone. Next pass reads again.
  if (all.some((t) => t.block > view.block)) return { credited, collected, balance };
  if (await d.hotWalletSendPending()) {
    sayOnce(`inflight:${id}`, '', () => d.log('back-to-back: a hot-wallet send is not mined yet; not collecting again until it is', { dealId: id }));
    return { credited, collected, balance };
  }
  clear(`inflight:${id}`);
  if (!(await d.canCollect(address))) {
    sayOnce(`permit:${address}`, '', () => d.log('deal address holds money but its owner has not let the account collect it', { dealId: id }));
    return { credited, collected, balance };
  }
  clear(`permit:${address}`);
  await d.collect(address, decision.collect);
  collected++;
  credited += (await record(ctx, (await d.collectedFrom(address)).filter((t) => t.amount > 0n))).n;
  balance = await d.balance(address);
  return { credited, collected, balance };
}
