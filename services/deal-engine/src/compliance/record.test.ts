// What a compliance record holds about how a deal settles (platform modes):
// public or secure, its currency or chain, and where its money goes back to
// and goes to. Read from a stand-in repository; no database is touched.
jest.mock('../db/client', () => ({ db: {}, schema: {} }));
jest.mock('../securex.service', () => ({ securex: () => null }));
/** The deal's loans and their repayments, as the loan store answers them (loans/store.ts). */
const mockLoanRows: { loans: unknown[]; repayments: Record<string, unknown[]> } = { loans: [], repayments: {} };
jest.mock('../loans/store', () => ({
  loanStore: {
    allOfDeal: async () => mockLoanRows.loans,
    repayments: async (loanId: string) => mockLoanRows.repayments[loanId] ?? [],
  },
}));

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
  // That the link is still there when the purchase is erased, its sale erased after it: rails/runtime.erase.test.ts.
  it('has none on a deal that is not part of a pair', async () => {
    const s: any = await complianceSnapshot(repo(deal), 'd1');
    expect(s.backToBack).toBeNull();
  });
});

describe("complianceSnapshot: a back-to-back sale's fee", () => {
  // The escrow took fee_bps = base + back-to-back from the guaranty fund; fee_amount was written at creation (base only).
  const sale = { ...deal, privacy: 'SECURE', rail: 'CRYPTO', currency: null, b2bRole: 'SALE', feeBps: 300, b2bFeeBps: 100, feeAmount: '20.0000000' };

  it('records both fee lines from the stored rates, even after the link went with the purchase', async () => {
    const s: any = await complianceSnapshot(repo(sale), 'd1');
    expect(s.amounts).toMatchObject({ feeBps: 300, b2bFeeBps: 100, fee: '20.0', b2bFee: '10.0' });
  });

  it('an ordinary deal keeps its fee as stored, with no back-to-back line', async () => {
    const s: any = await complianceSnapshot(repo({ ...deal, feeBps: 200, b2bFeeBps: 0, feeAmount: '20.0000000' }), 'd1');
    expect(s.amounts).toMatchObject({ feeBps: 200, b2bFeeBps: 0, fee: '20.0000000', b2bFee: null });
  });
});

describe('complianceSnapshot: a SettlX loan on the deal', () => {
  // The loan and its repayments outlive the deal's erasure (deal loans §4); the record carries them while the deal is there.
  const at = new Date('2026-12-01T00:00:00Z');
  const secure = { ...deal, privacy: 'SECURE', rail: 'CRYPTO', currency: null };
  afterEach(() => { mockLoanRows.loans = []; mockLoanRows.repayments = {}; });

  it('keeps every loan the deal had, its terms, its dates, its transfer and each repayment', async () => {
    mockLoanRows.loans = [
      { id: 'l0', borrowerId: 'b1', status: 'DECLINED', requestedAmount: 300n, principal: null, aprBps: null, termDays: 30,
        requestedAt: at, offeredAt: null, offeredBy: null, acceptedAt: null, disbursedAt: null, dueAt: null, closedAt: at,
        disburseTx: null, note: 'sealed reason' },
      { id: 'l1', borrowerId: 'b1', status: 'REPAID', requestedAmount: 500n, principal: 400n, aprBps: 1200, termDays: 30,
        requestedAt: at, offeredAt: at, offeredBy: 'op', acceptedAt: at, disbursedAt: at, dueAt: at, closedAt: at,
        disburseTx: '0xdis', note: null },
    ];
    mockLoanRows.repayments = { l1: [{ amount: 410n, interestPart: 10n, principalPart: 400n, excess: 0n, source: 'DEPOSIT', ref: 'deposit:dep1', tx: '0xm', createdAt: at }] };
    const s: any = await complianceSnapshot(repo(secure), 'd1');
    expect(s.loans).toEqual([
      { id: 'l0', borrowerId: 'b1', status: 'DECLINED', requestedAmount: '300', principal: null, aprBps: null, termDays: 30,
        requestedAt: at, offeredAt: null, offeredBy: null, acceptedAt: null, disbursedAt: null, dueAt: null, closedAt: at,
        disburseTx: null, repayments: [] },
      { id: 'l1', borrowerId: 'b1', status: 'REPAID', requestedAmount: '500', principal: '400', aprBps: 1200, termDays: 30,
        requestedAt: at, offeredAt: at, offeredBy: 'op', acceptedAt: at, disbursedAt: at, dueAt: at, closedAt: at,
        disburseTx: '0xdis',
        repayments: [{ amount: '410', interestPart: '10', principalPart: '400', excess: '0', source: 'DEPOSIT', ref: 'deposit:dep1', tx: '0xm', at }] },
    ]);
  });

  it('has none on a deal never financed', async () => {
    const s: any = await complianceSnapshot(repo(secure), 'd1');
    expect(s.loans).toEqual([]);
  });
});
