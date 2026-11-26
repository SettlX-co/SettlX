import {
  cancelPurchasesOfEndedSales, closePurchasesOfRefundedSales, completePurchasesOfCompletedSales, eraseClosedPurchases,
  PURCHASE_ERASE_FAILED_PASSES, resetPurchaseEraser, type PurchaseEraserDeps,
} from './eraser';

beforeEach(() => resetPurchaseEraser());

type Over = Partial<{
  closedAgoMs: number; due: boolean; unrecorded: boolean | 'throws'; pending: number; unsent: number; eraseFails: boolean;
}>;

function world(over: Over = {}) {
  const erased: string[] = [];
  const logs: string[] = [];
  const NOW = 1_800_000_000_000;
  const d: PurchaseEraserDeps = {
    candidates: async () => [{ id: 'purchase', closedAt: new Date(NOW - (over.closedAgoMs ?? 600_000)) }],
    owedBeforeErase: async () => ({
      orders: [], topUps: [], supplierPayouts: [{ status: over.due ? 'DUE' : 'PAID' }],
      links: [{ side: 'PURCHASE', state: 'CLOSED' }],
    }),
    saleReleaseUnrecorded: async () => {
      if (over.unrecorded === 'throws') throw new Error('rpc down');
      return over.unrecorded ?? false;
    },
    pendingWithdrawals: async () => over.pending ?? 0,
    unsentWireOrders: async () => over.unsent ?? 0,
    erase: async (id) => { if (over.eraseFails) throw new Error('compliance record could not be kept'); erased.push(id); },
    graceMs: 300_000,
    now: () => NOW,
    log: (m) => { logs.push(m); },
  };
  return { d, erased, logs };
}

describe('erasing a closed purchase deal (no escrow of its own: only its sale\'s release nonces are read on chain)', () => {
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
  it("waits while a release of its sale is on chain but not recorded: the supplier's carve-out has no DUE row yet", async () => {
    const w = world({ unrecorded: true });
    expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
    expect(w.erased).toEqual([]);
    expect(w.logs).toContain('purchase purchase: not erased yet: a release of its sale is on chain but not recorded');
  });
  it('waits, and says it will retry, when the chain cannot tell whether a release of its sale is unrecorded', async () => {
    const w = world({ unrecorded: 'throws' });
    expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
    expect(w.erased).toEqual([]);
    expect(w.logs.some((l) => l.includes('erase failed, will retry'))).toBe(true);
  });
  it('keeps going when the erase fails, and says so', async () => {
    const w = world({ eraseFails: true });
    expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
    expect(w.logs.some((l) => l.includes('erase failed'))).toBe(true);
  });
  it(`says a failure once, then once as an error after ${PURCHASE_ERASE_FAILED_PASSES} failed passes in a row, not every pass`, async () => {
    const w = world({ unrecorded: 'throws' });
    for (let i = 0; i < PURCHASE_ERASE_FAILED_PASSES; i++) await eraseClosedPurchases(w.d);
    expect(w.logs).toEqual(['purchase purchase: erase failed, will retry']);
    for (let i = 0; i < 5; i++) await eraseClosedPurchases(w.d);
    expect(w.logs).toHaveLength(2);
    expect(w.logs[1]).toMatch(/^ERROR: purchase purchase: erase failed on \d+ passes in a row/);
  });
  it('says a failure again once the purchase stopped failing in between', async () => {
    const failing = world({ unrecorded: 'throws' });
    await eraseClosedPurchases(failing.d);
    await eraseClosedPurchases(world({ unrecorded: true }).d);
    await eraseClosedPurchases(failing.d);
    expect(failing.logs).toEqual(['purchase purchase: erase failed, will retry', 'purchase purchase: erase failed, will retry']);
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

describe('cancelling the live purchase of a sale that was cancelled or sent back', () => {
  // The sale's cancel cancels its purchase in a second transaction: a crash between the two leaves the purchase live and
  // its link LINKED, so the supplier sees a live purchase and the trader can never be revoked.
  it('cancels and unlinks each one, records it, and goes on past one that fails', async () => {
    const cancelled: string[] = [];
    const audits: unknown[] = [];
    const logs: string[] = [];
    const r = await cancelPurchasesOfEndedSales({
      endedSales: async () => ['s1', 's2', 's3'],
      cancelPurchase: async (id) => {
        if (id === 's2') throw new Error('lock timeout');
        cancelled.push(id);
        // s3: cancelled meanwhile (cancelPurchaseOfSale finds no LINKED link): nothing to do.
        return id === 's3' ? null : `p-${id}`;
      },
      unlinked: async (saleId, purchaseId) => { audits.push([saleId, purchaseId]); },
      log: (m) => { logs.push(m); },
    });
    expect(cancelled).toEqual(['s1', 's3']);
    expect(audits).toEqual([['s1', 'p-s1']]);
    expect(r).toEqual({ cancelled: 1 });
    expect(logs.some((l) => l.includes('s2'))).toBe(true);
  });

  it('does nothing a second time: the repository cancels only a LINKED link', async () => {
    let live = true;
    const d = {
      endedSales: async () => (live ? ['s1'] : []),
      cancelPurchase: async () => { if (!live) return null; live = false; return 'p1'; },
      unlinked: async () => {},
    };
    expect(await cancelPurchasesOfEndedSales(d)).toEqual({ cancelled: 1 });
    expect(await cancelPurchasesOfEndedSales(d)).toEqual({ cancelled: 0 });
  });
});

describe('completing the purchase of a completed sale whose supplier was paid', () => {
  // The sale's last release completes its purchase best effort (milestone-released.ts): a failure there would leave the
  // purchase ACTIVE for good, and the pair, whose sale waits for its purchase to be erased, would never be erased.
  it('asks each one, counts those it completed, and goes on past one that fails', async () => {
    const asked: string[] = [];
    const logs: string[] = [];
    const r = await completePurchasesOfCompletedSales({
      completedSales: async () => ['s1', 's2', 's3'],
      completePurchase: async (id) => {
        asked.push(id);
        if (id === 's2') throw new Error('lock timeout');
        // s3: its supplier is still owed a milestone (repo.completePurchaseOfSale leaves it as it is).
        return id === 's1';
      },
      log: (m) => { logs.push(m); },
    });
    expect(asked).toEqual(['s1', 's2', 's3']);
    expect(r).toEqual({ completed: 1 });
    expect(logs.some((l) => l.includes('s2'))).toBe(true);
  });
});
