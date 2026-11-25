import { offerRefusal, requestRefusal, termValid, type RequestFacts } from './refusals';

const settings = { loanMaxPct: 8000, loanMaxTermDays: 365 };
const ok: RequestFacts = {
  deal: { state: 'PROPOSED', rail: 'CRYPTO', settlementChain: 'securex' },
  isPurchase: false, kycApproved: true, priceBase: 1_000_000_000n, amount: 500_000_000n, termDays: 30,
  hasLiveLoan: false, hasOverdueLoan: false, settings,
};
const code = (f: Partial<RequestFacts>) => requestRefusal({ ...ok, ...f })?.body.code ?? null;

describe('asking SettlX to finance a deal', () => {
  it('passes a crypto SecureX deal, before funding, within the limits', () => {
    for (const state of ['DRAFT', 'PROPOSED', 'ACCEPTED']) expect(requestRefusal({ ...ok, deal: { ...ok.deal, state } })).toBeNull();
    expect(requestRefusal({ ...ok, amount: 800_000_000n, termDays: 365 })).toBeNull();
  });
  it('refuses with the spec codes', () => {
    expect(code({ isPurchase: true })).toBe('LOAN_NOT_FOR_PURCHASE');
    expect(code({ deal: { ...ok.deal, rail: 'FIAT' } })).toBe('LOAN_FIAT_UNSUPPORTED');
    expect(code({ amount: 800_000_001n })).toBe('LOAN_TOO_LARGE');
    expect(code({ termDays: 0 })).toBe('LOAN_TERM_INVALID');
    expect(code({ termDays: 366 })).toBe('LOAN_TERM_INVALID');
    expect(code({ termDays: 1.5 })).toBe('LOAN_TERM_INVALID');
    expect(code({ hasLiveLoan: true })).toBe('LOAN_EXISTS');
    expect(code({ hasOverdueLoan: true })).toBe('LOAN_OVERDUE_BLOCKS');
    expect(code({ kycApproved: false })).toBe('KYC_REQUIRED');
  });
  it('says no, without a code, to a deal that is funded or not on SecureX, and to nothing', () => {
    const funded = requestRefusal({ ...ok, deal: { ...ok.deal, state: 'ACTIVE' } });
    expect(funded?.status).toBe(409);
    expect(funded?.body.code).toBeUndefined();
    expect(requestRefusal({ ...ok, deal: { ...ok.deal, settlementChain: 'stellar' } })?.status).toBe(409);
    expect(requestRefusal({ ...ok, amount: 0n })?.status).toBe(400);
  });
  it('checks a purchase deal before its rail', () => {
    expect(code({ isPurchase: true, deal: { ...ok.deal, rail: 'FIAT' } })).toBe('LOAN_NOT_FOR_PURCHASE');
  });
});

describe('an operator offering', () => {
  const offer = { status: 'REQUESTED' as const, requested: 500_000_000n, principal: 400_000_000n, aprBps: 1200, termDays: 30, settings };
  it('passes an amount up to the request, a rate of 0 to 10000 bps, a term in range', () => {
    expect(offerRefusal(offer)).toBeNull();
    expect(offerRefusal({ ...offer, status: 'OFFERED', principal: 500_000_000n, aprBps: 0 })).toBeNull();
    expect(offerRefusal({ ...offer, aprBps: 10_000 })).toBeNull();
  });
  it('refuses the rest', () => {
    expect(offerRefusal({ ...offer, status: 'ACCEPTED' })?.status).toBe(409);
    expect(offerRefusal({ ...offer, principal: 500_000_001n })?.status).toBe(400);
    expect(offerRefusal({ ...offer, principal: 0n })?.status).toBe(400);
    expect(offerRefusal({ ...offer, aprBps: 10_001 })?.status).toBe(400);
    expect(offerRefusal({ ...offer, aprBps: 12.5 })?.status).toBe(400);
    expect(offerRefusal({ ...offer, termDays: 400 })?.body.code).toBe('LOAN_TERM_INVALID');
  });
  it('term bounds', () => {
    expect(termValid(1, settings)).toBe(true);
    expect(termValid(365, settings)).toBe(true);
    for (const bad of [0, 366, 2.5, '30', null]) expect(termValid(bad, settings)).toBe(false);
  });
});
