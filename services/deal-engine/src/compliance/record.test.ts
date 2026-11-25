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

function repo(d: Record<string, unknown>, more: Record<string, unknown> = {}): DealRepository {
  return {
    get: async () => d,
    kycForUser: async () => null,
    dealDeposits: async () => [],
    depositCredits: async () => [],
    dealWithdrawals: async () => [],
    listMilestones: async () => [],
    getBankAccount: async (id: string) => accounts[id] ?? null,
    b2bLinkRead: async () => null,
    ...more,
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

describe('complianceSnapshot: a back-to-back pair', () => {
  // The purchase is erased when it closes, its link and payout rows with it: the record is where who was paid what stays.
  const purchase = { ...deal, id: 'p1', privacy: 'SECURE', rail: 'CRYPTO', currency: null, b2bRole: 'PURCHASE' };
  const paidAt = new Date('2026-11-20T10:00:00Z');
  const pair = {
    link: { id: 'l1', saleDealId: 's1', purchaseDealId: 'p1', traderId: 't1', state: 'CLOSED', supplierChannel: 'WALLET' },
    sale: { id: 's1', state: 'COMPLETED', totalAmount: '1000', privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia', milestones: [] },
    purchase: { id: 'p1', state: 'COMPLETED', milestones: [] },
    payouts: [{ seq: 1, amount: '850', status: 'PAID', channel: 'WALLET', ref: 'w-1', paidAt }],
  };
  const withdrawal = {
    id: 'w-1', network: 'ethereum-sepolia', party: 'SUPPLIER', holder: '0xHot', destination: '0xSupplier', gross: '850', fee: '0', net: '850',
    status: 'PAID', burnTx: '0xburn', payTx: '0xpay', redemptionRef: '0xred', createdAt: paidAt,
  };

  it("keeps the link, the trader, the supplier's channel and each supplier payout", async () => {
    const s: any = await complianceSnapshot(repo(purchase, { b2bLinkRead: async () => pair, dealWithdrawals: async () => [withdrawal] }), 'p1');
    expect(s.backToBack).toEqual({
      role: 'PURCHASE', saleDealId: 's1', purchaseDealId: 'p1', traderId: 't1', supplierChannel: 'WALLET',
      supplierPayouts: [{ seq: 1, amount: '850', channel: 'WALLET', status: 'PAID', ref: 'w-1', paidAt }],
    });
    // A wallet payout's ref names its withdrawal, which the record keeps itself: the row goes with the purchase.
    expect(s.transactions.withdrawals[0]).toMatchObject({ id: 'w-1', party: 'SUPPLIER', destination: '0xSupplier' });
  });
  it('says the role even once the link is gone', async () => {
    const s: any = await complianceSnapshot(repo({ ...purchase, b2bRole: 'SALE' }), 'p1');
    expect(s.backToBack).toEqual({ role: 'SALE', saleDealId: null, purchaseDealId: null, traderId: null, supplierChannel: null, supplierPayouts: [] });
  });
  it('has none on a deal that is not part of a pair', async () => {
    const s: any = await complianceSnapshot(repo(deal), 'd1');
    expect(s.backToBack).toBeNull();
  });
});
