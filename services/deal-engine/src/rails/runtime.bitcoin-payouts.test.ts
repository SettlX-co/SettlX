// The Bitcoin rail's withdrawal side as runtime.ts wires it (bitcoinPayouts): the runner's dependencies are
// Bitcoin's, built with the alarms the pass hands it, a public payout approves the Issuer on the mBTC token (never
// the USD one), the payment watch writes the version that confirmed back to its row, and the customer routes'
// rail list leaves Bitcoin out. Every chain, store and relay is a fake: no database, no network.
import { MemPayments } from './bitcoin/mem-payments.fixture';

const store = new MemPayments();
const approvals: Array<{ address: string; token: unknown; issuer: string }> = [];
const HW = { address: '0x' + 'aa'.repeat(20), token: 'usd-contract' };
const seen: { withdrawal: any[]; watch: any[] } = { withdrawal: [], watch: [] };

jest.mock('../securex.service', () => ({ securex: () => null }));
jest.mock('./stellar', () => ({ ...jest.requireActual('./stellar'), stellarRail: () => null }));
jest.mock('./evm', () => ({ ...jest.requireActual('./evm'), evmRails: () => [] }));
jest.mock('../accounts/hot-wallet', () => ({
  ...jest.requireActual('../accounts/hot-wallet'),
  hotWallet: () => HW,
  hotWalletFor: (hw: any, token: string) => ({ ...hw, token: `contract:${token}` }),
  ensureIssuerApproval: async (hw: any, issuer: string) => { approvals.push({ address: hw.address, token: hw.token, issuer }); },
}));
jest.mock('./bitcoin/store', () => ({ bitcoinPaymentStore: () => store, bitcoinCreditStore: () => null, bitcoinSweepStore: () => null }));
jest.mock('./bitcoin/payments', () => {
  const actual = jest.requireActual('./bitcoin/payments');
  return {
    ...actual,
    bitcoinWithdrawalDeps: (cfg: unknown, o: unknown) => { seen.withdrawal.push(o); return actual.bitcoinWithdrawalDeps(cfg, o); },
    watchBitcoinPayments: async (d: unknown) => { seen.watch.push(d); return { broadcast: 0, confirmed: 0, replaced: 0, reorged: 0, atCeiling: 0, stalled: 0 }; },
  };
});

import { Alarms } from './bitcoin/alarms';
import type { BitcoinRailConfig } from './bitcoin/config';
import type { VerifiedChain } from './bitcoin/deposits';
import { FakeChain } from './bitcoin/fake-chain.fixture';
import { availableRails, bitcoinPayouts, runningRails } from './runtime';
import type { DealRepository } from '../deal.repository';

const MBTC = '0x' + 'b7'.repeat(20);
const cfg: BitcoinRailConfig = {
  network: 'bitcoin-testnet', esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(4),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: 2, maxTreasury: null, maxPlatformFee: 2_000n,
};

function fakeRepo(row: { id: string; status: string; payTx: string | null } | null) {
  const updates: Array<{ id: string; patch: unknown }> = [];
  const pendingAsked: string[] = [];
  const repo = {
    pendingWithdrawals: async (network: string) => { pendingAsked.push(network); return []; },
    updateWithdrawal: async (id: string, patch: unknown) => { updates.push({ id, patch }); },
    withdrawalByRedemptionRef: async () => (row ? { ...row, network: 'bitcoin-testnet' } : null),
  } as unknown as DealRepository;
  return { repo, updates, pendingAsked };
}

const sx = { withToken: () => ({ redeemWithPermit: async () => ({ txHash: '0xburn' }) }) } as any;

beforeEach(() => { seen.withdrawal.length = 0; seen.watch.length = 0; approvals.length = 0; });

