import { balanceCovers } from './ledger';

/**
 * A debit's balance check (debitWithin): decimal-exact, never through floats.
 * A Number holds about 15-16 significant digits, so on a ten-figure balance
 * at 6 decimals it could not tell one base unit too much from enough.
 */
describe('whether a balance covers a debit', () => {
  it('refuses a one-unit overdraft at a large balance', () => {
    expect(balanceCovers('1000000000000.000000', '1000000000000.000001')).toBe(false);
    // What the float compare got wrong: the two read as the same Number.
    expect(Number('1000000000000.000000') < Number('1000000000000.000001')).toBe(false);
  });

  it('covers exactly the balance, and anything under it, whatever the decimals written', () => {
    expect(balanceCovers('1000000000000.000001', '1000000000000.000001')).toBe(true);
    expect(balanceCovers('1100', '1100.0')).toBe(true);
    expect(balanceCovers('1100.000000', '600.5')).toBe(true);
    expect(balanceCovers('0', '0.000001')).toBe(false);
  });

  it('reads a negative balance as one', () => {
    expect(balanceCovers('-5.000000', '0.000001')).toBe(false);
    expect(balanceCovers('-0.000001', '0')).toBe(false);
  });

  it('refuses what is not a plain decimal amount', () => {
    expect(() => balanceCovers('1e9', '1')).toThrow(/not an amount/);
    expect(() => balanceCovers('100', 'abc')).toThrow(/not an amount/);
  });
});
