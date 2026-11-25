// The live wiring's escrow reads are bounded: a hung RPC must not stall a release route or a rails pass.
const HOT = '0x' + 'ab'.repeat(20);
let riderOf: () => Promise<unknown> = async () => ({ payee: HOT, outstanding: 0n, nonces: [], amounts: [] });
let nonceUsed: (dealId: string, op: string, nonce: bigint) => Promise<boolean> = async () => true;

jest.mock('../accounts/hot-wallet', () => ({ hotWallet: () => ({ address: HOT }) }));
jest.mock('../securex.service', () => ({
  securex: () => ({
    sx: {
      riderOf: () => riderOf(),
      nonceUsed: (dealId: string, op: string, nonce: bigint) => nonceUsed(dealId, op, nonce),
      carveOut: async () => 500n,
    },
  }),
}));

import { NONCE } from '../securex/nonces';
import { liveSupplierPayDeps, liveUnrecordedDeps } from './supplier-pay-live';

const repo = {} as any;
const redemption = async () => null;

describe("the live supplier payments' chain reads", () => {
  it('read the rider, the release nonce and the carve-out', async () => {
    const d = liveSupplierPayDeps(repo, () => {}, 6, redemption, 50)!;
    await expect(d.carveOut('0x' + '12'.repeat(32), 1)).resolves.toEqual({ payee: HOT, releaseNonceUsed: true, carveOut: 500n });
  });

  it('give up on a read that hangs, so nothing is paid and the caller goes on', async () => {
    riderOf = () => new Promise(() => {});
    const d = liveSupplierPayDeps(repo, () => {}, 6, redemption, 20)!;
    await expect(d.carveOut('0x' + '12'.repeat(32), 1)).rejects.toThrow('timed out');
  });

  it('give up on a redemption read that hangs', async () => {
    const d = liveSupplierPayDeps(repo, () => {}, 6, () => new Promise(() => {}), 20)!;
    await expect(d.redemption('ethereum-sepolia', HOT, 1n, 'r')).rejects.toThrow('timed out');
  });
});

describe("the live release-unrecorded watch (b2b/unrecorded.ts)", () => {
  function auditRepo(already = false) {
    const writes: unknown[][] = [];
    const asked: unknown[][] = [];
    const r = {
      salesToWatchForReleases: async () => [{ saleDealId: 's1', escrowDealId: '0xe', seqs: [2] }],
      platformAuditHas: async (...a: unknown[]) => { asked.push(a); return already; },
      recordAudit: async (...a: unknown[]) => { writes.push(a); },
    } as any;
    return { r, writes, asked };
  }

  it('watches the sales the repository names', async () => {
    const d = liveUnrecordedDeps(auditRepo().r, () => {})!;
    await expect(d.salesToWatch()).resolves.toEqual([{ saleDealId: 's1', escrowDealId: '0xe', seqs: [2] }]);
  });

  it("reads the milestone's release nonce in the escrow's Release domain", async () => {
    const reads: unknown[][] = [];
    nonceUsed = async (...a) => { reads.push(a); return true; };
    const d = liveUnrecordedDeps(auditRepo().r, () => {})!;
    await expect(d.releaseNonceUsed('0xe', 3)).resolves.toBe(true);
    expect(reads).toEqual([['0xe', 'Release', NONCE.release(3)]]);
  });

  it('gives up on a nonce read that hangs', async () => {
    nonceUsed = () => new Promise(() => {});
    const d = liveUnrecordedDeps(auditRepo().r, () => {}, 20)!;
    await expect(d.releaseNonceUsed('0xe', 1)).rejects.toThrow('timed out');
  });

  it('raises the alarm on the platform log, naming the sale and the milestone and no amount', async () => {
    const w = auditRepo();
    await liveUnrecordedDeps(w.r, () => {})!.alarm('s1', 2);
    // Deal id null: the platform log, never the sale's own history, which its end buyer reads.
    expect(w.writes).toEqual([[null, 'system', 'B2B_RELEASE_UNRECORDED', { saleDealId: 's1', seq: 2 }]]);
    // The seq a number, as the operator's B2B_RELEASE_RECORDED_BY_OPERATOR writes it.
    expect(w.asked).toEqual([['B2B_RELEASE_UNRECORDED', { saleDealId: 's1', seq: 2 }]]);
  });

  it('writes nothing when the platform log already holds that alarm (another process, a restart)', async () => {
    const w = auditRepo(true);
    await liveUnrecordedDeps(w.r, () => {})!.alarm('s1', 2);
    expect(w.asked).toHaveLength(1);
    expect(w.writes).toEqual([]);
  });
});
