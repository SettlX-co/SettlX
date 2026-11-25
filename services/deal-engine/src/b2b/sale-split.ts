import type { AccountProblem } from '../fiat/payouts';
import type { SaleChainView } from './released';
import {
  allocate, collectDecision, releasedInDb, type B2bSplitPort, type CollectedTransfer, type SplitContext, type SplitOutcome,
  type SplitWriters,
} from './split';
import { splitSupplierRedemptions, splitSupplierWriter, type RedemptionOf, type TxSink } from './writers';

/** A transfer from the deal address into the hot wallet, with the block it was mined in. */
export type CollectedAt = CollectedTransfer & { block: number };

/** The chain reads a sale's split decides on, in the deal's token (b2b/released.ts). */
export interface SaleSplitChain {
  /**
   * The address's balance and what the escrow released to it, at one block (b2b/released.ts readSaleChainView).
   * Throws when either cannot be read or they do not add up.
   */
  chainView(address: string, escrowDealId: string): Promise<SaleChainView>;
  /** What the escrow had released to the address by `block` (b2b/released.ts): a collected transfer's own guard. */
  releasedToSellerAt(address: string, escrowDealId: string, block: number): Promise<bigint>;
  /** A hot-wallet send not mined yet (its pending nonce above the latest): a collect that may still land. */
  hotWalletSendPending(): Promise<boolean>;
}

/** What every collection pass wires the same way for a back-to-back sale: the split and its bookkeeping. */
export interface SaleSplitRepo {
  port: B2bSplitPort;
  /** Released money left the address other than into the hot wallet: the platform audit event (B2B_TRANCHE_DIVERTED). */
  divertAlarm(saleDealId: string, missing: bigint): Promise<unknown>;
  /**
   * The escrow has released more to the seller than the database recorded for `RELEASE_UNRECORDED_PASSES` passes: the
   * platform audit event (B2B_RELEASE_UNRECORDED), for an operator to record the release (b2b/routes.ts record-release).
   */
  releaseUnrecordedAlarm(saleDealId: string, chainReleased: bigint, dbReleased: bigint): Promise<unknown>;
  /** The purchase of a COMPLETED sale completes if its supplier was paid for every milestone (repo.completePurchaseOfSale). */
  completePurchase(saleDealId: string): Promise<unknown>;
  /** The database by default; the tests' recorder (b2b/fake-port.fixture.ts). */
  sink?: TxSink;
}

/** A pass's hot wallet, chain and database, for one back-to-back sale. */
export interface LinkedSaleDeps extends SaleSplitChain, SaleSplitRepo {
  decimals: number;
  hotWalletAddress: string;
  collectedFrom(address: string): Promise<CollectedAt[]>;
  canCollect(address: string): Promise<boolean>;
  collect(address: string, amount: bigint): Promise<unknown>;
  /** The address's balance now: what is left once the pass collected. */
  balance(address: string): Promise<bigint>;
  /** WALLET suppliers: their payout's redemption (rails/runtime.ts publicPayoutDeps.redemption). */
  redemption: RedemptionOf;
  log(msg: string, detail?: unknown): void;
  now?: () => number;
}

/**
 * The trader's side of a split: what the sale's mode pays a seller (b2b/writers.ts), and what the pass checks before
 * collecting for it.
 */
