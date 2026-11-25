import { owedBeforeErase, type OwedBeforeErase } from '../rails/eraser';

/**
 * Erasing a closed purchase deal (spec §5). A purchase has no escrow, so nothing is read or attested on chain: it
 * goes once it is COMPLETED, REFUNDED or CANCELLED, the grace has passed, nothing is owed on it (owedBeforeErase: no
 * supplier payout of it is DUE, nothing is held on its link, and its sale's trader address is closed, so no
 * collection can still need the link and payout rows that erasing deletes), no supplier withdrawal of it is still
 * running, and every supplier wire order of it is sent (those stay with the bank's records). The `erase` callback
 * keeps the compliance record first, then erases (rails/runtime.ts).
 */
export interface PurchaseEraserDeps {
  candidates(): Promise<Array<{ id: string; closedAt: Date }>>;
  owedBeforeErase(dealId: string): Promise<OwedBeforeErase>;
  pendingWithdrawals(dealId: string): Promise<number>;
  unsentWireOrders(dealId: string): Promise<number>;
  erase(dealId: string): Promise<void>;
  graceMs: number;
  now?: () => number;
  log?: (msg: string, detail?: unknown) => void;
}

/** The last reason logged for each purchase, so a waiting deal is told once per reason, not every pass. */
const told = new Map<string, string>();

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
    try {
      if (now() - c.closedAt.getTime() < d.graceMs) { waits(c.id, 'within the grace period'); continue; }
      const owed = owedBeforeErase(await d.owedBeforeErase(c.id));
      if (owed) { waits(c.id, owed); continue; }
      if ((await d.pendingWithdrawals(c.id)) > 0) { waits(c.id, 'a supplier withdrawal is still running'); continue; }
      if ((await d.unsentWireOrders(c.id)) > 0) { waits(c.id, 'a supplier wire order is not sent yet'); continue; }
      await d.erase(c.id);
      told.delete(c.id);
      erased++;
      log(`purchase ${c.id}: erased`);
    } catch (e) {
      log(`purchase ${c.id}: erase failed, will retry`, String(e));
    }
  }
  return { erased };
}
