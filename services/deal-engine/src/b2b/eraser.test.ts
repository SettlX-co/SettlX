import { eraseClosedPurchases, type PurchaseEraserDeps } from './eraser';

type Over = Partial<{ closedAgoMs: number; due: boolean; held: string; saleOpen: boolean; pending: number; unsent: number; eraseFails: boolean }>;

function world(over: Over = {}) {
  const erased: string[] = [];
  const logs: string[] = [];
  const NOW = 1_800_000_000_000;
  const d: PurchaseEraserDeps = {
    candidates: async () => [{ id: 'purchase', closedAt: new Date(NOW - (over.closedAgoMs ?? 600_000)) }],
    owedBeforeErase: async () => ({
      orders: [], topUps: [], supplierPayouts: [{ status: over.due ? 'DUE' : 'PAID' }],
      links: [{ held: over.held ?? '0', purchaseClosed: true, saleAddressOpen: over.saleOpen ?? false }],
    }),
    pendingWithdrawals: async () => over.pending ?? 0,
    unsentWireOrders: async () => over.unsent ?? 0,
    erase: async (id) => { if (over.eraseFails) throw new Error('compliance record could not be kept'); erased.push(id); },
    graceMs: 300_000,
    now: () => NOW,
    log: (m) => { logs.push(m); },
  };
  return { d, erased, logs };
}

describe('erasing a closed purchase deal (no escrow: nothing read on chain)', () => {
  it('erases it once the grace has passed and nothing is owed or moving', async () => {
    const w = world();
    expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 1 });
    expect(w.erased).toEqual(['purchase']);
  });
  it('waits within the grace, while a supplier payout is due, a supplier withdrawal runs, or a supplier wire is not sent', async () => {
    for (const over of [{ closedAgoMs: 10_000 }, { due: true }, { pending: 1 }, { unsent: 1 }]) {
      const w = world(over);
      expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
      expect(w.erased).toEqual([]);
    }
  });
  it("waits while the link holds money or the sale's trader address could still be collected", async () => {
    for (const over of [{ held: '5' }, { saleOpen: true }]) {
      const w = world(over);
      expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
      expect(w.erased).toEqual([]);
    }
  });
  it('keeps going when the erase fails, and says so', async () => {
    const w = world({ eraseFails: true });
    expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
    expect(w.logs.some((l) => l.includes('erase failed'))).toBe(true);
  });
});
