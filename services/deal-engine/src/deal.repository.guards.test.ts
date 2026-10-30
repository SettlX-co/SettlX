// The repository guards that stand between a request and a write, checked
// against a mocked database (no Postgres-backed test exists in this package,
// as in deal.repository.modes.test.ts): what each query filters on is read
// from the drizzle operators, which are mocked to say what they were given.
//
//   - eraseDeal refuses a public deal before reading or writing anything;
//   - the eraser's sweep picks secure deals only;
//   - a bank account a running deal names cannot be edited;
//   - verifying a bank account approves the details the operator saw.

type Cond = { op: string; args: unknown[] };
const selects: Array<{ where?: unknown; table?: unknown }> = [];
const selectResults: unknown[][] = [];
const updates: Array<{ set: Record<string, unknown>; where?: unknown }> = [];
let updateResult: unknown[] = [];
const log: string[] = [];

jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  const cond = (op: string) => (...args: unknown[]): Cond => ({ op, args });
  return {
    ...actual,
    eq: cond('eq'), and: cond('and'), or: cond('or'), isNull: cond('isNull'),
    inArray: cond('inArray'), notInArray: cond('notInArray'),
  };
});

jest.mock('./db/client', () => {
  const select = () => {
    const entry: { where?: unknown; table?: unknown } = {};
    selects.push(entry);
    const q: any = {
      from: (t: unknown) => { entry.table = t; return q; },
      where: (w: unknown) => { entry.where = w; return q; },
      limit: () => q, orderBy: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(selectResults.shift() ?? []).then(res, rej),
    };
    return q;
  };
  const update = () => ({
    set: (set: Record<string, unknown>) => {
      const entry: { set: Record<string, unknown>; where?: unknown } = { set };
      updates.push(entry);
      const q: any = {
        where: (w: unknown) => { entry.where = w; return q; },
        returning: () => q,
        then: (res: (v: unknown) => unknown) => res(updateResult),
      };
      return q;
    },
  });
  const transaction = async () => { log.push('transaction'); throw new Error('stopped at the transaction'); };
  // Each column is its own name, so a condition reads as `deals.privacy`.
  const schema = new Proxy({}, {
    get: (_t, table) => new Proxy({}, { get: (_c, col) => `${String(table)}.${String(col)}` }),
  });
  return { db: { select, update, transaction, delete: () => { log.push('delete'); return { where: async () => {} }; } }, schema };
});

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
}));

import { DealRepository } from './deal.repository';

const repo = new DealRepository();
beforeEach(() => {
  selects.length = 0; selectResults.length = 0; updates.length = 0; updateResult = []; log.length = 0;
});

/** Every condition in a where clause, flattened through and/or. */
function conds(w: unknown): Cond[] {
  const c = w as Cond;
  if (!c || typeof c !== 'object' || !('op' in c)) return [];
  return c.op === 'and' || c.op === 'or' ? c.args.flatMap(conds) : [c];
}
const has = (w: unknown, op: string, ...args: unknown[]) =>
  conds(w).some((c) => c.op === op && JSON.stringify(c.args) === JSON.stringify(args));

describe('eraseDeal', () => {
  it('refuses a public deal before reading or deleting anything else', async () => {
    selectResults.push([{ privacy: 'PUBLIC' }]);
    await expect(repo.eraseDeal('d1')).rejects.toThrow(/public deal is never erased/);
    expect(selects).toHaveLength(1);
    expect(has(selects[0].where, 'eq', 'deals.id', 'd1')).toBe(true);
    expect(log).toEqual([]);
    expect(updates).toEqual([]);
  });
  it('goes on to erase a secure deal', async () => {
    selectResults.push([{ privacy: 'SECURE' }]);
    await expect(repo.eraseDeal('d1')).rejects.toThrow('stopped at the transaction');
    expect(log).toEqual(['transaction']);
  });
  it('and a deal from before the stamp, which the migration made secure', async () => {
    selectResults.push([{ privacy: null }]);
    await expect(repo.eraseDeal('d1')).rejects.toThrow('stopped at the transaction');
  });
});

describe('the eraser sweep', () => {
  it('picks closed, unerased SecureX deals that are secure, and no other', async () => {
    selectResults.push([]);
    await repo.closedUnerasedSecurexDeals();
    const w = selects[0].where;
    expect(has(w, 'eq', 'deals.privacy', 'SECURE')).toBe(true);
    expect(has(w, 'eq', 'deals.settlementChain', 'securex')).toBe(true);
    expect(has(w, 'isNull', 'deals.erasedAt')).toBe(true);
    // Combined with and, never or: a public deal cannot slip through another branch.
    expect((w as Cond).op).toBe('and');
    expect(conds(w).some((c) => c.op === 'eq' && c.args[0] === 'deals.privacy' && c.args[1] !== 'SECURE')).toBe(false);
  });
});

describe('saveBankAccount', () => {
  const input = { id: 'a1', holderName: 'H', accountNumber: 'FR76', currency: 'EUR' };
  it('refuses to edit an account a deal that is not over names, and writes nothing', async () => {
    selectResults.push([{ id: 'a1' }], [{ id: 'deal-1' }]);
    await expect(repo.saveBankAccount('u1', input)).rejects.toThrow('bank account in use');
    expect(updates).toEqual([]);
    // The second read is the in-use check: deals naming the account, not over.
    const w = selects[1].where;
    expect(has(w, 'eq', 'deals.buyerBankAccountId', 'a1')).toBe(true);
    expect(has(w, 'eq', 'deals.sellerBankAccountId', 'a1')).toBe(true);
    expect(conds(w).some((c) => c.op === 'notInArray' && c.args[0] === 'deals.state')).toBe(true);
  });
  it('says not found for an account that is not the caller\'s, before saying anything about its deals', async () => {
    selectResults.push([]);
    await expect(repo.saveBankAccount('u1', input)).rejects.toThrow('bank account not found');
    expect(selects).toHaveLength(1);
    expect(updates).toEqual([]);
  });
  it('edits an account no running deal names, and clears its verification', async () => {
    selectResults.push([{ id: 'a1' }], []);
    updateResult = [{ id: 'a1', userId: 'u1', currency: 'EUR' }];
    await repo.saveBankAccount('u1', input);
    expect(updates).toHaveLength(1);
    expect(updates[0].set).toMatchObject({ verifiedAt: null, verifiedBy: null });
  });
});

describe('verifyBankAccount', () => {
  it('approves the account only as the operator saw it', async () => {
    const seen = new Date('2026-10-30T12:00:00.123Z');
    updateResult = [];
    expect(await repo.verifyBankAccount('a1', 'op-1', seen)).toBeNull();
    const w = updates[0].where as Cond;
    expect(w.op).toBe('and');
    expect(has(w, 'eq', 'bankAccounts.id', 'a1')).toBe(true);
    // The other half is the timestamp match, to the millisecond the page was given.
    const stamp = JSON.stringify((w.args[1] as any)?.queryChunks ?? w.args[1]);
    expect(stamp).toContain('2026-10-30T12:00:00.123Z');
    expect(stamp).toContain('date_trunc');
  });
  it('returns the account when it matched', async () => {
    updateResult = [{ id: 'a1', userId: 'u1', verifiedBy: 'op-1' }];
    expect(await repo.verifyBankAccount('a1', 'op-1', new Date())).toMatchObject({ id: 'a1', verifiedBy: 'op-1' });
    expect(updates[0].set).toMatchObject({ verifiedBy: 'op-1' });
  });
});
