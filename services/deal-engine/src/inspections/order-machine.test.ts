import { randomUUID } from 'node:crypto';
import {
  acceptOffer, acceptWithReserve, addFile, addOffer, cancelOrder, ChargeFailure, CHARGE_SETTLE_MS, closeOrder, currentOffers,
  markQuoting, publishReport, reconcileCharge, recordRefundPaid, reopen, requestOrders, schedule, settleForeignCharge, waive,
  type ChargeOnChain, type FundPort, type MachineCtx, type TxState,
} from './order-machine';
import { InspectionRefused } from './refusals';
import { inspectionReleaseRefusal } from './release-gate';
import { owedBeforeErase } from '../rails/eraser';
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
    async publishResults(i, from, rows, patch) {
      const o = orders.find((x) => x.id === i);
      if (!o || !from.includes(o.status)) return null;
      Object.assign(o, patch, { updatedAt: new Date() });
      for (let k = results.length - 1; k >= 0; k--) if (results[k].orderId === o.id) results.splice(k, 1);
      for (const r of rows) results.push({ ...r, id: id('result'), orderId: o.id, dealId: o.dealId });
      return { ...o };
    },
    async files(orderId) { return files.filter((f) => f.orderId === orderId); },
    async file(fileId) { return files.find((f) => f.id === fileId) ?? null; },
    async insertFile(f) {
      const version = files.filter((x) => x.orderId === f.orderId && x.kind === f.kind).length + 1;
      const row: InspectionFileRow = { ...f, version, createdAt: new Date() };
      files.push(row);
      return row;
    },
    async setWaived(dealId, seq, at) {
      if (waived.some((w) => w.dealId === dealId && w.seq === seq)) return false;
      waived.push({ dealId, seq, at });
      return true;
    },
    async markConditionalAccepted(i, at) {
      const o = orders.find((x) => x.id === i);
      if (!o || o.status !== 'REPORTED' || o.verdict !== 'CONDITIONAL' || o.conditionalAcceptedAt) return null;
      Object.assign(o, { conditionalAcceptedAt: at, updatedAt: new Date() });
      return { ...o };
    },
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
  // What the chain says the slot's charge took: asked only once its nonce reads used.
  const chargedFee = jest.fn(async (_seq: number, _slot: number): Promise<ChargeOnChain | null> => ({ fee: '450.00', txHash: '0xlanded' }));
  const port: FundPort = { decimals: 6, remaining: async () => remaining, charge, chargeExecuted, chargedFee, txState };
  return { port, charge, chargeExecuted, chargedFee, txState };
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
    expect(done).toMatchObject({ status: 'ACCEPTED', chargeTx: '0xlanded' });
    expect(h.offers.map((o) => o.status)).toEqual(['ACCEPTED', 'DECLINED']);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_ACCEPTED', payload: { chargeTx: '0xlanded', confirmedBy: 'nonce' } });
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
    expect(await reconcileCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'ACCEPTED', chargeTx: '0xlanded' });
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

const SHA = 'a'.repeat(64);
const file = (kind: string, sha256 = SHA) => ({
  id: randomUUID(), kind: kind as 'REPORT_PDF', filename: `${kind}.pdf`, storageRef: `file:${kind}`, iv: 'iv', authTag: 'tag', wrappedKey: 'd1.k', sha256, uploadedBy: 'op',
});
const CRITERIA = milestone().inspectionCriteria!;
const RESULTS = [
  { criterion: 'Moisture', measured: '9.1 %', ok: true },
  { criterion: 'KOR', measured: '46.5 lbs', ok: false, comment: 'just under' },
];

/** An order accepted and scheduled, ready for its report. */
async function scheduled(h: Harness) {
  const { order, offers } = await quoted(h);
  await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
  await schedule(h.ctx, order.id, '2026-12-02', 'op');
  return order;
}

async function reported(h: Harness, verdict: string) {
  const order = await scheduled(h);
  await addFile(h.ctx, order.id, file('REPORT_PDF'), 'op');
  await publishReport(h.ctx, order.id, CRITERIA, { verdict, results: RESULTS }, 'op');
  return order;
}

