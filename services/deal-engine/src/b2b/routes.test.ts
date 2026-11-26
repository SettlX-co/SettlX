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

describe('POST /v1/deals/:id/purchase', () => {
  const SALE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const SALE = {
    id: SALE_ID, state: 'PROPOSED', settlementChain: 'securex', buyerId: 'end-buyer', sellerId: 'trader',
    rail: 'CRYPTO', currency: null, bankId: null, totalAmount: '1000.00', feeBps: 200, b2bFeeBps: 0,
    fundingCurrency: 'USDC', payoutCurrency: 'USDC', timelockWindowSecs: 2592000, sellerCountry: 'FR',
    hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR', productType: 'AGRI', assetDescription: 'cashew',
  };

  const SUPPLIER = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c92';

  function world(over: { trader?: boolean; linkOk?: boolean; sale?: Record<string, unknown>; milestonesFail?: boolean; auditFails?: boolean } = {}) {
    const calls: Array<[string, ...unknown[]]> = [];
    const deps = {
      repo: {
        listMilestones: async () => [{ seq: 1, pct: 60, title: 'Loaded' }, { seq: 2, pct: 40, title: 'Delivered' }],
        liveLinkOfSale: async () => null,
        isTrader: async () => over.trader ?? true,
        customerByUserId: async (id: string) => (id === SUPPLIER ? { userId: SUPPLIER, mode: 'SECURE', rails: 'CRYPTO', party: 'SELLER', trader: false } : null),
        invitesFor: async () => new Map(),
        listBankAccounts: async () => [],
        listContacts: async () => [{ userId: SUPPLIER, country: 'CI' }],
        getFeeSettings: async () => ({ dealFeeSecureBps: 200, dealFeePublicBps: 100, b2bFeeBps: 100 }),
        create: async (input: any, opts?: unknown) => { calls.push(['create', input, opts]); return { id: 'purchase-1', ...input }; },
        createPurchaseMilestones: async (id: string, lines: any[]) => {
          if (over.milestonesFail) throw new Error('milestones failed');
          calls.push(['milestones', id, lines.map((l) => [l.seq, l.amount, l.pct])]);
        },
        queueInviteEmailsForDeal: async (deal: any) => { calls.push(['queueInvite', deal.id]); },
        linkPurchase: async (i: unknown) => { calls.push(['link', i]); return over.linkOk ?? true; },
        cancelDeal: async (id: string) => { calls.push(['cancel', id]); },
        recordAudit: async (dealId: string | null, _a: string, type: string) => {
          if (over.auditFails) throw new Error('audit down');
          calls.push(['audit', dealId, type]);
        },
        get: async () => ({ id: 'purchase-1', state: 'DRAFT' }),
      },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: 'trader', party: 'SELLER', sub: 'c-1' }; },
      requireSettlx: async () => {},
      requireStepUp: async () => true,
      personView: async () => ({}),
      loadDealForCaller: async () => ({ ...SALE, ...over.sale }),
      decimals: async () => 6,
      newReference: () => 'SX-261124-TEST',
      emptyContext: {},
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }

  async function post(deps: B2bRouteDeps, body: unknown) {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({ method: 'POST', url: `/v1/deals/${SALE_ID}/purchase`, payload: body as any });
    await app.close();
    return res;
  }

  const BODY = { supplierId: SUPPLIER, amounts: [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }] };

  it('creates the private purchase in DRAFT, its milestones from the amounts, and links it with the 1% fee', async () => {
    const w = world();
    const res = await post(w.deps, BODY);
    expect(res.statusCode).toBe(201);
    const create = w.calls.find((c) => c[0] === 'create')![1] as any;
    expect(create).toMatchObject({
      buyerId: 'trader', sellerId: SUPPLIER, privacy: 'SECURE', rail: 'CRYPTO', feeBps: 0, totalAmount: '850.00',
      settlementChain: 'securex', b2bRole: 'PURCHASE', fundingCurrency: 'USDC', payoutCurrency: 'USDC',
    });
    expect(create.chain).toBeUndefined();
    expect(w.calls.find((c) => c[0] === 'milestones')).toEqual(['milestones', 'purchase-1', [[1, '500.00', 59], [2, '350.00', 41]]]);
    expect(w.calls.find((c) => c[0] === 'link')![1]).toEqual({ saleId: SALE_ID, purchaseId: 'purchase-1', traderId: 'trader', b2bFeeBps: 100 });
    expect(w.calls).toContainEqual(['audit', null, 'B2B_LINKED']);
  });

  it('refuses a caller who is not a trader with TRADER_REQUIRED and creates nothing', async () => {
    const w = world({ trader: false });
    const res = await post(w.deps, BODY);
    expect(res.json().code).toBe('TRADER_REQUIRED');
    expect(w.calls).toEqual([]);
  });

  it('refuses an amount above its tranche with B2B_MARGIN_NEGATIVE', async () => {
    const res = await post(world().deps, { ...BODY, amounts: [{ seq: 1, amount: '700.00' }, { seq: 2, amount: '350.00' }] });
    expect(res.json().code).toBe('B2B_MARGIN_NEGATIVE');
  });

  it('refuses to buy for a purchase deal (its seller, the supplier, is a trader too) and creates nothing', async () => {
    const w = world({ sale: { b2bRole: 'PURCHASE' } });
    const res = await post(w.deps, BODY);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('B2B_SALE_NOT_LINKABLE');
    expect(w.calls).toEqual([]);
  });

  it('cancels the purchase it made when the sale was linked or moved on meanwhile', async () => {
    const w = world({ linkOk: false });
    const res = await post(w.deps, BODY);
    expect(res.json().code).toBe('B2B_SALE_NOT_LINKABLE');
    expect(w.calls).toContainEqual(['cancel', 'purchase-1']);
  });

  // The invitation email of an invited supplier names this purchase, so it goes out only once the purchase can no
  // longer be cancelled by the route: after the link stands (D4, review I-3).
  it('queues the invitation email of an invited supplier only after the link stands, never inside create', async () => {
    const w = world();
    expect((await post(w.deps, BODY)).statusCode).toBe(201);
    expect(w.calls.find((c) => c[0] === 'create')![2]).toEqual({ queueInviteEmail: false });
    const names = w.calls.map((c) => c[0]);
    expect(names).toContain('queueInvite');
    expect(names.indexOf('queueInvite')).toBeGreaterThan(names.indexOf('link'));
    // Before the audit write: once the link stands the purchase is live, and an audit failure must not skip the email.
    expect(names.indexOf('queueInvite')).toBeLessThan(names.lastIndexOf('audit'));
  });

  it('an audit failure after the link does not skip the email of a purchase that is live', async () => {
    const w = world({ auditFails: true });
    await post(w.deps, BODY);
    expect(w.calls.map((c) => c[0])).toContain('queueInvite');
  });

  it('queues nothing for a purchase the route cancels after losing the link race', async () => {
    const w = world({ linkOk: false });
    await post(w.deps, BODY);
    expect(w.calls.map((c) => c[0])).not.toContain('queueInvite');
  });

  it('queues nothing when the purchase milestones cannot be written', async () => {
    const w = world({ milestonesFail: true });
    expect((await post(w.deps, BODY)).statusCode).toBe(500);
    expect(w.calls.map((c) => c[0])).not.toContain('queueInvite');
  });
});

