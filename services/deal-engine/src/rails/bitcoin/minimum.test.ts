import { p2tr, p2wpkh, utils, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { withdrawNet } from '../fees';
import { formatUnits, parseUnits } from 'ethers';
import { amountsOf } from '../../securex/actions';
import { bitcoinMinimumPayout, payoutTooSmall, refundsTooSmall } from './minimum';

const NET = 'bitcoin-testnet';
const key = (n: number) => new Uint8Array(32).fill(n);
const WPKH = p2wpkh(pubECDSA(key(11)), TEST_NETWORK).address!;
const TR = p2tr(utils.pubSchnorr(key(12)), undefined, TEST_NETWORK).address!;

describe('the least a payout to a Bitcoin address can be', () => {
  it('covers the dust limit of the address type, the miner fee and the 0.2%, and not one unit less does', () => {
    for (const [address, dustUnits] of [[WPKH, 3n], [TR, 4n]] as const) {
      for (const minerFee of [1n, 12n, 499n, 40_000n]) {
        const { gross } = bitcoinMinimumPayout(NET, address, minerFee);
        expect(withdrawNet(gross) - minerFee).toBeGreaterThanOrEqual(dustUnits);
        expect(withdrawNet(gross - 1n) - minerFee).toBeLessThan(dustUnits);
      }
    }
  });
});

describe('payoutTooSmall', () => {
  const least = async () => bitcoinMinimumPayout(NET, WPKH, 12n);
  it('refuses an amount under it with a code and the figures, and takes one at it', async () => {
    const min = (await least()).gross;
    expect(min).toBe(15n);
    expect(await payoutTooSmall(min, 'TRANCHE', least)).toBeNull();
    const r = await payoutTooSmall(min - 1n, 'TRANCHE', least);
    expect(r).toMatchObject({ status: 409, code: 'BTC_AMOUNT_TOO_SMALL' });
    // What it is, what it must be, the miner fee and the dust limit.
    for (const figure of ['0.000014 BTC', '0.000015 BTC', '0.000012 BTC', '294 sat']) expect(r!.error).toContain(figure);
    expect((await payoutTooSmall(1n, 'PRICE', least))!.error).toMatch(/price/);
  });
  it('with no quote to be had it cannot tell: 503, never fine', async () => {
    expect(await payoutTooSmall(10n ** 12n, 'TRANCHE', async () => { throw new Error('no estimate'); }))
      .toMatchObject({ status: 503, code: 'RAIL_UNAVAILABLE' });
  });
});

describe('the figures beside the sentence', () => {
  const least = async () => bitcoinMinimumPayout(NET, WPKH, 12n);
  it('are exact decimals, each also in the sentence', async () => {
    const r = (await payoutTooSmall(5n, 'TRANCHE', least))!;
    expect(r.figures).toEqual({ payment: 'TRANCHE', given: '0.000005', minimum: '0.000015', minerFee: '0.000012', dustSats: '294' });
    const f = (await refundsTooSmall({ totalAmount: '0.0001', feeBps: 100 }, least))!;
    expect(f.figures).toMatchObject({ payment: 'FUND', given: '0.000009', minimum: '0.000015', minerFee: '0.000012', fund: '0.00001', platformFee: '0.000001' });
    expect(f.error).toContain(`A price of ${f.figures!.enoughPrice} BTC`);
    for (const x of [r, f]) for (const [k, v] of Object.entries(x.figures!)) if (k !== 'payment') expect(x.error).toContain(v);
  });
  it('are left out when there is no quote to give them', async () => {
    expect(await payoutTooSmall(5n, 'PRICE', async () => { throw new Error('no estimate'); })).not.toHaveProperty('figures');
  });
});

describe('refundsTooSmall: what a BTC deal can owe its buyer', () => {
  const least = async () => bitcoinMinimumPayout(NET, WPKH, 12n); // 15 units
  const at = (totalAmount: string, feeBps: number) => refundsTooSmall({ totalAmount, feeBps }, least);

  it('refuses a deal whose fund, less the fee, is under what Bitcoin pays, with the figures and the price that would do', async () => {
    // 0.0001 BTC at 1%: a fund of 10 units, a fee of 1, 9 back to the buyer.
    const r = await at('0.0001', 100);
    expect(r).toMatchObject({ status: 409, code: 'BTC_AMOUNT_TOO_SMALL' });
    for (const figure of ['0.00001 BTC', '0.000001 BTC', '0.000009 BTC', '0.000015 BTC', '0.000012 BTC', '294 sat']) expect(r!.error).toContain(figure);
  });

  it('names a price that is enough, and so is every one above it, at every fee', async () => {
    for (const feeBps of [0, 1, 100, 250, 333, 999]) {
      const said = parseUnits(/price of ([\d.]+) BTC or more/.exec((await at('0.00001', feeBps))!.error)![1], 6);
      for (let p = said; p < said + 400n; p++) expect([feeBps, p, await at(formatUnits(p, 6), feeBps)]).toEqual([feeBps, p, null]);
      const { buffer, fee } = amountsOf({ totalAmount: formatUnits(said, 6), feeBps }, 6);
      expect(buffer - fee).toBeGreaterThanOrEqual(15n);
      expect(buffer - fee).toBeLessThanOrEqual(17n); // the unit the rounding can take, and its own
    }
  });

  it('allows a fund the fee takes whole: nothing comes back, and the price is what must be payable', async () => {
    expect(await at('0.001', 1000)).toBeNull();
    expect((await at('0.000014', 1000))!.error).toMatch(/^the price of this deal is 0\.000014 BTC/);
  });

  it('cannot tell with no quote: 503', async () => {
    expect(await refundsTooSmall({ totalAmount: '1', feeBps: 100 }, async () => { throw new Error('no estimate'); })).toMatchObject({ status: 503, code: 'RAIL_UNAVAILABLE' });
  });
});
