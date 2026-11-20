// The seller's inspection site and window, and the buyer's rewrite of the
// milestones around them. Checked against a mocked database with a small
// stateful milestones table, as the other repository tests are (no
// Postgres-backed test exists in this package).

const ops: string[] = [];
let dealState = 'DRAFT';
let milestoneRows: Array<Record<string, any>> = [];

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
    let table = '';
    let locked = false;
    const q: any = {
      from: (t: { __table: string }) => { table = t.__table; return q; },
      where: () => q, orderBy: () => q,
      for: () => { locked = true; return q; },
      limit: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
        ops.push(`select:${table}${locked ? ':for-update' : ''}`);
        const rows = table === 'deals' ? [{ state: dealState }] : milestoneRows.map((r) => ({ ...r }));
        return Promise.resolve(rows).then(res, rej);
      },
    };
    return q;
  };
  const tx = {
    select,
    delete: (t: { __table: string }) => ({ where: async () => { ops.push(`delete:${t.__table}`); if (t.__table === 'milestones') milestoneRows = []; } }),
    insert: (t: { __table: string }) => ({ values: async (row: Record<string, any>) => { ops.push(`insert:${t.__table}`); if (t.__table === 'milestones') milestoneRows.push({ id: `m${row.seq}`, ...row }); } }),
    update: (t: { __table: string }) => ({ set: (v: Record<string, any>) => ({ where: async () => { ops.push(`update:${t.__table}`); Object.assign(milestoneRows[0], v); } }) }),
  };
  return { db: { select, transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) }, schema };
});

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: unknown) => row,
  openRows: async (_k: unknown, _t: string, rows: unknown) => rows,
}));

import { DealRepository } from './deal.repository';

const DEAL = '11111111-1111-4111-8111-111111111111';
const site = { country: 'SN', city: 'Dakar', siteType: 'port' as const, address: 'Môle 8', contactName: 'A. Diop', contactPhone: '+221 770000000' };
const window = { from: '2026-12-01', to: '2026-12-05' };
const goods = { quantity: '500', unit: 't', packing: 'bags', packingDetail: '' };
const inspected = { seq: 1, title: 'Delivery', pct: 100, inspection: { scopes: ['lab'], goods } };

beforeEach(() => {
  ops.length = 0;
  dealState = 'DRAFT';
  milestoneRows = [{ id: 'm1', seq: 1, inspectionRequired: true, inspectionSite: null, inspectionWindow: null }];
});

describe('setInspectionSite', () => {
  it.each(['ACCEPTED', 'FUNDED', 'CLOSED'])('is refused once the deal is %s', async (state) => {
    dealState = state;
    await expect(new DealRepository().setInspectionSite(DEAL, 1, site, window)).rejects.toThrow('INSPECTION_TERMS_FROZEN');
    expect(ops).not.toContain('update:milestones');
  });

  it('is refused on a milestone that is not inspected', async () => {
    milestoneRows = [{ id: 'm1', seq: 1, inspectionRequired: false }];
    await expect(new DealRepository().setInspectionSite(DEAL, 1, site, window)).rejects.toThrow('MILESTONE_NOT_INSPECTED');
  });

  it.each(['DRAFT', 'PROPOSED'])('stores the site and window while the deal is %s', async (state) => {
    dealState = state;
    await new DealRepository().setInspectionSite(DEAL, 1, site, window);
    expect(milestoneRows[0]).toMatchObject({ inspectionSite: site, inspectionWindow: window });
    expect(ops[0]).toBe('select:deals:for-update');
  });
});

describe('replaceMilestones around the seller\'s site', () => {
  it('keeps the site and window of a milestone that stays inspected', async () => {
    await new DealRepository().setInspectionSite(DEAL, 1, site, window);
    await new DealRepository().replaceMilestones(DEAL, [inspected]);
    expect(milestoneRows).toHaveLength(1);
    expect(milestoneRows[0]).toMatchObject({ inspectionRequired: true, inspectionSite: site, inspectionWindow: window });
  });

  it('locks the deal row before it reads or deletes the milestones', async () => {
    await new DealRepository().replaceMilestones(DEAL, [inspected]);
    expect(ops[0]).toBe('select:deals:for-update');
    expect(ops.indexOf('select:deals:for-update')).toBeLessThan(ops.indexOf('select:milestones'));
    expect(ops.indexOf('select:deals:for-update')).toBeLessThan(ops.indexOf('delete:milestones'));
  });

  it.each(['PROPOSED', 'ACCEPTED'])('is refused once the deal is %s, and deletes nothing', async (state) => {
    dealState = state;
    await expect(new DealRepository().replaceMilestones(DEAL, [inspected])).rejects.toThrow('milestones editable only in DRAFT');
    expect(ops).not.toContain('delete:milestones');
  });
});

describe('replaceMilestones and the milestone numbers', () => {
  // A milestone's number picks its release and charge nonces: milestone 901
  // would release with milestone 1's first charge nonce, 101 with its second.
  it.each([0, 100, 101, 901, 1900, -1, 1.5, '1'])('refuses milestone number %p and writes nothing', async (seq) => {
    await expect(new DealRepository().replaceMilestones(DEAL, [{ seq: seq as number, title: 'Delivery', pct: 100 }]))
      .rejects.toThrow(/invalid number .*whole number from 1 to 99/);
    expect(ops).not.toContain('delete:milestones');
    expect(ops).not.toContain('insert:milestones');
  });

  it('refuses the whole schedule when one milestone is out of range', async () => {
    await expect(new DealRepository().replaceMilestones(DEAL, [
      { seq: 1, title: 'Loaded', pct: 99 }, { seq: 901, title: 'Paperwork', pct: 1 },
    ])).rejects.toThrow(/"Paperwork" has an invalid number \(901\)/);
    expect(ops).not.toContain('delete:milestones');
  });

  it('accepts milestones 1 and 99', async () => {
    await new DealRepository().replaceMilestones(DEAL, [{ seq: 1, title: 'A', pct: 50 }, { seq: 99, title: 'B', pct: 50 }]);
    expect(milestoneRows.map((r) => r.seq)).toEqual([1, 99]);
  });
});
