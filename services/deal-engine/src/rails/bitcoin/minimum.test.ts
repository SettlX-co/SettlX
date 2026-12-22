import { p2tr, p2wpkh, utils, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import { withdrawNet } from '../fees';
import { bitcoinMinimumPayout, payoutTooSmall } from './minimum';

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
