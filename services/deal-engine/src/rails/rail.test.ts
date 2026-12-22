import { MIRROR_UNITS, tokenUnits } from '@settlx/shared';
import { depositGrossOn, depositNetOn, withdrawNet } from './fees';
import { depositQuote, railCurrency, withdrawalAmounts } from './rail';

/**
 * The two helpers every route now writes a deposit and a withdrawal row
 * through (rail.ts): for a rail that quotes nothing (Stellar, the EVM chains)
 * they give exactly the figures the routes always computed; a rail's own
 * quote (Bitcoin) is taken as it is.
 */

describe('depositQuote', () => {
  it('without a quote from the rail: the escrow arithmetic, as the routes computed it, for a net and for a gross', () => {
    for (const units of [MIRROR_UNITS, tokenUnits(18), tokenUnits(8)]) {
      for (const net of [1n, 7n, 998_000n, 123_456_789n]) {
        const gross = depositGrossOn(net, units);
        expect(depositQuote({}, { net }, units)).toEqual({ gross, fee: gross - depositNetOn(gross, units), net: depositNetOn(gross, units) });
        expect(depositQuote({}, { gross: net }, units)).toEqual({ gross: net, fee: net - depositNetOn(net, units), net: depositNetOn(net, units) });
      }
    }
  });

  it('with a quote from the rail: that quote, whatever the units say', () => {
    const quote = { gross: 7n, fee: 0n, net: 7n };
    expect(depositQuote({ quote }, { net: 7n }, tokenUnits(8))).toBe(quote);
  });
});

describe('withdrawalAmounts', () => {
  it('without a fee fixed by the rail: the 0.2%, as every row writer wrote it', () => {
    for (const gross of [1n, 499n, 5_000n, 10n ** 12n]) {
      const want = { fee: (gross - withdrawNet(gross)).toString(), net: withdrawNet(gross).toString() };
      expect(withdrawalAmounts(gross, { redemptionRef: '0x1', payoutNonce: null }, withdrawNet)).toEqual(want);
      expect(withdrawalAmounts(gross, null, withdrawNet)).toEqual(want);
    }
  });

  it('with the fee and net the rail fixed (a miner fee quote): those, and they must add up to the gross', () => {
    expect(withdrawalAmounts(5_000n, { redemptionRef: '0x1', payoutNonce: null, fee: 42n, net: 4_958n }, withdrawNet)).toEqual({ fee: '42', net: '4958' });
    expect(() => withdrawalAmounts(5_000n, { redemptionRef: '0x1', payoutNonce: null, fee: 42n, net: 4_957n }, withdrawNet)).toThrow(/add up to the gross/);
  });
});

it('a rail with no currency of its own moves the USD mirror', () => {
  expect(railCurrency({})).toBe('USD');
  expect(railCurrency({ currency: 'BTC' })).toBe('BTC');
});
