// What the repository writes and sums for a deal in BTC, read from the SQL drizzle builds over a stand-in driver (no
// Postgres here; deal-amount.pg.int.test.ts runs the same against a real one, opt-in).
const queries: Array<{ sql: string; params: unknown[] }> = [];
jest.mock('./db/client', () => {
  const { drizzle } = jest.requireActual('drizzle-orm/pg-proxy');
  const schema = jest.requireActual('./db/schema');
  return { db: drizzle(async (sql: string, params: unknown[]) => { queries.push({ sql, params }); return { rows: [] }; }, { schema }), schema };
});

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  blindIndex: async () => 'bidx',
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: unknown) => row,
}));

import { DealRepository } from './deal.repository';

const repo = new DealRepository();
beforeEach(() => { queries.length = 0; });

it('the deal volume counts every deal and sums BTC apart, never into the total', async () => {
  await repo.kpiDealVolume();
  const q = queries[0].sql;
  expect(q).toMatch(/group by "deals"\."state"/);
  expect(q).toMatch(/sum\("total_amount"\) filter \(where "currency" IS DISTINCT FROM 'BTC'\)/);
  expect(q).toMatch(/sum\("total_amount"\) filter \(where "currency" = 'BTC'\)/);
  // No sum of the amounts without one of the two filters.
  expect(q.match(/sum\("total_amount"\)/g)).toHaveLength(2);
});

it("a deposit is written in its rail's currency: BTC on a Bitcoin network, USDC on the others as before", async () => {
  const open = async (network: string) => {
    queries.length = 0;
    await repo.createDealDeposit({
      id: '00000000-0000-4000-8000-000000000001', userId: '00000000-0000-4000-8000-000000000002', dealId: null, recipient: '0xr',
      network, account: 'acct', origin: '0xo', gross: '1', fee: '0', net: '1', expiresAt: new Date(0),
    });
    return queries[0].params;
  };
  expect(await open('bitcoin-testnet')).toContain('BTC');
  for (const n of ['stellar-testnet', 'ethereum-sepolia']) {
    const params = await open(n);
    expect(params).toContain('USDC');
    expect(params).not.toContain('BTC');
  }
});

describe('the amount a deal is written with', () => {
  const create = async (totalAmount: string, over: Record<string, unknown> = {}) => {
    queries.length = 0;
    await repo.create({
      reference: 'r', buyerId: '00000000-0000-4000-8000-000000000001', sellerId: '00000000-0000-4000-8000-000000000002',
      fundingCurrency: 'USDC', payoutCurrency: 'USDC', totalAmount, feeBps: 100, context: {} as any, privacy: 'PUBLIC', rail: 'CRYPTO', ...over,
    } as any, { queueInviteEmail: false }).catch(() => undefined); // the stand-in answers no row
    const q = queries.find((x) => x.sql.startsWith('insert into "deals"'));
    if (!q) return null;
    const at = (c: string) => q.sql.slice(q.sql.indexOf('(') + 1).split(', ').findIndex((x) => x.startsWith(`"${c}"`));
    // `default` columns take no parameter: count those before it out.
    const values = q.sql.slice(q.sql.indexOf('values (') + 8).split(', ');
    const n = Number(/\$(\d+)/.exec(values[at('total_amount')])![1]);
    return q.params[n - 1];
  };
  it('is two decimals for USD and fiat whatever the caller sent, as the column always made it', async () => {
    expect(await create('100')).toBe('100.00');
    expect(await create('100.5', { rail: 'FIAT', currency: 'EUR' })).toBe('100.50');
  });
  it('is up to six for BTC, and one of more decimals is refused before anything is written', async () => {
    expect(await create('1.234567', { currency: 'BTC' })).toBe('1.234567');
    for (const [amount, over] of [['1.2345678', { currency: 'BTC' }], ['1.234', {}]] as const) {
      expect(await create(amount, over)).toBeNull();
      expect(queries).toEqual([]);
    }
  });
});
