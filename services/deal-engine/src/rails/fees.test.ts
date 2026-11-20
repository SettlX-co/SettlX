import {
  feeOf, depositNet, depositGross, withdrawNet, stellarOriginId, toStellarAmount,
  DEPOSIT_FEE_BPS,
} from './fees';
// Literal passphrases: the Stellar SDK does not load under jest.
const Networks = { TESTNET: 'Test SDF Network ; September 2015', PUBLIC: 'Public Global Stellar Network ; September 2015' };

describe('rail fees', () => {
  it('takes 0.2%, truncated', () => {
    expect(feeOf(1_000_000n, DEPOSIT_FEE_BPS)).toBe(2_000n);
    expect(feeOf(499n, DEPOSIT_FEE_BPS)).toBe(0n);
    expect(feeOf(500n, DEPOSIT_FEE_BPS)).toBe(1n);
  });

  it('asks for the smallest deposit that covers what the deal needs', () => {
    for (const net of [1n, 499n, 500n, 998n, 999n, 1_000_000n, 110_000_000n, 123_456_789n, 99_999_999_999n]) {
      const gross = depositGross(net);
      expect(depositNet(gross)).toBeGreaterThanOrEqual(net);
      expect(depositNet(gross - 1n)).toBeLessThan(net);
    }
    expect(depositGross(0n)).toBe(0n);
  });

  it('never charges more than 0.2%', () => {
    for (const g of [1n, 7n, 501n, 1_234_567n, 10n ** 15n]) {
      expect((g - depositNet(g)) * 10_000n).toBeLessThanOrEqual(g * 20n);
      expect((g - withdrawNet(g)) * 10_000n).toBeLessThanOrEqual(g * 20n);
    }
  });

  it('keeps testnet and mainnet in different buckets', () => {
    const test = stellarOriginId(Networks.TESTNET);
    expect(test).toMatch(/^0x[0-9a-f]{64}$/);
    expect(test).not.toBe(stellarOriginId(Networks.PUBLIC));
  });

  it('writes mirror units as Stellar amounts exactly', () => {
    expect(toStellarAmount(1_000_000n)).toBe('1.0000000');
    expect(toStellarAmount(2_000n)).toBe('0.0020000');
    expect(toStellarAmount(123_456_789n)).toBe('123.4567890');
  });
});
