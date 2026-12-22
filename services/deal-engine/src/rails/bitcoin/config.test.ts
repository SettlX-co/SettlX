import { WIF } from '@scure/btc-signer';
import { bitcoinRailConfig, missingBitcoinSettings, DEFAULT_CONFIRMATIONS, MAINNET_ENABLED } from './config';

const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about';
const SEED_HEX = 'a1'.repeat(32);
const KEY_HEX = '0f'.repeat(32);

function env(over: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    RAILS_BITCOIN_NETWORK: 'bitcoin-regtest',
    RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002',
    RAILS_BITCOIN_DEPOSIT_SEED: SEED_HEX,
    RAILS_BITCOIN_TREASURY_KEY: KEY_HEX,
    ...over,
  };
}
const secrets = (e: Record<string, string | undefined>) => (name: string) => e[name];
const build = (over: Record<string, string | undefined> = {}) => {
  const e = env(over);
  return bitcoinRailConfig(e, secrets(e), { mainnetEnabled: true });
};

describe('bitcoinRailConfig', () => {
  it('is null unless the network, the explorer URLs, the seed and the treasury key are all set', () => {
    expect(bitcoinRailConfig({}, () => undefined)).toBeNull();
    for (const name of ['RAILS_BITCOIN_NETWORK', 'RAILS_BITCOIN_ESPLORA_URLS', 'RAILS_BITCOIN_DEPOSIT_SEED', 'RAILS_BITCOIN_TREASURY_KEY']) {
      expect(build({ [name]: undefined })).toBeNull();
      expect(build({ [name]: '' })).toBeNull();
    }
  });

  it('reads the two secrets through the secrets provider, not the plain environment', () => {
    const e = env({ RAILS_BITCOIN_DEPOSIT_SEED: undefined, RAILS_BITCOIN_TREASURY_KEY: undefined });
    const asked: string[] = [];
    const cfg = bitcoinRailConfig(e, (n) => { asked.push(n); return n.endsWith('SEED') ? SEED_HEX : KEY_HEX; });
    expect(cfg).not.toBeNull();
    expect(asked.sort()).toEqual(['RAILS_BITCOIN_DEPOSIT_SEED', 'RAILS_BITCOIN_TREASURY_KEY']);
  });

  it('parses a complete configuration', () => {
    const cfg = build();
    expect(cfg).not.toBeNull();
    expect(cfg!.network).toBe('bitcoin-regtest');
    expect(cfg!.esploraUrls).toEqual(['http://127.0.0.1:3002']);
    expect(Buffer.from(cfg!.depositSeed).toString('hex')).toBe(SEED_HEX);
    expect(Buffer.from(cfg!.treasuryKey).toString('hex')).toBe(KEY_HEX);
  });

  it('takes a BIP-39 mnemonic as the deposit seed and stretches it into the 64-byte BIP-32 seed', () => {
    const cfg = build({ RAILS_BITCOIN_DEPOSIT_SEED: MNEMONIC });
    expect(cfg!.depositSeed).toHaveLength(64);
    // the published BIP-39 seed of this mnemonic (empty passphrase) starts 5eb00bbd
    expect(Buffer.from(cfg!.depositSeed).toString('hex').startsWith('5eb00bbd')).toBe(true);
    expect(() => build({ RAILS_BITCOIN_DEPOSIT_SEED: MNEMONIC.replace('about', 'abandon') })).toThrow(/RAILS_BITCOIN_DEPOSIT_SEED.*mnemonic/i);
  });

  it('accepts a 0x prefix on hex secrets and refuses a seed that is too short or not hex', () => {
    expect(Buffer.from(build({ RAILS_BITCOIN_DEPOSIT_SEED: `0x${SEED_HEX}` })!.depositSeed).toString('hex')).toBe(SEED_HEX);
    expect(() => build({ RAILS_BITCOIN_DEPOSIT_SEED: 'a1'.repeat(8) })).toThrow(/RAILS_BITCOIN_DEPOSIT_SEED/);
    expect(() => build({ RAILS_BITCOIN_DEPOSIT_SEED: 'zz'.repeat(32) })).toThrow(/RAILS_BITCOIN_DEPOSIT_SEED/);
    expect(() => build({ RAILS_BITCOIN_DEPOSIT_SEED: 'a1'.repeat(65) })).toThrow(/RAILS_BITCOIN_DEPOSIT_SEED/);
  });

  it('takes the treasury key as 32 bytes of hex or as a WIF of the network, and refuses an invalid one without printing it', () => {
    const key = Uint8Array.from(Buffer.from(KEY_HEX, 'hex'));
    const wif = WIF({ bech32: 'bcrt', pubKeyHash: 0x6f, scriptHash: 0xc4, wif: 0xef }).encode(key);
    expect(Buffer.from(build({ RAILS_BITCOIN_TREASURY_KEY: wif })!.treasuryKey).toString('hex')).toBe(KEY_HEX);
    const mainWif = WIF().encode(key);
    expect(() => build({ RAILS_BITCOIN_TREASURY_KEY: mainWif })).toThrow(/RAILS_BITCOIN_TREASURY_KEY/);
    const bad = '00'.repeat(32);
    let msg = '';
    try { build({ RAILS_BITCOIN_TREASURY_KEY: bad }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/RAILS_BITCOIN_TREASURY_KEY/);
    expect(msg).not.toContain(bad);
    expect(() => build({ RAILS_BITCOIN_TREASURY_KEY: 'nonsense' })).toThrow(/RAILS_BITCOIN_TREASURY_KEY/);
    expect(() => build({ RAILS_BITCOIN_TREASURY_KEY: 'ff'.repeat(32) })).toThrow(/RAILS_BITCOIN_TREASURY_KEY/);
  });

  it('names a network that is not one of the three, rather than reading it as unset', () => {
    expect(() => build({ RAILS_BITCOIN_NETWORK: 'litecoin' })).toThrow(/RAILS_BITCOIN_NETWORK.*litecoin/);
    expect(build({ RAILS_BITCOIN_NETWORK: 'bitcoin-testnet' })!.network).toBe('bitcoin-testnet');
  });

  it('splits the explorer URLs on commas, trims, normalises trailing slashes and drops duplicates, in order', () => {
    const cfg = build({ RAILS_BITCOIN_ESPLORA_URLS: ' http://a.test:3002/ , https://b.test/api//, http://a.test:3002 ,' });
    expect(cfg!.esploraUrls).toEqual(['http://a.test:3002', 'https://b.test/api']);
  });

  it('refuses a URL that is not http(s), and an empty list of them, with the variable named', () => {
    expect(() => build({ RAILS_BITCOIN_ESPLORA_URLS: 'ftp://a.test' })).toThrow(/RAILS_BITCOIN_ESPLORA_URLS/);
    expect(() => build({ RAILS_BITCOIN_ESPLORA_URLS: 'not a url' })).toThrow(/RAILS_BITCOIN_ESPLORA_URLS/);
    expect(build({ RAILS_BITCOIN_ESPLORA_URLS: ' , ' })).toBeNull();
  });

  it('refuses a plain-http explorer for mainnet, where a man in the middle could forge a deposit', () => {
    const e = env({ RAILS_BITCOIN_NETWORK: 'bitcoin', RAILS_BITCOIN_ESPLORA_URLS: 'http://a.test', RAILS_BITCOIN_MAX_TREASURY: '100000' });
    expect(() => bitcoinRailConfig(e, secrets(e), { mainnetEnabled: true })).toThrow(/https/);
    const ok = env({ RAILS_BITCOIN_NETWORK: 'bitcoin', RAILS_BITCOIN_ESPLORA_URLS: 'https://a.test', RAILS_BITCOIN_MAX_TREASURY: '100000' });
    expect(bitcoinRailConfig(ok, secrets(ok), { mainnetEnabled: true })!.network).toBe('bitcoin');
  });

  it('defaults confirmations to 1 on regtest, 2 on testnet and 6 on mainnet when unset', () => {
    expect(DEFAULT_CONFIRMATIONS).toEqual({ 'bitcoin-regtest': 1, 'bitcoin-testnet': 2, bitcoin: 6 });
    expect(build()!.confirmations).toBe(1);
    expect(build({ RAILS_BITCOIN_NETWORK: 'bitcoin-testnet' })!.confirmations).toBe(2);
    expect(build({ RAILS_BITCOIN_NETWORK: 'bitcoin', RAILS_BITCOIN_ESPLORA_URLS: 'https://a.test', RAILS_BITCOIN_MAX_TREASURY: '5' })!.confirmations).toBe(6);
    expect(build({ RAILS_BITCOIN_CONFIRMATIONS: '' })!.confirmations).toBe(1);
  });

  it('takes an explicit confirmation count, and refuses anything that is not a whole number of at least 1', () => {
    expect(build({ RAILS_BITCOIN_CONFIRMATIONS: '12' })!.confirmations).toBe(12);
    for (const bad of ['abc', '-1', '1.5', '0', '1e2', ' 3', '3 ', '0x10', '+2', '99999999999999999999']) {
      expect(() => build({ RAILS_BITCOIN_CONFIRMATIONS: bad })).toThrow(/RAILS_BITCOIN_CONFIRMATIONS/);
    }
  });

  it('leaves the treasury limit open on a test network, and takes it in satoshis', () => {
    expect(build()!.maxTreasury).toBeNull();
    expect(build({ RAILS_BITCOIN_MAX_TREASURY: '2100000000000000' })!.maxTreasury).toBe(2_100_000_000_000_000n);
  });

  it('refuses a limit that is not a positive whole number of satoshis', () => {
    for (const bad of ['abc', '-5', '0', '1.5', '1e8', '0.1', ' 7', '1_000']) {
      expect(() => build({ RAILS_BITCOIN_MAX_TREASURY: bad })).toThrow(/RAILS_BITCOIN_MAX_TREASURY/);
    }
  });

  it('requires a treasury limit on mainnet: money there is never held without a ceiling', () => {
    const e = env({ RAILS_BITCOIN_NETWORK: 'bitcoin', RAILS_BITCOIN_ESPLORA_URLS: 'https://a.test' });
    expect(() => bitcoinRailConfig(e, secrets(e), { mainnetEnabled: true })).toThrow(/RAILS_BITCOIN_MAX_TREASURY/);
  });
});

describe('mainnet is not enabled in this phase', () => {
  const mainnetEnv = () => env({
    RAILS_BITCOIN_NETWORK: 'bitcoin', RAILS_BITCOIN_ESPLORA_URLS: 'https://a.test', RAILS_BITCOIN_MAX_TREASURY: '100000',
  });

  it('is switched off', () => {
    expect(MAINNET_ENABLED).toBe(false);
  });

  it('refuses RAILS_BITCOIN_NETWORK=bitcoin on the default path, naming the variable and the phase', () => {
    const e = mainnetEnv();
    expect(() => bitcoinRailConfig(e, secrets(e))).toThrow(/RAILS_BITCOIN_NETWORK.*mainnet is not enabled in this phase/);
  });

  it('refuses before any secret is read, parsed or echoed, even when the rest is incomplete or bad', () => {
    const asked: string[] = [];
    const leaky = (n: string) => { asked.push(n); return 'SECRET-VALUE-' + n; };
    for (const e of [mainnetEnv(), { RAILS_BITCOIN_NETWORK: 'bitcoin' }, env({ RAILS_BITCOIN_NETWORK: 'bitcoin', RAILS_BITCOIN_MAX_TREASURY: 'abc' })]) {
      let msg = '';
      try { bitcoinRailConfig(e, leaky); } catch (err) { msg = (err as Error).message; }
      expect(msg).toMatch(/mainnet is not enabled/);
      expect(msg).not.toContain('SECRET-VALUE');
    }
    expect(asked).toEqual([]);
  });

  it('still lets the test networks through on the default path', () => {
    const e = env();
    expect(bitcoinRailConfig(e, secrets(e))!.network).toBe('bitcoin-regtest');
    const t = env({ RAILS_BITCOIN_NETWORK: 'bitcoin-testnet' });
    expect(bitcoinRailConfig(t, secrets(t))!.network).toBe('bitcoin-testnet');
  });
});

describe('RAILS_BITCOIN_MAX_PLATFORM_FEE', () => {
  const env = (v?: string) => ({
    RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002', RAILS_BITCOIN_DEPOSIT_SEED: '11'.repeat(32),
    RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32), ...(v === undefined ? {} : { RAILS_BITCOIN_MAX_PLATFORM_FEE: v }),
  } as Record<string, string>);
  const of = (v?: string) => { const e = env(v); return bitcoinRailConfig(e, (n) => e[n])!.maxPlatformFee; };
  it('is 2000 satoshis unless set, 0 for never, and never past its hard limit', () => {
    expect([of(), of(''), of('0'), of('100000')]).toEqual([2_000n, 2_000n, 0n, 100_000n]);
    for (const bad of ['100001', '-1', '1e3', '0.001']) expect(() => of(bad)).toThrow(/RAILS_BITCOIN_MAX_PLATFORM_FEE/);
  });
});

describe('missingBitcoinSettings', () => {
  it('names what a rail whose network is named lacks, never a value; nothing while none is', () => {
    const e: Record<string, string> = { RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32) };
    expect(missingBitcoinSettings(e, (n) => e[n])).toEqual(['RAILS_BITCOIN_ESPLORA_URLS', 'RAILS_BITCOIN_DEPOSIT_SEED']);
    expect(missingBitcoinSettings({}, () => undefined)).toEqual([]);
  });
});
