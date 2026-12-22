// The Bitcoin rail in the rails runtime: its settings are checked at boot (bitcoin/boot.ts), mainnet stops the engine, any
// other fault keeps that rail off and says so; an unconfigured rail is off; a configured one runs its pass in railsTick. Every other pass is stubbed: no database, no chain.
const bitcoinRuns: unknown[][] = [];
// The relay: what it was asked to issue, and in which token (the default client issues the deployment's USD mirror).
const issued: { token: string; to: string; amount: bigint }[] = [];
const USD_MIRROR = '0x00000000000000000000000000000000000000d5';
let mirrorDecimals = 6;
const clientIn = (token: string) => ({
  tokenDecimals: async () => (token === USD_MIRROR ? 6 : mirrorDecimals),
  issueDeposit: async (to: string, amount: bigint) => { issued.push({ token, to, amount }); return { txHash: '0xmint' }; },
});
const sx = { ...clientIn(USD_MIRROR), withToken: (t: string) => clientIn(t) };
let securexOn = false;

jest.mock('../securex.service', () => ({ securex: () => (securexOn ? { sx } : null) }));
jest.mock('./stellar', () => ({ ...jest.requireActual('./stellar'), stellarRail: () => null }));
jest.mock('./evm', () => ({ ...jest.requireActual('./evm'), evmRails: () => [] }));
jest.mock('../accounts/hot-wallet', () => ({ ...jest.requireActual('../accounts/hot-wallet'), hotWallet: () => null }));
jest.mock('../accounts/sweep', () => ({ accountsTick: async () => undefined }));
jest.mock('./public-payouts', () => ({ ...jest.requireActual('./public-payouts'), publicPayoutsTick: async () => undefined }));
jest.mock('../loans/tick', () => ({ loansTick: async () => undefined }));
jest.mock('../loans/live', () => ({ liveLoansTickDeps: () => ({}) }));
jest.mock('../fiat/runtime', () => ({ fiatTick: async () => undefined }));
jest.mock('./reserves', () => ({ ...jest.requireActual('./reserves'), reservesPass: async () => undefined, reserveNetworks: () => [] }));
jest.mock('../b2b/supplier-pay-live', () => ({ liveSupplierPayDeps: () => null, liveUnrecordedDeps: () => null }));
jest.mock('./bitcoin/tick', () => ({
  ...jest.requireActual('./bitcoin/tick'),
  bitcoinTick: async (...a: unknown[]) => { bitcoinRuns.push(a); return { refused: false, busy: false, deposits: null, sweep: null }; },
}));

import { bitcoinGate, railsTick, startRails } from './runtime';
import { holdBitcoinRail } from './bitcoin/hold';
import type { DealRepository } from '../deal.repository';
import type { BitcoinRailConfig } from './bitcoin/config';

const VARS = ['RAILS_BITCOIN_NETWORK', 'RAILS_BITCOIN_ESPLORA_URLS', 'RAILS_BITCOIN_DEPOSIT_SEED', 'RAILS_BITCOIN_TREASURY_KEY', 'SECUREX_BTC_TOKEN', 'SECUREX_TOKEN'];
const MBTC = '0x00000000000000000000000000000000000000b7';

/** A complete regtest Bitcoin rail in the environment (test values only). */
function configureRail() {
  process.env.RAILS_BITCOIN_NETWORK = 'bitcoin-regtest';
  process.env.RAILS_BITCOIN_ESPLORA_URLS = 'http://127.0.0.1:3002';
  process.env.RAILS_BITCOIN_DEPOSIT_SEED = '11'.repeat(32);
  process.env.RAILS_BITCOIN_TREASURY_KEY = '22'.repeat(32);
}
const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const v of VARS) { saved[v] = process.env[v]; delete process.env[v]; }
  bitcoinRuns.length = 0;
  issued.length = 0;
  securexOn = false;
  mirrorDecimals = 6;
});
afterEach(() => { for (const v of VARS) { if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v]; } });

const repo = {
  refundedSalesWithActivePurchase: async () => [],
  completedSalesWithActivePurchase: async () => [],
  endedSalesWithLivePurchase: async () => [],
} as unknown as DealRepository;

