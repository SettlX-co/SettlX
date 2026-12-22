import { b2bFeeFor, checkPurchase, feeLines, pctsFromAmounts, type SaleForPurchase } from './purchase';

const SALE: SaleForPurchase = {
  state: 'PROPOSED', settlementChain: 'securex', buyerId: 'end-buyer', sellerId: 'trader', rail: 'CRYPTO', currency: null,
  totalAmount: '1000.00', feeBps: 200,
  milestones: [{ seq: 1, pct: 60, title: 'Loaded' }, { seq: 2, pct: 40, title: 'Delivered' }],
};
const SUPPLIER = { userId: 'supplier', rails: 'CRYPTO' as const, currencies: [] };
const base = { sale: SALE, hasLiveLink: false, callerIsTrader: true, callerId: 'trader', supplier: SUPPLIER, decimals: 6 };
const amounts = [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }];
const code = (r: ReturnType<typeof checkPurchase>) => (r.ok ? null : r.refusal.code ?? `status ${r.refusal.status}`);

describe('checking a purchase against its sale, in the spec order', () => {
  it('accepts one amount per sale milestone within its tranche, in base units', () => {
    const r = checkPurchase({ ...base, amounts });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.lines.map((l) => [l.seq, l.title, l.amount, l.base])).toEqual([[1, 'Loaded', '500.00', 500_000_000n], [2, 'Delivered', '350.00', 350_000_000n]]);
    expect(r.total).toBe('850.00');
    expect(r.lines.reduce((s, l) => s + l.pct, 0)).toBe(100);
  });

  it('a sale not PROPOSED, not on SecureX, or already linked: B2B_SALE_NOT_LINKABLE, before anything else', () => {
    for (const sale of [{ ...SALE, state: 'DRAFT' }, { ...SALE, state: 'ACCEPTED' }, { ...SALE, settlementChain: 'stellar' }]) {
      expect(code(checkPurchase({ ...base, sale, callerIsTrader: false, amounts }))).toBe('B2B_SALE_NOT_LINKABLE');
    }
    expect(code(checkPurchase({ ...base, hasLiveLink: true, amounts }))).toBe('B2B_SALE_NOT_LINKABLE');
  });

  it('a purchase deal, whose seller may be a trader too, is never bought for as a sale: B2B_SALE_NOT_LINKABLE', () => {
    expect(code(checkPurchase({ ...base, sale: { ...SALE, b2bRole: 'PURCHASE' }, amounts }))).toBe('B2B_SALE_NOT_LINKABLE');
    expect(checkPurchase({ ...base, sale: { ...SALE, b2bRole: null }, amounts }).ok).toBe(true);
  });

  it('a sale in BTC: CURRENCY_NOT_SUPPORTED, the supplier would be paid in the USD mirror', () => {
    expect(code(checkPurchase({ ...base, sale: { ...SALE, currency: 'BTC' }, amounts }))).toBe('CURRENCY_NOT_SUPPORTED');
  });

  it('a caller who is not a trader: TRADER_REQUIRED', () => {
    expect(code(checkPurchase({ ...base, callerIsTrader: false, amounts }))).toBe('TRADER_REQUIRED');
  });

  it('no supplier, the end buyer or the trader as supplier: B2B_SUPPLIER_INVALID', () => {
    expect(code(checkPurchase({ ...base, supplier: null, amounts }))).toBe('B2B_SUPPLIER_INVALID');
    expect(code(checkPurchase({ ...base, supplier: { ...SUPPLIER, userId: 'end-buyer' }, amounts }))).toBe('B2B_SUPPLIER_INVALID');
    expect(code(checkPurchase({ ...base, supplier: { ...SUPPLIER, userId: 'trader' }, amounts }))).toBe('B2B_SUPPLIER_INVALID');
  });

  it('missing, extra, repeated or unknown milestones: B2B_MILESTONES_MISMATCH', () => {
    for (const a of [[amounts[0]], [...amounts, { seq: 3, amount: '1.00' }], [amounts[0], amounts[0]], [amounts[0], { seq: 9, amount: '1.00' }], 'x', null]) {
      expect(code(checkPurchase({ ...base, amounts: a }))).toBe('B2B_MILESTONES_MISMATCH');
    }
  });

  it('an amount that is not money: a 400 without a code', () => {
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '-5' }, amounts[1]] }))).toBe('status 400');
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '1.005' }, amounts[1]] }))).toBe('status 400');
  });

  it('zero, or above the sale tranche: B2B_MARGIN_NEGATIVE; equal to it is allowed (no margin)', () => {
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '0.00' }, amounts[1]] }))).toBe('B2B_MARGIN_NEGATIVE');
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '600.01' }, amounts[1]] }))).toBe('B2B_MARGIN_NEGATIVE');
    expect(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '600.00' }, { seq: 2, amount: '400.00' }] }).ok).toBe(true);
  });

  it('a fiat sale: a supplier in fiat with an account in the currency, else CURRENCY_NOT_OFFERED', () => {
    const sale = { ...SALE, rail: 'FIAT', currency: 'EUR' };
    expect(code(checkPurchase({ ...base, sale, amounts }))).toBe('CURRENCY_NOT_OFFERED');
    expect(code(checkPurchase({ ...base, sale, supplier: { userId: 'supplier', rails: 'FIAT', currencies: ['USD'] }, amounts }))).toBe('CURRENCY_NOT_OFFERED');
    expect(checkPurchase({ ...base, sale, supplier: { userId: 'supplier', rails: 'BOTH', currencies: ['EUR'] }, amounts }).ok).toBe(true);
  });
});

describe('display percentages of a purchase', () => {
  it('add up to 100 by largest remainder', () => {
    expect(pctsFromAmounts([500n, 350n])).toEqual([59, 41]);
    expect(pctsFromAmounts([1n, 1n, 1n])).toEqual([34, 33, 33]);
    expect(pctsFromAmounts([10n])).toEqual([100]);
  });
});

describe('the back-to-back fee', () => {
  it('is the setting, capped so the whole fee stays within the 10% guaranty fund', () => {
    expect(b2bFeeFor(100, 200)).toBe(100);
    expect(b2bFeeFor(1000, 200)).toBe(800);
    expect(b2bFeeFor(100, 1000)).toBe(0);
  });
  it('shows as its own line beside the base fee, by integer arithmetic', () => {
    expect(feeLines('1000.00', 300, 100)).toEqual({ feeAmount: '20.0', b2bFeeAmount: '10.0' });
    expect(feeLines('333.33', 300, 100)).toEqual({ feeAmount: '6.6666', b2bFeeAmount: '3.3333' });
  });
  it('without a link the base line is the whole fee and the back-to-back line is zero', () => {
    expect(feeLines('1000.00', 200, 0)).toEqual({ feeAmount: '20.0', b2bFeeAmount: '0.0' });
  });
});