// The trader's rider signature, given at acceptance, is over the purchase amounts as they were then: once the sale has
// left PROPOSED they cannot change, so the table rebuilt at funding (b2b/rider.ts) is the one the trader signed.
describe('PUT /v1/deals/:id/purchase', () => {
  const SALE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';

  function world(saleState: string) {
    const calls: unknown[] = [];
    const deps = {
      repo: {
        liveLinkOfSale: async () => ({ state: 'LINKED', purchaseDealId: 'purchase-1' }),
        listMilestones: async () => [{ seq: 1, pct: 60, title: 'Loaded' }, { seq: 2, pct: 40, title: 'Delivered' }],
        replacePurchaseAmounts: async (...a: unknown[]) => { calls.push(a); return true; },
        get: async () => ({ id: 'purchase-1', state: 'DRAFT' }),
      },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: 'trader', party: 'SELLER', sub: 'c-1' }; },
      requireSettlx: async () => {}, requireStepUp: async () => true, personView: async () => ({}),
      loadDealForCaller: async () => ({
        id: SALE_ID, state: saleState, settlementChain: 'securex', buyerId: 'end-buyer', sellerId: 'trader', rail: 'CRYPTO',
        totalAmount: '1000.00', feeBps: 200, b2bRole: 'SALE',
      }),
      decimals: async () => 6, newReference: () => 'r', emptyContext: {},
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }
  async function put(deps: B2bRouteDeps) {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({
      method: 'PUT', url: `/v1/deals/${SALE_ID}/purchase`,
      payload: { amounts: [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }] },
    });
    await app.close();
    return res;
  }

  it('changes the amounts of a sale still PROPOSED', async () => {
    const w = world('PROPOSED');
    expect((await put(w.deps)).statusCode).toBe(200);
    expect(w.calls).toHaveLength(1);
  });

  it('refuses once the sale is past PROPOSED, before anything is written', async () => {
    for (const state of ['ACCEPTED', 'ACTIVE', 'DISPUTED', 'SETTLED']) {
      const w = world(state);
      const res = await put(w.deps);
      expect(res.statusCode).toBe(409);
      expect(w.calls).toEqual([]);
    }
  });
});

