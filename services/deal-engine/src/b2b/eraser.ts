import { owedBeforeErase, type OwedBeforeErase } from '../rails/eraser';

/**
 * Erasing a closed purchase deal (spec §5). A purchase has no escrow, so nothing of its own is attested on chain: it
 * goes once it is COMPLETED, REFUNDED or CANCELLED, the grace has passed, nothing is owed on it (owedBeforeErase: no
 * supplier payout of it is DUE; its sale waits for it, so the pair is still there for its compliance record), no
 * release of its sale is on chain but not recorded (the one chain read: the sale's release nonces), no supplier
 * withdrawal of it is still running, and every supplier wire order of it is sent (those stay with the bank's records).
 * The trader's sale address is not waited on: it holds only the trader's money, the escrow paying the supplier's
 * share elsewhere (spec 2026-11-26 D14). The `erase` callback keeps the compliance record first, then erases
 * (rails/runtime.ts).
 */
export interface PurchaseEraserDeps {
  candidates(): Promise<Array<{ id: string; closedAt: Date }>>;
  owedBeforeErase(dealId: string): Promise<OwedBeforeErase>;
  /**
   * A release of its sale is on chain but not recorded (b2b/unrecorded.ts): the supplier's carve-out is in the hot
   * wallet with no DUE row yet, and erasing would take the link and the payout rows its recording needs. Throws when
   * the chain cannot be read: the purchase then waits.
   */
  saleReleaseUnrecorded(purchaseId: string): Promise<boolean>;
  pendingWithdrawals(dealId: string): Promise<number>;
  unsentWireOrders(dealId: string): Promise<number>;
  erase(dealId: string): Promise<void>;
  graceMs: number;
  now?: () => number;
  log?: (msg: string, detail?: unknown) => void;
}

/** The last reason logged for each purchase, so a waiting deal is told once per reason, not every pass. */
const told = new Map<string, string>();

/**
 * Passes in a row each purchase's erase failed (a chain read down, a compliance record not kept). The first failure is
 * said, then nothing more until this many in a row, said once as an error; a pass that does not fail starts again.
 */
export const PURCHASE_ERASE_FAILED_PASSES = 20;
const failures = new Map<string, number>();

/** Forgets what was told and counted: a test's own start. */
export function resetPurchaseEraser(): void {
  told.clear(); failures.clear();
}

export async function eraseClosedPurchases(d: PurchaseEraserDeps): Promise<{ erased: number }> {
  const log = d.log ?? (() => {});
  const now = d.now ?? (() => Date.now());
  let erased = 0;
  const waits = (id: string, why: string) => {
    if (told.get(id) === why) return;
    told.set(id, why);
    log(`purchase ${id}: not erased yet: ${why}`);
  };
  for (const c of await d.candidates()) {
    let failed = false;
    try {
      if (now() - c.closedAt.getTime() < d.graceMs) { waits(c.id, 'within the grace period'); continue; }
      const owed = owedBeforeErase(await d.owedBeforeErase(c.id));
      if (owed) { waits(c.id, owed); continue; }
      if (await d.saleReleaseUnrecorded(c.id)) { waits(c.id, 'a release of its sale is on chain but not recorded'); continue; }
      if ((await d.pendingWithdrawals(c.id)) > 0) { waits(c.id, 'a supplier withdrawal is still running'); continue; }
      if ((await d.unsentWireOrders(c.id)) > 0) { waits(c.id, 'a supplier wire order is not sent yet'); continue; }
      await d.erase(c.id);
      told.delete(c.id);
      erased++;
      log(`purchase ${c.id}: erased`);
    } catch (e) {
      failed = true;
      const n = (failures.get(c.id) ?? 0) + 1;
      failures.set(c.id, n);
      if (n === 1) log(`purchase ${c.id}: erase failed, will retry`, String(e));
      else if (n === PURCHASE_ERASE_FAILED_PASSES + 1) {
        log(`ERROR: purchase ${c.id}: erase failed on ${n} passes in a row; still retrying`, String(e));
      }
    } finally {
      if (!failed) failures.delete(c.id);
    }
  }
  return { erased };
}

