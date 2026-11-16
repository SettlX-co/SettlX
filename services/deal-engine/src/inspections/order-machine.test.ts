import {
  acceptOffer, addOffer, ChargeFailure, CHARGE_SETTLE_MS, currentOffers, markQuoting, reconcileCharge, requestOrders, schedule,
  type FundPort, type MachineCtx, type TxState,
} from './order-machine';
import { InspectionRefused } from './refusals';
import type {
  InspectionFileRow, InspectionOffer, InspectionOrder, InspectionResult, InspectionStore, MilestoneInspection,
} from './types';

/**
 * The store contract (types.ts) kept in memory: the unique indexes and the
 * compare-and-set on status that the drizzle store gets from Postgres.
 * Copies go in and out, so the machine cannot change a row behind its back.
 */
function memoryStore() {
  const orders: InspectionOrder[] = [];
  const offers: InspectionOffer[] = [];
  const results: InspectionResult[] = [];
  const files: InspectionFileRow[] = [];
  const waived: Array<{ dealId: string; seq: number; at: Date }> = [];
  let n = 0;
  const id = (p: string) => `${p}-${++n}`;
  const live = (o: InspectionOrder) => o.status !== 'CLOSED' && o.status !== 'CANCELLED';
  const store: InspectionStore = {
    async order(i) { const o = orders.find((x) => x.id === i); return o ? { ...o } : null; },
    async ordersOf(dealId, seq) {
      return orders.filter((o) => o.dealId === dealId && (seq === undefined || o.milestoneSeq === seq)).map((o) => ({ ...o }));
    },
    async insertOrder(o) {
      const clash = orders.some((x) => x.dealId === o.dealId && x.milestoneSeq === o.milestoneSeq
        && (live(x) || x.chargeSlot === o.chargeSlot));
      if (clash) return null;
      const now = new Date();
      const row: InspectionOrder = {
        ...o, id: id('order'), externalRef: null, status: 'REQUESTED', acceptedOfferId: null, feeAmount: null, chargeTx: null,
        chargeAttemptAt: null, chargePendingTx: null,
        scheduledFor: null, verdict: null, conditionalAcceptedAt: null, cancellationFee: null,
        refundDue: null, refundPaidAt: null, refundRef: null, inviteList: [],
        createdAt: now, updatedAt: now,
      };
      orders.push(row);
      return { ...row };
    },
    async updateOrder(i, from, patch) {
      const o = orders.find((x) => x.id === i);
      if (!o || !from.includes(o.status)) return null;
      Object.assign(o, patch, { updatedAt: new Date() });
      return { ...o };
    },
    async offers(orderId) { return offers.filter((x) => x.orderId === orderId).map((x) => ({ ...x })); },
    async insertOffer(o) {
      const row: InspectionOffer = { ...o, id: id('offer'), status: 'OPEN', createdAt: new Date() };
      offers.push(row);
      return { ...row };
    },
    async setOfferStatus(ids, status) { for (const x of offers) if (ids.includes(x.id)) x.status = status; },
    async results(orderId) { return results.filter((r) => r.orderId === orderId); },
    async replaceResults(order, rows) {
      for (let i = results.length - 1; i >= 0; i--) if (results[i].orderId === order.id) results.splice(i, 1);
      for (const r of rows) results.push({ ...r, id: id('result'), orderId: order.id, dealId: order.dealId });
    },
    async files(orderId) { return files.filter((f) => f.orderId === orderId); },
    async file(fileId) { return files.find((f) => f.id === fileId) ?? null; },
    async insertFile(f) {
      const version = files.filter((x) => x.orderId === f.orderId && x.kind === f.kind).length + 1;
      const row: InspectionFileRow = { ...f, id: id('file'), version, createdAt: new Date() };
      files.push(row);
      return row;
    },
    async setWaived(dealId, seq, at) { waived.push({ dealId, seq, at }); },
    async listQueue(statuses) { return orders.filter((o) => statuses.includes(o.status)).map((o) => ({ ...o })); },
    async markRefundPaid(i, at, ref) {
      const o = orders.find((x) => x.id === i);
      if (!o || o.status !== 'CANCELLED' || !o.refundDue || o.refundPaidAt) return null;
      Object.assign(o, { refundPaidAt: at, refundRef: ref, updatedAt: new Date() });
      return { ...o };
    },
  };
  return { store, orders, offers, results, files, waived };
}