describe('POST /v1/deals/:id/documents/:docId/forward', () => {
  const PURCHASE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const DOC_ID = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';

  function world(over: { caller?: string; role?: string | null; link?: unknown; copy?: unknown } = {}) {
    const calls: unknown[] = [];
    const deps = {
      repo: {
        linkOfPurchase: async () => (over.link === undefined ? { saleDealId: 'sale-1', state: 'ACTIVE' } : over.link),
        forwardDocument: async (...a: unknown[]) => { calls.push(a); return over.copy === undefined ? { id: 'copy-1' } : over.copy; },
      },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: over.caller ?? 'trader' }; },
      requireSettlx: async () => {}, requireStepUp: async () => true, personView: async () => ({}),
      loadDealForCaller: async () => ({ id: PURCHASE_ID, buyerId: 'trader', sellerId: 'supplier', b2bRole: over.role === undefined ? 'PURCHASE' : over.role }),
      decimals: async () => 6, newReference: () => 'r', emptyContext: {},
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }
  async function forward(deps: B2bRouteDeps) {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({ method: 'POST', url: `/v1/deals/${PURCHASE_ID}/documents/${DOC_ID}/forward`, payload: {} });
    await app.close();
    return res;
  }

  it('copies the document to the sale for the trader', async () => {
    const w = world();
    const res = await forward(w.deps);
    expect(res.statusCode).toBe(201);
    expect(w.calls).toEqual([[PURCHASE_ID, DOC_ID, 'sale-1', 'trader']]);
  });
  it('is not found for the supplier, for a deal that is not a purchase, for a cancelled link, or a document of another deal', async () => {
    expect((await forward(world({ caller: 'supplier' }).deps)).statusCode).toBe(404);
    expect((await forward(world({ role: null }).deps)).statusCode).toBe(404);
    expect((await forward(world({ link: { saleDealId: 'sale-1', state: 'CANCELLED' } }).deps)).statusCode).toBe(404);
    expect((await forward(world({ copy: null }).deps)).statusCode).toBe(404);
  });
});

