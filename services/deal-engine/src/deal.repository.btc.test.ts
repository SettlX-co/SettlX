// What the repository writes and sums for a deal in BTC, read from the SQL drizzle builds over a stand-in driver (no
// Postgres here; deal-amount.pg.int.test.ts runs the same against a real one, opt-in).
const queries: Array<{ sql: string; params: unknown[] }> = [];
jest.mock('./db/client', () => {
  const { drizzle } = jest.requireActual('drizzle-orm/pg-proxy');
  const schema = jest.requireActual('./db/schema');
  return { db: drizzle(async (sql: string, params: unknown[]) => { queries.push({ sql, params }); return { rows: [] }; }, { schema }), schema };
});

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
