import { depositGross, depositNet } from '../fees';
import { taprootAddress } from './derive';
import { bip21, btcDecimal, btcDepositSats, btcDepositSplit, satsToMirror } from './fees';

const TB = taprootAddress(new Uint8Array(32).fill(1), 'bitcoin-testnet', 0, 0).address;

describe('satsToMirror: one mirror unit is 100 sat, rounded down (D4)', () => {
  it('drops what is under 100 sat', () => {
    expect(satsToMirror(0n)).toBe(0n);
    expect(satsToMirror(99n)).toBe(0n);
    expect(satsToMirror(100n)).toBe(1n);
    expect(satsToMirror(199n)).toBe(1n);
    expect(satsToMirror(2_100_000_000_000_000n)).toBe(21_000_000_000_000n);
  });
  it('refuses a negative amount', () => {
    expect(() => satsToMirror(-1n)).toThrow(/negative/);
  });
});

describe('btcDepositSplit: the 0.2% fee on the mirror amount, as the Stellar path takes it', () => {
  it('rounds the satoshis down to mirror units, then truncates the fee', () => {
    // 1 BTC = 1 000 000 mirror units; 0.2% is 2 000.
    expect(btcDepositSplit(100_000_000n)).toEqual({ sats: 100_000_000n, gross: 1_000_000n, fee: 2_000n, net: 998_000n });
    // 123 456 789 sat: 1 234 567 units (89 sat stay behind), fee floor(1 234 567 * 20 / 10 000) = 2 469.
    expect(btcDepositSplit(123_456_789n)).toEqual({ sats: 123_456_789n, gross: 1_234_567n, fee: 2_469n, net: 1_232_098n });
  });
  it('takes no fee under 500 units, and nets nothing under 100 sat (dust)', () => {
    expect(btcDepositSplit(49_999n)).toEqual({ sats: 49_999n, gross: 499n, fee: 0n, net: 499n });
    expect(btcDepositSplit(99n).net).toBe(0n);
    expect(btcDepositSplit(100n).net).toBe(1n);
  });
  it('is the Stellar arithmetic on the rounded-down amount', () => {
    for (const sats of [0n, 1n, 100n, 50_000n, 50_099n, 777_777_777n]) {
      const g = sats / 100n;
      expect(btcDepositSplit(sats).net).toBe(depositNet(g));
    }
  });
});

describe('btcDepositSats: what to send so that the net covers a requested amount', () => {
  it('is the smallest number of satoshis whose net covers it', () => {
    for (const net of [1n, 2n, 499n, 500n, 998n, 999n, 1_000n, 998_000n, 1_232_098n, 123_456_789n]) {
      const sats = btcDepositSats(net);
      expect(btcDepositSplit(sats).net).toBeGreaterThanOrEqual(net);
      expect(btcDepositSplit(sats - 1n).net).toBeLessThan(net);
      expect(sats).toBe(depositGross(net) * 100n);
    }
  });
  it('is nothing for nothing, and refuses a negative amount', () => {
    expect(btcDepositSats(0n)).toBe(0n);
    expect(() => btcDepositSats(-1n)).toThrow(/negative/);
  });
});

describe('btcDecimal: satoshis as a BTC decimal, without floating point', () => {
  it('writes the fewest places that are exact', () => {
    expect(btcDecimal(100_000_000n)).toBe('1');
    expect(btcDecimal(1n)).toBe('0.00000001');
    expect(btcDecimal(50_000n)).toBe('0.0005');
    expect(btcDecimal(123_456_789n)).toBe('1.23456789');
    expect(btcDecimal(2_100_000_000_000_000n)).toBe('21000000');
    // Past 2^53 satoshis a float would already be off.
    expect(btcDecimal(9_007_199_254_740_993n)).toBe('90071992.54740993');
  });
  it('refuses a negative amount', () => {
    expect(() => btcDecimal(-1n)).toThrow(/negative/);
  });
});

describe('bip21', () => {
  it('builds bitcoin:<address>?amount=<BTC>', () => {
    expect(bip21('bitcoin-testnet', TB, 123_456_789n)).toBe(`bitcoin:${TB}?amount=1.23456789`);
    expect(bip21('bitcoin-testnet', TB, 50_000n)).toBe(`bitcoin:${TB}?amount=0.0005`);
  });
  it('leaves the amount out when there is none', () => {
    expect(bip21('bitcoin-testnet', TB)).toBe(`bitcoin:${TB}`);
    expect(bip21('bitcoin-testnet', TB, null)).toBe(`bitcoin:${TB}`);
  });
  it('refuses an address of another network, a zero amount and a negative one', () => {
    expect(() => bip21('bitcoin-regtest', TB, 1n)).toThrow(/Testnet3 address/);
    expect(() => bip21('bitcoin-testnet', TB, 0n)).toThrow(/more than zero/);
    expect(() => bip21('bitcoin-testnet', TB, -5n)).toThrow(/more than zero/);
  });
});