describe('the Bitcoin rail in the rails runtime', () => {
  it('mainnet stops the engine before it listens: the gate the server asks first throws, it does not read as "rail off"', async () => {
    process.env.RAILS_BITCOIN_NETWORK = 'bitcoin';
    await expect(bitcoinGate(() => undefined).current()).rejects.toThrow(/mainnet is not enabled/);
  });

  it('starts with the rail off when it is not configured, saying nothing', async () => {
    const alerts: string[] = [];
    expect(await bitcoinGate(() => undefined, (m) => { alerts.push(m); }).current()).toBeNull();
    expect(startRails(repo, () => undefined)).toEqual([]);
    expect(alerts).toEqual([]);
  });

  it('a configured rail with no mirror recorded, or a wrong one, is off and said, naming the variable and the script; the engine starts (B5)', async () => {
    configureRail();
    process.env.SECUREX_TOKEN = USD_MIRROR;
    for (const bad of [undefined, 'not-an-address', 'XE7338O073KYGTWWZN0F2WZ0R8PX5ZPPZS', MBTC.slice(2), `${MBTC}00`, '0xZZ00000000000000000000000000000000000000', USD_MIRROR.toUpperCase().replace('0X', '0x')]) {
      if (bad === undefined) delete process.env.SECUREX_BTC_TOKEN; else process.env.SECUREX_BTC_TOKEN = bad;
      const alerts: string[] = [];
      const gate = bitcoinGate(() => undefined, (m) => { alerts.push(m); });
      expect(await gate.current()).toBeNull();
      expect(alerts).toEqual([expect.stringMatching(/THE RAIL IS OFF.*SECUREX_BTC_TOKEN.*btc:token/)]);
      expect(() => startRails(repo, () => undefined, () => undefined, gate)).not.toThrow();
      holdBitcoinRail(null);
    }
  });

  it('names every rail it runs, Bitcoin with them, and not one that is kept off (B2)', () => {
    securexOn = true;
    configureRail();
    process.env.SECUREX_BTC_TOKEN = MBTC;
    const gate = { current: async () => null };
    expect(startRails(repo, () => undefined, () => undefined, gate)).toEqual(['bitcoin-regtest']);
    holdBitcoinRail('a secret was not given');
    expect(startRails(repo, () => undefined, () => undefined, gate)).toEqual([]);
    holdBitcoinRail(null);
  });

  it('a Bitcoin pass that cannot start three times in a row is raised (B3)', async () => {
    securexOn = true;
    mirrorDecimals = 8;
    const alerts: string[] = [];
    const rt = { cfg: { network: 'bitcoin' } as BitcoinRailConfig, mirrorToken: '0x00000000000000000000000000000000000000c9' };
    for (let i = 0; i < 3; i++) await railsTick(repo, () => undefined, rt, (m) => { alerts.push(m); });
    expect(alerts.filter((m) => /the Bitcoin pass failed 3 passes in a row/.test(m))).toHaveLength(1);
  });

  it('does not run the Bitcoin pass while the recorded mirror does not carry 6 decimals, and says so', async () => {
    securexOn = true;
    mirrorDecimals = 8;
    const alerts: string[] = [];
    const rt = { cfg: { network: 'bitcoin-testnet' } as BitcoinRailConfig, mirrorToken: MBTC };
    await railsTick(repo, () => undefined, rt, (m) => { alerts.push(m); });
    expect(bitcoinRuns).toHaveLength(0);
    expect(alerts).toEqual([expect.stringMatching(/SECUREX_BTC_TOKEN .*8 decimals/)]);
    mirrorDecimals = 6;
    await railsTick(repo, () => undefined, rt, (m) => { alerts.push(m); });
    expect(bitcoinRuns).toHaveLength(1);
  });

  it('runs the Bitcoin pass in railsTick when it is configured, with the error-level alert, and not otherwise', async () => {
    securexOn = true;
    const log = () => undefined;
    const alert = () => undefined;
    await railsTick(repo, log);
    expect(bitcoinRuns).toHaveLength(0);
    const cfg = { network: 'bitcoin-testnet' } as BitcoinRailConfig;
    await railsTick(repo, log, { cfg, mirrorToken: MBTC }, alert);
    expect(bitcoinRuns).toHaveLength(1);
    expect(bitcoinRuns[0][2]).toBe(cfg);
    expect(bitcoinRuns[0][4]).toBe(alert);
  });

  it('mints Bitcoin deposits in the mBTC mirror, never in the USD mirror the default client issues', async () => {
    securexOn = true;
    await railsTick(repo, () => undefined, { cfg: { network: 'bitcoin-testnet' } as BitcoinRailConfig, mirrorToken: MBTC });
    const client = bitcoinRuns[0][1] as { issueDeposit(to: string, amount: bigint, origin: string, ref: string): Promise<unknown> };
    await client.issueDeposit('0xbuyer', 998n, '0xorigin', '0xref');
    expect(issued).toEqual([{ token: MBTC, to: '0xbuyer', amount: 998n }]);
  });
});
