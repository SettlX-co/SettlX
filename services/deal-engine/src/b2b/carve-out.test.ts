import { ethers } from 'ethers';
import { carveOutRef, carveOutVerdict, riderTable, sameRider } from './carve-out';

const PAYEE = '0x' + 'ab'.repeat(20);

describe("a back-to-back sale's rider table", () => {
  it('is the purchase amounts in base units, keyed by each milestone release nonce, in seq order', () => {
    const t = riderTable([{ seq: 2, trancheAmount: '350.00' }, { seq: 1, trancheAmount: '500.5' }], 6, PAYEE);
    expect(t).toEqual({ payee: ethers.getAddress(PAYEE), nonces: [101n, 102n], amounts: [500_500_000n, 350_000_000n] });
  });

  it('rounds a stored amount down to the token, as the DUE row will', () => {
    expect(riderTable([{ seq: 1, trancheAmount: '1.1234567' }], 6, PAYEE).amounts).toEqual([1_123_456n]);
  });

  it('refuses a milestone without an amount, no milestone at all, or no address', () => {
    expect(() => riderTable([{ seq: 1, trancheAmount: null }], 6, PAYEE)).toThrow(/milestone 1/);
    expect(() => riderTable([{ seq: 1, trancheAmount: '0' }], 6, PAYEE)).toThrow(/milestone 1/);
    expect(() => riderTable([], 6, PAYEE)).toThrow(/no milestones/);
    expect(() => riderTable([{ seq: 1, trancheAmount: '1' }], 6, ethers.ZeroAddress)).toThrow(/collection address/);
  });

  it('compares two tables entry by entry, the payee whatever its case', () => {
    const a = riderTable([{ seq: 1, trancheAmount: '1' }], 6, PAYEE);
    expect(sameRider(a, { ...a, payee: a.payee.toLowerCase() })).toBe(true);
    expect(sameRider(a, { ...a, amounts: [2n] })).toBe(false);
    expect(sameRider(a, { ...a, nonces: [102n] })).toBe(false);
  });
});

describe('a carve-out on chain', () => {
  const on = { payee: PAYEE, releaseNonceUsed: true, carveOut: 500n };
  it('is paid once its release nonce is spent and the escrow holds the same amount for the collection address', () => {
    expect(carveOutVerdict(on, { amount: 500n }, PAYEE.toUpperCase().replace('0X', '0x'))).toBe('PAID');
  });
  it('is not released while the nonce is unspent', () => {
    expect(carveOutVerdict({ ...on, releaseNonceUsed: false }, { amount: 500n }, PAYEE)).toBe('NOT_RELEASED');
  });
  it('is a mismatch when the amount or the payee differs', () => {
    expect(carveOutVerdict(on, { amount: 501n }, PAYEE)).toBe('MISMATCH');
    expect(carveOutVerdict({ ...on, payee: '0x' + 'cd'.repeat(20) }, { amount: 500n }, PAYEE)).toBe('MISMATCH');
  });
  it('is referenced by the escrow deal and the release nonce', () => {
    expect(carveOutRef('0xABCD', 2)).toBe('carveout:0xabcd:102');
  });
});