const DEAL = 'deal-1';
const NOW = new Date('2026-11-20T10:00:00Z');
const later = (ms: number) => new Date(NOW.getTime() + ms);

function harness() {
  const mem = memoryStore();
  let clock = NOW;
  const events: Array<{ dealId: string; actor: string; eventType: string; payload: any }> = [];
  const ctx: MachineCtx = {
    store: mem.store,
    audit: async (dealId, actor, eventType, payload) => { events.push({ dealId, actor, eventType, payload }); },
    now: () => clock,
  };
  return { ...mem, ctx, events, types: () => events.map((e) => e.eventType), setNow: (d: Date) => { clock = d; } };
}
type Harness = ReturnType<typeof harness>;

const milestone = (over: Partial<MilestoneInspection> = {}): MilestoneInspection => ({
  id: 'm-2', seq: 2, title: 'Delivery', inspectionRequired: true, inspectionScopes: ['quantity', 'lab'],
  inspectionCriteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', target: '', limit: '≥ 47', unit: 'lbs' }],
  inspectionGoods: { quantity: '500', unit: 't', packing: 'bags', packingDetail: '' },
  inspectionWaivedAt: null, ...over,
});

function fund(remaining = 1_000_000_000n) {
  const charge = jest.fn(async (_seq: number, _slot: number) => ({ txHash: '0xcharge' }));
  const chargeExecuted = jest.fn(async (_seq: number, _slot: number) => false);
  const txState = jest.fn(async (_hash: string): Promise<TxState> => 'unknown-or-dropped');
  const port: FundPort = { decimals: 6, remaining: async () => remaining, charge, chargeExecuted, txState };
  return { port, charge, chargeExecuted, txState };
}

const OFFER = { company: 'Inspecta SA', price: '450.00', currency: 'USDC', proposedDate: '2026-12-02', validUntil: '2026-11-30' };

/** An order with its offers in: REQUESTED, posted (QUOTING), QUOTED by the first offer. */
async function quoted(h: Harness, offers: Array<Record<string, unknown>> = [OFFER]) {
  const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
  await markQuoting(h.ctx, order.id, 'OUT-1234', 'op');
  const made: InspectionOffer[] = [];
  for (const o of offers) made.push(await addOffer(h.ctx, order.id, o, 'USDC', 'op'));
  return { order, offers: made };
}

async function refusal(p: Promise<unknown>): Promise<InspectionRefused> {
  try { await p; } catch (e) { if (e instanceof InspectionRefused) return e; throw e; }
  throw new Error('expected a refusal');
}

describe('opening orders at validation', () => {
  it('opens one REQUESTED order per inspected milestone not waived, and only once', async () => {
    const h = harness();
    const ms = [milestone(), milestone({ id: 'm-1', seq: 1, inspectionRequired: false }), milestone({ id: 'm-3', seq: 3, inspectionWaivedAt: NOW })];
    const created = await requestOrders(h.ctx, DEAL, ms, 'system');
    expect(created.map((o) => [o.milestoneSeq, o.status, o.chargeSlot, o.provider])).toEqual([[2, 'REQUESTED', 0, 'manual']]);
    expect(h.types()).toEqual(['INSPECTION_REQUESTED']);
    expect(await requestOrders(h.ctx, DEAL, ms, 'system')).toEqual([]);
    expect(h.orders).toHaveLength(1);
  });
});

