import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { putBlob } from '../blob-store';
import { LocalKeyService, resetKeyService, setDealSecrets, setKeyService } from '../crypto';
import { sealedUnderPlatformKey } from '../doc-crypto.fixture';
import { registerInspectionRoutes, seqParam, type InspectionRouteDeps } from './routes';
import type { InspectionFileRow, InspectionOrder, InspectionStore, NewFile } from './types';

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

describe("SettlX's settlement of an order whose charge nonce paid someone else", () => {
  const DEAL_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const ORDER_ID = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';

  function app(onChain: { used: boolean; charge: unknown }, opts: { securex?: boolean; settlx?: boolean; flagged?: boolean } = {}) {
    const { securex = true, settlx = true, flagged = true } = opts;
    const server = Fastify();
    const order = {
      id: ORDER_ID, dealId: DEAL_ID, milestoneSeq: 2, chargeSlot: 0, provider: 'manual', status: 'ACCEPTED', verdict: null,
      acceptedOfferId: 'offer-1', feeAmount: null, chargeTx: null, conditionalAcceptedAt: null, cancellationFee: null,
      refundDue: null, refundPaidAt: null, refundRef: null,
    } as unknown as InspectionOrder;
    const events: Array<{ eventType: string; payload: any }> = [];
    const store = {
      order: async () => ({ ...order }),
      updateOrder: async (_id: string, from: string[], patch: Record<string, unknown>) => (from.includes(order.status) ? Object.assign(order, patch) && { ...order } : null),
      offers: async () => [], setOfferStatus: async () => {}, results: async () => [], files: async () => [],
    } as unknown as InspectionStore;
    const asked: Array<[number, number]> = [];
    registerInspectionRoutes(server, {
      repo: {
        get: async () => ({ id: DEAL_ID, reference: 'SX-1', state: 'ACTIVE', buyerId: 'buyer-1', sellerId: 'seller-1', fundingCurrency: 'USDC' }),
        getMilestone: async () => ({ seq: 2, title: 'Delivery', inspectionRequired: true, inspectionWaivedAt: null }),
        getAudit: async () => (flagged
          ? [{ eventType: 'INSPECTION_CHARGE_AMOUNT_UNKNOWN', payload: { orderId: ORDER_ID, chargeSlot: 0, foreignPayee: true, chargeTx: '0xdrain' } }]
          : []),
      },
      store,
      ctx: { store, audit: async (_d: string, _a: string, eventType: string, payload: any) => { events.push({ eventType, payload }); }, now: () => new Date() },
      requireAuth: async () => {},
      requireSettlx: async (req: any, reply: any) => {
        if (!settlx) return reply.code(403).send({ error: 'forbidden' });
        req.user = { role: 'OPERATOR', institution: 'SETTLX', userId: 'op-1' };
      },
      loadDealForCaller: async () => null,
      isSecurex: () => securex,
      fund: async () => ({
        chargeExecuted: async (seq: number, slot: number) => { asked.push([seq, slot]); return onChain.used; },
        chargedFee: async () => onChain.charge,
      }),
    } as unknown as InspectionRouteDeps);
    const settle = () => server.inject({ method: 'POST', url: `/v1/inspections/orders/${ORDER_ID}/settle-foreign-charge`, payload: {} });
    return { server, settle, order, events, asked };
  }

  const foreign = { used: true, charge: { foreignPayee: true, txHash: '0xdrain' } };

  it('cancels the order owing nothing once the chain shows the charge paying someone else, and audits its transaction', async () => {
    const a = app(foreign);
    const res = await a.settle();
    await a.server.close();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'CANCELLED', feeAmount: null, refundDue: null, cancellationFee: null });
    expect(a.asked).toEqual([[2, 0]]);
    expect(a.events).toEqual([
      { eventType: 'INSPECTION_FOREIGN_CHARGE_SETTLED', payload: { orderId: ORDER_ID, from: 'ACCEPTED', chargeSlot: 0, chargeTx: '0xdrain' } },
    ]);
  });

  it('is refused unless the order really is foreign-payee', async () => {
    for (const onChain of [{ used: false, charge: null }, { used: true, charge: null }]) {
      const a = app(onChain);
      const res = await a.settle();
      await a.server.close();
      expect(res.statusCode).toBe(409);
      expect(res.json().code).toBe('INSPECTION_NOT_FOREIGN_PAYEE');
      expect(a.order.status).toBe('ACCEPTED');
      expect(a.events).toEqual([]);
    }
  });

  it('is refused when the charge paid the SettlX seat', async () => {
    const a = app({ used: true, charge: { fee: '450.00', txHash: '0xseat' } });
    const res = await a.settle();
    await a.server.close();
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('INSPECTION_CHARGE_TO_SETTLX');
    expect(a.order.status).toBe('ACCEPTED');
  });

  it('settles once when two operators press it together', async () => {
    const a = app(foreign);
    const [r1, r2] = await Promise.all([a.settle(), a.settle()]);
    await a.server.close();
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([200, 409]);
    expect([r1, r2].find((r) => r.statusCode === 409)!.json().code).toBe('INSPECTION_WRONG_STATUS');
    expect(a.events.filter((e) => e.eventType === 'INSPECTION_FOREIGN_CHARGE_SETTLED')).toHaveLength(1);
  });

  it('is for SettlX operators only, on SecureX deals only', async () => {
    const outsider = app(foreign, { settlx: false });
    expect((await outsider.settle()).statusCode).toBe(403);
    await outsider.server.close();
    const stellar = app(foreign, { securex: false });
    const res = await stellar.settle();
    await stellar.server.close();
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('INSPECTION_NEEDS_SECUREX');
    expect(outsider.order.status).toBe('ACCEPTED');
    expect(stellar.order.status).toBe('ACCEPTED');
  });

  it('tells the console whether the order is flagged foreign-payee, as a yes or no, never the payee', async () => {
    const flagged = app(foreign);
    const res = await flagged.server.inject({ method: 'GET', url: `/v1/inspections/orders/${ORDER_ID}` });
    expect(res.statusCode).toBe(200);
    expect(res.json().foreignPayee).toBe(true);
    // Once settled the order is over: nothing is left to settle.
    await flagged.settle();
    expect((await flagged.server.inject({ method: 'GET', url: `/v1/inspections/orders/${ORDER_ID}` })).json().foreignPayee).toBe(false);
    await flagged.server.close();
    const plain = app(foreign, { flagged: false });
    expect((await plain.server.inject({ method: 'GET', url: `/v1/inspections/orders/${ORDER_ID}` })).json().foreignPayee).toBe(false);
    await plain.server.close();
  });
});

