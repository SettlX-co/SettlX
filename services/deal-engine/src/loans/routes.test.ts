import Fastify from 'fastify';
import { AccountShortError } from '../accounts/ledger';
import { registerLoanRoutes, seesLoan, type LoanRouteDeps } from './routes';
import { loanDueFields } from './view';
import { LoanRefused } from './refusals';
import type { LoanStore } from './store';
import type { DealLoan, LoanStatus } from './types';

const DEAL = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', state: 'PROPOSED', rail: 'CRYPTO', settlementChain: 'securex', privacy: 'SECURE',
  totalAmount: '1000.00', feeBps: 200, buyerId: 'buyer-1', sellerId: 'seller-1',
};
const BUYER = { role: 'CUSTOMER', userId: 'buyer-1', sub: 'c-1' };
const SELLER = { role: 'CUSTOMER', userId: 'seller-1', sub: 'c-2' };
const OPERATOR = { role: 'OPERATOR', institution: 'SETTLX', sub: '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91' };
const DELUBAC = { role: 'OPERATOR', institution: 'DELUBAC', sub: '1b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c92' };

/** Answers each value in turn, then the last one for ever: a funding claimed between two reads. */
const inTurn = (...values: boolean[]) => { let i = 0; return async () => values[Math.min(i++, values.length - 1)]; };

function fakeStore(over: Record<string, unknown> = {}) {
  const loans = new Map<string, DealLoan>();
  const store = {
    byId: async (id: string) => loans.get(id) ?? null,
    ofDeal: async (dealId: string) => [...loans.values()].find((l) => l.dealId === dealId && !['DECLINED', 'CANCELLED'].includes(l.status)) ?? null,
    allOfDeal: async (dealId: string) => [...loans.values()].filter((l) => l.dealId === dealId)
      .sort((a, b) => a.requestedAt.getTime() - b.requestedAt.getTime()),
    hasOverdue: async () => false,
    isPurchaseDeal: async () => false,
    fundingStarted: async () => false,
    dealState: async () => 'ACTIVE',
    request: async (i: { dealId: string; borrowerId: string; requestedAmount: bigint; termDays: number }) => {
      if (await store.ofDeal(i.dealId)) throw new LoanRefused(409, { error: 'this deal already has a loan', code: 'LOAN_EXISTS' });
      const l: DealLoan = {
        id: `loan-${loans.size + 1}`, dealId: i.dealId, borrowerId: i.borrowerId, requestedAmount: i.requestedAmount, principal: null,
        aprBps: null, termDays: i.termDays, status: 'REQUESTED', requestedAt: new Date(), offeredAt: null, offeredBy: null, acceptedAt: null,
        disbursedAt: null, dueAt: null, closedAt: null, disburseTx: null, disburseNonce: null, deliveredAt: null, note: null,
      };
      loans.set(l.id, l);
      return l;
    },
    transition: async (id: string, from: readonly LoanStatus[], patch: any, same?: { principal: bigint; aprBps: number; termDays: number }) => {
      const l = loans.get(id);
      if (!l || !from.includes(l.status)) return null;
      if (same && (l.principal !== same.principal || l.aprBps !== same.aprBps || l.termDays !== same.termDays)) return null;
      const next = { ...l, ...patch };
      loans.set(id, next);
      return next;
    },
    // As the database does it: under the deal row's lock, the funding read again, and the change only if it did not begin.
    transitionBeforeFunding: async (id: string, dealId: string, from: readonly LoanStatus[], patch: any, same?: { principal: bigint; aprBps: number; termDays: number }) =>
      ((await (store as any).fundingStarted(dealId)) ? 'started' : store.transition(id, from, patch, same)),
    repayments: async () => [],
    list: async () => [...loans.values()],
    totals: async () => ({ outstandingPrincipal: 0n, interestEarned: 0n, acceptedPrincipal: 0n, depositExcess: 0n }),
    ...over,
  };
  return { store: store as unknown as LoanStore, loans };
}