describe('POST /v1/deals/:id/milestones/:seq/resolve', () => {
  const PURCHASE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  function world(over: { role?: string; state?: string; stepUp?: boolean } = {}) {
    const calls: Array<[string, ...unknown[]]> = [];
    const deps = {
      repo: {
        get: async () => ({ id: PURCHASE_ID, b2bRole: over.role ?? 'PURCHASE' }),
        getMilestone: async () => ({ seq: 2, state: over.state ?? 'DISPUTED' }),
        resolvePurchaseDispute: async (id: string, seq: number) => { calls.push(['resolve', id, seq]); return 'CLAIMED'; },
        recordAudit: async (dealId: string, _a: string, type: string, payload: unknown) => { calls.push(['audit', dealId, type, payload]); },
      },
      requireAuth: async () => {},
      requireSettlx: async (req: any) => { req.user = { role: 'OPERATOR', institution: 'SETTLX', sub: 'op-1' }; },
      requireStepUp: async (_q: any, r: any, op: unknown) => {
        calls.push(['stepUp', op]);
        if (over.stepUp === false) { r.code(403).send({ error: 'step-up required' }); return false; }
        return true;
      },
      personView: async () => ({}), loadDealForCaller: async () => null, decimals: async () => 6, newReference: () => 'r', emptyContext: {},
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }
  async function resolve(deps: B2bRouteDeps, seq = '2') {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({ method: 'POST', url: `/v1/deals/${PURCHASE_ID}/milestones/${seq}/resolve`, payload: {} });
    await app.close();
    return res;
  }

  it('sets a disputed purchase milestone back, with a step-up, and records it', async () => {
    const w = world();
    const res = await resolve(w.deps);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ seq: 2, state: 'CLAIMED' });
    expect(w.calls).toEqual([
      ['stepUp', { op: 'b2b-resolve', dealId: PURCHASE_ID, milestoneSeq: 2 }],
      ['resolve', PURCHASE_ID, 2],
      ['audit', PURCHASE_ID, 'B2B_DISPUTE_RESOLVED', { seq: 2, to: 'CLAIMED' }],
    ]);
  });
  it('does nothing when the step-up is declined', async () => {
    const w = world({ stepUp: false });
    const res = await resolve(w.deps);
    expect(res.statusCode).toBe(403);
    expect(w.calls).toEqual([['stepUp', { op: 'b2b-resolve', dealId: PURCHASE_ID, milestoneSeq: 2 }]]);
  });
  it('refuses a milestone that is not disputed, before any step-up', async () => {
    const w = world({ state: 'PENDING' });
    expect((await resolve(w.deps)).statusCode).toBe(409);
    expect(w.calls).toEqual([]);
  });
  it('is not found on a deal that is not a purchase, or for a bad milestone number', async () => {
    expect((await resolve(world({ role: 'SALE' }).deps)).statusCode).toBe(404);
    expect((await resolve(world().deps, '0')).statusCode).toBe(400);
  });
});