export interface TraderSide {
  /** Of these transfers, those whose trader money the pass already holds a record of: never split. */
  recordedAmong(refs: string[]): Promise<Set<string>>;
  /**
   * Of these transfers, those another deal already holds (a public deal's payout, or its loan's repayment: one
   * address shared by two deals): never split, kept waiting so the address stays open, and alarmed. The implementation
   * may record its own alarm.
   */
  heldElsewhere?(refs: string[]): Promise<Set<string>>;
  /**
   * The trader's writers for one transfer. `plan` is the split as the context foresees it, the transfer and what the
   * link held together; the transaction allocates again, so a writer that prepared an amount refuses another one.
   * Throws when the trader's part cannot be recorded now: the transfer waits for the next pass.
   */
  writers(t: CollectedAt, plan: SplitOutcome): Promise<Pick<SplitWriters, 'recorded' | 'trader'>>;
  /** WIRE suppliers: why their stamped account cannot be paid now (their order is then held), or null. */
  supplierWireProblem?(ctx: SplitContext): Promise<AccountProblem | null>;
  /** A split went through (best effort: its failure is logged, the split stands). */
  splitDone?(t: CollectedAt, out: SplitOutcome): Promise<unknown>;
  /** The pass's own checks before a collect (the trader's stamped wallet or account); false collects nothing now. */
  mayCollect?(): Promise<boolean>;
}

/**
 * What a pass did for the sale. `balance` is null when it was not read (the address is then kept open); `waiting`
 * counts what the next pass must still do there (kept open too): the collected transfers not split yet, and a divert
 * alarm whose write failed (an address closed now would never be read again, and the alarm would be lost).
 */
export interface LinkedSaleOutcome { credited: number; collected: number; balance: bigint | null; waiting: number }

/**
 * Passes (about 15 s apart) a sale stays held because the escrow released more to the seller than the database
 * recorded before the release-unrecorded alarm is raised: a release's bookkeeping lags that long only when it failed
 * after the release on chain, and nothing retries it (milestone-released.ts).
 */
export const RELEASE_UNRECORDED_PASSES = 20;

/** What each condition last said, by key: said again only once it cleared, or when what it says changed. */
const said = new Map<string, string>();
const sayOnce = (key: string, value: string, say: () => void) => { if (said.get(key) !== value) { said.set(key, value); say(); } };
const clear = (key: string) => { said.delete(key); };
/** The shortfall each sale's divert alarm was last written for. */
const diverted = new Map<string, bigint>();
/** Consecutive passes each sale was read with the chain ahead of the database, and the sales already alarmed for it. */
const aheadPasses = new Map<string, number>();
const unrecordedAlarmed = new Set<string>();

/** The pass states in which a sale's link may lack its supplier's channel: before its pair is activated, or undone. */
const NOT_ACTIVATED = new Set(['DRAFT', 'PROPOSED', 'ACCEPTED', 'CANCELLED']);

/**
 * A sale of a pair (spec §4), in whichever pass collects its seller address (accounts/sweep.ts for a secure sale,
 * rails/public-payouts.ts and fiat/payouts.ts for a public one): the trader's deal address is collected only as far as
 * collectDecision allows, and each collected transfer is split, the supplier first, instead of being paid whole to
 * the trader as the pass pays any other seller. Every transfer is read back from the chain, so a crash between
 * collecting and splitting is repaired by the next pass.
 *
 * The pass reads the chain first (the balance and what the escrow released to the seller, at one block), then the
 * database, and collects exactly what it decided. A chain read that fails or does not add up collects and splits
 * nothing: the guard cannot run without it.
 *
 * Each collected transfer has its own guard, at its own block: it is split only once the database has recorded
 * everything the escrow had released to the seller by then, else it waits (never paid another way). A collect
 * the pass decided earlier can land later than its decision -- sent again after a receipt timeout, it may take a
 * tranche released meanwhile -- and the transfer's block says what it can hold. No new collect starts while a
 * hot-wallet send is not mined, nor on a view older than a transfer already seen.
 *
 * The trader holds the deal address's key and could move released money elsewhere before the pass collects it: when
 * the balance and everything collected fall short of what was released, an alarm is raised for the operators.
 */
