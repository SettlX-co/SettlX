// The back-to-back split transaction (deal.repository.ts splitCollection), against a mocked transaction: no
// Postgres-backed test exists in this package (deal.repository.modes.test.ts). Each select answers the next queued
// result in the order the method reads; what each write targets is read from the drizzle operators, mocked to say
// what they were given.
//
//   - a transfer a split already used, or whose trader part is already recorded, writes nothing;
//   - the supplier's DUE rows are paid first in seq order, each marked PAID with its ref and the transfer, with its
//     purchase milestone PAID (from RELEASED only), and the trader gets the rest only when no DUE row is left unpaid;
//   - what a split cannot pay out is held on the link and allocated by the next split;
//   - once the sale is COMPLETED and every purchase milestone PAID, an ACTIVE purchase completes and the link closes.

type Cond = { op: string; args: unknown[] };
const queue: unknown[][] = [];
const reads: Array<{ table?: string; lock?: string }> = [];
const readWheres: unknown[] = [];
const writes: Array<{ table: string; set: Record<string, unknown>; where: unknown }> = [];
const executed: unknown[][] = [];
/** What db.execute was given, in order. */
const queries: unknown[] = [];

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
        where: (w: unknown) => { readWheres.push(w); return q; }, orderBy: () => q, limit: () => q,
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
  return {
    db: {
      select: tx.select,
      transaction: async (fn: (t: unknown) => unknown) => fn(tx),
      execute: async (q: unknown) => { queries.push(q); return executed.shift() ?? []; },
    },
    schema,
  };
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
  queue.length = 0; reads.length = 0; readWheres.length = 0; writes.length = 0; forced.length = 0; executed.length = 0; queries.length = 0;
  jest.spyOn(repo as any, 'forceStateInTx').mockImplementation(async (...a: unknown[]) => { forced.push(a.slice(1)); });
});

