import Fastify from 'fastify';
import { registerB2bRoutes, type B2bRouteDeps } from './routes';

const USER = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';

function trader(over: { trader?: boolean; kyc?: boolean; openPairs?: number; stepUp?: boolean } = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const deps = {
    repo: {
      customerByUserId: async (id: string) => (id === USER ? { userId: USER, mode: 'SECURE', rails: 'CRYPTO', party: 'SELLER', trader: over.trader ?? false } : null),
      isKycApproved: async () => over.kyc ?? true,
      openPairCountOfTrader: async () => over.openPairs ?? 0,
      setCustomerTrader: async (id: string, v: boolean) => { calls.push(['setCustomerTrader', id, v]); },
      recordAudit: async (dealId: string | null, actor: string, type: string, payload: unknown) => { calls.push(['audit', dealId, actor, type, payload]); },
    },
    requireAuth: async () => {},
    requireSettlx: async (req: any) => { req.user = { role: 'OPERATOR', institution: 'SETTLX', sub: 'op-1' }; },
    requireStepUp: async (_req: any, _reply: any, op: unknown) => { calls.push(['stepUp', op]); return over.stepUp ?? true; },
    personView: async (id: string) => ({ person: { userId: id }, trader: true }),
  } as unknown as B2bRouteDeps;
  return { deps, calls };
}

async function put(deps: B2bRouteDeps, body: unknown, userId = USER) {
  const app = Fastify();
  registerB2bRoutes(app, deps);
  const res = await app.inject({ method: 'PUT', url: `/v1/admin/people/${userId}/trader`, payload: body as any });
  await app.close();
  return res;
}

describe('PUT /v1/admin/people/:userId/trader', () => {
  it('grants the status with a step-up, records the change and answers the person', async () => {
    const t = trader();
    const res = await put(t.deps, { trader: true });
    expect(res.statusCode).toBe(200);
    expect(t.calls).toEqual([
      ['stepUp', { op: 'admin-trader', userId: USER, trader: 'true' }],
      ['setCustomerTrader', USER, true],
      ['audit', null, 'op-1', 'CUSTOMER_TRADER_CHANGED', { userId: USER, from: false, to: true }],
    ]);
    expect(res.json().person.userId).toBe(USER);
  });

  it('refuses a grant without approved KYC, before any step-up', async () => {
    const t = trader({ kyc: false });
    const res = await put(t.deps, { trader: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('TRADER_KYC_REQUIRED');
    expect(t.calls).toEqual([]);
  });

  it('refuses a revocation while a pair is open', async () => {
    const t = trader({ trader: true, openPairs: 2 });
    const res = await put(t.deps, { trader: false });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('TRADER_HAS_OPEN_PAIRS');
  });

  it('changes and records nothing when the status is already that', async () => {
    const t = trader({ trader: true });
    expect((await put(t.deps, { trader: true })).statusCode).toBe(200);
    expect(t.calls).toEqual([]);
  });

  it('stops when the step-up is not given', async () => {
    const t = trader({ stepUp: false });
    await put(t.deps, { trader: true });
    expect(t.calls.map((c) => c[0])).toEqual(['stepUp']);
  });

  it('answers 400 for anything but a boolean, 404 for no customer', async () => {
    expect((await put(trader().deps, { trader: 'yes' })).statusCode).toBe(400);
    expect((await put(trader().deps, { trader: true }, '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91')).statusCode).toBe(404);
  });
});
