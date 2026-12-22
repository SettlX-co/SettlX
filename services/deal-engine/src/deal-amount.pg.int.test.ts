/**
 * Migration 0046 (deals.total_amount from numeric(20,2) to numeric with bounds) and the sums over it on a REAL Postgres:
 * every amount already stored reads as the same string after it, a USD amount is still stored and read with two
 * decimals, a BTC one with up to six, and the dashboard's volume keeps BTC apart.
 *
 * Opt-in, as rails/bitcoin/store.pg.int.test.ts (the same switch, a local scratch database with the migrations applied):
 *   RAILS_BTC_PG_IT=1 DATABASE_URL=postgres://user:pass@127.0.0.1:PORT/db \
 *     npx jest src/deal-amount.pg.int.test.ts
 * The migration itself is run on a table of its own in a throw-away schema, in a transaction that is rolled back.
 */
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { eq, inArray, sql } from 'drizzle-orm';
import { db, pg, schema } from './db/client';
import { canonicalDealAmount } from './deal-amount';
import { DealRepository } from './deal.repository';

const RUN = process.env.RAILS_BTC_PG_IT === '1';
if (RUN) {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('RAILS_BTC_PG_IT=1 needs DATABASE_URL (a scratch Postgres with the migrations applied)');
  const host = new URL(url).hostname;
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    throw new Error(`RAILS_BTC_PG_IT writes to the database: refusing a non-local host (${host})`);
  }
}
const suite = RUN ? describe : describe.skip;
jest.setTimeout(60_000);

class Undo extends Error {}

suite('a deal amount on a real Postgres', () => {
  const made: string[] = [];
  afterAll(async () => {
    try { if (made.length) await db.delete(schema.deals).where(inArray(schema.deals.id, made)); }
    finally { await pg.end({ timeout: 5 }); }
  });

  it('migration 0046 keeps every stored string, then takes six decimals and refuses a seventh, a 19th digit and NaN', async () => {
    const statements = readFileSync(join(__dirname, '..', 'drizzle', '0046_deal_amount_precision.sql'), 'utf8').split('--> statement-breakpoint');
    const scratch = `it_${randomUUID().slice(0, 8)}`;
    await db.transaction(async (tx) => {
      await tx.execute(sql.raw(`CREATE SCHEMA "${scratch}"`));
      await tx.execute(sql.raw(`SET LOCAL search_path TO "${scratch}"`));
      await tx.execute(sql.raw('CREATE TABLE "deals" ("n" serial PRIMARY KEY, "total_amount" numeric(20, 2) NOT NULL)'));
      await tx.execute(sql.raw(`INSERT INTO "deals" ("total_amount") VALUES (100.00), (100), (0), (1250.5), (0.01), (999999999999999999.99)`));
      const read = async () => ((await tx.execute(sql.raw('SELECT "total_amount"::text AS t FROM "deals" ORDER BY "n"'))) as unknown as Array<{ t: string }>).map((r) => r.t);
      const before = await read();
      expect(before).toEqual(['100.00', '100.00', '0.00', '1250.50', '0.01', '999999999999999999.99']);
      for (const s of statements) await tx.execute(sql.raw(s));
      expect(await read()).toEqual(before);
      await tx.execute(sql.raw(`INSERT INTO "deals" ("total_amount") VALUES ('1.234567'), ('0.000001'), ('100.00')`));
      expect((await read()).slice(before.length)).toEqual(['1.234567', '0.000001', '100.00']);
      for (const bad of ['1.2345678', '1000000000000000000', '-1000000000000000000', 'NaN', 'Infinity']) {
        // Its own savepoint: the refusal ends the statement, not the transaction.
        await expect(tx.transaction(async (sp) => { await sp.execute(sql.raw(`INSERT INTO "deals" ("total_amount") VALUES ('${bad}')`)); })).rejects.toBeDefined();
      }
      throw new Undo();
    }).catch((e) => { if (!(e instanceof Undo)) throw e; });
  });

  it('the migrated table stores a USD amount as before and a BTC one to the unit, and the volume sums them apart', async () => {
    const state = `IT-${randomUUID().slice(0, 8)}`;
    const insert = async (given: string, deal: { rail: string; currency: string | null }) => {
      const id = randomUUID();
      made.push(id);
      await db.insert(schema.deals).values({
        id, reference: id, referenceBidx: id, fundingCurrency: 'USDC', payoutCurrency: 'USDC', state, feeBps: 0, context: {} as any,
        rail: deal.rail, currency: deal.currency, totalAmount: canonicalDealAmount(given, deal),
      });
      const [row] = await db.select({ t: schema.deals.totalAmount }).from(schema.deals).where(eq(schema.deals.id, id));
      return row.t;
    };
    expect(await insert('100', { rail: 'CRYPTO', currency: null })).toBe('100.00');
    expect(await insert('50.5', { rail: 'FIAT', currency: 'EUR' })).toBe('50.50');
    expect(await insert('1.234567', { rail: 'CRYPTO', currency: 'BTC' })).toBe('1.234567');
    expect(await insert('2', { rail: 'CRYPTO', currency: 'BTC' })).toBe('2.00');
    const row = (await new DealRepository().kpiDealVolume()).byState.find((r) => r.state === state);
    expect(row).toEqual({ state, count: 4, totalAmount: '150.50', btcTotalAmount: '3.234567' });
  });
});