/**
 * The pair is over once its sale COMPLETED and its supplier was paid for every milestone: a supplier payment completes
 * the purchase in its own transaction (repo.paySupplierRow) once the sale has, and the sale's completion asks too
 * (milestone-released.ts), best effort only. A failure there leaves the purchase ACTIVE, and its sale, which waits for
 * its purchase to be erased, would wait for good. Each pass asks again for every COMPLETED sale whose link is still
 * ACTIVE; one whose supplier is still owed is left as it is (repo.completePurchaseOfSale), and asking twice is a no-op.
 */
export interface CompletedSaleRepairDeps {
  completedSales(): Promise<string[]>;
  /** True when it completed the purchase. */
  completePurchase(saleId: string): Promise<boolean>;
  log?: (msg: string, detail?: unknown) => void;
}

export async function completePurchasesOfCompletedSales(d: CompletedSaleRepairDeps): Promise<{ completed: number }> {
  const log = d.log ?? (() => {});
  let completed = 0;
  for (const saleId of await d.completedSales()) {
    try {
      if (await d.completePurchase(saleId)) { completed++; log(`sale ${saleId}: completed, its purchase completed`); }
    } catch (e) {
      log(`sale ${saleId}: its purchase could not be completed, will retry`, String(e));
    }
  }
  return { completed };
}

/**
 * The refund route records a sale's refund, then closes its purchase (repo.closePurchaseOnSaleRefund). A crash between
 * the two leaves the purchase ACTIVE, and its sale, which waits for its purchase to be erased, would wait for good.
 * Each pass closes the purchase of every REFUNDED sale whose link is still ACTIVE; closing twice is a no-op.
 */
export interface RefundRepairDeps {
  refundedSales(): Promise<string[]>;
  /** The purchase it closed, or null when nothing was left to close. */
  closePurchase(saleId: string): Promise<string | null>;
  log?: (msg: string, detail?: unknown) => void;
}

export async function closePurchasesOfRefundedSales(d: RefundRepairDeps): Promise<{ closed: number }> {
  const log = d.log ?? (() => {});
  let closed = 0;
  for (const saleId of await d.refundedSales()) {
    try {
      const purchase = await d.closePurchase(saleId);
      if (purchase) { closed++; log(`sale ${saleId}: refunded, its purchase ${purchase} closed`); }
    } catch (e) {
      log(`sale ${saleId}: its purchase could not be closed, will retry`, String(e));
    }
  }
  return { closed };
}

/**
 * The cancel route cancels a sale, then its purchase in a second transaction (repo.cancelPurchaseOfSale). A crash
 * between the two leaves the purchase live and its link LINKED: the supplier sees a live purchase, and the trader can
 * never be revoked. The same pass cancels and unlinks the purchase of every sale CANCELLED, or back in DRAFT, whose
 * link is still LINKED; cancelling twice is a no-op (only a LINKED link is undone).
 */
export interface EndedSaleRepairDeps {
  endedSales(): Promise<string[]>;
  /** The purchase it cancelled and unlinked, or null when nothing was left to cancel. */
  cancelPurchase(saleId: string): Promise<string | null>;
  /** The platform log's B2B_UNLINKED, as the cancel route writes it. */
  unlinked(saleId: string, purchaseId: string): Promise<unknown>;
  log?: (msg: string, detail?: unknown) => void;
}

export async function cancelPurchasesOfEndedSales(d: EndedSaleRepairDeps): Promise<{ cancelled: number }> {
  const log = d.log ?? (() => {});
  let cancelled = 0;
  for (const saleId of await d.endedSales()) {
    try {
      const purchase = await d.cancelPurchase(saleId);
      if (!purchase) continue;
      cancelled++;
      log(`sale ${saleId}: cancelled or sent back, its purchase ${purchase} cancelled and unlinked`);
      await d.unlinked(saleId, purchase).catch((e) => log(`sale ${saleId}: the unlink of ${purchase} was not recorded`, String(e)));
    } catch (e) {
      log(`sale ${saleId}: its purchase could not be cancelled, will retry`, String(e));
    }
  }
  return { cancelled };
}