describe('quotes', () => {
  it('takes the request reference, then offers, the first moving the order to QUOTED', async () => {
    const h = harness();
    const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    expect((await markQuoting(h.ctx, order.id, ' OUT-1234 ', 'op')).status).toBe('QUOTING');
    expect(h.orders[0].externalRef).toBe('OUT-1234');
    await addOffer(h.ctx, order.id, OFFER, 'USDC', 'op');
    expect(h.orders[0].status).toBe('QUOTED');
    await addOffer(h.ctx, order.id, { ...OFFER, company: 'Survey Ltd', price: '380' }, 'USDC', 'op');
    expect(h.offers.map((o) => o.status)).toEqual(['OPEN', 'OPEN']);
    expect(h.types()).toEqual(['INSPECTION_REQUESTED', 'INSPECTION_QUOTING', 'INSPECTION_QUOTED', 'INSPECTION_QUOTED']);
  });

  it('takes no offer before the request is posted', async () => {
    const h = harness();
    const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    expect((await refusal(addOffer(h.ctx, order.id, OFFER, 'USDC', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
  });

  it("refuses an offer in another currency than the deal's, or without a sane price or rating", async () => {
    const h = harness();
    const { order } = await quoted(h, []);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, currency: 'EUR' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, price: '-3' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, price: '0' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, rating: '7' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, validUntil: '30/11/2026' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(markQuoting(h.ctx, order.id, '  ', 'op'))).status).toBe(400);
  });

  it('marks an offer past its validity EXPIRED when the offers are read', async () => {
    const h = harness();
    const { order } = await quoted(h, [OFFER, { ...OFFER, company: 'Late Co', validUntil: '2026-11-19' }]);
    const offers = await currentOffers(h.ctx, order.id);
    expect(offers.map((o) => [o.company, o.status])).toEqual([['Inspecta SA', 'OPEN'], ['Late Co', 'EXPIRED']]);
    expect(h.offers[1].status).toBe('EXPIRED');
  });
});

describe('the buyer accepting an offer', () => {
  it("charges the fund the accepted price in the order's slot and declines the other offers", async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [OFFER, { ...OFFER, company: 'Survey Ltd', price: '520.00' }]);
    const f = fund();
    const done = await acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    expect(f.charge).toHaveBeenCalledTimes(1);
    expect(f.charge).toHaveBeenCalledWith(2, 0);
    expect(done).toMatchObject({ status: 'ACCEPTED', acceptedOfferId: offers[0].id, feeAmount: '450.00', chargeTx: '0xcharge' });
    expect(h.offers.map((o) => o.status)).toEqual(['ACCEPTED', 'DECLINED']);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_ACCEPTED', actor: 'buyer-1', payload: { fee: '450.00', chargeTx: '0xcharge' } });
  });

  it('refuses an expired offer without charging', async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [{ ...OFFER, validUntil: '2026-11-19' }]);
    const f = fund();
    expect((await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).code).toBe('OFFER_EXPIRED');
    expect(f.charge).not.toHaveBeenCalled();
    expect(h.orders[0].status).toBe('QUOTED');
  });

  it('refuses a price above what is left in the fund without charging', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund(449_999_999n);
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r.code).toBe('FUND_SHORT');
    expect(r.message).toMatch(/449\.999999/);
    expect(f.charge).not.toHaveBeenCalled();
  });

  it('charges once when two acceptances race', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    const settled = await Promise.allSettled([
      acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'),
      acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'),
    ]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(f.charge).toHaveBeenCalledTimes(1);
  });

  it('hands the order back when the charge fails, and says so', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('not-sent', 'exceeds buffer'));
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r.code).toBe('INSPECTION_CHARGE_FAILED');
    expect(h.orders[0]).toMatchObject({ status: 'QUOTED', acceptedOfferId: null, feeAmount: null });
    expect(h.offers[0].status).toBe('OPEN');
    expect(h.types()).toContain('INSPECTION_CHARGE_FAILED');
  });

  it('keeps the order ACCEPTED and charged when the charge errored but its nonce was consumed', async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [OFFER, { ...OFFER, company: 'Survey Ltd' }]);
    const f = fund();
    f.charge.mockRejectedValueOnce(new Error('timeout: rpc://secret-host'));
    f.chargeExecuted.mockResolvedValueOnce(true);
    const done = await acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    expect(f.chargeExecuted).toHaveBeenCalledWith(2, 0);
    expect(done).toMatchObject({ status: 'ACCEPTED', chargeTx: 'nonce:1002' });
    expect(h.offers.map((o) => o.status)).toEqual(['ACCEPTED', 'DECLINED']);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_ACCEPTED', payload: { chargeTx: 'nonce:1002', confirmedBy: 'nonce' } });
    expect(h.types()).not.toContain('INSPECTION_CHARGE_FAILED');
  });

  it('keeps the order ACCEPTED and uncharged when it cannot be told whether the charge happened', async () => {
    const h = harness();
    const logged: unknown[] = [];
    h.ctx.logError = (d) => { logged.push(d); };
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new Error('timeout: rpc://secret-host'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r.code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(r.message).not.toMatch(/secret-host|rpc down/);
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', acceptedOfferId: offers[0].id, chargeTx: null });
    expect(JSON.stringify(h.events)).not.toMatch(/secret-host|rpc down/);
    expect(JSON.stringify(logged)).toMatch(/secret-host/);
    expect(h.types()).not.toContain('INSPECTION_CHARGE_FAILED');
    // A second acceptance cannot charge again: the order is no longer QUOTED.
    expect((await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).code).toBe('INSPECTION_WRONG_STATUS');
    expect(f.charge).toHaveBeenCalledTimes(1);
  });

  it('does not put the cause of a failed charge in the reply or the audit log', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('reverted', 'exceeds buffer at https://rpc.example/key', '0xdead'));
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r.message).not.toMatch(/rpc\.example/);
    expect(JSON.stringify(h.events)).not.toMatch(/rpc\.example/);
  });

  it('is refused on an order not QUOTED', async () => {
    const h = harness();
    const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    expect((await refusal(acceptOffer(h.ctx, order.id, 'offer-x', fund().port, 'buyer-1'))).code).toBe('INSPECTION_WRONG_STATUS');
  });
});

