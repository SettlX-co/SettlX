// The back-to-back split transaction (deal.repository.ts splitCollection), against a mocked transaction: no
// Postgres-backed test exists in this package (deal.repository.modes.test.ts). Each select answers the next queued
// result in the order the method reads; what each write targets is read from the drizzle operators, mocked to say
// what they were given.
//
//   - a transfer a split already used, or whose trader part is already recorded, writes nothing;
//   - the supplier's DUE rows are paid first in seq order, each marked PAID with its ref and the transfer, with its
//     purchase milestone PAID, and the trader gets the rest;
//   - once the sale is COMPLETED and every purchase milestone PAID, the purchase completes and the link closes.

type Cond = { op: string; args: unknown[] };
const queue: unknown[][] = [];
const reads: Array<{ table?: string; lock?: string }> = [];
const writes: Array<{ table: string; set: Record<string, unknown>; where: unknown }> = [];

jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  const cond = (op: string) => (...args: unknown[]): Cond => ({ op, args });
  return { ...actual, eq: cond('eq'), and: cond('and'), inArray: cond('inArray'), asc: cond('asc') };
});

jest.mock('./db/client', () => {
  const tableProxy = (table: string) => new Proxy({ __table: table }, {
    get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`),
  });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  const tx = {
    select: () => {
      const entry: { table?: string; lock?: string } = {};
      reads.push(entry);
      const q: any = {
        from: (t: { __table: string }) => { entry.table = t.__table; return q; },
        where: () => q, orderBy: () => q, limit: () => q,
        for: (mode: string) => { entry.lock = mode; return q; },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(queue.shift() ?? []).then(res, rej),
      };
      return q;
    },
    update: (t: { __table: string }) => ({
      set: (set: Record<string, unknown>) => ({
        where: async (where: unknown) => { writes.push({ table: t.__table, set, where }); },
      }),
    }),
  };
  return { db: { transaction: async (fn: (t: unknown) => unknown) => fn(tx) }, schema };
});

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
}));

import { DealRepository } from './deal.repository';
import type { SplitWriters } from './b2b/split';

const repo = new DealRepository();
const forced: unknown[][] = [];
beforeEach(() => {
  queue.length = 0; reads.length = 0; writes.length = 0; forced.length = 0;
  jest.spyOn(repo as any, 'forceStateInTx').mockImplementation(async (...a: unknown[]) => { forced.push(a.slice(1)); });
});

const LINK = { id: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', state: 'ACTIVE', supplierChannel: 'ACCOUNT' };
const T = { ref: '0xc:1', tx: '0xc', amount: 1_000_000_000n };
const dueRow = (id: string, seq: number, amount: bigint) => ({ id, seq, amount: amount.toString(), status: 'DUE' });

function writers(recorded = false) {
  const calls: string[] = [];
  const w: SplitWriters = {
    recorded: async () => recorded,
    supplier: async (_tx, row) => { calls.push(`supplier:${row.id}:${row.amount}`); return `ref-${row.id}`; },
    trader: async (_tx, amount) => { calls.push(`trader:${amount}`); },
  };
  return { w, calls };
}

/** The values an eq() in a where clause compared, flattened through and(). */
function eqs(w: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const walk = (c: any) => {
    if (c?.op === 'eq') out[String(c.args[0])] = c.args[1];
    if (c?.op === 'and') c.args.forEach(walk);
  };
  walk(w);
  return out;
}

describe('splitting a collected transfer of a linked sale', () => {
  it('a transfer a split already used writes nothing and answers null', async () => {
    queue.push([LINK], [{ id: 'paid-before' }]);
    const k = writers();
    expect(await repo.splitCollection('sale', T, k.w)).toBeNull();
    expect(k.calls).toEqual([]);
    expect(writes).toEqual([]);
    expect(reads[0]).toEqual({ table: 'dealLinks', lock: 'update' });
  });

  it("a transfer whose trader part is already recorded writes nothing and answers null", async () => {
    queue.push([LINK], []);
    const k = writers(true);
    expect(await repo.splitCollection('sale', T, k.w)).toBeNull();
    expect(k.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('pays the DUE rows first in seq order, each PAID with its ref and its purchase milestone PAID, then the trader the rest', async () => {
    queue.push([LINK], [], [dueRow('p1', 1, 500_000_000n), dueRow('p2', 2, 350_000_000n)], [{ state: 'ACTIVE' }]);
    const k = writers();
    const out = await repo.splitCollection('sale', T, k.w);
    expect(out).toEqual({ paid: [{ id: 'p1', seq: 1, amount: 500_000_000n }, { id: 'p2', seq: 2, amount: 350_000_000n }], trader: 150_000_000n });
    expect(k.calls).toEqual(['supplier:p1:500000000', 'supplier:p2:350000000', 'trader:150000000']);
    expect(reads[2]).toEqual({ table: 'b2bSupplierPayouts', lock: 'update' });
    const paid = writes.filter((x) => x.table === 'b2bSupplierPayouts');
    expect(paid.map((x) => [x.set.status, x.set.ref, x.set.collectRef, eqs(x.where)])).toEqual([
      ['PAID', 'ref-p1', '0xc:1', { 'b2bSupplierPayouts.id': 'p1', 'b2bSupplierPayouts.status': 'DUE' }],
      ['PAID', 'ref-p2', '0xc:1', { 'b2bSupplierPayouts.id': 'p2', 'b2bSupplierPayouts.status': 'DUE' }],
    ]);
    const ms = writes.filter((x) => x.table === 'milestones');
    expect(ms.map((x) => [x.set.state, eqs(x.where)])).toEqual([
      ['PAID', { 'milestones.dealId': 'purchase', 'milestones.seq': 1 }],
      ['PAID', { 'milestones.dealId': 'purchase', 'milestones.seq': 2 }],
    ]);
    // The sale is still ACTIVE: the purchase stays as it is.
    expect(forced).toEqual([]);
    expect(writes.some((x) => x.table === 'dealLinks')).toBe(false);
  });

  it('nothing to the trader when the supplier rows take it all', async () => {
    queue.push([LINK], [], [dueRow('p1', 1, 1_000_000_000n)], [{ state: 'ACTIVE' }]);
    const k = writers();
    expect(await repo.splitCollection('sale', T, k.w)).toEqual({ paid: [{ id: 'p1', seq: 1, amount: 1_000_000_000n }], trader: 0n });
    expect(k.calls).toEqual(['supplier:p1:1000000000']);
  });

  it('the last split of a COMPLETED sale completes the purchase and closes the link', async () => {
    queue.push([LINK], [], [dueRow('p2', 2, 350_000_000n)], [{ state: 'COMPLETED' }], [{ state: 'PAID' }, { state: 'PAID' }],
      [{ id: 'purchase', state: 'ACTIVE' }]);
    await repo.splitCollection('sale', { ...T, amount: 400_000_000n }, writers().w);
    expect(forced).toEqual([[{ id: 'purchase', state: 'ACTIVE' }, 'COMPLETED', 'system', 'B2B_SUPPLIER_PAID', { completedAt: expect.any(Date) }]]);
    const link = writes.filter((x) => x.table === 'dealLinks');
    expect(link.map((x) => [x.set.state, eqs(x.where)])).toEqual([['CLOSED', { 'dealLinks.id': 'l1' }]]);
  });

  it('a COMPLETED sale whose supplier is still owed leaves the pair open', async () => {
    queue.push([LINK], [], [], [{ state: 'COMPLETED' }], [{ state: 'PAID' }, { state: 'RELEASED' }]);
    await repo.splitCollection('sale', T, writers().w);
    expect(forced).toEqual([]);
    expect(writes.some((x) => x.table === 'dealLinks')).toBe(false);
  });
});

describe('a sale completing after its last split', () => {
  it('completes the purchase whose milestones were all paid already', async () => {
    queue.push([LINK], [{ state: 'COMPLETED' }], [{ state: 'PAID' }], [{ id: 'purchase', state: 'ACTIVE' }]);
    await repo.completePurchaseOfSale('sale');
    expect(reads[0]).toEqual({ table: 'dealLinks', lock: 'update' });
    expect(forced).toEqual([[{ id: 'purchase', state: 'ACTIVE' }, 'COMPLETED', 'system', 'B2B_SUPPLIER_PAID', { completedAt: expect.any(Date) }]]);
  });

  it('does nothing for a sale without an active link', async () => {
    queue.push([]);
    await repo.completePurchaseOfSale('sale');
    expect(reads).toHaveLength(1);
    expect(forced).toEqual([]);
    expect(writes).toEqual([]);
  });
});