const LINK = { id: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', state: 'ACTIVE', supplierChannel: 'ACCOUNT', b2bHeld: '0', b2bSplitRefs: [] as string[] };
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

const linkWrites = () => writes.filter((x) => x.table === 'dealLinks');
const closes = () => linkWrites().filter((x) => x.set.state === 'CLOSED');
const carries = () => linkWrites().filter((x) => 'b2bHeld' in x.set).map((x) => [x.set.b2bHeld, x.set.b2bSplitRefs, eqs(x.where)]);

describe('splitting a collected transfer of a linked sale', () => {
  it('a transfer the link already split writes nothing and answers null', async () => {
    queue.push([{ ...LINK, b2bSplitRefs: ['0xc:1'] }]);
    const k = writers();
    expect(await repo.splitCollection('sale', T, k.w)).toBeNull();
    expect(k.calls).toEqual([]);
    expect(writes).toEqual([]);
    expect(reads).toEqual([{ table: 'dealLinks', lock: 'update' }]);
  });

  it('a transfer a supplier row already carries writes nothing and answers null', async () => {
    queue.push([LINK], [{ id: 'paid-before' }]);
    const k = writers();
    expect(await repo.splitCollection('sale', T, k.w)).toBeNull();
    expect(k.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("a transfer whose trader part is already recorded writes nothing and answers null", async () => {
    queue.push([LINK], []);
    const k = writers(true);
    expect(await repo.splitCollection('sale', T, k.w)).toBeNull();
    expect(k.calls).toEqual([]);
    expect(writes).toEqual([]);
  });

  it('pays the DUE rows first in seq order, each PAID with its ref and its RELEASED purchase milestone PAID, then the trader the rest', async () => {
    queue.push([LINK], [], [dueRow('p1', 1, 500_000_000n), dueRow('p2', 2, 350_000_000n)], [{ state: 'ACTIVE' }]);
    const k = writers();
    const out = await repo.splitCollection('sale', T, k.w);
    expect(out).toEqual({ paid: [{ id: 'p1', seq: 1, amount: 500_000_000n }, { id: 'p2', seq: 2, amount: 350_000_000n }], trader: 150_000_000n, held: 0n });
    expect(k.calls).toEqual(['supplier:p1:500000000', 'supplier:p2:350000000', 'trader:150000000']);
    expect(reads[2]).toEqual({ table: 'b2bSupplierPayouts', lock: 'update' });
    const paid = writes.filter((x) => x.table === 'b2bSupplierPayouts');
    expect(paid.map((x) => [x.set.status, x.set.ref, x.set.collectRef, eqs(x.where)])).toEqual([
      ['PAID', 'ref-p1', '0xc:1', { 'b2bSupplierPayouts.id': 'p1', 'b2bSupplierPayouts.status': 'DUE' }],
      ['PAID', 'ref-p2', '0xc:1', { 'b2bSupplierPayouts.id': 'p2', 'b2bSupplierPayouts.status': 'DUE' }],
    ]);
    const ms = writes.filter((x) => x.table === 'milestones');
    expect(ms.map((x) => [x.set.state, eqs(x.where)])).toEqual([
      ['PAID', { 'milestones.dealId': 'purchase', 'milestones.seq': 1, 'milestones.state': 'RELEASED' }],
      ['PAID', { 'milestones.dealId': 'purchase', 'milestones.seq': 2, 'milestones.state': 'RELEASED' }],
    ]);
    expect(carries()).toEqual([['0', ['0xc:1'], { 'dealLinks.id': 'l1' }]]);
    // The sale is still ACTIVE: the purchase stays as it is.
    expect(forced).toEqual([]);
    expect(closes()).toEqual([]);
  });

  it('nothing to the trader when the supplier rows take it all', async () => {
    queue.push([LINK], [], [dueRow('p1', 1, 1_000_000_000n)], [{ state: 'ACTIVE' }]);
    const k = writers();
    expect(await repo.splitCollection('sale', T, k.w)).toEqual({ paid: [{ id: 'p1', seq: 1, amount: 1_000_000_000n }], trader: 0n, held: 0n });
    expect(k.calls).toEqual(['supplier:p1:1000000000']);
  });

  it('a release out of seq order recorded before the split: the transfer is held on the link, the trader gets nothing', async () => {
    // M2's 400 collected; M1 (owed 500) was recorded before this split read the DUE rows.
    queue.push([LINK], [], [dueRow('p1', 1, 500_000_000n), dueRow('p2', 2, 350_000_000n)], [{ state: 'ACTIVE' }]);
    const k = writers();
    expect(await repo.splitCollection('sale', { ...T, amount: 400_000_000n }, k.w)).toEqual({ paid: [], trader: 0n, held: 400_000_000n });
    expect(k.calls).toEqual([]);
    expect(carries()).toEqual([['400000000', ['0xc:1'], { 'dealLinks.id': 'l1' }]]);
  });

  it('the next split allocates its transfer with what the link held: both rows, then the trader the rest', async () => {
    queue.push([{ ...LINK, b2bHeld: '400000000', b2bSplitRefs: ['0xc:1'] }], [],
      [dueRow('p1', 1, 500_000_000n), dueRow('p2', 2, 350_000_000n)], [{ state: 'ACTIVE' }]);
    const k = writers();
    const out = await repo.splitCollection('sale', { ref: '0xd:2', tx: '0xd', amount: 600_000_000n }, k.w);
    expect(out).toEqual({ paid: [{ id: 'p1', seq: 1, amount: 500_000_000n }, { id: 'p2', seq: 2, amount: 350_000_000n }], trader: 150_000_000n, held: 0n });
    expect(k.calls).toEqual(['supplier:p1:500000000', 'supplier:p2:350000000', 'trader:150000000']);
    expect(carries()).toEqual([['0', ['0xc:1', '0xd:2'], { 'dealLinks.id': 'l1' }]]);
  });

  it('the last split of a COMPLETED sale completes the purchase and closes the link', async () => {
    queue.push([LINK], [], [dueRow('p2', 2, 350_000_000n)], [{ state: 'COMPLETED' }], [{ state: 'PAID' }, { state: 'PAID' }],
      [{ id: 'purchase', state: 'ACTIVE' }]);
    await repo.splitCollection('sale', { ...T, amount: 400_000_000n }, writers().w);
    expect(forced).toEqual([[{ id: 'purchase', state: 'ACTIVE' }, 'COMPLETED', 'system', 'B2B_SUPPLIER_PAID', { completedAt: expect.any(Date) }]]);
    expect(closes().map((x) => eqs(x.where))).toEqual([{ 'dealLinks.id': 'l1' }]);
  });

  it('a purchase that is not ACTIVE is left as it is, and so is its link', async () => {
    queue.push([LINK], [], [], [{ state: 'COMPLETED' }], [{ state: 'PAID' }], [{ id: 'purchase', state: 'REFUNDED' }]);
    await repo.splitCollection('sale', T, writers().w);
    expect(forced).toEqual([]);
    expect(closes()).toEqual([]);
  });

  it('a COMPLETED sale whose supplier is still owed leaves the pair open', async () => {
    queue.push([LINK], [], [], [{ state: 'COMPLETED' }], [{ state: 'PAID' }, { state: 'RELEASED' }]);
    await repo.splitCollection('sale', T, writers().w);
    expect(forced).toEqual([]);
    expect(closes()).toEqual([]);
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

describe("paying a supplier's DUE row from a carve-out", () => {
  const write = async () => 'b2b:p1';

  it('writes by channel, marks the row PAID with its reference and the purchase milestone PAID, on the locked link and row', async () => {
    queue.push([LINK], [{ id: 'p1', seq: 1, status: 'DUE', amount: '500' }], [{ state: 'ACTIVE' }]);
    expect(await repo.paySupplierRow('sale', { id: 'p1', seq: 1 }, 'carveout:0xd:101', write)).toBe(true);
    expect(reads.slice(0, 2).map((r) => r.lock)).toEqual(['update', 'update']);
    const payout = writes.find((x) => x.table === 'b2bSupplierPayouts')!;
    expect(payout.set).toMatchObject({ status: 'PAID', ref: 'b2b:p1', collectRef: 'carveout:0xd:101' });
    const ms = writes.find((x) => x.table === 'milestones')!;
    expect(ms.set).toMatchObject({ state: 'PAID' });
    expect(eqs(ms.where)).toMatchObject({ 'milestones.dealId': 'purchase', 'milestones.seq': 1, 'milestones.state': 'RELEASED' });
  });

  it('writes nothing for a row no longer DUE, or a sale without a live link', async () => {
    queue.push([LINK], []);
    expect(await repo.paySupplierRow('sale', { id: 'p1', seq: 1 }, 'r', write)).toBe(false);
    queue.push([]);
    expect(await repo.paySupplierRow('sale', { id: 'p1', seq: 1 }, 'r', write)).toBe(false);
    expect(writes).toEqual([]);
  });

  it('the last supplier payment of a COMPLETED sale completes the purchase and closes the link', async () => {
    queue.push([LINK], [{ id: 'p1', seq: 1, status: 'DUE', amount: '500' }], [{ state: 'COMPLETED' }], [{ state: 'PAID' }], [{ id: 'purchase', state: 'ACTIVE' }]);
    expect(await repo.paySupplierRow('sale', { id: 'p1', seq: 1 }, 'carveout:0xd:101', write)).toBe(true);
    expect(forced).toEqual([[{ id: 'purchase', state: 'ACTIVE' }, 'COMPLETED', 'system', 'B2B_SUPPLIER_PAID', { completedAt: expect.any(Date) }]]);
    expect(closes()).toHaveLength(1);
  });
});

describe('carve-outs in the hot wallet not yet paid to a supplier', () => {
  it('are the DUE rows of non-fiat sales, in base units', async () => {
    executed.push([{ due: '850' }]);
    expect(await repo.b2bSupplierDueInHotWallet()).toBe(850n);
    executed.push([{ due: null }]);
    expect(await repo.b2bSupplierDueInHotWallet()).toBe(0n);
  });
});

describe('public payouts in the hot wallet', () => {
  it("counts a back-to-back supplier's wallet payout not burned yet, with the public deals' payouts and refunds", async () => {
    queue.push([{ gross: '700' }, { gross: '500' }]);
    expect(await repo.publicPayoutsInHotWallet()).toBe(1200n);
    const where = readWheres[0] as Cond;
    const purposes = (where.args as Cond[]).find((c) => c?.op === 'inArray');
    expect(purposes?.args).toEqual(['securexWithdrawals.purpose', ['PUBLIC_PAYOUT', 'PUBLIC_REFUND', 'B2B_SUPPLIER']]);
  });
});

describe("a public crypto deal's reserve rows", () => {
  it("count a back-to-back sale's supplier payouts, by wallet or into an account, with the sale's own payouts", async () => {
    executed.push([{
      chain: 'ethereum-sepolia', total_amount: '1.00', fee_bps: 0, escrow_funded: true, credited: '1000000', public_rows: '1000000',
    }]);
    const rows = await repo.publicReserveRows(6);
    expect(rows).toEqual([{ chain: 'ethereum-sepolia', funded: 1_000_000n, paidOut: 1_000_000n }]);
    const { PgDialect } = jest.requireActual('drizzle-orm/pg-core');
    const text = (new PgDialect().sqlToQuery(queries[0]).sql as string).replace(/\s+/g, ' ');
    // The supplier's rows sit on the purchase deal; they come out of the sale's funding.
    expect(text).toContain("JOIN b2b_supplier_payouts p ON p.ref = w.id::text WHERE p.sale_deal_id = d.id AND w.purpose = 'B2B_SUPPLIER' AND w.status <> 'FAILED'");
    expect(text).toContain("FROM b2b_supplier_payouts p WHERE p.sale_deal_id = d.id AND p.channel = 'ACCOUNT' AND p.status = 'PAID'");
  });

  it("count a SettlX loan paid in as the deal's funding, and what its buyer's returns repaid to the lender as paid out", async () => {
    executed.push([]);
    await repo.publicReserveRows(6);
    const { PgDialect } = jest.requireActual('drizzle-orm/pg-core');
    const text = (new PgDialect().sqlToQuery(queries[0]).sql as string).replace(/\s+/g, ' ');
    expect(text).toContain("+ COALESCE((SELECT SUM(l.principal::numeric) FROM deal_loans l WHERE l.deal_id = d.id AND l.disburse_tx IS NOT NULL"
      + " AND l.status IN ('DISBURSED', 'OVERDUE', 'REPAID', 'WRITTEN_OFF')), 0))::text AS credited");
    expect(text).toContain("+ COALESCE((SELECT SUM(r.amount::numeric) FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id"
      + " WHERE l.deal_id = d.id AND r.source = 'PUBLIC_RETURN'), 0)");
  });
});

describe('a collection held by a deal loan, for the cross-deal guards (one deal address shared by two deals)', () => {
  it("counts a public buyer's collection that repaid a loan as a public deal's, so the secure sweep never credits it", async () => {
    queue.push([{ ref: '0xa:0' }], [{ ref: 'loan:0xb:1' }]);
    expect(await repo.publicCollectRefsAmong(['0xa:0', '0xb:1', '0xc:2'])).toEqual(new Set(['0xa:0', '0xb:1']));
    expect(reads.map((r) => r.table)).toEqual(['securexWithdrawals', 'loanRepayments']);
    expect(readWheres[1]).toEqual({ op: 'and', args: [
      { op: 'eq', args: ['loanRepayments.source', 'PUBLIC_RETURN'] },
      { op: 'inArray', args: ['loanRepayments.ref', ['loan:0xa:0', 'loan:0xb:1', 'loan:0xc:2']] },
    ] });
  });

  it('names the deal whose loan a collection repaid, when no payout row holds it', async () => {
    queue.push([]);
    executed.push([{ deal_id: 'd-loan' }]);
    expect(await repo.collectRefOwner('0xb:1')).toEqual({ dealId: 'd-loan', heldBy: 'LOAN_REPAYMENT' });
    const { PgDialect } = jest.requireActual('drizzle-orm/pg-core');
    const q = new PgDialect().sqlToQuery(queries[0]);
    expect((q.sql as string).replace(/\s+/g, ' ')).toContain("FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id WHERE r.ref = $1 AND r.source = 'PUBLIC_RETURN'");
    expect(q.params).toEqual(['loan:0xb:1']);
  });

  it("names the payout row's deal first, without asking the loans", async () => {
    queue.push([{ dealId: 'd-pay' }]);
    expect(await repo.collectRefOwner('0xa:0')).toEqual({ dealId: 'd-pay', heldBy: 'PUBLIC_PAYOUT' });
    expect(queries).toEqual([]);
  });
});

describe('linking a purchase to its sale', () => {
  it('refuses a purchase deal as the sale, read on its locked row, and writes nothing', async () => {
    // The route checked it too: a purchase whose supplier is a trader must never become a sale meanwhile.
    queue.push([{ id: 'p0', state: 'PROPOSED', feeBps: 0, b2bFeeBps: 0, b2bRole: 'PURCHASE' }]);
    expect(await repo.linkPurchase({ saleId: 'p0', purchaseId: 'p1', traderId: 't', b2bFeeBps: 100 })).toBe(false);
    expect(reads[0]).toMatchObject({ table: 'deals', lock: 'update' });
    expect(writes).toEqual([]);
  });
});
