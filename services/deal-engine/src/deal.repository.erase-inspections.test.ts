// eraseDeal takes a deal's inspections with it: the offers, results and
// files before the orders they hang on (foreign keys), and the stored files
// after the rows, as it already does for LC documents. Checked against a
// mocked database, as the other repository tests are (no Postgres-backed
// test exists in this package).

const deleted: string[] = [];
const blobs: string[] = [];
const selectResults: unknown[][] = [];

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
  const tx = {
    delete: (t: { __table: string }) => ({ where: async () => { deleted.push(t.__table); } }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }),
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

it("erases a deal's inspections with it: children before orders, stored files after the rows", async () => {
  selectResults.push(
    [{ privacy: 'SECURE' }],                            // the deal's privacy
    [],                                                  // its deposit intents
    [{ ref: 'file:lc-1' }],                              // its LC documents
    [{ ref: 'file:insp-1' }, { ref: 'file:insp-2' }],    // its inspection files
    [],                                                  // the platform log's last event
  );
  await new DealRepository().eraseDeal('11111111-1111-4111-8111-111111111111');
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
