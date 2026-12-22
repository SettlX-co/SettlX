import { BTC } from '@settlx/shared';
import { reserveReport } from './index';
import { formatReserveEntry, reservesView } from './view';
import { bitcoinMapEntry, bitcoinReserveReport, unavailableBitcoinReserve } from '../bitcoin/reserve';
import { bitcoinPaymentRequest } from '../bitcoin/fees';
import { treasuryAddress } from '../bitcoin/sweep';

/**
 * What /v1/rails/reserves and the rails map send, as the routes build it
 * (server.ts): every entry has the shape the operators' page reads, Bitcoin's
 * unavailable one included (a missing `hot` took the whole panel down), and
 * mBTC figures are always formatted with the mBTC mirror's decimals, whatever
 * the deployment's USD mirror carries.
 */

const keysDeep = (o: any, prefix = ''): string[] => Object.entries(o).flatMap(([k, v]) =>
  v && typeof v === 'object' && !Array.isArray(v) ? [`${prefix}${k}`, ...keysDeep(v, `${prefix}${k}.`)] : [`${prefix}${k}`]).sort();

/** One USD rail's report entry, from reserveReport itself with a fake driver and repo. */
async function usdEntry(decimals: number) {
  const repo = { railVaults: async () => [], railVaultMoves: async () => [], railOwed: async () => 5n } as any;
  const driver = {
    network: 'stellar-testnet', hotAddress: () => 'GHOT', hotBalance: async () => 100n, inflowBalance: async () => 7n,
    vaultBalance: async () => 0n, stampedKeys: async () => ['a', 'b'], expectedKeys: {},
  } as any;
  const [r] = await reserveReport(repo, decimals, async () => 90n, { drivers: [driver] });
  return r;
}

const chain = (sats: number[]) => ({ utxos: async () => sats.map((value, i) => ({ txid: `${i}`, vout: 0, value, status: { confirmed: true } })) });

describe('the reserves view', () => {
  it('gives an unavailable Bitcoin entry the full shape every rail has, zeroed, so the page cannot crash on it', async () => {
    const usd = formatReserveEntry(await usdEntry(6), 6, 0n);
    const [down] = reservesView([], [unavailableBitcoinReserve('bitcoin-testnet', 'tb1ptreasury', 5_000_000n)], 6, new Map());
    for (const k of keysDeep(usd)) expect(keysDeep(down)).toContain(k);
    expect(down).toMatchObject({
      network: 'bitcoin-testnet', unavailable: true, currency: 'BTC', protected: false,
      hot: { balance: '0.0', target: '0.0' }, vaults: [], moves: [], held: '0.0', atRisk: '0.0', backing: '0.0', covered: false,
    });
  });

  it('formats mBTC with the mBTC decimals and the USD rails with the deployment’s, whatever those are', async () => {
    const btc = await bitcoinReserveReport({
      network: 'bitcoin-testnet', treasuryAddress: 'tb1ptreasury', chain: chain([1_350_000]),
      backing: async () => 12_000n, owed: async () => 0n, platformFees: async () => 0n, maxTreasury: 5_000_000n,
    });
    // A USD mirror with 18 decimals: the USD rail follows it, Bitcoin never does.
    const [usd, b] = reservesView([await usdEntry(18)], [btc], 18, new Map([['stellar-testnet', 3n]]));
    // What public BTC deals still hold on it, in mBTC's decimals beside the USD rail's own.
    const [u2, b2] = reservesView([await usdEntry(18)], [btc], 18, new Map([['stellar-testnet', 3n], ['bitcoin-testnet', 2_500n]]));
    expect([u2.reserved, b2.reserved]).toEqual(['0.000000000000000003', '0.0025']);
    expect(usd).toMatchObject({ hot: { balance: '0.0000000000000001' }, reserved: '0.000000000000000003' });
    expect(BTC.mirrorDecimals).toBe(6);
    expect(b).toMatchObject({ hot: { balance: '0.0135' }, held: '0.0135', atRisk: '0.0135', backing: '0.012', maxTreasury: '0.05', reserved: '0.0' });
  });

  it('builds the rails map entry of a Bitcoin rail in mBTC decimals too', async () => {
    const r = await bitcoinReserveReport({
      network: 'bitcoin-testnet', treasuryAddress: 'tb1ptreasury', chain: chain([1_350_000]),
      backing: async () => 12_000n, owed: async () => 500n, platformFees: async () => 0n, maxTreasury: null,
    });
    expect(bitcoinMapEntry(r, 1_000n, [{ gross: '2500' }], 0)).toMatchObject({
      network: 'bitcoin-testnet', currency: 'BTC', protected: false, hot: '0.0135', held: '0.0135', atRisk: '0.0135', owed: '0.0005',
      mintedOnSecurex: '0.012', covered: true, free: '0.001', stuckPayouts: 1, stuckAmount: '0.0025', heldPublicPayouts: 0, reserved: '0.0',
    });
    expect(bitcoinMapEntry(r, 1_000n, [], 2, 7_500n)).toMatchObject({ reserved: '0.0075', free: '0.001', heldPublicPayouts: 2 });
  });

  it('reads a Bitcoin deposit’s declared amount in mBTC decimals for its BIP-21 request', () => {
    const address = treasuryAddress({ network: 'bitcoin-regtest', treasuryKey: new Uint8Array(32).fill(7) });
    expect(bitcoinPaymentRequest('bitcoin-regtest', address, '0.999999')).toEqual({
      sats: '99999900', paymentRequest: `bitcoin:${address}?amount=0.999999`,
    });
  });
});
