/**
 * DealRepository.addRailVault (audit DE:L-1): the new vault, its owner-0 key
 * and the old vault's move to ROTATING are written through one transaction,
 * so a failure leaves none of them. The database is faked at drizzle's
 * surface; each statement is rendered to SQL to check what it touches.
 */

const mockWrites: { via: 'tx' | 'db'; what: string; sql?: { sql: string; params: unknown[] } }[] = [];
const mockFail = { update: false };

jest.mock('./db/client', () => {
  const schema = jest.requireActual('./db/schema');
  const { getTableName } = jest.requireActual('drizzle-orm');
  const { PgDialect: Dialect } = jest.requireActual('drizzle-orm/pg-core');
  const render = (w: any) => new Dialect().sqlToQuery(w);
  const writer = (via: 'tx' | 'db') => ({
    insert: (t: any) => ({ values: async (v: any) => { mockWrites.push({ via, what: `insert ${getTableName(t)} ${v.status ?? ''}`.trim() }); } }),
    update: (t: any) => ({
      set: (s: any) => ({
        where: async (w: any) => {
          if (mockFail.update) throw new Error('connection terminated');
          mockWrites.push({ via, what: `update ${getTableName(t)} ${JSON.stringify(s)}`, sql: render(w) });
        },
      }),
    }),
  });
  return {
    schema, pg: {},
    db: { ...writer('db'), transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(writer('tx')) },
  };
});
jest.mock('./crypto', () => ({ ...jest.requireActual('./crypto'), keys: () => ({}), encryptField: async () => 'sealed' }));

import { DealRepository } from './deal.repository';

const vault = { network: 'ethereum-sepolia', address: '0xNEW', owners: ['0xo0', '0xco', '0xcold'], serverSecret: 's', activeAt: new Date(0) };

beforeEach(() => { mockWrites.length = 0; mockFail.update = false; });

test('a replacement is stored with its key, and the vault it replaces becomes ROTATING, in one transaction', async () => {
  await new DealRepository().addRailVault({ ...vault, replaces: 'old-id' });
  expect(mockWrites.map((w) => [w.via, w.what])).toEqual([
    ['tx', 'insert rail_vaults ANNOUNCED'],
    ['tx', 'insert rail_vault_keys'],
    ['tx', 'update rail_vaults {"status":"ROTATING"}'],
  ]);
  // Only that vault, and only from ACTIVE or ANNOUNCED: a RETIRED one (the migration's) is never revived.
  const where = mockWrites[2].sql!;
  expect(where.sql).toMatch(/"rail_vaults"\."id" = \$1 and "rail_vaults"\."status" in \(\$2, \$3\)/);
  expect(where.params).toEqual(['old-id', 'ACTIVE', 'ANNOUNCED']);
});

test('a vault that replaces nothing touches no other vault', async () => {
  await new DealRepository().addRailVault({ ...vault, replaces: null });
  expect(mockWrites.map((w) => w.what)).toEqual(['insert rail_vaults ANNOUNCED', 'insert rail_vault_keys']);
});

test('a failure marking the old vault fails the whole transaction', async () => {
  mockFail.update = true;
  await expect(new DealRepository().addRailVault({ ...vault, replaces: 'old-id' })).rejects.toThrow('connection terminated');
  expect(mockWrites.every((w) => w.via === 'tx')).toBe(true);
});
