import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalDealAmount, dealFee, dealSum, insuredSuggestion, trancheTexts } from './deal-amount';
import { amountsOf, trancheOf } from './securex/actions';

const USD = { rail: 'CRYPTO', currency: null };
const EUR = { rail: 'FIAT', currency: 'EUR' };
const BTC = { rail: 'CRYPTO', currency: 'BTC' };

describe('the one form a deal amount is stored in', () => {
  it('a USD or fiat amount reads as the numeric(20,2) column gave it, to the character', () => {
    const asPostgres: Array<[string, string]> = [
      ['100', '100.00'], ['100.5', '100.50'], ['100.50', '100.50'], ['100.00', '100.00'], ['0', '0.00'], ['0.01', '0.01'], ['007.1', '7.10'],
      ['1250.55', '1250.55'], ['999999999999999999.99', '999999999999999999.99'],
    ];
    for (const deal of [USD, EUR, {}]) for (const [given, stored] of asPostgres) expect(canonicalDealAmount(given, deal)).toBe(stored);
  });
  it('a BTC amount keeps up to six decimals, at least two, and no zero beyond them', () => {
    for (const [given, stored] of [
      ['0.000001', '0.000001'], ['0.01', '0.01'], ['1.234567', '1.234567'], ['1', '1.00'], ['1.5', '1.50'], ['1.230000', '1.23'], ['0.100', '0.10'], ['0.0010', '0.001'],
    ]) expect(canonicalDealAmount(given, BTC)).toBe(stored);
  });
  it('refuses more decimals than its currency has, never rounding, and more digits than the column took', () => {
    expect(() => canonicalDealAmount('1.2345678', BTC)).toThrow(/6 decimals/);
    for (const deal of [USD, EUR]) for (const bad of ['1.234', '100.000']) expect(() => canonicalDealAmount(bad, deal)).toThrow(/2 decimals/);
    for (const deal of [USD, BTC]) expect(() => canonicalDealAmount('1000000000000000000', deal)).toThrow(/too large/);
  });
  it('refuses what is not a plain amount', () => {
    for (const bad of ['', '-1', '1e3', 'NaN', '1.', '.5', '1,5', ' 1']) expect(() => canonicalDealAmount(bad, BTC)).toThrow(/amount/);
  });
});

describe('the figures derived from a deal amount', () => {
  // The expressions the routes used before BTC, kept here as the reference: a USD figure may not move by one character.
  const oldFee = (t: string, bps: number) => ((Number(t) * bps) / 10_000).toFixed(7);
  const oldTranche = (t: string, pct: number) => ((pct / 100) * Number(t)).toFixed(2);
  const totals = ['100.00', '0.01', '33.33', '1234567.89', '99999.99', '0.07', '1000000000000.05', '18.15'];
  const splits = [[100], [33, 33, 34], [7, 13, 80], [1, 99], [29, 71]];

  it('are unchanged for USD and fiat, float rounding included', () => {
    for (const deal of [USD, EUR]) for (const t of totals) {
      for (const bps of [0, 35, 100, 200, 1000]) expect(dealFee(t, bps, deal)).toBe(oldFee(t, bps));
      expect(dealSum([t], deal)).toBe(Number(t).toFixed(7));
      expect(dealSum([t, oldFee(t, 200), oldFee(t, 1000)], deal)).toBe((Number(t) + Number(oldFee(t, 200)) + Number(oldFee(t, 1000))).toFixed(7));
      for (const s of splits) {
        const ms = s.map((pct, i) => ({ seq: i + 1, pct }));
        expect([...trancheTexts(t, ms, deal).values()]).toEqual(s.map((pct) => oldTranche(t, pct)));
      }
      expect(insuredSuggestion(t, 'USDC')).toBe((Number(t) * 1.1).toFixed(2));
    }
  });

  it('are the escrow\'s own for BTC, in whole units: the fee, the fund, the total due', () => {
    for (const t of ['1.234567', '0.000001', '0.01', '123456789012.345679']) {
      const a = amountsOf({ totalAmount: t, feeBps: 200 }, 6);
      const seven = (v: bigint) => `${v / 1_000_000n}.${(v % 1_000_000n).toString().padStart(6, '0')}0`;
      expect(dealFee(t, 200, BTC)).toBe(seven(a.fee));
      expect(dealFee(t, 1000, BTC)).toBe(seven(a.buffer));
      expect(dealSum([t, dealFee(t, 1000, BTC)], BTC)).toBe(seven(a.toFund));
    }
    expect(dealFee('1.234567', 200, BTC)).toBe('0.0246910');
  });

  it('split a BTC amount as the escrow does, the last tranche taking the rest: the parts are the total', () => {
    for (const t of ['1.234567', '0.000007', '0.01', '123456789012.345679']) for (const s of splits) {
      const ms = s.map((pct, i) => ({ seq: i + 1, pct }));
      const { total } = amountsOf({ totalAmount: t, feeBps: 0 }, 6);
      const parts = [...trancheTexts(t, ms, BTC)].map(([seq, text]) => {
        expect(text).toMatch(/^\d+\.\d{2,6}$/);
        const units = amountsOf({ totalAmount: text, feeBps: 0 }, 6).total;
        expect(units).toBe(trancheOf({ milestones: ms }, total, seq));
        return units;
      });
      expect(parts.reduce((a, b) => a + b, 0n)).toBe(total);
    }
    expect([...trancheTexts('1.234567', [{ seq: 1, pct: 33 }, { seq: 2, pct: 33 }, { seq: 3, pct: 34 }], BTC).values()])
      .toEqual(['0.407407', '0.407407', '0.419753']);
    // A draft whose milestones do not add up to 100 yet: each its share, no rest to give.
    expect([...trancheTexts('1.00', [{ seq: 1, pct: 33 }], BTC).values()]).toEqual(['0.33']);
  });

  it('the insured value a document suggests is 110%, in units for BTC', () => {
    expect(insuredSuggestion('1.234567', 'BTC')).toBe('1.358023');
    expect(insuredSuggestion('0.01', 'BTC')).toBe('0.011');
  });
});

it('migration 0046 is in the journal, and changes the type of nothing but the amount', () => {
  const dir = join(__dirname, '..', 'drizzle');
  const last = JSON.parse(readFileSync(join(dir, 'meta', '_journal.json'), 'utf8')).entries.find((e: { idx: number }) => e.idx === 46);
  expect(last).toMatchObject({ idx: 46, tag: '0046_deal_amount_precision' });
  const sql = readFileSync(join(dir, `${last.tag}.sql`), 'utf8');
  expect(sql.match(/ALTER COLUMN .*/g)).toEqual(['ALTER COLUMN "total_amount" TYPE numeric;']);
  // Before it asks for the lock, a bound on waiting for it: the site's queries queue behind the wait.
  expect(sql.indexOf("SET LOCAL lock_timeout = '5s';")).toBeGreaterThan(-1);
  expect(sql.indexOf('SET LOCAL lock_timeout')).toBeLessThan(sql.indexOf('ALTER TABLE'));
  // No USING, no cast: a cast to a scale would rewrite the strings parties signed.
  expect(sql.replace(/^--(?!>).*$/gm, '')).not.toMatch(/USING|::|UPDATE/i);
});