describe('an inspection on a deal in BTC', () => {
  const ORDER = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';
  const ask = async (currency: string | null, method: 'GET' | 'POST', path: string) => {
    const deal = { id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', state: 'ACTIVE', buyerId: 'buyer-1', sellerId: 'seller-1', rail: 'CRYPTO', currency, fundingCurrency: currency ?? 'USDC' };
    const touched: string[] = [];
    const app = Fastify();
    const store = { order: async () => { touched.push('order'); return null; } } as unknown as InspectionStore;
    registerInspectionRoutes(app, {
      repo: { getMilestone: async () => { touched.push('milestone'); return null; } },
      store, ctx: { store, audit: async () => {}, now: () => new Date() },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: 'buyer-1' }; }, requireSettlx: async () => {},
      loadDealForCaller: async () => deal, isSecurex: () => true,
      fund: async () => { touched.push('fund'); throw new Error('no fund is read'); },
      gateSecurexApproval: async () => { touched.push('signature'); return false; },
    } as unknown as InspectionRouteDeps);
    const res = await app.inject({ method, url: `/v1/deals/${deal.id}${path}`, ...(method === 'POST' ? { payload: {} } : {}) });
    await app.close();
    return { status: res.statusCode, code: res.json().code, touched };
  };
  const STEPS = [
    ['GET', `/inspections/orders/${ORDER}/offers/o1/sign`],
    ['POST', `/inspections/orders/${ORDER}/offers/o1/accept`],
    ['POST', '/milestones/1/inspection/reopen'],
  ] as const;

  it.each(STEPS)('%s %s is refused before an order, a signature or the fund is touched', async (method, path) => {
    expect(await ask('BTC', method, path)).toEqual({ status: 409, code: 'CURRENCY_NOT_SUPPORTED', touched: [] });
  });

  it.each(STEPS)('%s %s goes on as before for a deal in USD', async (method, path) => {
    const r = await ask(null, method, path);
    expect(r.status).toBe(404);
    expect(r.touched).toHaveLength(1);
  });
});

