import { keccak256, toUtf8Bytes } from 'ethers';
import {
  BITCOIN_NETWORKS, BTC, BTC_DECIMALS, BTC_UNITS, SATOSHIS_PER_MIRROR_UNIT, bitcoinNetwork, bitcoinOriginId,
} from './bitcoin';
import { MIRROR_UNITS, tokenUnits } from './token-units';
import { evmChain, EVM_CHAINS } from './evm-chains';

describe('the BTC currency and its mirror units', () => {
  it('is BTC, mirrored as mBTC with 6 decimals, one mirror unit being 100 satoshis', () => {
    expect(BTC).toEqual({ code: 'BTC', decimals: 8, mirrorName: 'Mirror BTC', mirrorSymbol: 'mBTC', mirrorDecimals: 6 });
    expect(BTC_DECIMALS).toBe(8);
    expect(SATOSHIS_PER_MIRROR_UNIT).toBe(100n);
    expect(BTC_UNITS.decimals).toBe(8);
  });

  it('converts satoshis to mirror units at 100 satoshis a unit, rounding down', () => {
    expect(BTC_UNITS.toMirror(100n)).toBe(1n);
    expect(BTC_UNITS.toMirror(99n)).toBe(0n);
    expect(BTC_UNITS.toMirror(199n)).toBe(1n);
    expect(BTC_UNITS.toMirror(100_000_000n)).toBe(1_000_000n);          // 1 BTC is 1,000,000 units
    expect(BTC_UNITS.toMirror(100_000_000n + 99n)).toBe(1_000_000n);
    expect(BTC_UNITS.toMirror(2_100_000_000_000_000n)).toBe(21_000_000_000_000n); // the whole supply, exactly
  });

  it('pays mirror units out as satoshis exactly, and a round trip loses nothing but the sub-unit rest', () => {
    expect(BTC_UNITS.toToken(1n)).toBe(100n);
    expect(BTC_UNITS.toToken(1_000_000n)).toBe(100_000_000n);
    for (const m of [0n, 1n, 546n, 123_456_789n]) expect(BTC_UNITS.toMirror(BTC_UNITS.toToken(m))).toBe(m);
    for (const s of [0n, 1n, 99n, 100n, 54_321n]) expect(BTC_UNITS.toToken(BTC_UNITS.toMirror(s))).toBe(s - (s % 100n));
  });

  it('refuses a negative amount', () => {
    expect(() => BTC_UNITS.toMirror(-1n)).toThrow('an amount cannot be negative');
    expect(() => BTC_UNITS.toToken(-1n)).toThrow('an amount cannot be negative');
  });

  it('leaves the units of every other token as they were', () => {
    expect(MIRROR_UNITS.decimals).toBe(6);
    expect(MIRROR_UNITS.toMirror(1_234_567n)).toBe(1_234_567n);
    expect(MIRROR_UNITS.toToken(1_234_567n)).toBe(1_234_567n);
    expect(tokenUnits(18).toToken(1_000_000n)).toBe(10n ** 18n);
    expect(tokenUnits(18).toMirror(10n ** 18n + 999_999_999_999n)).toBe(1_000_000n);
    expect(tokenUnits(7).toMirror(12_345_678n)).toBe(1_234_567n);
    expect(() => tokenUnits(5)).toThrow('a token with 5 decimals cannot carry 6-decimal mirror amounts: refused');
    // BTC_UNITS is the shared machinery, not a second implementation.
    expect(BTC_UNITS.toMirror(123_456_789n)).toBe(tokenUnits(8).toMirror(123_456_789n));
  });

  it('adds no EVM chain and keeps the EVM chain list as it was', () => {
    expect(EVM_CHAINS.map((c) => c.network)).toEqual([
      'ethereum-sepolia', 'base-sepolia', 'arbitrum-sepolia', 'optimism-sepolia', 'avalanche-fuji', 'polygon-amoy', 'bnb-testnet',
    ]);
    expect(evmChain('bitcoin')).toBeUndefined();
  });
});

describe('the Bitcoin networks', () => {
  it('lists bitcoin, bitcoin-testnet and bitcoin-regtest, with the genesis block of each', () => {
    expect(BITCOIN_NETWORKS.map((n) => n.network)).toEqual(['bitcoin', 'bitcoin-testnet', 'bitcoin-regtest']);
    expect(bitcoinNetwork('bitcoin')).toMatchObject({
      testnet: false, genesisHash: '000000000019d6689c085ae165831e934ff763ae46a2a6c172b3f1b60a8ce26f',
    });
    expect(bitcoinNetwork('bitcoin-testnet')).toMatchObject({
      testnet: true, genesisHash: '000000000933ea01ad0ee984209779baaec3ced90fa3f408719526f8d77f4943',
    });
    expect(bitcoinNetwork('bitcoin-regtest')).toMatchObject({
      testnet: true, genesisHash: '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206',
    });
    expect(bitcoinNetwork('stellar-testnet')).toBeUndefined();
    for (const n of BITCOIN_NETWORKS) expect(n.genesisHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('keeps each network a distinct id and genesis, and a regtest is never the mainnet', () => {
    expect(new Set(BITCOIN_NETWORKS.map((n) => n.network)).size).toBe(3);
    expect(new Set(BITCOIN_NETWORKS.map((n) => n.genesisHash)).size).toBe(3);
  });
});

describe('bitcoinOriginId', () => {
  const origins = BITCOIN_NETWORKS.map((n) => bitcoinOriginId(n.network, n.genesisHash));

  it('is a bytes32: keccak256 of the network name and its genesis block hash', () => {
    const n = bitcoinNetwork('bitcoin-regtest')!;
    expect(bitcoinOriginId(n.network, n.genesisHash)).toBe(keccak256(toUtf8Bytes(`bitcoin:${n.network}:${n.genesisHash}`)));
    for (const o of origins) expect(o).toMatch(/^0x[0-9a-f]{64}$/);
  });

  it('gives three networks three origins, so no two share a backing bucket', () => {
    expect(new Set(origins).size).toBe(3);
  });

  it('gives the same inputs the same origin, whatever the case of the hash', () => {
    const n = bitcoinNetwork('bitcoin-testnet')!;
    expect(bitcoinOriginId(n.network, n.genesisHash)).toBe(bitcoinOriginId(n.network, n.genesisHash));
    expect(bitcoinOriginId(n.network, n.genesisHash.toUpperCase())).toBe(bitcoinOriginId(n.network, n.genesisHash));
  });

  it('changes with the network name and with the genesis hash, each alone', () => {
    const [main, test, reg] = BITCOIN_NETWORKS;
    expect(bitcoinOriginId(main.network, test.genesisHash)).not.toBe(bitcoinOriginId(main.network, main.genesisHash));
    expect(bitcoinOriginId(reg.network, main.genesisHash)).not.toBe(bitcoinOriginId(main.network, main.genesisHash));
  });

  it('is not an EVM chain id, a Stellar origin, or zero (the Issuer refuses a zero origin)', () => {
    for (const o of origins) {
      expect(BigInt(o)).toBeGreaterThan(2n ** 64n);
      expect(o).not.toBe(keccak256(toUtf8Bytes('stellar:Test SDF Network ; September 2015')));
    }
  });

  it('refuses a genesis hash that is not 32 bytes of hex, and a network that is empty', () => {
    expect(() => bitcoinOriginId('bitcoin', 'abc')).toThrow(/genesis/);
    expect(() => bitcoinOriginId('bitcoin', 'z'.repeat(64))).toThrow(/genesis/);
    expect(() => bitcoinOriginId('', '0'.repeat(64))).toThrow(/network/);
  });
});
