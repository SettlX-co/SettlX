import Fastify from 'fastify';
import { registerDealDocumentRoutes, type DealDocumentDeps } from './deal-documents';

// A deal's supporting documents (hash-anchored): only someone who may see the deal lists them, and only its buyer or
// seller anchors one, which also writes DOCUMENT_ANCHORED into that deal's audit chain.
const DEAL_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
const DEAL = { id: DEAL_ID, buyerId: 'buyer', sellerId: 'seller', erasedAt: null as Date | null };

function world(user: Record<string, unknown>, deal: typeof DEAL | null = DEAL) {
  const calls: unknown[][] = [];
  const deps: DealDocumentDeps = {
    repo: {
      addDocument: async (id, d) => { calls.push(['add', id, d]); return { id: 'doc-1', dealId: id, ...d }; },
      listDocuments: async (id) => { calls.push(['list', id]); return [{ id: 'doc-1', filename: 'bl.pdf' }]; },
    },
    requireAuth: async (req: any) => { req.user = user; },
    // As server.ts loadDealForCaller: the deal for its parties (operators included), 404 for anyone else.
    loadDealForCaller: async (_req, reply, id) => {
      const party = user.role === 'OPERATOR' || user.userId === deal?.buyerId || user.userId === deal?.sellerId;
      if (!deal || id !== deal.id || !party) { reply.code(404).send({ error: 'not_found' }); return null; }
      return deal;
    },
    isDealParty: (u: any, d: any) => u.role === 'OPERATOR' || (u.role === 'CUSTOMER' && (u.userId === d.buyerId || u.userId === d.sellerId)),
  };
  return { deps, calls };
}

async function call(deps: DealDocumentDeps, method: 'GET' | 'POST', id = DEAL_ID, payload?: unknown) {
  const app = Fastify();
  registerDealDocumentRoutes(app, deps);
  const res = await app.inject({ method, url: `/v1/deals/${id}/documents`, ...(payload ? { payload: payload as any } : {}) });
  await app.close();
  return res;
}

const BODY = { filename: 'bl.pdf', sha256: 'ab'.repeat(32) };
const BUYER = { role: 'CUSTOMER', userId: 'buyer', sub: 'c-b' };
const SELLER = { role: 'CUSTOMER', userId: 'seller', sub: 'c-s' };
const STRANGER = { role: 'CUSTOMER', userId: 'someone-else', sub: 'c-x' };
const OPERATOR = { role: 'OPERATOR', institution: 'SETTLX', sub: 'op-1' };

describe('GET /v1/deals/:id/documents', () => {
  it("lists a deal's documents to its parties and to an operator, as before", async () => {
    for (const u of [BUYER, SELLER, OPERATOR]) {
      const w = world(u);
      const res = await call(w.deps, 'GET');
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual([{ id: 'doc-1', filename: 'bl.pdf' }]);
    }
  });

  it('is not found for anyone else: the deal id is not confirmed, nothing is read', async () => {
    const w = world(STRANGER);
    expect((await call(w.deps, 'GET')).statusCode).toBe(404);
    expect(w.calls).toEqual([]);
  });

  it('is not found for a deal id that is no id, without a database read', async () => {
    const w = world(BUYER);
    expect((await call(w.deps, 'GET', 'not-a-uuid')).statusCode).toBe(404);
    expect(w.calls).toEqual([]);
  });
});

describe('POST /v1/deals/:id/documents', () => {
  it("anchors a document for the deal's buyer or seller, under their user id", async () => {
    for (const u of [BUYER, SELLER]) {
      const w = world(u);
      const res = await call(w.deps, 'POST', DEAL_ID, BODY);
      expect(res.statusCode).toBe(201);
      expect(w.calls).toEqual([['add', DEAL_ID, { ...BODY, uploadedBy: u.userId }]]);
    }
  });

  it("is not found for a stranger: nothing is anchored in someone else's deal or its audit chain", async () => {
    const w = world(STRANGER);
    expect((await call(w.deps, 'POST', DEAL_ID, BODY)).statusCode).toBe(404);
    expect(w.calls).toEqual([]);
  });

  it("is not found for the other side of a back-to-back pair: the end buyer never reads or writes the purchase's documents", async () => {
    const purchase = { ...DEAL, buyerId: 'trader', sellerId: 'supplier' };
    const w = world({ role: 'CUSTOMER', userId: 'end-buyer', sub: 'c-e' }, purchase);
    expect((await call(w.deps, 'GET')).statusCode).toBe(404);
    expect((await call(w.deps, 'POST', DEAL_ID, BODY)).statusCode).toBe(404);
    expect(w.calls).toEqual([]);
  });

  it('refuses an operator: the documents are the parties\' own', async () => {
    const w = world(OPERATOR);
    expect((await call(w.deps, 'POST', DEAL_ID, BODY)).statusCode).toBe(403);
    expect(w.calls).toEqual([]);
  });

  it('refuses an erased deal, and a request without filename or sha256', async () => {
    const erased = world(BUYER, { ...DEAL, erasedAt: new Date() });
    expect((await call(erased.deps, 'POST', DEAL_ID, BODY)).statusCode).toBe(409);
    expect(erased.calls).toEqual([]);
    const w = world(BUYER);
    expect((await call(w.deps, 'POST', DEAL_ID, { filename: 'bl.pdf' })).statusCode).toBe(400);
    expect(w.calls).toEqual([]);
  });
});
