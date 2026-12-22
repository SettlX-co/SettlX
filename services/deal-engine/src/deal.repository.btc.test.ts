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
import { unrecordedLoanDeposits } from './loans/store';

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

describe('what sums base units across deals, deposits and withdrawals', () => {
  const BITCOIN = ['bitcoin', 'bitcoin-testnet', 'bitcoin-regtest'];
  const flat = (q: { sql: string }) => q.sql.replace(/\s+/g, ' ');

  it('the public payouts in the hot wallet are the USD rails\' unless BTC is asked for, never both', async () => {
    await repo.publicPayoutsInHotWallet();
    expect(flat(queries[0])).toMatch(/"network" not in \(/);
    expect(queries[0].params).toEqual(expect.arrayContaining(BITCOIN));
    queries.length = 0;
    await repo.publicPayoutsInHotWallet('BTC');
    expect(flat(queries[0])).toMatch(/"network" in \(/);
    expect(flat(queries[0])).not.toMatch(/not in/);
    expect(queries[0].params).toEqual(expect.arrayContaining(BITCOIN));
  });

  it("the back-to-back carve-outs in the USD hot wallet leave a BTC sale's out", async () => {
    await repo.b2bSupplierDueInHotWallet().catch(() => undefined);
    expect(flat(queries[0])).toContain("d.currency IS DISTINCT FROM 'BTC'");
  });

  it("the public reserve is the USD deals' unless BTC is asked for: a deal in BTC, or on a Bitcoin network, is never in it", async () => {
    await repo.publicReserveRows(6);
    expect(flat(queries[0])).toMatch(/AND d\.currency IS DISTINCT FROM 'BTC' AND d\.chain NOT IN \(/);
    expect(queries[0].params).toEqual(expect.arrayContaining(BITCOIN));
    queries.length = 0;
    await repo.publicReserveRows(6, 'BTC');
    expect(flat(queries[0])).toMatch(/AND d\.currency = 'BTC' AND d\.chain IN \(/);
    expect(flat(queries[0])).not.toMatch(/d\.chain NOT IN/);
    expect(queries[0].params).toEqual(expect.arrayContaining(BITCOIN));
  });

  it('a Bitcoin credit is never a loan repayment: the loan ledger is in USD', async () => {
    await unrecordedLoanDeposits();
    expect(flat(queries[0])).toMatch(/\(i\.network IS NULL OR i\.network NOT IN \(/);
    expect(queries[0].params).toEqual(expect.arrayContaining(BITCOIN));
    // As the account ledger does: any reference the Bitcoin rail recorded, whatever its intent's network says.
    expect(flat(queries[0])).toContain('NOT EXISTS (SELECT 1 FROM bitcoin_deposit_credits b WHERE b.deposit_ref = c.deposit_ref)');
  });
});

describe('a Bitcoin payout is over once its payment is confirmed, not at its broadcast', () => {
  it('a deal has a withdrawal running while a Bitcoin row is PAID and its payment is not CONFIRMED', async () => {
    await repo.pendingWithdrawalCount('00000000-0000-4000-8000-000000000001');
    const q = queries[0].sql.replace(/\s+/g, ' ');
    expect(q).toMatch(/"status" = \$\d+ and "securex_withdrawals"\."network" in \(/);
    expect(q).toContain("NOT EXISTS (SELECT 1 FROM bitcoin_payments bp WHERE bp.redemption_ref = securex_withdrawals.redemption_ref AND bp.state = 'CONFIRMED')");
  });

  it("a BTC deal's money still moving: payouts not confirmed, and deposits that can still be minted to it", async () => {
    await repo.bitcoinMoneyMoving('00000000-0000-4000-8000-000000000001').catch(() => undefined);
    const q = queries[0].sql.replace(/\s+/g, ' ');
    expect(q).toContain("w.status NOT IN ('PAID', 'FAILED', 'RETURNED')");
    expect(q).toContain("bp.state = 'CONFIRMED'");
    expect(q).toContain("c.state IN ('PENDING', 'HELD', 'MINTING')");
    expect(q).toMatch(/i\.created_at > now\(\) - interval '31 days'/);
  });
});
