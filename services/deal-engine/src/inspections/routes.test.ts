import Fastify from 'fastify';
import { registerInspectionRoutes, seqParam, type InspectionRouteDeps } from './routes';
import type { InspectionOrder, InspectionStore } from './types';

describe("a milestone's number in an inspection route", () => {
  it('is a whole number from 1 to 99', () => {
    expect(seqParam('1')).toBe(1);
    expect(seqParam('2')).toBe(2);
    expect(seqParam('99')).toBe(99);
  });

  it('is refused otherwise, rather than reaching the repository as NaN', () => {
    for (const raw of ['0', '100', '1.5', '-1', 'abc', '', ' 2', '2 ', '0x2', '1e1', undefined]) expect(seqParam(raw)).toBeNull();
  });
});

describe("the refund's bank reference in a deal's inspection orders", () => {
  const DEAL = { id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', buyerId: 'buyer-1', sellerId: 'seller-1', fundingCurrency: 'USDC' };
  const order = {
    id: 'order-1', dealId: DEAL.id, milestoneSeq: 1, status: 'CANCELLED', verdict: null, conditionalAcceptedAt: null,
    refundDue: '300.00', refundPaidAt: new Date('2026-11-20T10:00:00Z'), refundRef: 'SEPA-2026-118',
  } as unknown as InspectionOrder;

  async function ordersSeenBy(user: Record<string, unknown>) {
    const app = Fastify();
    const store = {
      ordersOf: async () => [{ ...order }], offers: async () => [], results: async () => [], files: async () => [],
    } as unknown as InspectionStore;
    registerInspectionRoutes(app, {
      repo: { listMilestones: async () => [] },
      store,
      ctx: { store, audit: async () => {}, now: () => new Date() },
      requireAuth: async (req: any) => { req.user = user; },
      requireSettlx: async () => {},
      loadDealForCaller: async () => DEAL,
    } as unknown as InspectionRouteDeps);
    const res = await app.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/inspections` });
    await app.close();
    expect(res.statusCode).toBe(200);
    return res.json().orders as Array<{ refundRef: string | null; refundPaidAt: string | null }>;
  }

  it('is shown to the buyer and to SettlX', async () => {
    expect((await ordersSeenBy({ role: 'CUSTOMER', userId: 'buyer-1' }))[0].refundRef).toBe('SEPA-2026-118');
    expect((await ordersSeenBy({ role: 'OPERATOR', institution: 'SETTLX', userId: 'op-1' }))[0].refundRef).toBe('SEPA-2026-118');
  });

  it('is withheld from the seller, who still sees that the refund was paid', async () => {
    const [seen] = await ordersSeenBy({ role: 'CUSTOMER', userId: 'seller-1' });
    expect(seen.refundRef).toBeNull();
    expect(seen.refundPaidAt).toBe('2026-11-20T10:00:00.000Z');
  });
});

describe("the operator's close of a conditional result the buyer has not answered", () => {
  const DEAL_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const ORDER_ID = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';

  async function close(dealState: string) {
    const app = Fastify();
    const order = {
      id: ORDER_ID, dealId: DEAL_ID, milestoneSeq: 1, status: 'REPORTED', verdict: 'CONDITIONAL', conditionalAcceptedAt: null,
      refundRef: null,
    } as unknown as InspectionOrder;
    const store = {
      order: async () => ({ ...order }),
      updateOrder: async (_id: string, from: string[], patch: Record<string, unknown>) => (from.includes(order.status) ? Object.assign(order, patch) && { ...order } : null),
      offers: async () => [], results: async () => [], files: async () => [],
    } as unknown as InspectionStore;
    registerInspectionRoutes(app, {
      repo: {
        get: async () => ({ id: DEAL_ID, state: dealState, buyerId: 'buyer-1', sellerId: 'seller-1', fundingCurrency: 'USDC' }),
        getMilestone: async () => ({ seq: 1, inspectionWaivedAt: null }),
      },
      store,
      ctx: { store, audit: async () => {}, now: () => new Date() },
      requireAuth: async () => {},
      requireSettlx: async (req: any) => { req.user = { role: 'OPERATOR', institution: 'SETTLX', userId: 'op-1' }; },
      loadDealForCaller: async () => null,
    } as unknown as InspectionRouteDeps);
    const res = await app.inject({ method: 'POST', url: `/v1/inspections/orders/${ORDER_ID}/close`, payload: {} });
    await app.close();
    return res;
  }

  it('is refused while the deal is live', async () => {
    for (const state of ['ACTIVE', 'DISPUTED']) {
      const res = await close(state);
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('INSPECTION_CONDITIONAL_UNANSWERED');
    }
  });

  it('closes the order once the deal was refunded or settled: the release that would close it never comes', async () => {
    for (const state of ['REFUNDED', 'COMPLETED', 'RELEASED']) {
      const res = await close(state);
      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe('CLOSED');
    }
  });
});

describe("the operator's cancellation of an order handed back after an acceptance", () => {
  const DEAL_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const ORDER_ID = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';

  async function cancel(nonceUsed: boolean, charged: { fee: string; txHash: string } | null = null) {
    const app = Fastify();
    const order = {
      id: ORDER_ID, dealId: DEAL_ID, milestoneSeq: 1, chargeSlot: 0, provider: 'manual', status: 'QUOTED', verdict: null,
      feeAmount: null, chargeTx: null, conditionalAcceptedAt: null, refundDue: null, refundRef: null,
    } as unknown as InspectionOrder;
    const store = {
      order: async () => ({ ...order }),
      updateOrder: async (_id: string, from: string[], patch: Record<string, unknown>) => (from.includes(order.status) ? Object.assign(order, patch) && { ...order } : null),
      offers: async () => [], setOfferStatus: async () => {}, results: async () => [], files: async () => [],
    } as unknown as InspectionStore;
    const asked: Array<[number, number]> = [];
    registerInspectionRoutes(app, {
      repo: { get: async () => ({ id: DEAL_ID, state: 'ACTIVE', buyerId: 'buyer-1', sellerId: 'seller-1', fundingCurrency: 'USDC' }) },
      store,
      ctx: { store, audit: async () => {}, now: () => new Date() },
      requireAuth: async () => {},
      requireSettlx: async (req: any) => { req.user = { role: 'OPERATOR', institution: 'SETTLX', userId: 'op-1' }; },
      loadDealForCaller: async () => null,
      isSecurex: () => true,
      fund: async () => ({
        chargeExecuted: async (seq: number, slot: number) => { asked.push([seq, slot]); return nonceUsed; },
        chargedFee: async () => charged,
      }),
    } as unknown as InspectionRouteDeps);
    const res = await app.inject({ method: 'POST', url: `/v1/inspections/orders/${ORDER_ID}/cancel`, payload: {} });
    await app.close();
    return { res, asked };
  }

  // Its charge may have landed after the hand-back: cancelled as free, what the fund paid would be owed by no one.
  it("asks the escrow about the order's charge nonce, and is refused while it is used and what it took cannot be read", async () => {
    const { res, asked } = await cancel(true);
    expect(asked).toEqual([[1, 0]]);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('INSPECTION_CHARGE_UNCONFIRMED');
  });

  it('records the charge the chain shows when the nonce is used, and owes it all back', async () => {
    const { res } = await cancel(true, { fee: '450.00', txHash: '0xlate' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'CANCELLED', chargeTx: '0xlate', feeAmount: '450.00', refundDue: '450.00' });
  });

  it('cancels it as free while the nonce is unused', async () => {
    const { res } = await cancel(false);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'CANCELLED', refundDue: null });
  });
});
