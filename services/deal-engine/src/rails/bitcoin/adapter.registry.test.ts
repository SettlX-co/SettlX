import { bitcoinNetwork, bitcoinOriginId } from '@settlx/shared';

/**
 * The Bitcoin adapters as rail-of.ts registers them, against the environment:
 * configured only while RAILS_BITCOIN_* and SECUREX_BTC_TOKEN name a complete
 * rail of that network, unknown to railFor otherwise (like an unconfigured EVM
 * chain), never offered for a USD amount, and the Stellar and EVM rails as
 * they were.
 */

const MBTC = '0x' + 'b7'.repeat(20);
const SEPOLIA_ENV = {
  RAILS_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_SEPOLIA_RPC: 'http://127.0.0.1:1',
  RAILS_SEPOLIA_ESCROW: '0x' + '22'.repeat(20), RAILS_SEPOLIA_PAYOUT: '0x' + '33'.repeat(20), RAILS_SEPOLIA_TOKEN: '0x' + '44'.repeat(20),
};
const BITCOIN_ENV = {
  RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002',
  RAILS_BITCOIN_DEPOSIT_SEED: '11'.repeat(32), RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32),
};

describe('the Bitcoin adapters in the rail registry', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  const fresh = (env: Record<string, string>) => {
    for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_') || k.startsWith('SECUREX_')) delete process.env[k];
    Object.assign(process.env, env);
    let mod!: typeof import('../rail-of');
    jest.isolateModules(() => { mod = require('../rail-of'); });
    return mod;
  };

  it('registers a configured network as a BTC rail, after the USD rails, and offers it for no USD amount', () => {
    const r = fresh({ ...SEPOLIA_ENV, ...BITCOIN_ENV, SECUREX_BTC_TOKEN: MBTC });
    const btc = r.configuredRail('bitcoin-regtest')!;
    expect(btc).toMatchObject({ kind: 'bitcoin', network: 'bitcoin-regtest', currency: 'BTC' });
    expect(btc.mirrorToken!()).toBe(MBTC);
    expect(r.availableRailAdapters().map((a) => a.network)).toEqual(['ethereum-sepolia', 'bitcoin-regtest']);
    expect(r.runningNetworks()).toEqual(['ethereum-sepolia', 'bitcoin-regtest']);
    // Every customer route takes the USD rails only: the Stellar and EVM rails as they were, Bitcoin never.
    expect(r.railAdaptersOf('USD').map((a) => a.network)).toEqual(['ethereum-sepolia']);
    expect(r.railAdaptersOf('BTC').map((a) => a.network)).toEqual(['bitcoin-regtest']);
    expect(r.originOf('bitcoin-regtest')).toBe(bitcoinOriginId('bitcoin-regtest', bitcoinNetwork('bitcoin-regtest')!.genesisHash));
    // The other Bitcoin networks are known (a row on them still reads), not run.
    expect(() => r.railFor('bitcoin-testnet')).toThrow('this deployment has no bitcoin-testnet rail');
    expect(r.blockSecondsOf('bitcoin-testnet')).toBe(600);
    expect(r.railDescription('bitcoin-testnet')).toMatchObject({ kind: 'bitcoin', label: 'Bitcoin Testnet' });
  });

  it('stays unknown to railFor, exactly like an unconfigured EVM chain, while the rail is not configured', () => {
    const r = fresh({ ...SEPOLIA_ENV });
    for (const n of ['bitcoin', 'bitcoin-testnet', 'bitcoin-regtest']) {
      expect(r.configuredRail(n)).toBeNull();
      expect(() => r.railFor(n)).toThrow(`this deployment has no ${n} rail`);
      expect(r.knownRail(n)?.kind).toBe('bitcoin');
    }
    expect(r.availableRailAdapters().map((a) => a.network)).toEqual(['ethereum-sepolia']);
    expect(r.railAdaptersOf('USD').map((a) => a.network)).toEqual(['ethereum-sepolia']);
  });

  it('is not configured without its mBTC mirror, nor on mainnet: boot is where those stop the engine, never here', () => {
    expect(fresh({ ...BITCOIN_ENV }).configuredRail('bitcoin-regtest')).toBeNull();
    const main = fresh({ ...BITCOIN_ENV, RAILS_BITCOIN_NETWORK: 'bitcoin', SECUREX_BTC_TOKEN: MBTC });
    expect(main.configuredRail('bitcoin')).toBeNull();
    expect(main.availableRailAdapters()).toEqual([]);
  });

  it('reads a rail\'s backing in the token it mints: mBTC for Bitcoin, the USD mirror for the others', async () => {
    const r = fresh({ ...SEPOLIA_ENV, ...BITCOIN_ENV, SECUREX_BTC_TOKEN: MBTC });
    const reads: string[] = [];
    const sx = {
      backing: async (o: string) => { reads.push(`usd:${o}`); return 1n; },
      withToken: (t: string) => ({ backing: async (o: string) => { reads.push(`${t}:${o}`); return 2n; } }),
    };
    expect(await r.railBackingOf(sx, 'bitcoin-regtest')).toBe(2n);
    expect(await r.railBackingOf(sx, 'ethereum-sepolia')).toBe(1n);
    expect(reads).toEqual([`${MBTC}:${r.originOf('bitcoin-regtest')}`, `usd:${r.originOf('ethereum-sepolia')}`]);
  });
});
