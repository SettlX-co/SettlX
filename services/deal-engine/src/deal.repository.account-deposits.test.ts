// What the accounts sweep credits to the USDC ledger as DEPOSIT (accounts/sweep.ts): never a Bitcoin credit. A
// Bitcoin deposit mints mBTC (D1: BTC stays BTC), and the account ledger is one USDC balance, so 1 BTC there would
// read as about 1.00 USDC. The query is read as SQL against a stand-in database: no Postgres.
const executed: unknown[] = [];
jest.mock('./db/client', () => {
  const actual = jest.requireActual('./db/schema');
  return { db: { execute: async (q: unknown) => { executed.push(q); return []; } }, schema: actual, pg: {} };
});

import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { DealRepository } from './deal.repository';

describe('uncreditedAccountDeposits', () => {
  it('leaves out every credit the Bitcoin rail recorded', async () => {
    await new DealRepository().uncreditedAccountDeposits();
    const text = new PgDialect().sqlToQuery(executed[0] as SQL).sql.replace(/\s+/g, ' ');
    expect(text).toMatch(/NOT EXISTS \(SELECT 1 FROM bitcoin_deposit_credits b WHERE b\.deposit_ref = c\.deposit_ref\)/);
    // The existing conditions stand.
    expect(text).toMatch(/i\.deal_id IS NULL AND i\.loan_id IS NULL AND i\.recipient IS NOT NULL/);
  });
});
