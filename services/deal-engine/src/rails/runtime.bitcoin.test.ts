// The Bitcoin rail in the rails runtime: its configuration is read at boot and a refusal (mainnet in this phase)
// stops the engine rather than reading as "rail off"; an unconfigured rail is off; a configured one runs its pass
// in railsTick. Every other pass is stubbed: no database, no chain.
const bitcoinRuns: unknown[][] = [];
// The relay: what it was asked to issue, and in which token (the default client issues the deployment's USD mirror).
const issued: { token: string; to: string; amount: bigint }[] = [];
const USD_MIRROR = '0x00000000000000000000000000000000000000d5';
const clientIn = (token: string) => ({
  issueDeposit: async (to: string, amount: bigint) => { issued.push({ token, to, amount }); return { txHash: '0xmint' }; },
});
const sx = { tokenDecimals: async () => 6, ...clientIn(USD_MIRROR), withToken: (t: string) => clientIn(t) };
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

import { railsTick, startRails } from './runtime';
import type { DealRepository } from '../deal.repository';
import type { BitcoinRailConfig } from './bitcoin/config';

const VARS = ['RAILS_BITCOIN_NETWORK', 'RAILS_BITCOIN_ESPLORA_URLS', 'RAILS_BITCOIN_DEPOSIT_SEED', 'RAILS_BITCOIN_TREASURY_KEY', 'SECUREX_BTC_TOKEN'];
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
});
afterEach(() => { for (const v of VARS) { if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v]; } });

const repo = {
  refundedSalesWithActivePurchase: async () => [],
  completedSalesWithActivePurchase: async () => [],
  endedSalesWithLivePurchase: async () => [],
} as unknown as DealRepository;

describe('the Bitcoin rail in the rails runtime', () => {
  it('stops the engine at boot when the rail is set to mainnet: the refusal is not swallowed as "rail off"', () => {
    process.env.RAILS_BITCOIN_NETWORK = 'bitcoin';
    expect(() => startRails(repo, () => undefined)).toThrow(/mainnet is not enabled/);
  });

  it('starts with the rail off when it is not configured, without needing SECUREX_BTC_TOKEN', () => {
    expect(process.env.SECUREX_BTC_TOKEN).toBeUndefined();
    expect(startRails(repo, () => undefined)).toEqual([]);
  });

  it('stops the engine at boot when the rail is configured and the mBTC mirror is not recorded, naming the variable and the script', () => {
    configureRail();
    expect(() => startRails(repo, () => undefined)).toThrow(/SECUREX_BTC_TOKEN.*btc:token/);
    process.env.SECUREX_BTC_TOKEN = 'not-an-address';
    expect(() => startRails(repo, () => undefined)).toThrow(/SECUREX_BTC_TOKEN.*btc:token/);
    process.env.SECUREX_BTC_TOKEN = MBTC;
    expect(startRails(repo, () => undefined)).toEqual([]);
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
