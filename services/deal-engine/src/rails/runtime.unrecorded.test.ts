// railsTick's release-unrecorded watch (b2b/unrecorded.ts): it runs on the live escrow wiring after the supplier
// payments, each nonce read is bounded, and a watch that fails does not stop the passes after it. Against a stand-in
// repository and escrow, every other pass stubbed: no database, no chain.
const calls: string[] = [];
let nonceUsed: (dealId: string, op: string, nonce: bigint) => Promise<boolean> = async () => false;
const sx = {
  tokenDecimals: async () => 6,
  nonceUsed: (dealId: string, op: string, nonce: bigint) => nonceUsed(dealId, op, nonce),
};

jest.mock('../securex.service', () => ({ securex: () => ({ sx }) }));
jest.mock('./stellar', () => ({ ...jest.requireActual('./stellar'), stellarRail: () => null }));
jest.mock('./evm', () => ({ ...jest.requireActual('./evm'), evmRails: () => [] }));
// No hot wallet: the supplier payment pass is skipped, the watch still runs (it needs SecureX only).
jest.mock('../accounts/hot-wallet', () => ({ ...jest.requireActual('../accounts/hot-wallet'), hotWallet: () => null }));
jest.mock('../accounts/sweep', () => ({ accountsTick: async () => { calls.push('accounts'); } }));
jest.mock('./public-payouts', () => ({ ...jest.requireActual('./public-payouts'), publicPayoutsTick: async () => { calls.push('public payouts'); } }));
jest.mock('../loans/tick', () => ({ loansTick: async () => { calls.push('loans'); } }));
jest.mock('../loans/live', () => ({ liveLoansTickDeps: () => ({}) }));
jest.mock('../fiat/runtime', () => ({ fiatTick: async () => { calls.push('fiat'); } }));
jest.mock('./reserves', () => ({ ...jest.requireActual('./reserves'), reservesPass: async () => { calls.push('reserves'); } }));

import { railsTick } from './runtime';
import { RELEASE_UNRECORDED_PASSES, resetUnrecordedWatch } from '../b2b/unrecorded';
import { NONCE } from '../securex/nonces';
import type { DealRepository } from '../deal.repository';

const logs: string[] = [];
const log = (m: string) => { logs.push(m); };

function stand(over: { sales?: () => Promise<unknown> } = {}) {
  const audits: unknown[][] = [];
  const repo = {
    refundedSalesWithActivePurchase: async () => [],
    completedSalesWithActivePurchase: async () => [],
    endedSalesWithLivePurchase: async () => [],
    salesToWatchForReleases: over.sales ?? (async () => [{ saleDealId: 's1', escrowDealId: '0xs1', seqs: [1, 2] }]),
    platformAuditHas: async () => false,
    recordAudit: async (...a: unknown[]) => { audits.push(a); },
  };
  return { repo: repo as unknown as DealRepository, audits };
}

beforeEach(() => {
  calls.length = 0; logs.length = 0;
  resetUnrecordedWatch();
  nonceUsed = async () => false;
  delete process.env.SECUREX_ERASE;
});
afterEach(() => { jest.useRealTimers(); });

describe('the release-unrecorded watch in the rails pass', () => {
  it('reads the release nonces of every watched sale and raises the alarm once a release stays unrecorded', async () => {
    const reads: unknown[][] = [];
    nonceUsed = async (...a) => { reads.push(a); return a[2] === NONCE.release(2); };
    const w = stand();
    for (let i = 0; i <= RELEASE_UNRECORDED_PASSES; i++) await railsTick(w.repo, log);
    expect(reads.slice(0, 2)).toEqual([['0xs1', 'Release', NONCE.release(1)], ['0xs1', 'Release', NONCE.release(2)]]);
    expect(w.audits).toEqual([[null, 'system', 'B2B_RELEASE_UNRECORDED', { saleDealId: 's1', seq: 2 }]]);
    expect(calls.filter((c) => c === 'reserves')).toHaveLength(RELEASE_UNRECORDED_PASSES + 1);
  });

  it('gives up on a nonce read that hangs, and the pass goes on', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'] });
    nonceUsed = () => new Promise(() => {});
    const w = stand();
    let done = false;
    const pass = railsTick(w.repo, log).then(() => { done = true; });
    for (let i = 0; i < 30 && !done; i++) await jest.advanceTimersByTimeAsync(1_000);
    await pass;
    expect(done).toBe(true);
    expect(calls).toEqual(['accounts', 'public payouts', 'loans', 'fiat', 'reserves']);
  });

  it('logs a watch that fails and runs the passes after it', async () => {
    const w = stand({ sales: async () => { throw new Error('db down'); } });
    await railsTick(w.repo, log);
    expect(logs).toContain('release-unrecorded watch failed');
    expect(calls).toEqual(['accounts', 'public payouts', 'loans', 'fiat', 'reserves']);
  });
});
