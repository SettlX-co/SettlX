import { bitcoinNetwork, bitcoinOriginId } from '@settlx/shared';
import type { BitcoinRailConfig } from './config';
import { depositAddress, depositIndex } from './derive';
import { btcDepositSplit } from './fees';
import {
  MAX_ADDRESS_ATTEMPTS, openBitcoinDeposit, type DepositAddressRow, type DepositAddressStore,
} from './open-deposit';

const NETWORK = 'bitcoin-testnet' as const;
const cfg: BitcoinRailConfig = {
  network: NETWORK, esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(5),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: 2, maxTreasury: null, maxPlatformFee: 2_000n,
};
const ORIGIN = bitcoinOriginId(NETWORK, bitcoinNetwork(NETWORK)!.genesisHash);

/** The table's three unique keys in memory: the deposit, the address, and the index per network. */
class MemAddresses implements DepositAddressStore {
  readonly rows: DepositAddressRow[] = [];
  readonly tried: DepositAddressRow[] = [];
  async reserve(r: DepositAddressRow) {
    this.tried.push(r);
    const mine = this.rows.find((x) => x.depositId === r.depositId);
    if (mine) return mine;
    if (this.rows.some((x) => x.address === r.address || (x.network === r.network && x.index === r.index))) return 'taken' as const;
    this.rows.push({ ...r });
    return 'reserved' as const;
  }
}

describe('openBitcoinDeposit', () => {
  it('reserves the deposit its own Taproot address and answers what the routes need', async () => {
    const store = new MemAddresses();
    const r = await openBitcoinDeposit({ cfg, addresses: store }, { depositId: 'dep-1', net: 998_000n });
    const { address, index } = depositAddress(cfg, 'dep-1');
    expect(r).toEqual({
      account: address, address, origin: ORIGIN, index, attempt: 0, confirmations: 2,
      // 999 999 units net 999 999 - 1 999 = 998 000; 999 998 would net 997 999.
      sats: 99_999_900n, quote: { gross: 999_999n, fee: 1_999n, net: 998_000n },
      bip21: `bitcoin:${address}?amount=0.999999`,
    });
    expect(store.rows).toEqual([{ depositId: 'dep-1', network: NETWORK, address, index, attempt: 0 }]);
  });

  it('asks for what the customer said they will send when a gross amount is given (the account route)', async () => {
    const r = await openBitcoinDeposit({ cfg, addresses: new MemAddresses() }, { depositId: 'dep-1', gross: 1_234_567n });
    expect(r.sats).toBe(123_456_700n);
    const { sats: _sats, ...split } = btcDepositSplit(123_456_700n);
    expect(r.quote).toEqual(split);
    expect(r.bip21).toMatch(/\?amount=1\.234567$/);
  });

  it('leaves the amount out when none is given, and refuses both at once or a non-positive one', async () => {
    const r = await openBitcoinDeposit({ cfg, addresses: new MemAddresses() }, { depositId: 'dep-1' });
    expect(r.bip21).toBe(`bitcoin:${r.address}`);
    expect(r.sats).toBeNull();
    expect(r.quote).toBeNull();
    await expect(openBitcoinDeposit({ cfg, addresses: new MemAddresses() }, { depositId: 'd', gross: 1n, net: 1n })).rejects.toThrow(/either/);
    await expect(openBitcoinDeposit({ cfg, addresses: new MemAddresses() }, { depositId: 'd', net: 0n })).rejects.toThrow(/more than zero/);
  });

  it('steps to the next attempt when the index is already another deposit\'s, and records the attempt', async () => {
    const store = new MemAddresses();
    // Another deposit already holds the index dep-2 draws first (a real collision of 31-bit indexes).
    store.rows.push({ depositId: 'other', network: NETWORK, address: 'tb1p-other', index: depositIndex(cfg.depositSeed, 'dep-2', 0), attempt: 0 });
    const r = await openBitcoinDeposit({ cfg, addresses: store }, { depositId: 'dep-2' });
    const next = depositAddress(cfg, 'dep-2', 1);
    expect(r).toMatchObject({ address: next.address, index: next.index, attempt: 1 });
    expect(store.tried.map((t) => t.attempt)).toEqual([0, 1]);
    expect(store.rows.find((x) => x.depositId === 'dep-2')).toEqual({ depositId: 'dep-2', network: NETWORK, address: next.address, index: next.index, attempt: 1 });
  });

  it('steps past an address already taken too', async () => {
    const store = new MemAddresses();
    store.rows.push({ depositId: 'other', network: NETWORK, address: depositAddress(cfg, 'dep-3', 0).address, index: -1, attempt: 0 });
    expect((await openBitcoinDeposit({ cfg, addresses: store }, { depositId: 'dep-3' })).attempt).toBe(1);
  });

  it(`fails loudly after ${MAX_ADDRESS_ATTEMPTS} attempts, never handing out a shared address`, async () => {
    expect(MAX_ADDRESS_ATTEMPTS).toBe(8);
    const tried: number[] = [];
    const full: DepositAddressStore = { reserve: async (r) => { tried.push(r.attempt); return 'taken'; } };
    await expect(openBitcoinDeposit({ cfg, addresses: full }, { depositId: 'dep-4' })).rejects.toThrow(/8 attempts/);
    expect(tried).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('answers the same address for the same deposit opened twice', async () => {
    const store = new MemAddresses();
    store.rows.push({ depositId: 'x', network: NETWORK, address: 'tb1p-x', index: depositIndex(cfg.depositSeed, 'dep-5', 0), attempt: 0 });
    const a = await openBitcoinDeposit({ cfg, addresses: store }, { depositId: 'dep-5' });
    const b = await openBitcoinDeposit({ cfg, addresses: store }, { depositId: 'dep-5' });
    expect(b).toEqual(a);
    expect(a.attempt).toBe(1);
    expect(store.rows.filter((x) => x.depositId === 'dep-5')).toHaveLength(1);
  });

  it('refuses a recorded address that does not re-derive from its index and attempt', async () => {
    const store = new MemAddresses();
    store.rows.push({ depositId: 'dep-6', network: NETWORK, address: depositAddress(cfg, 'dep-6', 0).address, index: 1, attempt: 0 });
    await expect(openBitcoinDeposit({ cfg, addresses: store }, { depositId: 'dep-6' })).rejects.toThrow(/does not re-derive/);
  });
});