describe('bitcoinPayouts (runtime.ts)', () => {
  it('runs the runner with Bitcoin\'s dependencies, on the pass\'s chain, with the alarms the pass hands it, and then the payment watch', async () => {
    const { repo, pendingAsked } = fakeRepo(null);
    const chain = new FakeChain('bitcoin-testnet').view() as VerifiedChain;
    const alarms = new Alarms();
    const run = bitcoinPayouts(repo, sx, { cfg, mirrorToken: MBTC }, () => undefined);
    const r = await run(chain, alarms);
    await run(chain, alarms);
    expect(r.withdrawals).toMatchObject({ burned: 0, paid: 0 });
    expect(pendingAsked).toEqual(['bitcoin-testnet', 'bitcoin-testnet']);
    expect(seen.withdrawal).toHaveLength(2);
    for (const o of seen.withdrawal) {
      expect(o).toMatchObject({ mirrorToken: MBTC, sx, chain, store });
      expect(o.alarms).toBe(alarms);
    }
    expect(seen.watch).toHaveLength(2);
    for (const d of seen.watch) expect(d).toMatchObject({ network: 'bitcoin-testnet', confirmations: 2, chain, store, alarms });
  });

  it('watches the payments whatever the withdrawals did, and raises withdrawals that fail three passes in a row (I2)', async () => {
    const { repo } = fakeRepo(null);
    // As an explorer that cannot list the treasury any more: more than 500 outputs, and electrs answers an error.
    repo.pendingWithdrawals = async () => { throw new Error('Too many unspent transaction outputs (>500)'); };
    const alerts: string[] = [];
    const run = bitcoinPayouts(repo, sx, { cfg, mirrorToken: MBTC }, () => undefined, (m) => { alerts.push(m); });
    const alarms = new Alarms();
    const chain = new FakeChain('bitcoin-testnet').view() as VerifiedChain;
    for (let i = 0; i < 3; i++) expect(await run(chain, alarms)).toMatchObject({ withdrawals: null, payments: { confirmed: 0 } });
    expect(seen.watch).toHaveLength(3);
    expect(alerts).toEqual(['bitcoin bitcoin-testnet: withdrawals failed 3 passes in a row: nothing of it moves until it works']);
  });

  it('approves the Issuer on the mBTC token before a public payout is burned, never on the USD one', async () => {
    const issuerBefore = process.env.SECUREX_ISSUER;
    process.env.SECUREX_ISSUER = '0x' + '15'.repeat(20);
    const { repo } = fakeRepo(null);
    await bitcoinPayouts(repo, sx, { cfg, mirrorToken: MBTC }, () => undefined)(new FakeChain('bitcoin-testnet').view() as VerifiedChain, new Alarms());
    await seen.withdrawal[0].beforePublicBurn({ purpose: 'PUBLIC_PAYOUT' });
    expect(approvals).toEqual([{ address: HW.address, token: `contract:${MBTC}`, issuer: process.env.SECUREX_ISSUER }]);
    if (issuerBefore === undefined) delete process.env.SECUREX_ISSUER; else process.env.SECUREX_ISSUER = issuerBefore;
  });

  it('writes the version that confirmed back to its row: a row that went STUCK while signed becomes PAID', async () => {
    const { repo, updates } = fakeRepo({ id: 'w-1', status: 'STUCK', payTx: null });
    await bitcoinPayouts(repo, sx, { cfg, mirrorToken: MBTC }, () => undefined)(new FakeChain('bitcoin-testnet').view() as VerifiedChain, new Alarms());
    await seen.watch[0].recordPayTx('0xref', 'tx-confirmed');
    expect(updates).toEqual([{ id: 'w-1', patch: { status: 'PAID', payTx: 'tx-confirmed', error: null } }]);
  });
});

describe('the rail lists (runtime.ts)', () => {
  const VARS = ['RAILS_BITCOIN_NETWORK', 'RAILS_BITCOIN_ESPLORA_URLS', 'RAILS_BITCOIN_DEPOSIT_SEED', 'RAILS_BITCOIN_TREASURY_KEY', 'SECUREX_BTC_TOKEN', 'SECUREX_TOKEN'];
  const saved: Record<string, string | undefined> = {};
  beforeEach(() => { for (const v of VARS) { saved[v] = process.env[v]; delete process.env[v]; } });
  afterEach(() => { for (const v of VARS) { if (saved[v] === undefined) delete process.env[v]; else process.env[v] = saved[v]; } });

  it('runs a configured Bitcoin rail, and leaves it out of the rails every customer route (USD) offers', () => {
    Object.assign(process.env, {
      RAILS_BITCOIN_NETWORK: 'bitcoin-regtest', RAILS_BITCOIN_ESPLORA_URLS: 'http://127.0.0.1:3002',
      RAILS_BITCOIN_DEPOSIT_SEED: '11'.repeat(32), RAILS_BITCOIN_TREASURY_KEY: '22'.repeat(32), SECUREX_BTC_TOKEN: MBTC,
    });
    expect(runningRails()).toEqual(['bitcoin-regtest']);
    expect(availableRails()).toEqual([]);
    delete process.env.SECUREX_BTC_TOKEN;
    expect(runningRails()).toEqual([]);
  });
});