describe('files', () => {
  it("anchors each file's SHA-256 in the audit log and versions a revised report", async () => {
    const h = harness();
    const order = await scheduled(h);
    const v1 = await addFile(h.ctx, order.id, file('REPORT_PDF', 'b'.repeat(64)), 'op');
    const v2 = await addFile(h.ctx, order.id, file('REPORT_PDF', 'c'.repeat(64)), 'op');
    const photo = await addFile(h.ctx, order.id, file('PHOTO'), 'op');
    expect([v1.version, v2.version, photo.version]).toEqual([1, 2, 1]);
    const anchored = h.events.filter((e) => e.eventType === 'INSPECTION_FILE_ANCHORED')
      .map((e) => [e.payload.kind, e.payload.version, e.payload.sha256]);
    expect(anchored).toEqual([['REPORT_PDF', 1, 'b'.repeat(64)], ['REPORT_PDF', 2, 'c'.repeat(64)], ['PHOTO', 1, SHA]]);
    expect(h.files).toHaveLength(3);
  });

  it('takes no file before an offer is accepted, and none without a SHA-256', async () => {
    const h = harness();
    const { order } = await quoted(h);
    expect((await refusal(addFile(h.ctx, order.id, file('PHOTO'), 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    expect((await refusal(addFile(h.ctx, order.id, file('PHOTO', 'nope'), 'op'))).status).toBe(400);
  });
});

describe('the report', () => {
  it('needs the report PDF and one result per criterion, then publishes the verdict', async () => {
    const h = harness();
    const order = await scheduled(h);
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA, { verdict: 'PASS', results: RESULTS }, 'op'))).status).toBe(409);
    await addFile(h.ctx, order.id, file('REPORT_PDF'), 'op');
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA, { verdict: 'PASS', results: RESULTS.slice(0, 1) }, 'op'))).message).toMatch(/KOR/);
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA,
      { verdict: 'PASS', results: [...RESULTS, { criterion: 'Colour', measured: 'red', ok: true }] }, 'op'))).message).toMatch(/Colour/);
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA, { verdict: 'MAYBE', results: RESULTS }, 'op'))).status).toBe(400);
    const done = await publishReport(h.ctx, order.id, CRITERIA, { verdict: 'CONDITIONAL', results: RESULTS }, 'op');
    expect(done).toMatchObject({ status: 'REPORTED', verdict: 'CONDITIONAL' });
    expect(h.results.map((r) => [r.criterion, r.measured, r.limit, r.ok, r.comment])).toEqual([
      ['Moisture', '9.1 %', '≤ 10 %', true, null],
      ['KOR', '46.5 lbs', '≥ 47 lbs', false, 'just under'],
    ]);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_REPORTED', payload: { verdict: 'CONDITIONAL', report: { sha256: SHA } } });
  });

  it('writes no results when the order was moved while the report was being published', async () => {
    const h = harness();
    const order = await scheduled(h);
    await addFile(h.ctx, order.id, file('REPORT_PDF'), 'op');
    // The order is cancelled between the machine's read and the store's compare-and-set.
    const real = h.ctx.store.publishResults;
    h.ctx.store.publishResults = async (...args) => {
      await h.ctx.store.updateOrder(order.id, ['SCHEDULED'], { status: 'CANCELLED' });
      return real(...args);
    };
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA, { verdict: 'PASS', results: RESULTS }, 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    expect(h.results).toHaveLength(0);
    expect(h.events.some((e) => e.eventType === 'INSPECTION_REPORTED')).toBe(false);
  });

  it('lets the buyer accept a conditional result with reserve, once, and never a pass', async () => {
    const h = harness();
    const order = await reported(h, 'CONDITIONAL');
    expect((await acceptWithReserve(h.ctx, order.id, 'buyer-1', 'price cut agreed')).conditionalAcceptedAt).toEqual(NOW);
    expect(h.events.find((e) => e.eventType === 'INSPECTION_CONDITIONAL_ACCEPTED')?.payload).toEqual({ orderId: order.id, reserve: 'price cut agreed' });
    expect((await refusal(acceptWithReserve(h.ctx, order.id, 'buyer-1'))).code).toBe('INSPECTION_WRONG_STATUS');
    const h2 = harness();
    const passed = await reported(h2, 'PASS');
    expect((await refusal(acceptWithReserve(h2.ctx, passed.id, 'buyer-1'))).code).toBe('INSPECTION_WRONG_STATUS');
  });

  // Closed unanswered, a conditional result could be neither accepted with
  // reserve (that needs REPORTED) nor replaced (reopen needs a FAIL).
  it("refuses the operator's close of a conditional result the buyer has not answered", async () => {
    const h = harness();
    const order = await reported(h, 'CONDITIONAL');
    expect((await refusal(closeOrder(h.ctx, order.id, 'op', 'OPERATOR'))).code).toBe('INSPECTION_CONDITIONAL_UNANSWERED');
    expect(h.orders[0].status).toBe('REPORTED');
    expect(h.types()).not.toContain('INSPECTION_CLOSED');
    await acceptWithReserve(h.ctx, order.id, 'buyer-1');
    expect((await closeOrder(h.ctx, order.id, 'op', 'OPERATOR')).status).toBe('CLOSED');
  });

  it('lets the operator close an unanswered conditional result once the buyer waived the inspection, and a release close it', async () => {
    const h = harness();
    const order = await reported(h, 'CONDITIONAL');
    expect((await closeOrder(h.ctx, order.id, 'op', 'OPERATOR', { milestoneWaived: true })).status).toBe('CLOSED');
    const h2 = harness();
    const other = await reported(h2, 'CONDITIONAL');
    expect((await closeOrder(h2.ctx, other.id, 'system', 'RELEASED')).status).toBe('CLOSED');
  });

  // A deal refunded, or settled through its other milestones, never releases
  // this one: nothing else would close the order, and the eraser waits on an
  // open order for ever.
  it('lets the operator close an unanswered conditional result once the deal is no longer live', async () => {
    const h = harness();
    const order = await reported(h, 'CONDITIONAL');
    expect((await refusal(closeOrder(h.ctx, order.id, 'op', 'OPERATOR', { dealOver: false }))).code).toBe('INSPECTION_CONDITIONAL_UNANSWERED');
    expect((await closeOrder(h.ctx, order.id, 'op', 'OPERATOR', { dealOver: true })).status).toBe('CLOSED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CLOSED', payload: { reason: 'OPERATOR', verdict: 'CONDITIONAL' } });
  });

  it('closes a reported order, once', async () => {
    const h = harness();
    const order = await reported(h, 'PASS');
    expect((await closeOrder(h.ctx, order.id, 'system', 'RELEASED')).status).toBe('CLOSED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CLOSED', payload: { reason: 'RELEASED', verdict: 'PASS' } });
    expect((await refusal(closeOrder(h.ctx, order.id, 'system', 'RELEASED'))).code).toBe('INSPECTION_WRONG_STATUS');
  });
});