describe('a charge that errors', () => {
  it('hands back after a revert too, and clears the attempt', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('reverted', 'reverted', '0xdead'));
    expect((await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).code).toBe('INSPECTION_CHARGE_FAILED');
    expect(h.orders[0]).toMatchObject({ status: 'QUOTED', chargeAttemptAt: null, chargePendingTx: null });
  });

  it('stays ACCEPTED on a timeout after broadcast, even when the nonce reads unused, keeping the hash and attempt time', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('unknown', 'receipt timeout', '0xpending'));
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r.code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null, chargePendingTx: '0xpending', chargeAttemptAt: NOW });
    expect(h.types()).not.toContain('INSPECTION_CHARGE_FAILED');
  });

  it('records a charge that landed on an order meanwhile moved, without touching the offers, and flags it', async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [OFFER, { ...OFFER, company: 'Survey Ltd' }]);
    const f = fund();
    f.charge.mockImplementationOnce(async () => { h.orders[0].status = 'CANCELLED'; return { txHash: '0xlate' }; });
    const done = await acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    expect(done).toMatchObject({ status: 'CANCELLED', chargeTx: '0xlate' });
    expect(h.offers.map((o) => o.status)).toEqual(['OPEN', 'OPEN']);
    expect(h.types()).not.toContain('INSPECTION_ACCEPTED');
    expect(h.events.at(-1)).toMatchObject({
      eventType: 'INSPECTION_CHARGE_LATE', payload: { orderId: order.id, offerId: offers[0].id, chargeTx: '0xlate', status: 'CANCELLED' },
    });
  });

  it('does not say nothing was charged when the hand-back loses to a concurrent move', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockImplementationOnce(async () => { h.orders[0].status = 'CANCELLED'; throw new ChargeFailure('not-sent', 'x'); });
    const now = await acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    expect(now.status).toBe('CANCELLED');
    expect(h.types()).not.toContain('INSPECTION_CHARGE_FAILED');
  });
});

