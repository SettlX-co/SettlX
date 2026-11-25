import { b2bExtras, hidesSellerMoney, moneyAuditTarget, saleStatusOf, verdictsOf, type LinkRead } from './view';

const READ: LinkRead = {
  link: { id: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', traderId: 'trader', state: 'ACTIVE', supplierChannel: 'ACCOUNT' },
  sale: {
    id: 'sale', state: 'ACTIVE', totalAmount: '1000.00', privacy: 'SECURE', rail: 'CRYPTO', chain: null,
    milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'ACCEPTED' }],
  },
  purchase: { id: 'purchase', state: 'ACTIVE', milestones: [{ seq: 1, state: 'PAID', trancheAmount: '500.0000000' }, { seq: 2, state: 'PENDING', trancheAmount: '350.0000000' }] },
  payouts: [{ seq: 1, amount: '500000000', status: 'PAID', channel: 'ACCOUNT' }],
};
const SALE = { id: 'sale', b2bRole: 'SALE', totalAmount: '1000.00', feeBps: 300, b2bFeeBps: 100 };
const PURCHASE = { id: 'purchase', b2bRole: 'PURCHASE', totalAmount: '850.00', feeBps: 0, b2bFeeBps: 0 };
const verdicts = new Map<number, string | null>([[1, 'PASS']]);

describe("what the end buyer sees of a back-to-back sale", () => {
  it('that it is back-to-back and its two fee lines, nothing of the purchase', () => {
    const x = b2bExtras({ deal: SALE, viewer: 'BUYER', read: READ, decimals: 6, verdicts });
    expect(x).toEqual({ fee: { feeAmount: '20.0', b2bFeeAmount: '10.0' }, backToBack: true });
  });
});

describe('what the trader sees', () => {
  it('on the sale: the purchase, the margin per milestone and the supplier payouts', () => {
    const x = b2bExtras({ deal: SALE, viewer: 'SELLER', read: READ, decimals: 6, verdicts });
    expect(x.b2b).toEqual({
      side: 'SALE', purchaseDealId: 'purchase', purchaseState: 'ACTIVE', linkState: 'ACTIVE', supplierChannel: 'ACCOUNT',
      margins: [{ seq: 1, sale: '600.0', purchase: '500.0', margin: '100.0' }, { seq: 2, sale: '400.0', purchase: '350.0', margin: '50.0' }],
      payouts: [{ seq: 1, amount: '500.0', status: 'PAID', channel: 'ACCOUNT' }],
    });
  });
  it('on the purchase: the sale it belongs to, and the same margins', () => {
    const x = b2bExtras({ deal: PURCHASE, viewer: 'BUYER', read: READ, decimals: 6, verdicts });
    expect(x.b2b).toMatchObject({ side: 'PURCHASE', saleDealId: 'sale', covered: true });
    expect((x.b2b as any).margins).toHaveLength(2);
  });
});

describe('what the supplier sees of their purchase', () => {
  it('covered, and per milestone the sale status and inspection outcome: no amount, no name, no deal id of the sale', () => {
    const x = b2bExtras({ deal: PURCHASE, viewer: 'SELLER', read: READ, decimals: 6, verdicts });
    expect(x.b2b).toEqual({
      side: 'PURCHASE', covered: true, requiredChain: null, supplierChannel: 'ACCOUNT',
      milestones: [{ seq: 1, saleStatus: 'PAID', inspectionOutcome: 'PASS' }, { seq: 2, saleStatus: 'WAITING', inspectionOutcome: null }],
      payouts: [{ seq: 1, amount: '500.0', status: 'PAID', channel: 'ACCOUNT' }],
    });
    expect(JSON.stringify(x)).not.toContain('sale"');
    expect(x.backToBack).toBe(false);
  });
  it('is not covered before the sale is active', () => {
    const x = b2bExtras({ deal: PURCHASE, viewer: 'SELLER', read: { ...READ, sale: { ...READ.sale, state: 'PROPOSED' } }, decimals: 6, verdicts });
    expect((x.b2b as any).covered).toBe(false);
  });
});

describe('the sale status of a purchase milestone', () => {
  it('WAITING, RELEASED (owed), PAID, REFUNDED', () => {
    expect(saleStatusOf(2, READ)).toBe('WAITING');
    expect(saleStatusOf(1, READ)).toBe('PAID');
    const owed = { ...READ, payouts: [{ ...READ.payouts[0], status: 'DUE' }] };
    expect(saleStatusOf(1, owed)).toBe('RELEASED');
    const refunded = { ...READ, purchase: { ...READ.purchase, milestones: [READ.purchase.milestones[0], { seq: 2, state: 'REFUNDED', trancheAmount: '350' }] } };
    expect(saleStatusOf(2, refunded)).toBe('REFUNDED');
  });
});

describe('a deal that is not back-to-back', () => {
  it('has its whole fee on the base line', () => {
    const x = b2bExtras({ deal: { id: 'd', b2bRole: null, totalAmount: '1000.00', feeBps: 200, b2bFeeBps: 0 }, viewer: 'BUYER', read: null, decimals: 6, verdicts: new Map() });
    expect(x).toEqual({ fee: { feeAmount: '20.0', b2bFeeAmount: '0.0' }, backToBack: false });
  });
});

describe("the trader's payouts on a back-to-back sale", () => {
  it('are hidden from the end buyer only', () => {
    expect(hidesSellerMoney('BUYER', 'SALE')).toBe(true);
    expect(hidesSellerMoney('SELLER', 'SALE')).toBe(false);
    expect(hidesSellerMoney(null, 'SALE')).toBe(false);
    expect(hidesSellerMoney('BUYER', null)).toBe(false);
  });
});

describe("the inspection outcome the supplier sees", () => {
  it("is the deciding order's: cancelled orders are skipped and an older verdict is not kept when the newest has none", () => {
    const v = verdictsOf([
      { milestoneSeq: 1, status: 'REPORTED', verdict: 'FAIL', conditionalAcceptedAt: null },
      { milestoneSeq: 1, status: 'CANCELLED', verdict: 'PASS', conditionalAcceptedAt: null },
      { milestoneSeq: 2, status: 'REPORTED', verdict: 'PASS', conditionalAcceptedAt: null },
      { milestoneSeq: 2, status: 'SCHEDULED', verdict: null, conditionalAcceptedAt: null },
    ]);
    expect(v.get(1)).toBe('FAIL');
    expect(v.get(2)).toBeNull();
  });
});

describe("a sale whose percentages do not add up", () => {
  it("leaves the trader's margins null instead of throwing", () => {
    const bad = { ...READ, sale: { ...READ.sale, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }] } };
    const x = b2bExtras({ deal: SALE, viewer: 'SELLER', read: bad, decimals: 6, verdicts });
    expect((x.b2b as any).margins).toBeNull();
  });
});

describe("where a party's money event is written", () => {
  it("writes the seller's money on a back-to-back sale to the platform log, naming the sale", () => {
    expect(moneyAuditTarget('sale', 'SALE', 'SELLER')).toEqual({ dealId: null, extra: { saleDealId: 'sale' } });
  });
  it("keeps the end buyer's own, and every other deal's, on the deal", () => {
    expect(moneyAuditTarget('sale', 'SALE', 'BUYER')).toEqual({ dealId: 'sale', extra: {} });
    expect(moneyAuditTarget('d', null, 'SELLER')).toEqual({ dealId: 'd', extra: {} });
    expect(moneyAuditTarget('p', 'PURCHASE', 'SUPPLIER')).toEqual({ dealId: 'p', extra: {} });
  });
});