describe('cancelling', () => {
  it('is free before an offer is accepted, and declines the open offers', async () => {
    const h = harness();
    const { order } = await quoted(h);
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '20.00', null))).status).toBe(400);
    expect(await cancelOrder(h.ctx, order.id, 'op', null, null)).toMatchObject({ status: 'CANCELLED', cancellationFee: null });
    expect(h.offers[0].status).toBe('DECLINED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CANCELLED', payload: { from: 'QUOTED', refundDue: null } });
  });

  it('after acceptance takes the fee Outspection kept, never more than was charged, and says what is owed back', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', null, null))).status).toBe(400);
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '500.00', null))).status).toBe(400);
    await cancelOrder(h.ctx, order.id, 'op', '150.00', null);
    expect(h.orders[0]).toMatchObject({ status: 'CANCELLED', cancellationFee: '150.00', refundDue: '300.00', refundPaidAt: null });
    expect(h.events.at(-1)).toMatchObject({
      eventType: 'INSPECTION_CANCELLED', payload: { feeCharged: '450.00', cancellationFee: '150.00', refundDue: '300.00' },
    });
  });

  it('is refused once the report is published', async () => {
    const h = harness();
    const order = await reported(h, 'PASS');
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '0', null))).code).toBe('INSPECTION_WRONG_STATUS');
  });
});

