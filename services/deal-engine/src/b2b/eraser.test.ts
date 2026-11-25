import { closePurchasesOfRefundedSales, eraseClosedPurchases, type PurchaseEraserDeps } from './eraser';

type Over = Partial<{ closedAgoMs: number; due: boolean; held: string; saleOpen: boolean; pending: number; unsent: number; eraseFails: boolean }>;

function world(over: Over = {}) {
  const erased: string[] = [];
  const logs: string[] = [];
  const NOW = 1_800_000_000_000;
  const d: PurchaseEraserDeps = {
    candidates: async () => [{ id: 'purchase', closedAt: new Date(NOW - (over.closedAgoMs ?? 600_000)) }],
    owedBeforeErase: async () => ({
      orders: [], topUps: [], supplierPayouts: [{ status: over.due ? 'DUE' : 'PAID' }],
      links: [{ side: 'PURCHASE', state: 'CLOSED', held: over.held ?? '0' }], saleAddressOpen: over.saleOpen ?? false,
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

describe('closing the purchase of a refunded sale the refund left open', () => {
  // The refund route records the refund, then closes the purchase: a crash between the two leaves the purchase
  // ACTIVE, and the sale, which waits for its purchase to be erased, would wait for good.
  it('closes each one, and goes on past one that fails', async () => {
    const closed: string[] = [];
    const logs: string[] = [];
    const r = await closePurchasesOfRefundedSales({
      refundedSales: async () => ['s1', 's2', 's3'],
      closePurchase: async (id) => {
        if (id === 's2') throw new Error('lock timeout');
        closed.push(id);
        return id === 's3' ? null : `p-${id}`;
      },
      log: (m) => { logs.push(m); },
    });
    expect(closed).toEqual(['s1', 's3']);
    // s3 was closed meanwhile (closePurchaseOnSaleRefund finds no ACTIVE link): nothing to count.
    expect(r).toEqual({ closed: 1 });
    expect(logs.some((l) => l.includes('s2'))).toBe(true);
  });
});
