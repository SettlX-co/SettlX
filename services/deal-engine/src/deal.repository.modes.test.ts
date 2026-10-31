// There is no Postgres-backed repository test in this package, so the queries
// themselves are exercised by the route-level tests in Task 4 and by the
// devnet. What is checked here is the logic that does not need a database:
// which deal states are open, and that no path stores a secure user with
// fiat rails.
const updates: Array<Record<string, unknown>> = [];
let customerRow: Record<string, unknown> | undefined;
/** What the next plain selects answer, in order; once empty, `customerRow`. */
const selectQueue: unknown[][] = [];

jest.mock('./db/client', () => {
  const select = () => {
    const q: any = {
      from: () => q, innerJoin: () => q, where: () => q, limit: () => q,
      then: (res: (v: unknown) => unknown) => res(selectQueue.length ? selectQueue.shift() : customerRow ? [customerRow] : []),
    };
    return q;
  };
  const update = () => ({
    set: (values: Record<string, unknown>) => ({
      where: () => {
        updates.push(values);
        const done: any = Promise.resolve();
        done.returning = async () => [{ id: 'acc1', ...values }];
        return done;
      },
    }),
  });
  // A transaction over one deal row: what it reads, what it writes.
  const transaction = async (fn: (tx: unknown) => unknown) => {
    const tx = {
      select: () => {
        const q: any = {
          from: () => q, where: () => q, orderBy: () => q, limit: () => q,
          for: (mode: string) => { txLog.push(`lock:${mode}`); return q; },
          then: (res: (v: unknown) => unknown) => res(q.audit ? [] : dealRow ? [dealRow] : []),
        };
        q.orderBy = () => { q.audit = true; return q; };
        return q;
      },
      update: () => ({ set: (values: Record<string, unknown>) => ({ where: async () => { txLog.push(values); } }) }),
      insert: () => ({ values: async (v: Record<string, unknown>) => { txLog.push({ audit: v.eventType }); } }),
    };
    return fn(tx);
  };
  return { db: { select, update, transaction }, schema: new Proxy({}, { get: () => new Proxy({}, { get: () => ({}) }) }) };
});
const txLog: Array<Record<string, unknown> | string> = [];
let dealRow: Record<string, unknown> | undefined;

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
}));

import { DealRepository, TERMINAL_DEAL_STATES, acceptStampColumns } from './deal.repository';

const repo = new DealRepository();
beforeEach(() => { updates.length = 0; customerRow = undefined; txLog.length = 0; dealRow = undefined; selectQueue.length = 0; });

describe('open and over deals', () => {
  it('only a deal that has finished one way or another frees its bank account', () => {
    expect([...TERMINAL_DEAL_STATES].sort()).toEqual(['CANCELLED', 'COMPLETED', 'REFUNDED', 'RELEASED', 'SETTLED']);
  });
  it('a deal still in progress, or in dispute, is open', () => {
    for (const s of ['DRAFT', 'PROPOSED', 'ACCEPTED', 'ACTIVE', 'FULLY_FUNDED', 'RELEASE_PENDING', 'DISPUTED']) {
      expect((TERMINAL_DEAL_STATES as readonly string[]).includes(s)).toBe(false);
    }
  });
});

describe('setCustomerRails', () => {
  it('refuses fiat or both for a secure user', async () => {
    customerRow = { userId: 'u1', mode: 'SECURE', rails: 'CRYPTO', party: 'BUYER' };
    await expect(repo.setCustomerRails('u1', 'FIAT')).rejects.toThrow(/^RAIL_NOT_ALLOWED_SECURE/);
    await expect(repo.setCustomerRails('u1', 'BOTH')).rejects.toThrow(/^RAIL_NOT_ALLOWED_SECURE/);
    expect(updates).toEqual([]);
  });
  it('lets a secure user keep crypto, and a public user choose any', async () => {
    customerRow = { userId: 'u1', mode: 'SECURE', rails: 'CRYPTO', party: 'BUYER' };
    await repo.setCustomerRails('u1', 'CRYPTO');
    customerRow = { userId: 'u2', mode: 'PUBLIC', rails: 'CRYPTO', party: 'BUYER' };
    await repo.setCustomerRails('u2', 'BOTH');
    expect(updates).toEqual([{ rails: 'CRYPTO' }, { rails: 'BOTH' }]);
  });
  it('refuses a user that does not exist', async () => {
    await expect(repo.setCustomerRails('nobody', 'CRYPTO')).rejects.toThrow('customer not found');
  });
});