export async function splitLinkedSale(
  d: LinkedSaleDeps, sale: { dealId: string; escrowDealId: string | null; state: string }, address: string, trader: TraderSide,
): Promise<LinkedSaleOutcome> {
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
  if (!sale.escrowDealId) return { credited: 0, collected: 0, balance: await d.balance(address), waiting: 0 };
  const escrowDealId = sale.escrowDealId;
  let view: SaleChainView;
  try {
    view = await d.chainView(address, escrowDealId);
    clear(`chain:${id}`);
  } catch (e) {
    sayOnce(`chain:${id}`, '', () => d.log("back-to-back: the sale's chain read failed or did not add up; nothing collected until it does", { dealId: id, error: String(e) }));
    if (sale.state === 'COMPLETED') await completeIfPaid(await d.port.context(id, d.decimals));
    return { credited: 0, collected: 0, balance: null, waiting: 0 };
  }

  const all = (await d.collectedFrom(address)).filter((t) => t.amount > 0n);
  const collectedByView = all.filter((t) => t.block <= view.block).reduce((s, t) => s + t.amount, 0n);
  const missing = view.releasedToSeller - view.balance - collectedByView;
  /** A divert alarm not written yet: the address stays open, so the next pass reads it again and writes it. */
  let alarmPending = 0;
  if (missing > 0n) {
    if (diverted.get(id) !== missing) {
      d.log('ALARM: released money left a back-to-back sale address other than into the hot wallet', { dealId: id, missing: missing.toString() });
      try {
        await d.divertAlarm(id, missing);
        diverted.set(id, missing);
      } catch (e) {
        alarmPending = 1;
        d.log('back-to-back: the divert alarm was not recorded; tried again next pass', { dealId: id, error: String(e) });
      }
    }
  } else {
    diverted.delete(id);
  }

  let ctx = await d.port.context(id, d.decimals);
  if (!ctx) {
    // Before the pair is activated a link has no channel until the supplier accepts, and a cancelled sale none at all.
    if (!NOT_ACTIVATED.has(sale.state)) {
      sayOnce(`context:${id}`, '', () => d.log('back-to-back: the sale has no split context (link, its channel or supplier missing); nothing collected or split', { dealId: id }));
    }
    return { credited: 0, collected: 0, balance: view.balance, waiting: alarmPending };
  }
  clear(`context:${id}`);
  await completeIfPaid(ctx);
  await watchUnrecorded(d, id, view.releasedToSeller, releasedInDb(ctx.sale));

  const done = new Set(ctx.splitRefs);
  /** Splits the collected transfers not split yet whose own guard holds; answers how many records it wrote. */
  const record = async (first: SplitContext, transfers: CollectedAt[]) => {
    let c = first;
    let n = 0;
    let splits = 0;
    const open = transfers.filter((t) => !done.has(t.ref));
    if (!open.length) return { n, splits, waiting: 0 };
    const recorded = await trader.recordedAmong(open.map((t) => t.ref));
    const unrecorded = open.filter((t) => !recorded.has(t.ref)).map((t) => t.ref);
    const elsewhere = trader.heldElsewhere && unrecorded.length ? await trader.heldElsewhere(unrecorded) : new Set<string>();
    // A split moved DUE rows and held money: the next transfer's plan reads them again.
    let stale = false;
    for (const t of open) {
      if (recorded.has(t.ref)) { done.add(t.ref); continue; }
      if (elsewhere.has(t.ref)) {
        sayOnce(`elsewhere:${t.ref}`, '', () => d.log("ALARM: back-to-back: a collected transfer is already another deal's (a payout or a loan repayment); not split, the address kept open", { dealId: id, ref: t.ref }));
        continue;
      }
      if (stale) { c = (await d.port.context(id, d.decimals)) ?? c; stale = false; }
      const inDb = releasedInDb(c.sale);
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
      try {
        const traderWriters = await trader.writers(t, allocate(t.amount + c.held, c.due));
        const redemptions = await splitSupplierRedemptions(c, t, d.redemption);
        const wireProblem = c.channel === 'WIRE' && trader.supplierWireProblem ? await trader.supplierWireProblem(c) : null;
        const out = await d.port.split(id, t, {
          ...traderWriters,
          supplier: splitSupplierWriter(c, t, { decimals: d.decimals, hotWallet: d.hotWalletAddress, nowMs: now(), redemptions, wireProblem }, d.sink),
        });
        done.add(t.ref);
        clear(`split:${t.ref}`);
        if (out) {
          n += out.paid.length + (out.trader > 0n ? 1 : 0);
          splits++;
          stale = true;
          if (trader.splitDone) {
            await trader.splitDone(t, out).catch((e) => d.log('back-to-back: a split went through but its audit record did not', { dealId: id, ref: t.ref, error: String(e) }));
          }
        }
      } catch (e) {
        sayOnce(`split:${t.ref}`, '', () => d.log('back-to-back: a split did not go through; retried next pass', { dealId: id, ref: t.ref, error: String(e) }));
      }
    }
    return { n, splits, waiting: open.filter((t) => !done.has(t.ref)).length };
  };

  const before = await record(ctx, all);
  let credited = before.n;
  let collected = 0;
  const outcome = (balance: bigint | null, waiting = before.waiting): LinkedSaleOutcome => ({ credited, collected, balance, waiting: waiting + alarmPending });
  // A split moved DUE rows or held money: the decision reads them again.
  if (before.splits) ctx = (await d.port.context(id, d.decimals)) ?? ctx;
  if (view.balance === 0n) return outcome(0n);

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
  if (decision.collect === 0n) return outcome(view.balance);
  // The view is older than a transfer already seen: the balance it read may be gone. Next pass reads again.
  if (all.some((t) => t.block > view.block)) return outcome(view.balance);
  if (await d.hotWalletSendPending()) {
    sayOnce(`inflight:${id}`, '', () => d.log('back-to-back: a hot-wallet send is not mined yet; not collecting again until it is', { dealId: id }));
    return outcome(view.balance);
  }
  clear(`inflight:${id}`);
  if (!(await d.canCollect(address))) {
    sayOnce(`permit:${address}`, '', () => d.log('back-to-back: the deal address holds money but its owner has not let the hot wallet collect it', { dealId: id }));
    return outcome(view.balance);
  }
  clear(`permit:${address}`);
  if (trader.mayCollect && !(await trader.mayCollect())) return outcome(view.balance);
  await d.collect(address, decision.collect);
  collected++;
  const after = await record(ctx, (await d.collectedFrom(address)).filter((t) => t.amount > 0n));
  credited += after.n;
  return outcome(await d.balance(address), after.waiting);
}

