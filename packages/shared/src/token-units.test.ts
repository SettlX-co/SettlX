import { MIRROR_DECIMALS, MIRROR_UNITS, TokenDecimalsRefused, tokenUnits } from './token-units';

describe('token units', () => {
  it('is the identity on a 6-decimal token', () => {
    expect(MIRROR_DECIMALS).toBe(6);
    expect(MIRROR_UNITS.decimals).toBe(6);
    expect(MIRROR_UNITS.toMirror(1_234_567n)).toBe(1_234_567n);
    expect(MIRROR_UNITS.toToken(1_234_567n)).toBe(1_234_567n);
  });

  it('rounds what comes in down and pays what goes out exactly, on an 18-decimal token', () => {
    const u = tokenUnits(18);
    expect(u.toToken(1_000_000n)).toBe(10n ** 18n);
    expect(u.toMirror(10n ** 18n)).toBe(1_000_000n);
    expect(u.toMirror(10n ** 18n + 999_999_999_999n)).toBe(1_000_000n);
    expect(u.toMirror(999_999_999_999n)).toBe(0n);
    for (const m of [0n, 1n, 998_000_000n, 123_456_789_012n]) expect(u.toMirror(u.toToken(m))).toBe(m);
  });

  it('refuses a token with fewer than 6 decimals, and anything that is not a decimals count', () => {
    for (const d of [0, 2, 5]) expect(() => tokenUnits(d)).toThrow(TokenDecimalsRefused);
    expect(() => tokenUnits(5)).toThrow('a token with 5 decimals cannot carry 6-decimal mirror amounts: refused');
    for (const d of [-1, 1.5, 78, Number.NaN]) expect(() => tokenUnits(d)).toThrow(TokenDecimalsRefused);
  });

  it('refuses a negative amount both ways', () => {
    expect(() => tokenUnits(18).toMirror(-1n)).toThrow('an amount cannot be negative');
    expect(() => tokenUnits(18).toToken(-1n)).toThrow('an amount cannot be negative');
  });
});
