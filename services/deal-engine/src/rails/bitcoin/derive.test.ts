import { mnemonicToSeedSync } from '@scure/bip39';
import { p2tr, utils } from '@scure/btc-signer';
import { bitcoinAddressParams } from './address';
import { depositAddress, depositIndex, depositSigningKey, taprootAddress } from './derive';
import type { BitcoinRailConfig } from './config';
import { validateBitcoinAddress } from './address';

/**
 * BIP-86's test mnemonic and its published addresses, copied from
 * https://github.com/bitcoin/bips/blob/master/bip-0086.mediawiki#test-vectors
 */
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const SEED = mnemonicToSeedSync(MNEMONIC);

function cfg(network: BitcoinRailConfig['network'] = 'bitcoin', seed: Uint8Array = SEED): BitcoinRailConfig {
  return {
    network, esploraUrls: ['https://esplora.example'], depositSeed: seed,
    treasuryKey: new Uint8Array(32).fill(7), confirmations: 1, maxTreasury: null, maxPlatformFee: 2_000n,
  };
}

describe('taprootAddress (BIP-86 vectors)', () => {
  it("m/86'/0'/0'/0/0 and /0/1 are the published receiving addresses", () => {
    expect(taprootAddress(SEED, 'bitcoin', 0, 0)).toEqual({
      address: 'bc1p5cyxnuxmeuwuvkwfem96lqzszd02n6xdcjrs20cac6yqjjwudpxqkedrcr',
      scriptPubKey: '5120a60869f0dbcf1dc659c9cecbaf8050135ea9e8cdc487053f1dc6880949dc684c',
    });
    expect(taprootAddress(SEED, 'bitcoin', 0, 1)).toEqual({
      address: 'bc1p4qhjn9zdvkux4e44uhx8tc55attvtyu358kutcqkudyccelu0was9fqzwh',
      scriptPubKey: '5120a82f29944d65b86ae6b5e5cc75e294ead6c59391a1edc5e016e3498c67fc7bbb',
    });
  });

  it("m/86'/0'/0'/1/0 is the published change address", () => {
    expect(taprootAddress(SEED, 'bitcoin', 1, 0)).toEqual({
      address: 'bc1p3qkhfews2uk44qtvauqyr2ttdsw7svhkl9nkm9s9c3x4ax5h60wqwruhk7',
      scriptPubKey: '5120882d74e5d0572d5a816cef0041a96b6c1de832f6f9676d9605c44d5e9a97d3dc',
    });
  });

  it('puts the same output key of coin type 1 under tb and bcrt on the test networks', () => {
    const t = taprootAddress(SEED, 'bitcoin-testnet', 0, 0);
    const r = taprootAddress(SEED, 'bitcoin-regtest', 0, 0);
    expect(t.address).toMatch(/^tb1p[a-z0-9]{58}$/);
    expect(r.address).toMatch(/^bcrt1p[a-z0-9]{58}$/);
    expect(t.scriptPubKey).toBe(r.scriptPubKey);
    // coin type 1, not 0: the key is not the mainnet one
    expect(t.scriptPubKey).not.toBe(taprootAddress(SEED, 'bitcoin', 0, 0).scriptPubKey);
  });

  it('refuses an index outside the non-hardened space', () => {
    expect(() => taprootAddress(SEED, 'bitcoin', 0, -1)).toThrow(/index/);
    expect(() => taprootAddress(SEED, 'bitcoin', 0, 0x80000000)).toThrow(/index/);
    expect(() => taprootAddress(SEED, 'bitcoin', 0, 1.5)).toThrow(/index/);
  });

  it('refuses a seed too short to be one, and a network that is not Bitcoin', () => {
    expect(() => taprootAddress(new Uint8Array(8), 'bitcoin', 0, 0)).toThrow(/seed/i);
    expect(() => taprootAddress(SEED, 'stellar-testnet', 0, 0)).toThrow(/not a Bitcoin network/);
  });
});