function app(user: Record<string, unknown>, over: Partial<LoanRouteDeps> = {}, storeOver: Record<string, unknown> = {}, deal: Record<string, unknown> = DEAL) {
  const a = Fastify();
  const { store, loans } = fakeStore(storeOver);
  const stepUps: unknown[] = [];
  const audits: string[] = [];
  const opened: unknown[] = [];
  const overdueRuns: number[] = [];
  registerLoanRoutes(a, {
    store,
    repo: {
      isKycApproved: async () => true,
      recordAudit: async (_d, _a, type) => { audits.push(type); },
      dealRefsFor: async () => ({}),
      partyNames: async () => ({}),
    },
    requireAuth: async (req: any) => { req.user = user; },
    requireSettlx: async (req: any, reply: any) => {
      req.user = user;
      if (user.role !== 'OPERATOR') reply.code(403).send({ error: 'forbidden' });
    },
    requireStepUp: async (_req, _reply, op) => { stepUps.push(op); return true; },
    loadDealForCaller: async () => deal,
    refusePublicAccount: async () => false,
    decimals: async () => 6,
    enabled: () => true,
    settings: { get: async () => ({ loanMaxPct: 8000, loanMaxTermDays: 365 }), set: async (_k, v) => ({ from: 8000, to: v }) },
    repayFromAccount: async () => { throw new Error('not in this test'); },
    markOverdue: async () => { overdueRuns.push(1); return 0; },
    lender: { address: () => '0xLender', balance: async () => 0n, devnetFund: async () => '0xfund' },
    isDevnet: async () => true,
    networks: () => ['ethereum-sepolia'],
    screenBeforeMoney: async () => true,
    openRepayDeposit: async (_loan, caller, network, amount) => { opened.push({ caller, network, amount }); return { status: 201, body: { id: 'dep-1' } }; },
    devnetPayRepayDeposit: async () => ({ status: 200, body: { txHash: '0xpay' } }),
    loanDeposits: async () => [],
    ...over,
  });
  return { a, loans, stepUps, audits, opened, overdueRuns };
}

const post = (a: ReturnType<typeof Fastify>, url: string, payload: unknown = {}) => a.inject({ method: 'POST', url, payload: payload as any });

describe('asking for a loan', () => {
  it('is refused when lending is off', async () => {
    const { a } = app(BUYER, { enabled: () => false });
    const res = await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('LENDING_DISABLED');
  });
  it('is for the buyer only', async () => {
    const { a } = app(SELLER);
    expect((await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 })).statusCode).toBe(403);
  });
  it('is refused above 80% of the price, and twice on one deal', async () => {
    const { a, audits } = app(BUYER);
    const big = await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '800.000001', termDays: 30 });
    expect(big.json().code).toBe('LOAN_TOO_LARGE');
    const ok = await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ status: 'REQUESTED', requestedAmount: '500.0', termDays: 30 });
    expect(audits).toEqual(['LOAN_REQUESTED']);
    expect((await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '100', termDays: 30 })).json().code).toBe('LOAN_EXISTS');
  });
  it('the seller cannot read it', async () => {
    const { a } = app(SELLER);
    expect((await a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).statusCode).toBe(403);
  });
  it('is refused once the deal\'s funding has begun', async () => {
    const { a, loans } = app(BUYER, {}, { fundingStarted: async () => true });
    const res = await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('LOAN_FUNDING_STARTED');
    expect(loans.size).toBe(0);
  });
  it('a back-to-back purchase deal is never financed, by its role or by its link', async () => {
    const byRole = app(BUYER, {}, {}, { ...DEAL, b2bRole: 'PURCHASE' });
    expect((await post(byRole.a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 })).json().code).toBe('LOAN_NOT_FOR_PURCHASE');
    expect((await byRole.a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).json().canRequest).toBe(false);
    const byLink = app(BUYER, {}, { isPurchaseDeal: async () => true });
    expect((await post(byLink.a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 })).json().code).toBe('LOAN_NOT_FOR_PURCHASE');
    expect((await byLink.a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).json().canRequest).toBe(false);
    expect(byRole.loans.size + byLink.loans.size).toBe(0);
  });
  // The final review's M13: an amount that is missing, not a number, or not above zero answers LOAN_AMOUNT_INVALID.
  it('refuses a missing, unparseable or zero amount with LOAN_AMOUNT_INVALID', async () => {
    const { a, loans } = app(BUYER);
    for (const body of [{ termDays: 30 }, { amount: '', termDays: 30 }, { amount: 'abc', termDays: 30 }, { amount: '1e3', termDays: 30 }, { amount: '0', termDays: 30 }]) {
      const res = await post(a, `/v1/deals/${DEAL.id}/loan`, body);
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('LOAN_AMOUNT_INVALID');
    }
    expect(loans.size).toBe(0);
  });
});