describe('reconciling a charge that was left unconfirmed', () => {
  async function unconfirmed(h: Harness, hash?: string) {
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('unknown', 'timeout', hash));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    return { order, offers, f };
  }

  it('records the charge once its nonce is seen consumed', async () => {
    const h = harness();
    const { order, f } = await unconfirmed(h);
    f.chargeExecuted.mockResolvedValueOnce(true);
    expect(await reconcileCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'ACCEPTED', chargeTx: 'nonce:1002' });
    expect(h.offers[0].status).toBe('ACCEPTED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_ACCEPTED', payload: { confirmedBy: 'nonce' } });
    expect((await refusal(reconcileCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
  });

  it('refuses within the settle horizon when nothing is known, and when the chain cannot be asked', async () => {
    const h = harness();
    const { order, f } = await unconfirmed(h);
    h.setNow(later(CHARGE_SETTLE_MS - 1));
    expect((await refusal(reconcileCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_CHARGE_SETTLING');
    f.chargeExecuted.mockRejectedValueOnce(new Error('still down'));
    expect((await refusal(reconcileCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0].status).toBe('ACCEPTED');
    expect(f.charge).toHaveBeenCalledTimes(1);
  });

  it('with no hash, hands back only past the horizon, and the buyer can accept again', async () => {
    const h = harness();
    const { order, offers, f } = await unconfirmed(h);
    h.setNow(later(CHARGE_SETTLE_MS));
    expect(await reconcileCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'QUOTED', acceptedOfferId: null, feeAmount: null });
    expect(h.offers[0].status).toBe('OPEN');
    expect(h.types().at(-1)).toBe('INSPECTION_CHARGE_FAILED');
    expect((await acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1')).chargeTx).toBe('0xcharge');
  });

  it('with a pending hash: mined-ok records it, mined-reverted hands back at once, pending stays, dropped waits for the horizon', async () => {
    const h = harness();
    const { order, f } = await unconfirmed(h, '0xpending');
    f.txState.mockResolvedValueOnce('pending');
    h.setNow(later(CHARGE_SETTLE_MS * 2));
    expect((await refusal(reconcileCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_CHARGE_SETTLING');
    expect(f.txState).toHaveBeenCalledWith('0xpending');
    f.txState.mockResolvedValueOnce('unknown-or-dropped');
    h.setNow(later(CHARGE_SETTLE_MS - 1));
    expect((await refusal(reconcileCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_CHARGE_SETTLING');
    f.txState.mockResolvedValueOnce('mined-ok');
    expect(await reconcileCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'ACCEPTED', chargeTx: '0xpending' });
    expect(h.offers[0].status).toBe('ACCEPTED');
  });

  it('with a pending hash mined and reverted, hands back inside the horizon', async () => {
    const h = harness();
    const { order, f } = await unconfirmed(h, '0xpending');
    f.txState.mockResolvedValueOnce('mined-reverted');
    expect(await reconcileCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'QUOTED', chargePendingTx: null });
  });

  it('with a pending hash dropped, hands back past the horizon', async () => {
    const h = harness();
    const { order, f } = await unconfirmed(h, '0xpending');
    f.txState.mockResolvedValueOnce('unknown-or-dropped');
    h.setNow(later(CHARGE_SETTLE_MS));
    expect((await reconcileCharge(h.ctx, order.id, f.port, 'op')).status).toBe('QUOTED');
  });
});

describe('scheduling', () => {
  it('is refused while the fee is accepted but its charge is not confirmed', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new Error('timeout'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect((await refusal(schedule(h.ctx, order.id, '2026-12-02', 'op'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0].status).toBe('ACCEPTED');
  });

  it('records the date once the fee is paid, and may move it', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    expect((await refusal(schedule(h.ctx, order.id, '2026-12-02', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    expect((await refusal(schedule(h.ctx, order.id, '2026-02-30', 'op'))).status).toBe(400);
    expect(await schedule(h.ctx, order.id, '2026-12-02', 'op')).toMatchObject({ status: 'SCHEDULED', scheduledFor: '2026-12-02' });
    expect((await schedule(h.ctx, order.id, '2026-12-03', 'op')).scheduledFor).toBe('2026-12-03');
    expect(h.types().filter((t) => t === 'INSPECTION_SCHEDULED')).toHaveLength(2);
  });
});
