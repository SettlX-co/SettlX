// eraseDeal takes a deal's inspections with it: the offers, results and
// files before the orders they hang on (foreign keys), and the stored files
// after the rows, as it already does for LC documents. Checked against a
// mocked database, as the other repository tests are (no Postgres-backed
// test exists in this package).

const deleted: string[] = [];
const blobs: string[] = [];
const selectResults: unknown[][] = [];
/** What eraseDeal reads inside its transaction, and every read there in order (a lock as `lock <mode>`). */
const txSelectResults: unknown[][] = [];
const txReads: string[] = [];
const inserted: string[] = [];
/** What eraseDeal's raw statement (the pair's links) answers, and the statements it ran. */
const txExecuteResults: unknown[][] = [];
const txExecuted: string[] = [];

jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  const cond = (op: string) => (...args: unknown[]) => ({ op, args });
  return {
    ...actual,
    eq: cond('eq'), and: cond('and'), or: cond('or'), isNull: cond('isNull'),
    inArray: cond('inArray'), desc: cond('desc'), asc: cond('asc'),
  };
});

jest.mock('./db/client', () => {
  const tableProxy = (table: string) => new Proxy({ __table: table }, {
    get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`),
  });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  const select = () => {
    const q: any = {
      from: () => q, where: () => q, limit: () => q, orderBy: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(selectResults.shift() ?? []).then(res, rej),
    };
    return q;
  };
  const txSelect = () => {
    const q: any = {
      from: (t: { __table: string }) => { txReads.push(t.__table); return q; },
      where: () => q, limit: () => q,
      for: (mode: string) => { txReads.push(`lock ${mode}`); return q; },
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(txSelectResults.shift() ?? []).then(res, rej),
    };
    return q;
  };
  const tx = {
    select: txSelect,
    execute: async (q: unknown) => { txReads.push('execute'); txExecuted.push(JSON.stringify(q)); return txExecuteResults.shift() ?? []; },
    delete: (t: { __table: string }) => ({ where: async () => { deleted.push(t.__table); } }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: (t: { __table: string }) => ({
      values: (v: Record<string, unknown>) => ({
        onConflictDoUpdate: async () => undefined,
        returning: async () => { inserted.push(t.__table); return [{ id: 'row-1', ...v }]; },
      }),
    }),
  };
  return {
    db: {
      select,
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      insert: () => ({ values: async () => undefined }),
    },
    schema,
  };
});

jest.mock('./blob-store', () => ({ deleteBlob: async (ref: string) => { blobs.push(ref); return true; } }));

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: unknown) => row,
}));

import { DealRepository } from './deal.repository';
import { inspectionStore } from './inspections/store';

const DEAL = '11111111-1111-4111-8111-111111111111';

beforeEach(() => {
  deleted.length = 0; blobs.length = 0; selectResults.length = 0; txSelectResults.length = 0; txReads.length = 0; inserted.length = 0;
  txExecuteResults.length = 0; txExecuted.length = 0;
});

/** The reads eraseDeal makes before its transaction: privacy, deposit intents, LC documents, inspection files. */
function before() {
  selectResults.push([{ privacy: 'SECURE' }], [], [{ ref: 'file:lc-1' }], [{ ref: 'file:insp-1' }, { ref: 'file:insp-2' }], []);
}

it("erases a deal's inspections with it: children before orders, stored files after the rows", async () => {
  before();
  txSelectResults.push([{ id: DEAL }], [], []); // the locked deal row, its orders, its top-ups
  await new DealRepository().eraseDeal(DEAL);
  const at = (t: string) => deleted.indexOf(t);
  expect(at('inspectionOrders')).toBeGreaterThan(-1);
  for (const t of ['inspectionOffers', 'inspectionResults', 'inspectionFiles']) {
    expect(at(t)).toBeGreaterThan(-1);
    expect(at(t)).toBeLessThan(at('inspectionOrders'));
  }
  expect(blobs).toEqual(['file:lc-1', 'file:insp-1', 'file:insp-2']);
  // Its guaranty-fund top-ups are its history too.
  expect(deleted).toContain('fundTopUps');
});

describe('what the deal owes, read again inside the erase', () => {
  // The eraser checks before its chain steps; a top-up or an order can come
  // in after that. Read again on the locked deal row, it stops the erase.
  it('locks the deal row first, then reads its orders and top-ups', async () => {
    before();
    txSelectResults.push([{ id: DEAL }], [], []);
    await new DealRepository().eraseDeal(DEAL);
    expect(txReads.slice(0, 4)).toEqual(['deals', 'lock update', 'inspectionOrders', 'fundTopUps']);
  });

  it.each([
    ['a pending top-up', [], [{ status: 'SIGNED' }], /top-up is not settled/],
    ['a live inspection order', [{ status: 'ACCEPTED', refundDue: null, refundPaidAt: null }], [], /inspection order is still open/],
    ['an unpaid refund', [{ status: 'CANCELLED', refundDue: '450.00', refundPaidAt: null }], [], /refund is not paid/],
  ])('erases nothing while it has %s', async (_what, orders, topUps, reason) => {
    before();
    txSelectResults.push([{ id: DEAL }], orders, topUps);
    await expect(new DealRepository().eraseDeal(DEAL)).rejects.toThrow(reason);
    expect(deleted).toEqual([]);
    expect(blobs).toEqual([]);
  });

  it('erases nothing when the deal row is gone', async () => {
    before();
    txSelectResults.push([], [], []);
    await expect(new DealRepository().eraseDeal(DEAL)).rejects.toThrow(/not found/);
    expect(deleted).toEqual([]);
  });
});

describe('a back-to-back pair, read again inside the erase', () => {
  // The erasers check before erasing (rails/eraser.ts, b2b/eraser.ts); a split can pay or hold money meanwhile. Its
  // links are locked here, as a split locks them, before the trader's address and the payouts are read.
  const asPurchase = { side: 'PURCHASE', state: 'CLOSED', held: '0' };
  const closed = [{ open: false }];

  it("locks the deal row, then the pair's links, then reads the sale's trader address and the supplier payouts", async () => {
    before();
    txSelectResults.push([{ id: DEAL }], [], [], []);
    txExecuteResults.push([asPurchase], closed);
    await new DealRepository().eraseDeal(DEAL);
    expect(txReads.slice(0, 7)).toEqual(['deals', 'lock update', 'inspectionOrders', 'fundTopUps', 'execute', 'execute', 'b2bSupplierPayouts']);
    expect(txExecuted[0]).toContain('FOR UPDATE');
    expect(txExecuted[1]).toContain('sk.closed_at IS NULL');
  });

  it.each([
    ['a supplier payout due', [{ status: 'DUE' }], [asPurchase], closed, /supplier payout is still due/],
    ['money held on the link', [], [{ ...asPurchase, held: '7' }], closed, /money is held on the back-to-back link/],
    ["the sale's trader address open", [], [asPurchase], [{ open: true }], /trader address is still open/],
    ['(a sale) its purchase not erased yet', [], [{ side: 'SALE', state: 'CLOSED', held: '0' }], closed, /purchase is not erased yet/],
  ])('erases nothing while it has %s', async (_what, payouts, links, open, reason) => {
    before();
    txSelectResults.push([{ id: DEAL }], [], [], payouts);
    txExecuteResults.push(links, open);
    await expect(new DealRepository().eraseDeal(DEAL)).rejects.toThrow(reason);
    expect(deleted).toEqual([]);
  });

  it('takes the pair with it', async () => {
    before();
    txSelectResults.push([{ id: DEAL }], [], [], [{ status: 'PAID' }]);
    txExecuteResults.push([asPurchase], closed);
    await new DealRepository().eraseDeal(DEAL);
    expect(deleted).toEqual(expect.arrayContaining(['b2bSupplierPayouts', 'dealLinks']));
    expect(deleted.indexOf('dealLinks')).toBeLessThan(deleted.indexOf('milestones'));
  });
});

describe('a top-up or an inspection order coming in while the deal is erased', () => {
  // Each insert holds the deal row eraseDeal locks: inserted first, the erase
  // reads it and stops; inserted after, it finds the deal erased.
  const topUp = () => new DealRepository().insertFundTopUp({
    dealId: DEAL, seq: 0, amountBase: '1000', permitDeadline: 1, permitSignature: '0xp', topUpSignature: '0xt',
  });
  const order = () => inspectionStore.insertOrder({ dealId: DEAL, milestoneSeq: 1, provider: 'manual', chargeSlot: 0, reinspectionOf: null });

  it.each([['a top-up', topUp, 'fundTopUps'], ['an inspection order', order, 'inspectionOrders']])(
    '%s holds the deal row, and is inserted while the deal is not erased', async (_what, insert, table) => {
      txSelectResults.push([{ erasedAt: null }]);
      await insert();
      expect(txReads).toEqual(['deals', 'lock share']);
      expect(inserted).toEqual([table]);
    },
  );

  it.each([['a top-up', topUp], ['an inspection order', order]])('%s is refused once the deal is erased', async (_what, insert) => {
    txSelectResults.push([{ erasedAt: new Date() }]);
    await expect(insert()).rejects.toThrow(/erased/);
    expect(inserted).toEqual([]);
  });
});
