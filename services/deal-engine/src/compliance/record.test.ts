// What a compliance record holds about how a deal settles (platform modes):
// public or secure, its currency or chain, and where its money goes back to
// and goes to. Read from a stand-in repository; no database is touched.
jest.mock('../db/client', () => ({ db: {}, schema: {} }));
jest.mock('../securex.service', () => ({ securex: () => null }));

import { complianceSnapshot } from './record';
import type { DealRepository } from '../deal.repository';

const deal = {
  id: 'd1', reference: 'R-1', state: 'ACCEPTED', settlementChain: 'stellar', rail: 'FIAT',
  privacy: 'PUBLIC', currency: 'EUR', chain: null,
  buyerId: 'b1', sellerId: 's1',
  buyerBankAccountId: 'acc-b', sellerBankAccountId: 'acc-s',
  buyerRefundWallet: null, sellerPayoutWallet: null,
  totalAmount: '1000', fundingCurrency: 'USDC', payoutCurrency: 'USDC',
};
const accounts: Record<string, unknown> = {
  'acc-b': { id: 'acc-b', userId: 'b1', holderName: 'Buyer SAS', accountNumber: 'FR76 1', bic: 'BNPAFRPP', bankName: null, currency: 'EUR', verifiedAt: '2026-10-30T10:00:00Z', verifiedBy: 'op' },
};

function repo(d: Record<string, unknown>): DealRepository {
  return {
    get: async () => d,
    kycForUser: async () => null,
    dealDeposits: async () => [],
    depositCredits: async () => [],
    dealWithdrawals: async () => [],
    listMilestones: async () => [],
    getBankAccount: async (id: string) => accounts[id] ?? null,
  } as unknown as DealRepository;
}

describe('complianceSnapshot: how the deal settles', () => {
  it('keeps the privacy, rail, currency and chain', async () => {
    const s: any = await complianceSnapshot(repo(deal), 'd1');
    expect(s.deal).toMatchObject({ privacy: 'PUBLIC', rail: 'FIAT', currency: 'EUR', chain: null });
  });
  it('keeps both bank accounts, by id and with their details while they exist', async () => {
    const s: any = await complianceSnapshot(repo(deal), 'd1');
    expect(s.settlementAccounts.buyerBankAccountId).toBe('acc-b');
    expect(s.settlementAccounts.sellerBankAccountId).toBe('acc-s');
    expect(s.settlementAccounts.buyerBankAccount).toMatchObject({ holderName: 'Buyer SAS', accountNumber: 'FR76 1', currency: 'EUR' });
    // Removed since: the id is still recorded.
    expect(s.settlementAccounts.sellerBankAccount).toEqual({ id: 'acc-s' });
  });
  it('keeps the wallets of a public crypto deal', async () => {
    const crypto = {
      ...deal, rail: 'CRYPTO', currency: null, chain: 'ethereum-sepolia',
      buyerBankAccountId: null, sellerBankAccountId: null,
      buyerRefundWallet: '0xBuyer', sellerPayoutWallet: '0xSeller',
    };
    const s: any = await complianceSnapshot(repo(crypto), 'd1');
    expect(s.deal).toMatchObject({ privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia' });
    expect(s.settlementAccounts).toMatchObject({
      buyerRefundWallet: '0xBuyer', sellerPayoutWallet: '0xSeller', buyerBankAccount: null, sellerBankAccount: null,
    });
  });
});
