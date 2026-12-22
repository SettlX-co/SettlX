// The checks that let the Bitcoin rail run (boot.ts): off and loud on anything wrong, asked again until it is right, and
// mainnet alone stopping the engine. Settings are test values; the mirror and the database are fakes.
import { BitcoinGate, RECHECK_EVERY_MS, type BitcoinBootDeps } from './boot';
import { ALERT_MIN_INTERVAL_MS } from './alarms';
import { depositAddress } from './derive';
import { bitcoinRailConfig } from './config';
import { bitcoinRailHeld, holdBitcoinRail } from './hold';

const MBTC = '0x00000000000000000000000000000000000000b7';
const complete = () => ({
  RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002', SECUREX_BTC_TOKEN: MBTC,
  RAILS_BITCOIN_DEPOSIT_SEED: '11'.repeat(32), RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32),
} as Record<string, string | undefined>);

function gate(env: Record<string, string | undefined>, over: Partial<BitcoinBootDeps> = {}) {
  const clock = { now: 0 };
  const alerts: string[] = [];
  const asked: string[] = [];
  const g = new BitcoinGate({
    env, secret: (n) => env[n], refetch: async (n) => { asked.push(n); }, newestAddress: async () => null,
    mirror: { decimals: async () => 6, issuerMints: async () => true },
    log: () => undefined, alert: (m) => { alerts.push(m); }, now: () => clock.now, ...over,
  });
  return { g, clock, alerts, asked, later: (ms = RECHECK_EVERY_MS) => { clock.now += ms; return g.current(); } };
}

afterEach(() => holdBitcoinRail(null));

describe('BitcoinGate', () => {
  it('lets a complete rail run, and asks nothing more once it does', async () => {
    let reads = 0;
    const t = gate(complete(), { mirror: { decimals: async () => { reads++; return 6; }, issuerMints: async () => true } });
    expect((await t.g.current())?.cfg.network).toBe('bitcoin-regtest');
    expect((await t.later())?.mirrorToken).toBe(MBTC);
    expect([reads, t.alerts, bitcoinRailHeld()]).toEqual([1, [], null]);
  });

  it('is silent with no network named, whatever else is set', async () => {
    const t = gate({ ...complete(), RAILS_BITCOIN_NETWORK: undefined });
    expect(await t.g.current()).toBeNull();
    expect([t.alerts, bitcoinRailHeld()]).toEqual([[], null]);
  });

  it('mainnet stops the engine: thrown, never kept off quietly', async () => {
    const t = gate({ ...complete(), RAILS_BITCOIN_NETWORK: 'bitcoin' });
    await expect(t.g.current()).rejects.toThrow(/mainnet is not enabled/);
  });

  it('names what is missing at error level, again while it lasts, and goes on when the key manager answers (B2)', async () => {
    const env = complete();
    env.RAILS_BITCOIN_TREASURY_KEY = undefined;
    let up = false;
    const t = gate(env, { refetch: async (n) => { t.asked.push(n); if (up) env[n] = '22'.repeat(32); } });
    expect(await t.g.current()).toBeNull();
    expect(t.alerts).toEqual([expect.stringMatching(/THE RAIL IS OFF: RAILS_BITCOIN_NETWORK is set and RAILS_BITCOIN_TREASURY_KEY is not/)]);
    expect(t.alerts[0]).not.toContain('11'.repeat(32));
    expect(bitcoinRailHeld()).toMatch(/RAILS_BITCOIN_TREASURY_KEY/);
    // Not every pass: a key manager that is down is asked once a minute.
    await t.later(1_000);
    expect(t.asked).toEqual(['RAILS_BITCOIN_TREASURY_KEY']);
    await t.later();
    expect([t.asked.length, t.alerts.length]).toEqual([2, 1]);
    await t.later(ALERT_MIN_INTERVAL_MS);
    expect(t.alerts).toHaveLength(2);
    up = true;
    expect((await t.later())?.cfg.network).toBe('bitcoin-regtest');
    expect(t.alerts[2]).toMatch(/on again/);
    expect(bitcoinRailHeld()).toBeNull();
  });

  it('a key manager that throws is no more than one that does not answer', async () => {
    const t = gate({ ...complete(), RAILS_BITCOIN_DEPOSIT_SEED: undefined }, { refetch: async () => { throw new Error('timed out'); } });
    expect(await t.g.current()).toBeNull();
    expect(t.alerts).toEqual([expect.stringMatching(/RAILS_BITCOIN_DEPOSIT_SEED is not/)]);
  });

  it.each([
    ['a wrong value', { RAILS_BITCOIN_CONFIRMATIONS: 'two' }, /RAILS_BITCOIN_CONFIRMATIONS must be a whole number/],
    ['a network there is none of', { RAILS_BITCOIN_NETWORK: 'bitcoin-signet' }, /RAILS_BITCOIN_NETWORK must be one of/],
    ['no mirror recorded', { SECUREX_BTC_TOKEN: undefined }, /SECUREX_BTC_TOKEN is not set/],
    ['the USD mirror', { SECUREX_TOKEN: MBTC }, /SECUREX_BTC_TOKEN is the USD mirror/],
  ])('%s keeps the rail off, and does not stop the engine (B5)', async (_what, over, says) => {
    const t = gate({ ...complete(), ...over });
    expect(await t.g.current()).toBeNull();
    expect(t.alerts).toEqual([expect.stringMatching(says)]);
  });

  it.each([
    ['decimals other than 6', { decimals: async () => 18, issuerMints: async () => true }, /carries 18 decimals, not 6/],
    ['an Issuer that cannot mint it', { decimals: async () => 6, issuerMints: async () => false }, /the Issuer cannot mint it/],
    ['no contract there', { decimals: async () => { throw new Error('could not decode result data'); }, issuerMints: async () => true }, /its decimals could not be read/],
  ])('a token with %s keeps BTC from being offered (B3)', async (_what, mirror, says) => {
    const t = gate(complete(), { mirror });
    expect(await t.g.current()).toBeNull();
    expect(t.alerts).toEqual([expect.stringMatching(says)]);
    expect(bitcoinRailHeld()).toMatch(says);
  });

  it('a seed that does not derive the newest address on record keeps the rail off (I3)', async () => {
    const env = complete();
    const cfg = bitcoinRailConfig(env, (n) => env[n])!;
    const row = { depositId: '6f0c5a0e-8f0b-4a53-9b0e-0a1f7f0e2d11', network: 'bitcoin-regtest', attempt: 1, ...depositAddress(cfg, '6f0c5a0e-8f0b-4a53-9b0e-0a1f7f0e2d11', 1) };
    expect(await gate(env, { newestAddress: async () => row }).g.current()).not.toBeNull();
    const t = gate({ ...env, RAILS_BITCOIN_DEPOSIT_SEED: '33'.repeat(32) }, { newestAddress: async () => row });
    expect(await t.g.current()).toBeNull();
    expect(t.alerts).toEqual([expect.stringMatching(/RAILS_BITCOIN_DEPOSIT_SEED is not the seed/)]);
    expect(t.alerts[0]).not.toContain('33'.repeat(32));
  });

  it('reads that hang do not hold up the engine', async () => {
    jest.useFakeTimers();
    try {
      const t = gate(complete(), { mirror: { decimals: () => new Promise(() => undefined), issuerMints: async () => true } });
      const r = t.g.current();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(await r).toBeNull();
      expect(t.alerts).toEqual([expect.stringMatching(/did not end in 10 s/)]);
    } finally { jest.useRealTimers(); }
  });
});