describe('what the buyer reads of the deal\'s financing', () => {
  it('says what can be asked for, and nothing once the funding began', async () => {
    const { a } = app(BUYER);
    const res = await a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` });
    expect(res.json()).toMatchObject({
      enabled: true, canRequest: true, maxAmount: '800.0', maxPct: 8000, maxTermDays: 365, networks: ['ethereum-sepolia'], loan: null, deposits: [],
    });
    const started = app(BUYER, {}, { fundingStarted: async () => true });
    expect((await started.a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).json().canRequest).toBe(false);
    const btc = app(BUYER, {}, {}, { ...DEAL, currency: 'BTC' });
    expect((await btc.a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).json().canRequest).toBe(false);
  });
  it('shows a declined loan with its reason while the deal has no other', async () => {
    const { a, loans } = app(BUYER);
    seed(loans, { status: 'DECLINED', note: 'Not this corridor yet.', closedAt: new Date() });
    const res = (await a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).json();
    expect(res.loan).toMatchObject({ status: 'DECLINED', note: 'Not this corridor yet.' });
    expect(res.canRequest).toBe(true);
  });
});

/** A loan put straight into a test app's store. */
function seed(loans: Map<string, DealLoan>, over: Partial<DealLoan>): DealLoan {
  const l: DealLoan = {
    id: 'loan-1', dealId: DEAL.id, borrowerId: 'buyer-1', requestedAmount: 500_000_000n, principal: null, aprBps: null, termDays: 30,
    status: 'REQUESTED', requestedAt: new Date(), offeredAt: null, offeredBy: null, acceptedAt: null, disbursedAt: null, dueAt: null,
    closedAt: null, disburseTx: null, disburseNonce: null, deliveredAt: null, note: null, ...over,
  };
  loans.set(l.id, l);
  return l;
}

describe('the offer and its acceptance', () => {
  it('an operator offers with step-up bound to the terms', async () => {
    const op = app(OPERATOR);
    seed(op.loans, {});
    const res = await post(op.a, '/v1/admin/loans/loan-1/offer', { principal: '400', aprBps: 1200, termDays: 30 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'OFFERED', principal: '400.0', aprBps: 1200 });
    expect(op.stepUps).toEqual([{ op: 'loan-offer', loanId: 'loan-1', principal: '400.0', aprBps: 1200, termDays: 30 }]);
  });

  it('refuses an offer above what was asked', async () => {
    const op = app(OPERATOR);
    seed(op.loans, {});
    expect((await post(op.a, '/v1/admin/loans/loan-1/offer', { principal: '600', aprBps: 1200, termDays: 30 })).statusCode).toBe(400);
    expect(op.stepUps).toEqual([]);
  });

  // The final review's M12: the most SettlX finances is read again at the offer, after a lowered setting.
  it('refuses an offer above the most SettlX finances now, though the request was within it', async () => {
    const op = app(OPERATOR, { settings: { get: async () => ({ loanMaxPct: 3000, loanMaxTermDays: 365 }), set: async (_k, v) => ({ from: 8000, to: v }) } });
    seed(op.loans, {});
    const res = await post(op.a, '/v1/admin/loans/loan-1/offer', { principal: '400', aprBps: 1200, termDays: 30 });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('LOAN_TOO_LARGE');
    expect(op.stepUps).toEqual([]);
    expect((await post(op.a, '/v1/admin/loans/loan-1/offer', { principal: '300', aprBps: 1200, termDays: 30 })).statusCode).toBe(200);
  });

  it('refuses an offer once the deal\'s funding has begun, before any passkey', async () => {
    const op = app(OPERATOR, {}, { fundingStarted: async () => true });
    seed(op.loans, {});
    const res = await post(op.a, '/v1/admin/loans/loan-1/offer', { principal: '400', aprBps: 1200, termDays: 30 });
    expect(res.json().code).toBe('LOAN_FUNDING_STARTED');
    expect(op.stepUps).toEqual([]);
  });

  it('the buyer accepts the terms they read, with step-up; changed terms are refused', async () => {
    const buyer = app(BUYER);
    seed(buyer.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200 });
    const stale = await post(buyer.a, `/v1/deals/${DEAL.id}/loan/accept`, { principal: '500.0', aprBps: 1200, termDays: 30 });
    expect(stale.json().code).toBe('LOAN_OFFER_CHANGED');
    const ok = await post(buyer.a, `/v1/deals/${DEAL.id}/loan/accept`, { principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('ACCEPTED');
    expect(buyer.stepUps).toEqual([{ op: 'loan-accept', loanId: 'loan-1', principal: '400.0', aprBps: 1200, termDays: 30 }]);
  });

  it('an offer cannot be accepted once the deal\'s funding has begun', async () => {
    const buyer = app(BUYER, {}, { fundingStarted: async () => true });
    seed(buyer.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200 });
    const res = await post(buyer.a, `/v1/deals/${DEAL.id}/loan/accept`, { principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('LOAN_FUNDING_STARTED');
    expect(buyer.stepUps).toEqual([]);
    expect(buyer.loans.get('loan-1')!.status).toBe('OFFERED');
  });

  it('a decline needs a note', async () => {
    const op = app(OPERATOR);
    seed(op.loans, {});
    expect((await post(op.a, '/v1/admin/loans/loan-1/decline', { note: '  ' })).statusCode).toBe(400);
    const res = await post(op.a, '/v1/admin/loans/loan-1/decline', { note: 'Not this corridor yet.' });
    expect(res.json().status).toBe('DECLINED');
    expect(op.stepUps).toEqual([{ op: 'loan-decline', loanId: 'loan-1' }]);
  });
});

describe('withdrawing a loan', () => {
  it('the buyer withdraws an accepted loan before the funding', async () => {
    const b = app(BUYER);
    seed(b.loans, { status: 'ACCEPTED', principal: 400_000_000n, aprBps: 1200 });
    const res = await post(b.a, `/v1/deals/${DEAL.id}/loan/cancel`);
    expect(res.json().status).toBe('CANCELLED');
    expect(b.audits).toEqual(['LOAN_CANCELLED']);
  });
  it('an accepted loan stays while the deal\'s funding has begun: the funding counts on it', async () => {
    const b = app(BUYER, {}, { fundingStarted: async () => true });
    seed(b.loans, { status: 'ACCEPTED', principal: 400_000_000n, aprBps: 1200 });
    const res = await post(b.a, `/v1/deals/${DEAL.id}/loan/cancel`);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('LOAN_FUNDING_STARTED');
    expect(b.loans.get('loan-1')!.status).toBe('ACCEPTED');
  });
  it('an offer not taken can still be withdrawn then', async () => {
    const b = app(BUYER, {}, { fundingStarted: async () => true });
    seed(b.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200 });
    expect((await post(b.a, `/v1/deals/${DEAL.id}/loan/cancel`)).json().status).toBe('CANCELLED');
  });
});

describe('repaying by hand', () => {
  async function outstanding(repay: LoanRouteDeps['repayFromAccount'], over: Partial<DealLoan> = {}) {
    const b = app(BUYER, { repayFromAccount: repay });
    const loan = seed(b.loans, {
      status: 'DISBURSED', principal: 500_000_000n, aprBps: 1200, disbursedAt: new Date(), deliveredAt: new Date(), ...over,
    });
    return { b, loan };
  }
  it('refuses more than is owed', async () => {
    const { b, loan } = await outstanding(async () => { throw new LoanRefused(409, { error: 'too much', code: 'LOAN_OVERPAY' }); });
    const res = await post(b.a, `/v1/loans/${loan.id}/repay`, { amount: '600' });
    expect(res.json().code).toBe('LOAN_OVERPAY');
    expect(b.stepUps).toEqual([{ op: 'loan-repay', loanId: loan.id, amount: '600.0' }]);
  });
  it('says when the account is short', async () => {
    const { b, loan } = await outstanding(async () => { throw new AccountShortError('1', '600'); });
    expect((await post(b.a, `/v1/loans/${loan.id}/repay`, { amount: '600' })).json().code).toBe('ACCOUNT_SHORT');
  });
  it('waits until the loan is seen reaching the deal address, from the account or by deposit', async () => {
    let repaid = 0;
    const { b, loan } = await outstanding(async () => { repaid++; throw new Error('never called'); }, { deliveredAt: null });
    const byHand = await post(b.a, `/v1/loans/${loan.id}/repay`, { amount: '10' });
    expect(byHand.statusCode).toBe(409);
    expect(byHand.json().code).toBe('LOAN_NOT_DELIVERED');
    const byDeposit = await post(b.a, `/v1/loans/${loan.id}/repay/deposit`, { network: 'ethereum-sepolia' });
    expect(byDeposit.statusCode).toBe(409);
    expect(byDeposit.json().code).toBe('LOAN_NOT_DELIVERED');
    expect(repaid).toBe(0);
    expect(b.stepUps).toEqual([]);
    expect(b.opened).toEqual([]);
  });
});

describe('repaying by deposit', () => {
  it('opens one for what is owed by tomorrow, and refuses more', async () => {
    const b = app(BUYER);
    const loan = seed(b.loans, {
      status: 'DISBURSED', principal: 500_000_000n, aprBps: 0, disbursedAt: new Date(), deliveredAt: new Date(),
    });
    const over = await post(b.a, `/v1/loans/${loan.id}/repay/deposit`, { network: 'ethereum-sepolia', amount: '500.000001' });
    expect(over.json().code).toBe('LOAN_OVERPAY');
    const ok = await post(b.a, `/v1/loans/${loan.id}/repay/deposit`, { network: 'ethereum-sepolia' });
    expect(ok.statusCode).toBe(201);
    // The deposit's audit is the session's: the caller goes with it.
    expect(b.opened).toEqual([{ caller: { userId: 'buyer-1', sub: 'c-1' }, network: 'ethereum-sepolia', amount: 500_000_000n }]);
  });
  it('refuses an amount that is given and is not one, rather than opening one for the whole loan', async () => {
    const b = app(BUYER);
    const loan = seed(b.loans, { status: 'DISBURSED', principal: 500_000_000n, aprBps: 0, disbursedAt: new Date(), deliveredAt: new Date() });
    for (const amount of ['abc', '-5', '1e3', '0']) {
      const res = await post(b.a, `/v1/loans/${loan.id}/repay/deposit`, { network: 'ethereum-sepolia', amount });
      expect(res.statusCode).toBe(400);
      expect(res.json().code).toBe('LOAN_AMOUNT_INVALID');
    }
    expect(b.opened).toEqual([]);
  });
  it('screens the buyer against the sanctions lists before a deposit is opened, as an account deposit is', async () => {
    const screened: string[] = [];
    const b = app(BUYER, {
      screenBeforeMoney: async (reply: any, userId: string) => {
        screened.push(userId);
        reply.code(409).send({ error: 'under review', code: 'SCREENING_REVIEW' });
        return false;
      },
    });
    const loan = seed(b.loans, { status: 'DISBURSED', principal: 500_000_000n, aprBps: 0, disbursedAt: new Date(), deliveredAt: new Date() });
    const res = await post(b.a, `/v1/loans/${loan.id}/repay/deposit`, { network: 'ethereum-sepolia' });
    expect(res.json().code).toBe('SCREENING_REVIEW');
    expect(screened).toEqual(['buyer-1']);
    expect(b.opened).toEqual([]);
  });
});

describe('a funding claimed while the buyer acts on their loan', () => {
  it('an acceptance whose passkey ceremony a funding claim overtook is refused, and the offer stays', async () => {
    const buyer = app(BUYER, {}, { fundingStarted: inTurn(false, true) });
    seed(buyer.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200 });
    const res = await post(buyer.a, `/v1/deals/${DEAL.id}/loan/accept`, { principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('LOAN_FUNDING_STARTED');
    expect(buyer.stepUps).toHaveLength(1);
    expect(buyer.loans.get('loan-1')!.status).toBe('OFFERED');
    expect(buyer.audits).toEqual([]);
  });
  it('a withdrawal a funding claim overtook between its read and its write is refused, and the loan stays accepted', async () => {
    const b = app(BUYER, {}, { fundingStarted: inTurn(false, true) });
    seed(b.loans, { status: 'ACCEPTED', principal: 400_000_000n, aprBps: 1200 });
    const res = await post(b.a, `/v1/deals/${DEAL.id}/loan/cancel`);
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('LOAN_FUNDING_STARTED');
    expect(b.loans.get('loan-1')!.status).toBe('ACCEPTED');
    expect(b.audits).toEqual([]);
  });
});

describe("SettlX's side", () => {
  it('a write-off needs a note and a loan with money out, and is bound to the loan', async () => {
    const op = app(OPERATOR);
    seed(op.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200 });
    expect((await post(op.a, '/v1/admin/loans/loan-1/write-off', { note: 'Gone.' })).statusCode).toBe(409);
    op.loans.set('loan-1', { ...op.loans.get('loan-1')!, status: 'OVERDUE', disbursedAt: new Date(Date.now() - 86_400_000) });
    expect((await post(op.a, '/v1/admin/loans/loan-1/write-off', { note: ' ' })).statusCode).toBe(400);
    expect(op.stepUps).toEqual([]);
    const res = await post(op.a, '/v1/admin/loans/loan-1/write-off', { note: 'The buyer is insolvent.' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'WRITTEN_OFF', note: 'The buyer is insolvent.' });
    expect(op.stepUps).toEqual([{ op: 'loan-write-off', loanId: 'loan-1' }]);
    expect(op.audits).toEqual(['LOAN_WRITTEN_OFF']);
  });
  // The final review's M9: a loan claimed by a funding still under way (its deal not funded, its transfer not seen
  // delivered) has no money out to write off yet.
  it('refuses a write-off while the loan\'s disbursement is in flight, before any passkey', async () => {
    const op = app(OPERATOR, {}, { dealState: async () => 'ACCEPTED' });
    seed(op.loans, { status: 'DISBURSED', principal: 400_000_000n, aprBps: 1200, disbursedAt: new Date(), disburseTx: '0xdis', disburseNonce: 7 });
    const res = await post(op.a, '/v1/admin/loans/loan-1/write-off', { note: 'Gone.' });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatch(/being paid in/);
    expect(op.stepUps).toEqual([]);
    expect(op.loans.get('loan-1')?.status).toBe('DISBURSED');
  });

  it('writes off a delivered loan, or one on a funded deal whose delivery was not written down', async () => {
    const delivered = app(OPERATOR, {}, { dealState: async () => 'ACCEPTED' });
    seed(delivered.loans, { status: 'OVERDUE', principal: 400_000_000n, aprBps: 1200, disbursedAt: new Date(), deliveredAt: new Date() });
    expect((await post(delivered.a, '/v1/admin/loans/loan-1/write-off', { note: 'Gone.' })).statusCode).toBe(200);
    const funded = app(OPERATOR, {}, { dealState: async () => 'ACTIVE' });
    seed(funded.loans, { status: 'OVERDUE', principal: 400_000_000n, aprBps: 1200, disbursedAt: new Date() });
    expect((await post(funded.a, '/v1/admin/loans/loan-1/write-off', { note: 'Gone.' })).statusCode).toBe(200);
  });

  it('the queue marks overdue loans first, and shows the operator the note the buyer does not read', async () => {
    const op = app(OPERATOR);
    seed(op.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200, note: 'Rate reflects the corridor.' });
    const res = await op.a.inject({ method: 'GET', url: '/v1/admin/loans?status=OFFERED,BOGUS' });
    expect(op.overdueRuns).toHaveLength(1);
    expect(res.json().loans).toEqual([expect.objectContaining({ id: 'loan-1', note: 'Rate reflects the corridor.', dealReference: null, borrowerName: null })]);
    const buyer = app(BUYER);
    seed(buyer.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200, note: 'Rate reflects the corridor.' });
    expect((await buyer.a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).json().loan.note).toBeNull();
  });
  it('a bank operator reads no loan, not even on a deal it can open', async () => {
    const { a } = app(DELUBAC);
    expect((await a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).statusCode).toBe(403);
  });
});

describe("the deal page's loan fields", () => {
  it("are seen by the deal's buyer and SettlX only", () => {
    expect(seesLoan(BUYER, DEAL)).toBe(true);
    expect(seesLoan(OPERATOR, DEAL)).toBe(true);
    expect(seesLoan(SELLER, DEAL)).toBe(false);
    expect(seesLoan(DELUBAC, DEAL)).toBe(false);
    // A session with no user id never matches a deal with no buyer.
    expect(seesLoan({ role: 'OPERATOR' }, { buyerId: undefined })).toBe(false);
    expect(seesLoan({ role: 'CUSTOMER' }, { buyerId: undefined })).toBe(false);
  });
  it('tell the deal total, what SettlX finances, and what the buyer brings; nothing without a loan', () => {
    expect(loanDueFields('1120.0000000', 400_000_000n, 6)).toEqual({ dealTotalDue: '1120.0', loanFinanced: '400.0', buyerTotalDue: '720.0' });
    expect(loanDueFields('100.0000000', 400_000_000n, 6)).toMatchObject({ buyerTotalDue: '0.0' });
    expect(loanDueFields('1120.0000000', 0n, 6)).toEqual({});
  });
});

describe('lending settings', () => {
  it('are bounded', async () => {
    const op = app(OPERATOR);
    expect((await op.a.inject({ method: 'PUT', url: '/v1/admin/lending/settings', payload: { key: 'loanMaxPct', value: 10_001 } })).statusCode).toBe(400);
    const ok = await op.a.inject({ method: 'PUT', url: '/v1/admin/lending/settings', payload: { key: 'loanMaxPct', value: 5000 } });
    expect(ok.statusCode).toBe(200);
    expect(op.audits).toEqual(['LENDING_SETTING_CHANGED']);
  });
});
