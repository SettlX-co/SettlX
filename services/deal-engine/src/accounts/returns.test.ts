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
jest.mock('../rails/evm', () => ({ evmRedemptionRef: touch('evmRedemptionRef'), evmRail: touch('evmRail') }));
jest.mock('../rails/rail-of', () => ({
  originOf: touch('originOf'), railOf: touch('railOf'), railFor: touch('railFor'),
  // A Bitcoin network is a BTC rail (rails/bitcoin/adapter.ts); the others are the USD mirror's.
  knownRail: (n: string) => (n.startsWith('bitcoin') ? { kind: 'bitcoin', currency: 'BTC' } : { kind: 'stellar' }),
  railCurrency: (a: { currency?: string }) => a.currency ?? 'USD',
}));
jest.mock('./hot-wallet', () => ({ hotWallet: () => ({ address: '0xHot' }) }));
jest.mock('./ledger', () => ({ credit: touch('credit') }));

import { PayoutNotReturnableError, PublicPayoutNotReturnableError, returnStuckPayout } from './returns';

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

  it('never returns a Bitcoin payout: nothing is looked up, re-minted in the USD mirror or credited to the USDC ledger', async () => {
    for (const network of ['bitcoin-testnet', 'bitcoin-regtest']) {
      const r = repo({ id: 'w1', status: 'STUCK', purpose: 'ACCOUNT', network, gross: '5000', fee: '42', net: '4958', dealId: null, userId: 'u1', redemptionRef: '0xref' });
      await expect(returnStuckPayout(r.repo, 'w1', 'op')).rejects.toBeInstanceOf(PayoutNotReturnableError);
      await expect(returnStuckPayout(r.repo, 'w1', 'op')).rejects.toThrow(/in BTC.*no BTC ledger/);
      expect(r.updates).toEqual([]);
    }
    expect(used).toEqual([]);
  });

  it('lets a USD-mirror payout past that guard, on to the proof on its rail that it is unpaid', async () => {
    const r = repo({ id: 'w1', status: 'STUCK', purpose: 'ACCOUNT', network: 'stellar-testnet', gross: '5000', dealId: null, userId: 'u1', redemptionRef: '0xref' });
    await expect(returnStuckPayout(r.repo, 'w1', 'op')).rejects.toThrow(/railFor must not be used/);
    expect(used).toEqual(['railFor']);
  });
});
