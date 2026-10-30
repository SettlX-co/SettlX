/**
 * returnStuckPayout (accounts/returns.ts) never gives a public deal's payout
 * or refund to an account: nothing is read on chain, minted, credited or
 * changed. The chain and ledger modules are fakes that fail the test if used.
 */
const used: string[] = [];
const touch = (what: string) => () => { used.push(what); throw new Error(`${what} must not be used`); };

jest.mock('../securex.service', () => ({ securex: () => ({ sx: { issueDeposit: touch('issueDeposit') } }) }));
jest.mock('../securex/runtime', () => ({ securexEnv: touch('securexEnv') }));
jest.mock('../rails/stellar', () => ({ findByMemo: touch('findByMemo'), stellarRail: () => ({}) }));
jest.mock('../rails/sepolia', () => ({ evmRedemptionRef: touch('evmRedemptionRef'), sepoliaRail: () => ({}) }));
jest.mock('../rails/runtime', () => ({ sepoliaOrigin: touch('sepoliaOrigin'), stellarOrigin: touch('stellarOrigin') }));
jest.mock('./hot-wallet', () => ({ hotWallet: () => ({ address: '0xHot' }) }));
jest.mock('./ledger', () => ({ credit: touch('credit') }));

import { PublicPayoutNotReturnableError, returnStuckPayout } from './returns';

function repo(row: Record<string, unknown>) {
  const updates: unknown[] = [];
  return {
    updates,
    repo: {
      withdrawalById: async () => row,
      updateWithdrawal: async (_id: string, patch: unknown) => { updates.push(patch); },
      recordAudit: async () => {},
    } as any,
  };
}

describe('returnStuckPayout', () => {
  beforeEach(() => { used.length = 0; });

  it.each(['PUBLIC_PAYOUT', 'PUBLIC_REFUND'])('refuses a %s row, whatever its status', async (purpose) => {
    for (const status of ['STUCK', 'HELD']) {
      const r = repo({ id: 'w1', status, purpose, network: 'stellar-testnet', gross: '100', dealId: 'd1', userId: 'u1' });
      await expect(returnStuckPayout(r.repo, 'w1', 'op')).rejects.toBeInstanceOf(PublicPayoutNotReturnableError);
      expect(r.updates).toEqual([]);
    }
    expect(used).toEqual([]);
  });

  it('still refuses anything but a stuck payout', async () => {
    const r = repo({ id: 'w1', status: 'BURNED', purpose: 'ACCOUNT' });
    await expect(returnStuckPayout(r.repo, 'w1', 'op')).rejects.toThrow(/only a stuck payout/);
  });
});
