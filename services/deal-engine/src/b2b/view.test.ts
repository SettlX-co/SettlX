import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { b2bExtras, dealForViewer, hidesSellerMoney, moneyAuditTarget, saleStatusOf, verdictsOf, type LinkRead } from './view';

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

// Final review I2: the trader's payout destination on a back-to-back sale's own row. On a public crypto sale the end
// buyer could watch that wallet on its public chain and read the supplier's price from each payout (tranche less the
// carve-out): it is not theirs to see. Their counterparty's wallet on an ordinary deal is unchanged.
describe('the payout destination on a deal row, by viewer', () => {
  const ROW = {
    id: 'd', b2bRole: 'SALE', sellerPayoutWallet: 'GTRADER', sellerBankAccountId: 'acc-trader',
    buyerRefundWallet: 'GBUYER', buyerBankAccountId: 'acc-buyer', totalAmount: '1000.00',
  };

  it("hides the trader's payout wallet and bank account from a sale's end buyer", () => {
    const shown = dealForViewer(ROW, 'BUYER');
    expect(shown).not.toHaveProperty('sellerPayoutWallet');
    expect(shown).not.toHaveProperty('sellerBankAccountId');
    expect(shown).toMatchObject({ id: 'd', buyerRefundWallet: 'GBUYER', buyerBankAccountId: 'acc-buyer', totalAmount: '1000.00' });
  });

  it('leaves them to the trader, SettlX, and every viewer of an ordinary deal or a purchase', () => {
    expect(dealForViewer(ROW, 'SELLER')).toEqual(ROW);
    expect(dealForViewer(ROW, 'SETTLX')).toEqual(ROW);
    for (const b2bRole of [null, undefined, 'PURCHASE']) {
      expect(dealForViewer({ ...ROW, b2bRole }, 'BUYER')).toEqual({ ...ROW, b2bRole });
    }
  });
});

// server.ts cannot be loaded in a test (it starts the server): its deal routes are read, as relay.test.ts reads them.
describe('the deal routes, as server.ts writes them', () => {
  const server = readFileSync(join(__dirname, '..', 'server.ts'), 'utf8');
  const route = (head: string) => {
    const start = server.indexOf(head);
    expect(start).toBeGreaterThan(-1);
    return server.slice(start, server.indexOf('\napp.', start + 1));
  };

  it('GET /v1/deals/:id gives the row as its viewer may read it', () => {
    const body = route("app.get('/v1/deals/:id', ");
    expect(body).toContain('...dealForViewer(deal, viewer),');
    expect(body).not.toMatch(/^\s*\.\.\.deal,/m);
  });

  it('the deals list gives each customer row as its viewer may read it', () => {
    const body = route("app.get('/v1/deals', ");
    expect(body).toContain('dealForViewer(d, viewerOf(u, d))');
    for (const list of ['partyId: u.userId', 'buyerId: u.userId', 'sellerId: u.userId']) {
      expect(body).toContain(`return asSeenBy(await repo.list({ limit, offset, state, search, ${list} }));`);
    }
  });
});