describe('the refund SettlX owes after a cancellation', () => {
  async function cancelledAfterAcceptance(h: Harness, kept = '150.00') {
    const { order, offers } = await quoted(h);
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    await cancelOrder(h.ctx, order.id, 'op', kept, null);
    return order;
  }

  it('is recorded paid once, with its reference, and audited without it: the seller reads the audit trail too', async () => {
    const h = harness();
    const order = await cancelledAfterAcceptance(h);
    const paid = await recordRefundPaid(h.ctx, order.id, ' SEPA-2026-118 ', 'op');
    expect(paid).toMatchObject({ refundPaidAt: NOW, refundRef: 'SEPA-2026-118' });
    expect(h.events.at(-1)).toEqual(expect.objectContaining({
      eventType: 'INSPECTION_REFUND_PAID', payload: { orderId: order.id, amount: '300.00' },
    }));
    expect((await refusal(recordRefundPaid(h.ctx, order.id, 'again', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
  });

  it('is refused on an order that owes nothing, and without a reference', async () => {
    const h = harness();
    const order = await cancelledAfterAcceptance(h, '450.00');
    expect(h.orders[0].refundDue).toBeNull();
    expect((await refusal(recordRefundPaid(h.ctx, order.id, 'X', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    const h2 = harness();
    const o2 = await cancelledAfterAcceptance(h2);
    expect((await refusal(recordRefundPaid(h2.ctx, o2.id, '  ', 'op'))).status).toBe(400);
  });
});

describe('a new inspection on the same milestone', () => {
  it('follows a fail: the failed order closes and the new one takes the next charge slot', async () => {
    const h = harness();
    const order = await reported(h, 'FAIL');
    const next = await reopen(h.ctx, DEAL, milestone(), 'buyer-1');
    expect(h.orders[0].status).toBe('CLOSED');
    expect(next).toMatchObject({ status: 'REQUESTED', chargeSlot: 1, reinspectionOf: order.id });
  });

  it('follows a cancellation, and is refused while an order runs or after a pass', async () => {
    const h = harness();
    const { order } = await quoted(h);
    expect((await refusal(reopen(h.ctx, DEAL, milestone(), 'buyer-1'))).code).toBe('INSPECTION_REOPEN_REFUSED');
    await cancelOrder(h.ctx, order.id, 'op', null, null);
    expect((await reopen(h.ctx, DEAL, milestone(), 'buyer-1')).chargeSlot).toBe(1);
    const h2 = harness();
    await reported(h2, 'PASS');
    expect((await refusal(reopen(h2.ctx, DEAL, milestone(), 'buyer-1'))).code).toBe('INSPECTION_REOPEN_REFUSED');
  });

  it('opens the first order of a milestone that has none', async () => {
    const h = harness();
    expect((await reopen(h.ctx, DEAL, milestone(), 'settlx-op')).chargeSlot).toBe(0);
  });

  it('is refused when another order got in first', async () => {
    const h = harness();
    const { order } = await quoted(h);
    await cancelOrder(h.ctx, order.id, 'op', null, null);
    h.ctx.store.insertOrder = async () => null;
    expect((await refusal(reopen(h.ctx, DEAL, milestone(), 'buyer-1'))).message).toMatch(/already has an inspection order/);
  });

  it('stops at nine orders on one milestone, the charge slots there are', async () => {
    const h = harness();
    let [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    for (let slot = 1; slot <= 8; slot++) {
      await cancelOrder(h.ctx, order.id, 'op', null, null);
      order = await reopen(h.ctx, DEAL, milestone(), 'buyer-1');
      expect(order.chargeSlot).toBe(slot);
    }
    await cancelOrder(h.ctx, order.id, 'op', null, null);
    expect((await refusal(reopen(h.ctx, DEAL, milestone(), 'buyer-1'))).message).toMatch(/9 inspection orders/);
  });
});

describe('the buyer waiving the inspection', () => {
  it('records the waiver and cancels an order nothing was paid for', async () => {
    const h = harness();
    const { order } = await quoted(h);
    await waive(h.ctx, DEAL, milestone(), 'buyer-1', null);
    expect(h.waived).toEqual([{ dealId: DEAL, seq: 2, at: NOW }]);
    expect(h.orders[0].status).toBe('CANCELLED');
    expect(h.types()).toContain('INSPECTION_WAIVED');
    expect(h.events.find((e) => e.eventType === 'INSPECTION_CANCELLED')?.payload.orderId).toBe(order.id);
  });

  it('leaves an order already paid for running', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    await waive(h.ctx, DEAL, milestone(), 'buyer-1', null);
    expect(h.orders[0].status).toBe('ACCEPTED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_WAIVED', payload: { seq: 2 } });
  });

  it('does nothing twice, and refuses a milestone without inspection', async () => {
    const h = harness();
    await waive(h.ctx, DEAL, milestone({ inspectionWaivedAt: NOW }), 'buyer-1', null);
    expect(h.events).toEqual([]);
    expect((await refusal(waive(h.ctx, DEAL, milestone({ inspectionRequired: false }), 'buyer-1', null))).status).toBe(409);
  });
});

describe('a reverted attempt after an earlier one landed', () => {
  it('records the charge when the nonce is already consumed, and does not hand back', async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [OFFER, { ...OFFER, company: 'Survey Ltd' }]);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('reverted', 'nonce used', '0xdead'));
    f.chargeExecuted.mockResolvedValueOnce(true);
    const done = await acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    expect(done).toMatchObject({ status: 'ACCEPTED', chargeTx: '0xlanded', acceptedOfferId: offers[0].id });
    expect(h.offers.map((o) => o.status)).toEqual(['ACCEPTED', 'DECLINED']);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_ACCEPTED', payload: { chargeTx: '0xlanded', confirmedBy: 'nonce' } });
    expect(h.types()).not.toContain('INSPECTION_CHARGE_FAILED');
  });

  it('is not handed back while the nonce cannot be read', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('not-sent', 'x'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    expect((await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0].status).toBe('ACCEPTED');
    expect(h.types()).not.toContain('INSPECTION_CHARGE_FAILED');
  });
});

describe('a charge that lands after its order was handed back', () => {
  it('does not make a later acceptance of the order read as charged', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    // The first attempt's charge is slow: past the horizon the order is handed back, then it lands.
    let land!: (v: { txHash: string }) => void;
    f.charge.mockImplementationOnce(() => new Promise((res) => { land = res; }));
    const first = acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    await new Promise((r) => setImmediate(r));
    h.setNow(later(CHARGE_SETTLE_MS));
    expect((await reconcileCharge(h.ctx, order.id, f.port, 'op')).status).toBe('QUOTED');
    land({ txHash: '0xlate' });
    expect(await first).toMatchObject({ status: 'QUOTED', chargeTx: '0xlate' });
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CHARGE_LATE', payload: { chargeTx: '0xlate' } });
    // The buyer accepts again; this attempt's outcome is not known.
    f.charge.mockRejectedValueOnce(new ChargeFailure('unknown', 'timeout'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    expect((await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null });
    expect((await refusal(schedule(h.ctx, order.id, '2026-12-02', 'op'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '0', null))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
  });
});

describe('cancelling an order the fund was charged for after it was handed back', () => {
  /** QUOTED again, its first acceptance's charge landed late (INSPECTION_CHARGE_LATE): the fund paid 450.00. */
  async function handedBackThenCharged(h: Harness) {
    const { order, offers } = await quoted(h);
    const f = fund();
    let land!: (v: { txHash: string }) => void;
    f.charge.mockImplementationOnce(() => new Promise((res) => { land = res; }));
    const first = acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    await new Promise((r) => setImmediate(r));
    h.setNow(later(CHARGE_SETTLE_MS));
    await reconcileCharge(h.ctx, order.id, f.port, 'op');
    return { order, f, land: async () => { land({ txHash: '0xlate' }); return first; } };
  }

  // Cancelled QUOTED, it would owe nothing, and the eraser would then delete
  // the order with the fee the buyer paid.
  it('owes the buyer the whole fee the late charge took', async () => {
    const h = harness();
    const { order, f, land } = await handedBackThenCharged(h);
    expect(await land()).toMatchObject({ status: 'QUOTED', chargeTx: '0xlate', feeAmount: '450.00' });
    await cancelOrder(h.ctx, order.id, 'op', null, f.port);
    expect(h.orders[0]).toMatchObject({ status: 'CANCELLED', cancellationFee: null, refundDue: '450.00', refundPaidAt: null });
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CANCELLED', payload: { from: 'QUOTED', feeCharged: '450.00', refundDue: '450.00' } });
    // Outspection never took this order on: nothing of it is kept.
    const h2 = harness();
    const second = await handedBackThenCharged(h2);
    await second.land();
    expect((await refusal(cancelOrder(h2.ctx, second.order.id, 'op', '50.00', second.f.port))).status).toBe(400);
  });

  it('owes it too when the order was cancelled before the late charge landed', async () => {
    const h = harness();
    const { order, f, land } = await handedBackThenCharged(h);
    await cancelOrder(h.ctx, order.id, 'op', null, f.port);
    expect(h.orders[0].refundDue).toBeNull();
    expect(await land()).toMatchObject({ status: 'CANCELLED', chargeTx: '0xlate', feeAmount: '450.00', refundDue: '450.00' });
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CHARGE_LATE', payload: { status: 'CANCELLED', refundDue: '450.00' } });
  });

  // The nonce shows a charge happened, not how much it took: the amount is
  // read from the chain and recorded as the late charge it is, so the order
  // is cancelled owing it back rather than left live for ever.
  it('records the late charge the chain shows when the charge nonce is used but nothing is recorded, then owes it all back', async () => {
    const h = harness();
    const { order, f } = await handedBackThenCharged(h);
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValue({ fee: '380.00', txHash: '0xresurfaced' });
    const done = await cancelOrder(h.ctx, order.id, 'op', null, f.port);
    expect(f.chargedFee).toHaveBeenCalledWith(2, 0);
    expect(done).toMatchObject({ status: 'CANCELLED', chargeTx: '0xresurfaced', feeAmount: '380.00', refundDue: '380.00' });
    expect(h.types().slice(-2)).toEqual(['INSPECTION_CHARGE_LATE', 'INSPECTION_CANCELLED']);
    expect(h.events.at(-2)).toMatchObject({ payload: { orderId: order.id, chargeTx: '0xresurfaced', status: 'QUOTED', fee: '380.00', confirmedBy: 'nonce' } });
    expect(h.events.at(-1)).toMatchObject({ payload: { from: 'QUOTED', feeCharged: '380.00', refundDue: '380.00' } });
  });

  it('is refused, and flagged for the operator, while the amount the used nonce took cannot be read; free when the nonce is unused', async () => {
    const h = harness();
    const logged: unknown[] = [];
    h.ctx.logError = (d) => { logged.push(d); };
    const { order, f } = await handedBackThenCharged(h);
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValueOnce(null);
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', null, f.port))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0]).toMatchObject({ status: 'QUOTED', chargeTx: null, feeAmount: null });
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CHARGE_AMOUNT_UNKNOWN', payload: { orderId: order.id, chargeSlot: 0 } });
    f.chargedFee.mockRejectedValueOnce(new Error('rpc://secret-host down'));
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', null, f.port))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(JSON.stringify(h.events)).not.toMatch(/secret-host/);
    expect(JSON.stringify(logged)).toMatch(/secret-host/);
    expect(h.orders[0].status).toBe('QUOTED');
    // Flagged once for the order, not once a failed read.
    expect(h.types().filter((t) => t === 'INSPECTION_CHARGE_AMOUNT_UNKNOWN')).toHaveLength(1);
    f.chargeExecuted.mockResolvedValue(false);
    expect((await cancelOrder(h.ctx, order.id, 'op', null, f.port)).refundDue).toBeNull();
  });
});

describe('a charge confirmed by its nonce records what the chain says it took, never the offer at hand', () => {
  // O2: the first acceptance (450.00) was handed back and its charge landed late; the buyer then accepts a
  // 600.00 offer, whose charge reverts on the used nonce. The fund paid 450.00, so 450.00 is what is owed back.
  it('a re-acceptance after a late charge keeps the fee the fund paid', async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [OFFER, { ...OFFER, company: 'Survey Ltd', price: '600.00' }]);
    const f = fund();
    let land!: (v: { txHash: string }) => void;
    f.charge.mockImplementationOnce(() => new Promise((res) => { land = res; }));
    const first = acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    await new Promise((r) => setImmediate(r));
    h.setNow(later(CHARGE_SETTLE_MS));
    await reconcileCharge(h.ctx, order.id, f.port, 'op');
    land({ txHash: '0xlate' });
    expect(await first).toMatchObject({ status: 'QUOTED', chargeTx: '0xlate', feeAmount: '450.00' });

    f.charge.mockRejectedValueOnce(new ChargeFailure('reverted', 'nonce used', '0xrevert'));
    f.chargeExecuted.mockResolvedValueOnce(true);
    f.chargedFee.mockResolvedValueOnce({ fee: '450.00', txHash: '0xlate' });
    const again = await acceptOffer(h.ctx, order.id, offers[1].id, f.port, 'buyer-1');
    expect(again).toMatchObject({ status: 'ACCEPTED', acceptedOfferId: offers[1].id, feeAmount: '450.00', chargeTx: '0xlate' });
    expect(h.events.at(-1)).toMatchObject({
      eventType: 'INSPECTION_ACCEPTED', payload: { fee: '450.00', offerPrice: '600.00', chargeTx: '0xlate', confirmedBy: 'nonce' },
    });
    await cancelOrder(h.ctx, order.id, 'op', '0', f.port);
    expect(h.orders[0]).toMatchObject({ status: 'CANCELLED', refundDue: '450.00' });
  });

  it('reconciling records the amount and the transaction the chain shows', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('unknown', 'timeout'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    f.chargeExecuted.mockResolvedValueOnce(true);
    f.chargedFee.mockResolvedValueOnce({ fee: '300.00', txHash: '0xearlier' });
    expect(await reconcileCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'ACCEPTED', feeAmount: '300.00', chargeTx: '0xearlier' });
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_ACCEPTED', payload: { fee: '300.00', offerPrice: '450.00' } });
  });

  it('leaves an accepted order unconfirmed and flagged for the operator while the amount cannot be read, then records it', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('reverted', 'nonce used', '0xrevert'));
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValueOnce(null);
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r).toMatchObject({ status: 502, code: 'INSPECTION_CHARGE_UNCONFIRMED' });
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null });
    expect(h.types().at(-1)).toBe('INSPECTION_CHARGE_AMOUNT_UNKNOWN');
    expect(h.types()).not.toContain('INSPECTION_ACCEPTED');
    // Never handed back: the nonce says the fund was charged.
    h.setNow(later(CHARGE_SETTLE_MS * 4));
    f.chargedFee.mockRejectedValueOnce(new Error('rpc down'));
    expect((await refusal(reconcileCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null });
    expect(await reconcileCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'ACCEPTED', chargeTx: '0xlanded', feeAmount: '450.00' });
  });
});