describe('POST /v1/admin/deals/:id/milestones/:seq/record-release', () => {
  // The escrow released milestone 2 (400 of 1000: the supplier's carve-out to SettlX, the rest to the trader), and its
  // bookkeeping failed afterwards: the supplier is not paid until SettlX records it, as the release routes would have.
  const SALE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const TX = '0x' + 'ab'.repeat(32);
  const MS = [
    { id: 'm1', seq: 1, pct: 60, state: 'RELEASED' },
    { id: 'm2', seq: 2, pct: 40, state: 'ACCEPTED' },
  ];
  function world(over: {
    role?: string | null; ms?: typeof MS; stepUp?: boolean; record?: Error;
    /** The milestones whose release nonce the escrow consumed, or a failed read. */
    spent?: number[] | Error;
    /** Why the named transaction is not this release, or a failed read. */
    tx?: string | null | Error;
  } = {}) {
    const calls: Array<[string, ...unknown[]]> = [];
    const ms = over.ms ?? MS;
    const deps = {
      repo: {
        get: async () => ({ id: SALE_ID, b2bRole: over.role === undefined ? 'SALE' : over.role, totalAmount: '1000.00', escrowContractId: '0xchainsale', settlementChain: 'securex' }),
        listMilestones: async () => ms,
        getMilestone: async (_id: string, seq: number) => ms.find((m) => m.seq === seq) ?? null,
        recordAudit: async (dealId: string | null, actor: string, type: string, payload: unknown) => { calls.push(['audit', dealId, actor, type, payload]); },
      },
      requireAuth: async () => {},
      requireSettlx: async (req: any) => { req.user = { role: 'OPERATOR', institution: 'SETTLX', sub: 'op-1' }; },
      requireStepUp: async (_q: any, r: any, op: unknown) => {
        calls.push(['stepUp', op]);
        if (over.stepUp === false) { r.code(403).send({ error: 'step-up required' }); return false; }
        return true;
      },
      personView: async () => ({}), loadDealForCaller: async () => null, decimals: async () => 6, newReference: () => 'r', emptyContext: {},
      releaseNonceUsed: async (_sale: any, seq: number) => {
        calls.push(['nonce', seq]);
        const spent = over.spent ?? [1, 2];
        if (spent instanceof Error) throw spent;
        return spent.includes(seq);
      },
      releaseTxRefusal: async (_sale: any, seq: number, txHash: string) => {
        calls.push(['tx', seq, txHash]);
        if (over.tx instanceof Error) throw over.tx;
        return over.tx ?? null;
      },
      recordRelease: async (deal: any, m: any, txHash: string) => {
        calls.push(['record', deal.id, { id: m.id, seq: m.seq }, txHash]);
        if (over.record) throw over.record;
      },
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }
  async function post(deps: B2bRouteDeps, seq = '2', body: unknown = { txHash: TX }) {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({ method: 'POST', url: `/v1/admin/deals/${SALE_ID}/milestones/${seq}/record-release`, payload: body as any });
    await app.close();
    return res;
  }

  it("records the release once the escrow spent this milestone's nonce and the transaction is its release, with a step-up, and logs it", async () => {
    const w = world();
    const res = await post(w.deps);
    expect(res.statusCode).toBe(200);
    expect(w.calls).toEqual([
      ['nonce', 2],
      ['tx', 2, TX],
      ['stepUp', { op: 'b2b-record-release', dealId: SALE_ID, milestoneSeq: 2 }],
      ['record', SALE_ID, { id: 'm2', seq: 2 }, TX],
      ['audit', null, 'op-1', 'B2B_RELEASE_RECORDED_BY_OPERATOR', {
        saleDealId: SALE_ID, seq: 2, txHash: TX,
      }],
    ]);
  });

  it('refuses the wrong milestone of equal tranches: the escrow never spent its release nonce', async () => {
    // 50/50, nothing recorded; the escrow released milestone 2 (500). Recording milestone 1 would freeze the pair.
    const half = [{ id: 'm1', seq: 1, pct: 50, state: 'ACCEPTED' }, { id: 'm2', seq: 2, pct: 50, state: 'ACCEPTED' }];
    const w = world({ ms: half, spent: [2] });
    const res = await post(w.deps, '1');
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('B2B_RELEASE_NOT_ON_CHAIN');
    expect(w.calls).toEqual([['nonce', 1]]);
    const right = world({ ms: half, spent: [2] });
    expect((await post(right.deps, '2')).statusCode).toBe(200);
  });

  it("fails closed when the escrow's nonce cannot be read: nothing recorded", async () => {
    const w = world({ spent: new Error('rpc down') });
    expect((await post(w.deps)).statusCode).toBe(502);
    expect(w.calls).toEqual([['nonce', 2]]);
  });

  it('refuses a transaction that is not this release (not mined, reverted, elsewhere, another milestone or deal), before any step-up', async () => {
    const w = world({ tx: "this transaction is not this milestone's release" });
    const res = await post(w.deps);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('B2B_RELEASE_TX_MISMATCH');
    expect(res.json().error).toMatch(/milestone's release/);
    expect(w.calls.map((c) => c[0])).toEqual(['nonce', 'tx']);
  });

  it('fails closed when the transaction cannot be read', async () => {
    const w = world({ tx: new Error('rpc down') });
    expect((await post(w.deps)).statusCode).toBe(502);
    expect(w.calls.map((c) => c[0])).toEqual(['nonce', 'tx']);
  });

  it('refuses a milestone already recorded as released, before reading the chain', async () => {
    const w = world();
    expect((await post(w.deps, '1')).statusCode).toBe(409);
    expect(w.calls).toEqual([]);
  });

  it('records nothing when the step-up is declined', async () => {
    const w = world({ stepUp: false });
    expect((await post(w.deps)).statusCode).toBe(403);
    expect(w.calls.map((c) => c[0])).toEqual(['nonce', 'tx', 'stepUp']);
  });

  it('answers 502 and writes no audit when the bookkeeping fails again', async () => {
    const w = world({ record: new Error('db down') });
    expect((await post(w.deps)).statusCode).toBe(502);
    expect(w.calls.map((c) => c[0])).toEqual(['nonce', 'tx', 'stepUp', 'record']);
  });

  it('is not found on a deal that is not a back-to-back sale, or for an unknown milestone; 400 for a bad number or hash', async () => {
    expect((await post(world({ role: null }).deps)).statusCode).toBe(404);
    expect((await post(world({ role: 'PURCHASE' }).deps)).statusCode).toBe(404);
    expect((await post(world().deps, '3')).statusCode).toBe(404);
    expect((await post(world().deps, '0')).statusCode).toBe(400);
    expect((await post(world().deps, '2', { txHash: '0x12' })).statusCode).toBe(400);
    expect((await post(world().deps, '2', {})).statusCode).toBe(400);
  });
});