/**
 * A sale held because the escrow released more to its seller than the database recorded (collectDecision CHAIN_AHEAD)
 * waits for the release's bookkeeping, which only the release itself runs. Past RELEASE_UNRECORDED_PASSES passes it
 * failed after the release on chain: the operators are told once, by the platform alarm and an error in the log, to
 * record it (POST /v1/admin/deals/:id/milestones/:seq/record-release). A failed alarm write is tried again next pass.
 */
async function watchUnrecorded(d: LinkedSaleDeps, id: string, chainReleased: bigint, dbReleased: bigint): Promise<void> {
  if (chainReleased <= dbReleased) {
    aheadPasses.delete(id);
    unrecordedAlarmed.delete(id);
    return;
  }
  const n = (aheadPasses.get(id) ?? 0) + 1;
  aheadPasses.set(id, n);
  if (n <= RELEASE_UNRECORDED_PASSES || unrecordedAlarmed.has(id)) return;
  const detail = { dealId: id, chainReleased: chainReleased.toString(), dbReleased: dbReleased.toString(), passes: n };
  d.log('ERROR: a back-to-back sale release made on chain is not recorded in the database; the sale is held until an operator records it', detail);
  try {
    await d.releaseUnrecordedAlarm(id, chainReleased, dbReleased);
    unrecordedAlarmed.add(id);
  } catch (e) {
    d.log('back-to-back: the release-unrecorded alarm was not recorded; tried again next pass', { dealId: id, error: String(e) });
  }
}
