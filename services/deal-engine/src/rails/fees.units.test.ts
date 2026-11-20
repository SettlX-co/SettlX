import { MIRROR_UNITS, tokenUnits } from '@settlx/shared';
import { depositGross, depositGrossOn, depositNet, depositNetOn } from './fees';

describe('deposit quotes on a rail whose token has other decimals', () => {
  it('are depositNet and depositGross on a 6-decimal token', () => {
    for (const g of [0n, 1n, 499n, 500n, 1_000_000n, 123_456_789n]) expect(depositNetOn(g, MIRROR_UNITS)).toBe(depositNet(g));
    for (const n of [1n, 499n, 998n, 1_000_000n, 123_456_789n]) expect(depositGrossOn(n, MIRROR_UNITS)).toBe(depositGross(n));
  });

  it('on 18 decimals, quote what the escrow really leaves once rounded down to mirror units', () => {
    const u = tokenUnits(18);
    // The escrow takes 0.2% in token units, exactly: 1.998 of 999, where the mirror figure truncates to 1.
    expect(depositNet(999n)).toBe(998n);
    expect(depositNetOn(999n, u)).toBe(997n);
    for (const net of [1n, 499n, 998n, 999n, 1_000_000n, 123_456_789n, 99_999_999_999n]) {
      const g = depositGrossOn(net, u);
      expect(depositNetOn(g, u)).toBeGreaterThanOrEqual(net);
      expect(depositNetOn(g - 1n, u)).toBeLessThan(net);
    }
    expect(depositGrossOn(0n, u)).toBe(0n);
  });
});