describe('depositAddress', () => {
  it('is the receiving-branch address at the index the deposit id maps to', () => {
    const a = depositAddress(cfg(), 'deposit-1');
    expect(a.index).toBe(depositIndex(SEED, 'deposit-1'));
    expect(a.address).toBe(taprootAddress(SEED, 'bitcoin', 0, a.index).address);
  });

  it('gives the same address for the same deposit id, every time, and a different one for another id', () => {
    const a = depositAddress(cfg(), 'deposit-1');
    expect(depositAddress(cfg(), 'deposit-1')).toEqual(a);
    expect(depositAddress(cfg(), 'deposit-2').address).not.toBe(a.address);
    const ids = Array.from({ length: 200 }, (_, i) => `d-${i}`);
    expect(new Set(ids.map((i) => depositAddress(cfg(), i).address)).size).toBe(ids.length);
  });

  it('depends on the seed: another seed gives another address for the same id', () => {
    const other = mnemonicToSeedSync('legal winner thank year wave sausage worth useful legal winner thank yellow');
    expect(depositAddress(cfg('bitcoin', other), 'deposit-1').address).not.toBe(depositAddress(cfg(), 'deposit-1').address);
  });

  it('shows the same key as bc1p, tb1p and bcrt1p, with the test networks sharing an index', () => {
    const t = depositAddress(cfg('bitcoin-testnet'), 'deposit-1');
    const r = depositAddress(cfg('bitcoin-regtest'), 'deposit-1');
    expect(depositAddress(cfg(), 'deposit-1').address).toMatch(/^bc1p[a-z0-9]{58}$/);
    expect(t.address).toMatch(/^tb1p[a-z0-9]{58}$/);
    expect(r.address).toMatch(/^bcrt1p[a-z0-9]{58}$/);
    expect(t.index).toBe(r.index);
  });

  it('gives addresses the validator accepts on their own network', () => {
    for (const n of ['bitcoin', 'bitcoin-testnet', 'bitcoin-regtest'] as const) {
      expect(validateBitcoinAddress(n, depositAddress(cfg(n), 'x').address)).toBeNull();
    }
  });

  it('refuses an empty deposit id', () => {
    expect(() => depositAddress(cfg(), '')).toThrow(/deposit id/i);
  });

  it('takes an attempt to step round a collision the caller detected, deterministically', () => {
    const first = depositAddress(cfg(), 'deposit-1');
    const again = depositAddress(cfg(), 'deposit-1', 1);
    expect(again.index).toBe(depositIndex(SEED, 'deposit-1', 1));
    expect(again.address).not.toBe(first.address);
    expect(depositAddress(cfg(), 'deposit-1', 1)).toEqual(again);
    expect(depositAddress(cfg(), 'deposit-1', 0)).toEqual(first);
  });
});

describe('depositIndex', () => {
  it('is a non-hardened BIP-32 index, stable, and keyed by the seed', () => {
    const i = depositIndex(SEED, 'deposit-1');
    expect(Number.isInteger(i)).toBe(true);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(i).toBeLessThan(0x80000000);
    expect(depositIndex(SEED, 'deposit-1')).toBe(i);
    expect(depositIndex(new Uint8Array(64).fill(1), 'deposit-1')).not.toBe(i);
  });

  it('spreads ids over the space: no collision in 20 000 sequential ids', () => {
    const seen = new Set<number>();
    for (let n = 0; n < 20_000; n += 1) seen.add(depositIndex(SEED, `deposit-${n}`));
    // The expected number of collisions in 20 000 draws from 2^31 is about 0.09; the seed is fixed, so this is deterministic.
    expect(seen.size).toBe(20_000);
  });

  it('encodes the id and the attempt unambiguously: "x" at attempt 1 is not "x#1" at attempt 0', () => {
    expect(depositIndex(SEED, 'x', 1)).not.toBe(depositIndex(SEED, 'x#1', 0));
    expect(depositIndex(SEED, 'x', 2)).not.toBe(depositIndex(SEED, 'x#2', 0));
    // a length prefix means no id is a prefix-shifted version of another
    expect(depositIndex(SEED, 'ab', 0)).not.toBe(depositIndex(SEED, 'a', 0));
    // multi-byte ids count in bytes
    expect(depositIndex(SEED, 'dépôt-é', 0)).toBe(depositIndex(SEED, 'dépôt-é', 0));
  });

  it('gives the same index for the same (id, attempt), always', () => {
    for (const [id, attempt] of [['deposit-1', 0], ['deposit-1', 1], ['x#1', 0], ['dépôt', 3]] as const) {
      expect(depositIndex(SEED, id, attempt)).toBe(depositIndex(SEED, id, attempt));
    }
  });

  it('is pinned: the encoding must never change once addresses exist (seed = 64 bytes of 0x01)', () => {
    // Computed independently of derive.ts with a hand-written HKDF-SHA256 over
    // the v1 encoding described in its header. If this fails, addresses that deposits already use would move.
    const seed = new Uint8Array(64).fill(1);
    expect(depositIndex(seed, 'deposit-1', 0)).toBe(2013819707);
    expect(depositIndex(seed, 'deposit-1', 1)).toBe(1985017320);
    expect(depositIndex(seed, 'x', 1)).toBe(1827171468);
    expect(depositIndex(seed, 'x#1', 0)).toBe(1622886553);
  });

  it('refuses an attempt that is not a non-negative integer, and an empty id', () => {
    expect(() => depositIndex(SEED, 'x', -1)).toThrow(/attempt/);
    expect(() => depositIndex(SEED, 'x', 1.5)).toThrow(/attempt/);
    expect(() => depositIndex(SEED, '')).toThrow(/deposit id/i);
  });
});

describe('depositSigningKey', () => {
  it('is the secret key whose key-path Taproot address is the deposit address of that index', () => {
    for (const network of ['bitcoin', 'bitcoin-testnet', 'bitcoin-regtest'] as const) {
      for (const index of [0, 1, 2 ** 31 - 1]) {
        const key = depositSigningKey(SEED, network, index);
        expect(key).toHaveLength(32);
        const fromKey = p2tr(utils.pubSchnorr(key), undefined, bitcoinAddressParams(network)).address;
        expect(fromKey).toBe(taprootAddress(SEED, network, 0, index).address);
      }
    }
  });
  it('refuses an index out of range, as taprootAddress does', () => {
    expect(() => depositSigningKey(SEED, 'bitcoin', -1)).toThrow(/index/);
    expect(() => depositSigningKey(SEED, 'bitcoin', 2 ** 31)).toThrow(/index/);
  });
});
