// The public payout pass as runtime.ts wires it (publicPayoutDeps): a USD deal in the hot wallet's own token, a BTC deal
// in the mBTC mirror of the rail of its chain, for every read and every move; none while that rail is off or while the
// recorded mirror is not mBTC. The hot wallet's calls and the relay are recorded: no chain, no database.
const calls: Array<[string, string, ...unknown[]]> = [];
const USD_TOKEN = 'usd-contract';
jest.mock('../accounts/hot-wallet', () => ({
  ...jest.requireActual('../accounts/hot-wallet'),
  hotWallet: () => ({ address: '0xHot', token: 'usd-contract' }),
  hotWalletFor: (hw: any, token: string) => ({ ...hw, token }),
  ensureIssuerApproval: async (hw: any) => { calls.push(['approve', hw.token]); },
  canCollect: async (hw: any, owner: string) => { calls.push(['canCollect', hw.token, owner]); return true; },
  collect: async (hw: any, from: string, amount: bigint) => { calls.push(['collect', hw.token, from, amount]); return '0xtx'; },
  collectedFrom: async (hw: any, from: string) => { calls.push(['collectedFrom', hw.token, from]); return []; },
}));

import type { DealRepository } from '../deal.repository';
import { publicPayoutDeps } from './runtime';

const MBTC = '0x' + 'b7'.repeat(20);
const ENV = {
  RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002',
  RAILS_BITCOIN_DEPOSIT_SEED: '11'.repeat(32), RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32), SECUREX_BTC_TOKEN: MBTC,
};
const saved = { ...process.env };
let decimals = 6;
const client = (token: string): any => ({
  tokenBalance: async (a: string) => { calls.push(['tokenBalance', token, a]); return 1n; },
  readDeal: async () => ({ state: 'Active' }),
  tokenDecimals: async () => decimals,
  withToken: (t: string) => client(t),
});
const repo = { fiatCurrency: async () => { throw new Error('the fiat list is not asked'); } } as unknown as DealRepository;
const btc = { privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-regtest' } as any;

beforeEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_') || k.startsWith('SECUREX_')) delete process.env[k];
  Object.assign(process.env, ENV);
  calls.length = 0;
});
afterAll(() => { process.env = saved; });

// First: the decimals are read once per process and token.
it('is refused, and said at error level, while the recorded mirror does not carry the mBTC decimals', async () => {
  decimals = 8;
  const alerts: string[] = [];
  await expect(publicPayoutDeps(repo, client(USD_TOKEN), () => undefined, (m) => { alerts.push(m); }).inDealToken(btc)).rejects.toThrow(/not mBTC/);
  expect(alerts).toEqual([expect.stringMatching(/8 decimals/)]);
  expect(calls).toEqual([]);
  decimals = 6;
});

it('gives a BTC deal the mBTC mirror for every read and every move, from the same hot wallet', async () => {
  const own = (await publicPayoutDeps(repo, client(USD_TOKEN), () => undefined).inDealToken(btc))!;
  expect([own.token, own.hotWallet.address]).toEqual([MBTC, '0xHot']);
  await own.sx.tokenBalance('0xs');
  await own.hotWallet.ensureIssuerApproval();
  await own.hotWallet.canCollect('0xs');
  await own.hotWallet.collect('0xs', 5n);
  await own.hotWallet.collectedFrom('0xs');
  expect(calls).toEqual([
    ['tokenBalance', MBTC, '0xs'], ['approve', MBTC], ['canCollect', MBTC, '0xs'], ['collect', MBTC, '0xs', 5n], ['collectedFrom', MBTC, '0xs'],
  ]);
});

it('leaves a USD deal in the hot wallet\'s own token, as before', async () => {
  const deps = publicPayoutDeps(repo, client(USD_TOKEN), () => undefined);
  expect(await deps.inDealToken({ ...btc, currency: null, chain: 'ethereum-sepolia' })).toBeNull();
  await deps.sx.tokenBalance('0xs');
  await deps.hotWallet!.collect('0xs', 5n);
  expect(calls).toEqual([['tokenBalance', USD_TOKEN, '0xs'], ['collect', USD_TOKEN, '0xs', 5n]]);
});

it('gives no token to a BTC deal while the rail of its chain is off, never the USD one', async () => {
  const deps = publicPayoutDeps(repo, client(USD_TOKEN), () => undefined);
  await expect(deps.inDealToken({ ...btc, chain: 'bitcoin-testnet' })).rejects.toMatchObject({ code: 'CURRENCY_TOKEN_MISSING' });
  delete process.env.RAILS_BITCOIN_NETWORK;
  await expect(deps.inDealToken(btc)).rejects.toMatchObject({ code: 'CURRENCY_TOKEN_MISSING' });
});