describe('setCustomerMode', () => {
  it('going secure also sets crypto rails; going public leaves them alone', async () => {
    await repo.setCustomerMode('u1', 'SECURE');
    await repo.setCustomerMode('u1', 'PUBLIC');
    expect(updates).toEqual([{ mode: 'SECURE', rails: 'CRYPTO' }, { mode: 'PUBLIC' }]);
  });
});

describe('acceptStampColumns', () => {
  it('writes only what the seller gave', () => {
    expect(acceptStampColumns({})).toEqual({});
    expect(acceptStampColumns({ sellerBankAccountId: 'a1' })).toEqual({ sellerBankAccountId: 'a1' });
    expect(acceptStampColumns({ sellerPayoutWallet: 'G...' })).toEqual({ sellerPayoutWallet: 'G...' });
  });
});

describe('sellerAccept', () => {
  const proposed = () => ({
    id: 'd1', state: 'PROPOSED',
    context: { sellerAccepted: false, buyerKycPassed: false },
  });
  it('locks the deal, and writes the stamp, the acceptance and the new state in one update, audited', async () => {
    dealRow = proposed();
    const out = await repo.sellerAccept('d1', { sellerPayoutWallet: 'GABC' });
    expect(out.state).toBe('ACCEPTED');
    expect(txLog[0]).toBe('lock:update');
    const writes = txLog.filter((x) => typeof x === 'object' && !('audit' in (x as object))) as Array<Record<string, unknown>>;
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({
      state: 'ACCEPTED', sellerPayoutWallet: 'GABC', context: expect.objectContaining({ sellerAccepted: true }),
    });
    expect(writes[0].sellerAcceptedAt).toBeInstanceOf(Date);
    expect(txLog).toContainEqual({ audit: 'STATE_TRANSITION' });
  });
  it('refuses a deal that is no longer proposed, and writes nothing: the stamp cannot be rewritten', async () => {
    dealRow = { ...proposed(), state: 'ACCEPTED', sellerPayoutWallet: 'GOLD' };
    await expect(repo.sellerAccept('d1', { sellerPayoutWallet: 'GNEW' })).rejects.toThrow('deal not in PROPOSED state');
    expect(txLog.filter((x) => typeof x === 'object')).toEqual([]);
  });
  it('refuses a deal that does not exist', async () => {
    await expect(repo.sellerAccept('nope')).rejects.toThrow(/not found/);
  });
});

describe('saveBankAccount: an account a deal that is not over names', () => {
  const edit = { id: 'acc1', holderName: 'Seller SA', accountNumber: 'FR76 0000 0000 0000', currency: 'EUR' };

  it('may be edited in its currency mid-deal, and its verification is cleared until SettlX verifies it again', async () => {
    // The caller's own account, in EUR; a running deal names it.
    selectQueue.push([{ id: 'acc1', currency: 'EUR' }], [{ id: 'd1' }]);
    const saved: any = await repo.saveBankAccount('u1', edit);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ holderName: 'Seller SA', currency: 'EUR', verifiedAt: null, verifiedBy: null });
    expect(saved.verifiedAt).toBeNull();
  });

  it('cannot change currency', async () => {
    selectQueue.push([{ id: 'acc1', currency: 'EUR' }], [{ id: 'd1' }]);
    await expect(repo.saveBankAccount('u1', { ...edit, currency: 'chf' })).rejects.toThrow('bank account in use');
    expect(updates).toEqual([]);
  });

  it('changes currency freely once no running deal, wire order or open deal address needs it', async () => {
    selectQueue.push([{ id: 'acc1', currency: 'EUR' }], [], [], []);
    await repo.saveBankAccount('u1', { ...edit, currency: 'CHF' });
    expect(updates[0]).toMatchObject({ currency: 'CHF', verifiedAt: null });
  });
});