describe("a charge on the slot's nonce that paid anyone but the SettlX seat", () => {
  // The escrow pays a charge to any payee the buyer co-signs: a buyer and a seller who spend the order's charge nonce
  // paying the buyer the whole fund paid no inspection fee. Booked as one, a cancellation would owe it back from SettlX.
  const drained: ChargeOnChain = { foreignPayee: true, txHash: '0xdrain' };
  const flags = (h: Harness) => h.events.filter((e) => e.eventType === 'INSPECTION_CHARGE_AMOUNT_UNKNOWN');

  it('is never booked as the fee of an accepted order, which stays flagged for the operator and is never handed back', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('reverted', 'nonce used', '0xrevert'));
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValue(drained);
    expect(await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).toMatchObject({ status: 502, code: 'INSPECTION_CHARGE_UNCONFIRMED' });
    // No fee shown either: the offer's price, written when the acceptance was claimed, was never taken by SettlX.
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null, feeAmount: null });
    expect(h.types()).not.toContain('INSPECTION_ACCEPTED');
    expect(flags(h)).toEqual([expect.objectContaining({ payload: { orderId: order.id, chargeSlot: 0, foreignPayee: true, chargeTx: '0xdrain' } })]);
    // The nonce is spent: whatever the horizon, it is never handed back as not charged, and it is flagged once.
    h.setNow(later(CHARGE_SETTLE_MS * 4));
    for (let i = 0; i < 3; i++) expect((await refusal(reconcileCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null });
    expect(h.types()).not.toContain('INSPECTION_CHARGE_FAILED');
    expect(flags(h)).toHaveLength(1);
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '0', f.port))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
  });

  it('is never recorded as the late charge of a handed-back order: the cancellation is refused and the order flagged', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('not-sent', 'x'));
    expect((await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).code).toBe('INSPECTION_CHARGE_FAILED');
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValue(drained);
    for (let i = 0; i < 2; i++) expect((await refusal(cancelOrder(h.ctx, order.id, 'op', null, f.port))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0]).toMatchObject({ status: 'QUOTED', chargeTx: null, feeAmount: null, refundDue: null });
    expect(h.types()).not.toContain('INSPECTION_CHARGE_LATE');
    expect(flags(h)).toEqual([expect.objectContaining({ payload: expect.objectContaining({ foreignPayee: true }) })]);
  });
});

