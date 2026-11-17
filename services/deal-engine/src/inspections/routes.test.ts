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