describe("an inspection file's own key, tied to its deal", () => {
  const DEAL_ID = randomUUID();
  const ORDER_ID = randomUUID();
  const PHOTO = Buffer.from('a photograph of twenty tonnes of cashew nuts');
  const ENV = ['DOC_STORAGE', 'DOC_STORAGE_PATH', 'DOC_ENCRYPTION_KEY'] as const;
  const saved = ENV.map((k) => [k, process.env[k]] as const);
  let root: string;
  let files: InspectionFileRow[];
  let secret: Buffer | 'erased';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'settlx-insp-'));
    process.env.DOC_STORAGE = 'local';
    process.env.DOC_STORAGE_PATH = root;
    process.env.DOC_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    files = [];
    secret = randomBytes(32);
    setKeyService(new LocalKeyService(randomBytes(32)));
    setDealSecrets({ secretFor: async (id) => (id === DEAL_ID ? secret : null) });
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    setDealSecrets(null);
    resetKeyService();
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  });

  async function ask(method: 'GET' | 'POST', url: string) {
    const app = Fastify();
    const order = { id: ORDER_ID, dealId: DEAL_ID, milestoneSeq: 1, status: 'SCHEDULED', chargeTx: '0xc' } as unknown as InspectionOrder;
    const store = {
      order: async () => ({ ...order }),
      file: async (id: string) => files.find((f) => f.id === id) ?? null,
      insertFile: async (f: NewFile) => { const row = { ...f, version: 1, createdAt: new Date() }; files.push(row); return row; },
    } as unknown as InspectionStore;
    registerInspectionRoutes(app, {
      repo: {}, store, ctx: { store, audit: async () => {}, now: () => new Date() },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: 'buyer-1' }; },
      requireSettlx: async (req: any) => {
        req.user = { role: 'OPERATOR', institution: 'SETTLX', userId: 'op-1' };
        req.file = async () => ({ filename: 'photo.jpg', toBuffer: async () => PHOTO });
      },
      loadDealForCaller: async (_req: any, _reply: any, id: string) => ({ id, buyerId: 'buyer-1', sellerId: 'seller-1' }),
      contentDisposition: () => 'attachment',
    } as unknown as InspectionRouteDeps);
    const res = await app.inject({ method, url });
    await app.close();
    return res;
  }
  const upload = () => ask('POST', `/v1/inspections/orders/${ORDER_ID}/files?kind=PHOTO`);
  const read = (id: string) => ask('GET', `/v1/inspections/files/${id}`);

  it('is made at upload, kept with the row and never shown, and opens the file for the parties', async () => {
    const up = await upload();
    expect(up.statusCode).toBe(201);
    expect(files[0].wrappedKey).toMatch(/^d1\./);
    expect(up.json().id).toBe(files[0].id);
    for (const k of ['wrappedKey', 'iv', 'authTag', 'storageRef']) expect(up.json()).not.toHaveProperty(k);
    const got = await read(files[0].id);
    expect(got.statusCode).toBe(200);
    expect(got.rawPayload).toEqual(PHOTO);
  });

  it('does not open the file moved to another deal, nor once its deal is erased', async () => {
    await upload();
    const own = files[0];
    files[0] = { ...own, dealId: randomUUID() };
    expect((await read(own.id)).statusCode).toBe(502);
    files[0] = own;
    secret = 'erased';
    expect((await read(own.id)).statusCode).toBe(502);
  });

  it('still opens a file stored before files had their own keys', async () => {
    const { ciphertext, ...old } = sealedUnderPlatformKey(PHOTO);
    const id = randomUUID();
    files.push({
      id, orderId: ORDER_ID, dealId: DEAL_ID, kind: 'PHOTO', filename: 'old.jpg', storageRef: await putBlob(ciphertext), ...old, wrappedKey: null,
      version: 1, uploadedBy: 'op', createdAt: new Date(),
    });
    expect((await read(id)).rawPayload).toEqual(PHOTO);
  });
});

describe("a deal's inspection orders", () => {
  it("list their files without what opens them", async () => {
    const DEAL_ID = randomUUID();
    const order = { id: 'order-1', dealId: DEAL_ID, milestoneSeq: 1, status: 'REPORTED' } as unknown as InspectionOrder;
    const row = { id: 'f-1', filename: 'photo.jpg', storageRef: 'file:x', iv: 'iv', authTag: 'tag', wrappedKey: 'd1.k', sha256: 'ab' };
    const store = { ordersOf: async () => [order], offers: async () => [], results: async () => [], files: async () => [row] } as unknown as InspectionStore;
    const app = Fastify();
    registerInspectionRoutes(app, {
      repo: { listMilestones: async () => [] }, store, ctx: { store, audit: async () => {}, now: () => new Date() },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: 'buyer-1' }; }, requireSettlx: async () => {},
      loadDealForCaller: async () => ({ id: DEAL_ID, buyerId: 'buyer-1', sellerId: 'seller-1', fundingCurrency: 'USDC' }),
    } as unknown as InspectionRouteDeps);
    const res = await app.inject({ method: 'GET', url: `/v1/deals/${DEAL_ID}/inspections` });
    await app.close();
    expect(res.json().orders[0].files).toEqual([{ id: 'f-1', filename: 'photo.jpg', sha256: 'ab' }]);
  });
});
