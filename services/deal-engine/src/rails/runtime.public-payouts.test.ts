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

/** The explorer: how often it was asked for its genesis block and its fees, and whether it answers. */
const explorer = { up: true, verified: 0, fees: 0 };
jest.mock('./bitcoin/esplora', () => ({
  ...jest.requireActual('./bitcoin/esplora'),
  Esplora: class {
    async blockHash() {
      explorer.verified++;
      if (!explorer.up) throw new Error('all 1 Esplora URLs failed: 127.0.0.1:3002: timed out');
      return jest.requireActual('@settlx/shared').bitcoinNetwork('bitcoin-regtest').genesisHash;
    }
    async feeEstimates() { explorer.fees++; return { '3': 4 }; }
  },
}));
jest.mock('./bitcoin/store', () => ({ ...jest.requireActual('./bitcoin/store'), bitcoinPaymentStore: () => ({ isDepositAddress: async () => false }) }));

import type { DealRepository } from '../deal.repository';
import { publicPayoutsTick } from './public-payouts';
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

describe('several BTC balances waiting in one pass', () => {
  const WALLET = 'bcrt1qw508d6qejxtdg4y5r3zarvary0c5xw7kygt080';
  const deal = (id: string, over: Record<string, unknown>) => ({
    id: `k-${id}`, subject_id: 's', deal_id: id, public_key_jwk: { crv: 'secp256k1', address: `0x${id.padStart(40, '0')}` }, state: 'ACTIVE',
    buyer_id: 'b', seller_id: 's', escrow_contract_id: '0xe', privacy: 'PUBLIC', rail: 'CRYPTO', currency: 'BTC', chain: 'bitcoin-regtest',
    seller_payout_wallet: WALLET, buyer_refund_wallet: null, released_seq: 1, ...over,
  });
  // The USD deal is last: whatever the BTC ones cost, it waits for.
  const keys = [...[1, 2, 3, 4, 5, 6].map((n) => deal(String(n), {})),
    deal('99', { currency: null, chain: 'ethereum-sepolia', seller_payout_wallet: '0x00000000000000000000000000000000000000A1' })];
  const pass = async () => {
    const rows: any[] = [];
    const made: any[] = [];
    const db = {
      openSecurexDealKeys: async () => keys, publicCollectRefs: async () => [], latestReleasedSeq: async () => 1, dealReturnRefsAmong: async () => new Set(), collectRefOwner: async () => null,
      recordPublicPayout: async (r: any) => { rows.push(r); return true; }, recordAudit: async () => undefined, bitcoinMoneyMoving: async () => ({ payouts: 0, deposits: 0 }),
    } as unknown as DealRepository;
    const usd = (token: string): any => ({ ...client(token), tokenBalance: async () => 40_000n, withToken: (t: string) => usd(t) });
    const deps = publicPayoutDeps(db, usd(USD_TOKEN), () => undefined, () => undefined);
    // The collection reads back as the token's log, and Sepolia's contract gives its reference with no node here.
    const wallet = (h: any) => ({ ...h, collect: async (from: string, amount: bigint) => { made.push({ from, amount }); return '0xtx'; }, collectedFrom: async (from: string) => made.filter((m) => m.from === from).map((m) => ({ ref: `${from}:0`, tx: '0xtx', amount: m.amount, block: 1 })) });
    const { inDealToken, redemption } = deps;
    deps.hotWallet = wallet(deps.hotWallet);
    deps.inDealToken = async (d) => { const own = await inDealToken(d); return own && { ...own, hotWallet: wallet(own.hotWallet) }; };
    deps.redemption = async (network, ...rest) => (network === 'ethereum-sepolia' ? { redemptionRef: '0xusd', payoutNonce: '1' } : redemption(network, ...rest));
    deps.loans = undefined;
    explorer.verified = 0; explorer.fees = 0;
    await publicPayoutsTick(deps);
    return rows.map((r) => r.network);
  };
  beforeEach(() => {
    Object.assign(process.env, {
      RAILS_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_SEPOLIA_RPC: 'http://127.0.0.1:1',
      RAILS_SEPOLIA_ESCROW: '0x' + '22'.repeat(20), RAILS_SEPOLIA_PAYOUT: '0x' + '33'.repeat(20), RAILS_SEPOLIA_TOKEN: '0x' + '44'.repeat(20),
    });
  });

  it('ask a dead explorer once, are all held, and the USD deal after them is paid', async () => {
    explorer.up = false;
    expect(await pass()).toEqual(['ethereum-sepolia']);
    expect(explorer).toMatchObject({ verified: 1, fees: 0 });
  });

  it('share one verification and one fee estimate when it answers, and the next pass asks again', async () => {
    explorer.up = true;
    for (let i = 0; i < 2; i++) {
      expect(await pass()).toEqual([...Array(6).fill('bitcoin-regtest'), 'ethereum-sepolia']);
      expect(explorer).toMatchObject({ verified: 1, fees: 1 });
    }
  });
});
