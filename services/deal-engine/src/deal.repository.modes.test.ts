// There is no Postgres-backed repository test in this package, so the queries
// themselves are exercised by the route-level tests in Task 4 and by the
// devnet. What is checked here is the logic that does not need a database:
// which deal states are open, and that no path stores a secure user with
// fiat rails.
const updates: Array<Record<string, unknown>> = [];
let customerRow: Record<string, unknown> | undefined;

jest.mock('./db/client', () => {
  const select = () => {
    const q: any = {
      from: () => q, where: () => q, limit: () => q,
      then: (res: (v: unknown) => unknown) => res(customerRow ? [customerRow] : []),
    };
    return q;
  };
  const update = () => ({
    set: (values: Record<string, unknown>) => ({ where: async () => { updates.push(values); } }),
  });
  return { db: { select, update }, schema: new Proxy({}, { get: () => new Proxy({}, { get: () => ({}) }) }) };
});

import { DealRepository, TERMINAL_DEAL_STATES } from './deal.repository';

const repo = new DealRepository();
beforeEach(() => { updates.length = 0; customerRow = undefined; });

describe('open and over deals', () => {
  it('only a deal that has finished one way or another frees its bank account', () => {
    expect([...TERMINAL_DEAL_STATES].sort()).toEqual(['CANCELLED', 'COMPLETED', 'REFUNDED', 'RELEASED']);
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