describe("SettlX settling an order whose charge nonce paid someone else", () => {
  const drained: ChargeOnChain = { foreignPayee: true, txHash: '0xdrain' };
  const settled = (h: Harness) => h.events.filter((e) => e.eventType === 'INSPECTION_FOREIGN_CHARGE_SETTLED');

  /** An accepted order whose charge nonce the parties spent paying someone else: ACCEPTED, no charge recorded, flagged. */
  async function stuckAccepted(h: Harness) {
    const { order, offers } = await quoted(h, [OFFER, { ...OFFER, company: 'Other SA', price: '500.00' }]);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('reverted', 'nonce used', '0xrevert'));
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValue(drained);
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null });
    return { order, offers, f };
  }

  /** A handed-back order whose nonce was then spent paying someone else: QUOTED, its cancellation refused. */
  async function stuckQuoted(h: Harness) {
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new ChargeFailure('not-sent', 'x'));
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValue(drained);
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', null, f.port))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    return { order, offers, f };
  }

  it('cancels an accepted one owing nothing, with no fee on it, and audits the charge once without its payee', async () => {
    const h = harness();
    const { order, f } = await stuckAccepted(h);
    f.chargeExecuted.mockClear();
    f.chargedFee.mockClear();
    const next = await settleForeignCharge(h.ctx, order.id, f.port, 'op');
    expect(next).toMatchObject({ status: 'CANCELLED', feeAmount: null, refundDue: null, cancellationFee: null, chargeTx: null });
    expect(h.orders[0]).toMatchObject({ status: 'CANCELLED', feeAmount: null, refundDue: null, cancellationFee: null });
    // Asked of the chain now, for this order's own slot.
    expect(f.chargeExecuted).toHaveBeenCalledWith(2, 0);
    expect(f.chargedFee).toHaveBeenCalledWith(2, 0);
    expect(h.offers.map((x) => x.status)).toEqual(['DECLINED', 'DECLINED']);
    expect(settled(h)).toEqual([expect.objectContaining({
      actor: 'op', payload: { orderId: order.id, from: 'ACCEPTED', chargeSlot: 0, chargeTx: '0xdrain' },
    })]);
    expect(h.types()).not.toContain('INSPECTION_ACCEPTED');
    expect(h.types()).not.toContain('INSPECTION_CANCELLED');
  });

  it('cancels a handed-back QUOTED one the same way', async () => {
    const h = harness();
    const { order, f } = await stuckQuoted(h);
    expect(await settleForeignCharge(h.ctx, order.id, f.port, 'op')).toMatchObject({ status: 'CANCELLED', feeAmount: null, refundDue: null });
    expect(settled(h)).toEqual([expect.objectContaining({ payload: { orderId: order.id, from: 'QUOTED', chargeSlot: 0, chargeTx: '0xdrain' } })]);
  });

  it('is refused unless the chain shows the charge paying someone else now, whatever the order was flagged before', async () => {
    const h = harness();
    const { order, f } = await stuckAccepted(h);
    const before = { ...h.orders[0] };
    const notForeign = async () => {
      const e = await refusal(settleForeignCharge(h.ctx, order.id, f.port, 'op'));
      expect(e).toMatchObject({ status: 409, code: 'INSPECTION_NOT_FOREIGN_PAYEE' });
    };
    // The nonce unused.
    f.chargeExecuted.mockResolvedValueOnce(false);
    await notForeign();
    // Used, but what it paid and to whom cannot be read: an unreadable amount proves nothing.
    f.chargedFee.mockResolvedValueOnce(null);
    await notForeign();
    // The chain cannot be asked at all.
    f.chargedFee.mockRejectedValueOnce(new Error('rpc down'));
    await notForeign();
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    await notForeign();
    expect(h.orders[0]).toEqual(before);
    expect(settled(h)).toHaveLength(0);
  });

  it('is refused when the charge paid the SettlX seat: that is a fee, cancelled the usual way', async () => {
    const h = harness();
    const { order, f } = await stuckAccepted(h);
    f.chargedFee.mockResolvedValueOnce({ fee: '450.00', txHash: '0xseat' });
    expect(await refusal(settleForeignCharge(h.ctx, order.id, f.port, 'op'))).toMatchObject({ status: 409, code: 'INSPECTION_CHARGE_TO_SETTLX' });
    expect(h.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: null });
    // A charge already recorded on the order is the seat's: refused without asking the chain.
    const h2 = harness();
    const { order: paid, offers } = await quoted(h2);
    const f2 = fund();
    await acceptOffer(h2.ctx, paid.id, offers[0].id, f2.port, 'buyer-1');
    f2.chargeExecuted.mockResolvedValue(true);
    f2.chargedFee.mockResolvedValue(drained);
    expect(await refusal(settleForeignCharge(h2.ctx, paid.id, f2.port, 'op'))).toMatchObject({ status: 409, code: 'INSPECTION_CHARGE_TO_SETTLX' });
    expect(h2.orders[0]).toMatchObject({ status: 'ACCEPTED', chargeTx: '0xcharge', feeAmount: '450.00' });
    expect(settled(h)).toHaveLength(0);
    expect(settled(h2)).toHaveLength(0);
  });

  it('is refused in any other status', async () => {
    const h = harness();
    const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    const f = fund();
    f.chargeExecuted.mockResolvedValue(true);
    f.chargedFee.mockResolvedValue(drained);
    expect((await refusal(settleForeignCharge(h.ctx, order.id, f.port, 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    expect(settled(h)).toHaveLength(0);
    // Settled already: a second press is refused, and audits nothing more.
    const h2 = harness();
    const { order: done, f: f2 } = await stuckAccepted(h2);
    await settleForeignCharge(h2.ctx, done.id, f2.port, 'op');
    expect((await refusal(settleForeignCharge(h2.ctx, done.id, f2.port, 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    expect(settled(h2)).toHaveLength(1);
  });

  it('settles once under a race, and not at all when the order moved while the chain was read', async () => {
    const h = harness();
    const { order, f } = await stuckAccepted(h);
    const raced = await Promise.allSettled([
      settleForeignCharge(h.ctx, order.id, f.port, 'op-1'), settleForeignCharge(h.ctx, order.id, f.port, 'op-2'),
    ]);
    expect(raced.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const lost = raced.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    expect(lost.reason).toMatchObject({ status: 409, code: 'INSPECTION_WRONG_STATUS' });
    expect(settled(h)).toHaveLength(1);

    // The buyer accepts again while the chain is read: the compare-and-set on QUOTED loses, nothing is cancelled.
    const h2 = harness();
    const { order: q, f: f2 } = await stuckQuoted(h2);
    f2.chargedFee.mockImplementationOnce(async () => { h2.orders[0].status = 'ACCEPTED'; return drained; });
    expect(await refusal(settleForeignCharge(h2.ctx, q.id, f2.port, 'op'))).toMatchObject({ status: 409, code: 'INSPECTION_WRONG_STATUS' });
    expect(h2.orders[0].status).toBe('ACCEPTED');
    expect(settled(h2)).toHaveLength(0);
  });

  it('lets the eraser go on, and the milestone be waived or ordered again like after any cancellation', async () => {
    const h = harness();
    const { order, f } = await stuckAccepted(h);
    const owed = () => owedBeforeErase({ orders: h.orders, topUps: [] });
    expect(owed()).toBe('an inspection order is still open');
    await settleForeignCharge(h.ctx, order.id, f.port, 'op');
    expect(owed()).toBeNull();
    // The release gate reads it as any cancelled order: the milestone waits for an inspection or a waiver.
    expect(inspectionReleaseRefusal(milestone(), h.orders)?.code).toBe('INSPECTION_OUTSTANDING');
    // Ordered again: the next charge slot, never the spent one.
    const next = await reopen(h.ctx, DEAL, milestone(), 'buyer-1');
    expect(next).toMatchObject({ status: 'REQUESTED', chargeSlot: 1, reinspectionOf: order.id });

    // Or waived: nothing live is left to wait on, and the gate opens.
    const h2 = harness();
    const { order: o2, f: f2 } = await stuckAccepted(h2);
    expect((await refusal(waive(h2.ctx, DEAL, milestone(), 'buyer-1', f2.port))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    await settleForeignCharge(h2.ctx, o2.id, f2.port, 'op');
    await waive(h2.ctx, DEAL, milestone(), 'buyer-1', f2.port);
    expect(h2.types()).toContain('INSPECTION_WAIVED');
    expect(inspectionReleaseRefusal(milestone({ inspectionWaivedAt: NOW }), h2.orders)).toBeNull();
  });
});

describe('cancelling an accepted order whose charge is not confirmed', () => {
  it('is refused: what the fund paid, so what is owed back, is not yet known', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new Error('timeout'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '0', null))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.orders[0].status).toBe('ACCEPTED');
  });
});

describe('waiving, hardened', () => {
  it('still audits the waiver once when the order cannot be cancelled, and says so', async () => {
    const h = harness();
    const logged: unknown[] = [];
    h.ctx.logError = (d) => { logged.push(d); };
    const { order } = await quoted(h);
    const real = h.ctx.store.updateOrder;
    h.ctx.store.updateOrder = async (i, from, patch) => (patch.status === 'CANCELLED' ? null : real(i, from, patch));
    await waive(h.ctx, DEAL, milestone(), 'buyer-1', null);
    expect(h.types().filter((t) => t === 'INSPECTION_WAIVED')).toHaveLength(1);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_WAIVE_CANCEL_FAILED', payload: { orderId: order.id } });
    expect(logged).toHaveLength(1);
    expect(h.waived).toHaveLength(1);
  });

  it('audits once when two waivers race', async () => {
    const h = harness();
    await quoted(h);
    await Promise.all([waive(h.ctx, DEAL, milestone(), 'buyer-1', null), waive(h.ctx, DEAL, milestone(), 'buyer-1', null)]);
    expect(h.types().filter((t) => t === 'INSPECTION_WAIVED')).toHaveLength(1);
  });

  it('is refused while the open order is accepted with its charge unconfirmed', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new Error('timeout'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect((await refusal(waive(h.ctx, DEAL, milestone(), 'buyer-1', null))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
    expect(h.waived).toEqual([]);
  });
});

describe('hardening', () => {
  it('takes no file on an accepted order whose charge is unconfirmed', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new Error('timeout'));
    f.chargeExecuted.mockRejectedValueOnce(new Error('rpc down'));
    await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect((await refusal(addFile(h.ctx, order.id, file('PHOTO'), 'op'))).code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
  });

  it('leaves the failed order REPORTED when the new one cannot be opened', async () => {
    const h = harness();
    await reported(h, 'FAIL');
    // Eight cancelled orders more on the milestone: nine in all, the slots are used up.
    for (let i = 1; i <= 8; i++) {
      h.orders.unshift({ ...h.orders[0], id: `old-${i}`, chargeSlot: i + 100, status: 'CANCELLED', verdict: null });
    }
    h.orders.push(h.orders.splice(h.orders.findIndex((o) => o.verdict === 'FAIL'), 1)[0]);
    expect((await refusal(reopen(h.ctx, DEAL, milestone(), 'buyer-1'))).message).toMatch(/9 inspection orders/);
    expect(h.orders.find((o) => o.verdict === 'FAIL')?.status).toBe('REPORTED');
    expect(h.types()).not.toContain('INSPECTION_CLOSED');
  });

  it('applies and audits a racing second acceptance with reserve once, and bounds the note', async () => {
    const h = harness();
    const order = await reported(h, 'CONDITIONAL');
    expect((await refusal(acceptWithReserve(h.ctx, order.id, 'buyer-1', 'x'.repeat(1001)))).status).toBe(400);
    const settled = await Promise.allSettled([
      acceptWithReserve(h.ctx, order.id, 'buyer-1', ' ok '), acceptWithReserve(h.ctx, order.id, 'buyer-1', 'ok'),
    ]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(h.types().filter((t) => t === 'INSPECTION_CONDITIONAL_ACCEPTED')).toHaveLength(1);
    expect(h.events.at(-1)?.payload.reserve).toBe('ok');
  });
});
