import { LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError, LoanNotCoveredError, type DisburseDeps } from './disburse';
import { depositsFigures, fundingErrorReply, fundingPositionOf, loanFundingRefusal, loanFundingReply } from './funding-gate';
import type { DealLoan } from './types';
import { DealFundMismatchError, DealFundUnconfirmedError } from '../accounts/deal-fund';
import { FundingPermitStaleError, RiderMismatchError, RiderUnavailableError } from '../securex/settlement';
import { RiderPlanError } from '../b2b/rider';

describe('an error out of the funding at finalise/cosign', () => {
  it('asks the buyer to approve again for a stale funding permit (SIGNATURE_INVALID, which the app re-signs on)', () => {
    const e = new FundingPermitStaleError('the buyer\'s funding permit has expired: the buyer approves the funding again');
    expect(fundingErrorReply(e)).toEqual({ status: 409, body: { error: e.message, code: 'SIGNATURE_INVALID' } });
  });

  it('answers 502 while the account\'s transfer to the deal address is not confirmed', () => {
    expect(fundingErrorReply(new DealFundUnconfirmedError('on its way'))).toEqual({ status: 502, body: { error: 'on its way' } });
  });

  it('tells a SettlX operator whose approval met the quorum that the buyer must approve the funding again', () => {
    const e = new FundingPermitStaleError('the buyer\'s funding permit has expired or is about to: the buyer approves the funding again');
    const r = fundingErrorReply(e, 'SETTLX')!;
    expect(r.status).toBe(409);
    expect(r.body.code).toBe('SIGNATURE_INVALID');
    expect(r.body.error).toMatch(/^the buyer must approve the funding again/);
    expect(r.body.error).toContain('SettlX\'s approval is kept');
    expect(fundingErrorReply(e, 'BUYER')).toEqual(fundingErrorReply(e));
  });

  it('refuses a deal the account was debited for at another amount with a code, not a 500', () => {
    const e = new DealFundMismatchError(10n, 20n);
    expect(fundingErrorReply(e)).toEqual({ status: 409, body: { error: e.message, code: 'DEAL_FUND_MISMATCH' } });
  });

  it("answers a back-to-back sale's rider refused 409 with its message, and one that could not be set 502 in general terms", () => {
    const plan = new RiderPlanError('the trader accepts the sale again');
    expect(fundingErrorReply(plan)).toEqual({ status: 409, body: { error: plan.message } });
    const other = new RiderMismatchError('the escrow holds another carve-out');
    expect(fundingErrorReply(other)).toEqual({ status: 409, body: { error: other.message } });
    const down = new RiderUnavailableError(new Error('connect ECONNREFUSED http://10.0.0.5:8545'));
    const r = fundingErrorReply(down)!;
    expect(r.status).toBe(502);
    expect(r.body.error).not.toContain('10.0.0.5');
    expect(r.body.code).toBeUndefined();
  });

  it('answers the loan errors as loanFundingReply does, and leaves any other error alone', () => {
    expect(fundingErrorReply(new LoanLenderShortError(1n, 2n))).toEqual(loanFundingReply(new LoanLenderShortError(1n, 2n)));
    expect(fundingErrorReply(new Error('else'))).toBeNull();
  });

  it('answers 409, nothing lent, when the deal address held less than the buyer\'s part', () => {
    const e = new LoanNotCoveredError(600n, 500n);
    expect(fundingErrorReply(e)).toEqual({ status: 409, body: { error: e.message } });
    expect(e.message).toMatch(/nothing was lent/);
  });
});

// The final review's I2: the deposits route (GET /v1/deals/:id/securex/deposits) is read by every party. Only a viewer
// who sees the loan (its buyer, SettlX) gets the figures with an accepted loan's principal counted as coming.
describe('what the deposits view shows', () => {
  const financed = { toFund: 110_000n, balance: 0n, undisbursed: 40_000n, onItsWay: 10_000n };

  it('the seller, and anyone who does not see the loan, the figures as if there were none', () => {
    const plain = depositsFigures({ ...financed, undisbursed: 0n }, true);
    expect(depositsFigures(financed, false)).toEqual(plain);
    expect(plain).toEqual({ needed: 110_000n, balance: 0n, shortfall: 110_000n, missing: 100_000n });
  });

  it('the borrower and SettlX what the buyer still brings, the principal counted as coming', () => {
    expect(depositsFigures(financed, true)).toEqual({ needed: 110_000n, balance: 0n, shortfall: 70_000n, missing: 60_000n });
  });

  it('never a field that names the loan', () => {
    expect(Object.keys(depositsFigures(financed, true)).sort()).toEqual(['balance', 'missing', 'needed', 'shortfall']);
  });
});

const NOW = new Date('2026-12-01T00:00:00Z');
const loan = (over: Partial<DealLoan> = {}): DealLoan => ({
  id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: 500n, principal: 500n, aprBps: 1200, termDays: 30, status: 'ACCEPTED',
  requestedAt: NOW, offeredAt: NOW, offeredBy: 'op', acceptedAt: NOW, disbursedAt: null, dueAt: null, closedAt: null,
  disburseTx: null, disburseNonce: null, deliveredAt: null, note: null, ...over,
});

function gate(l: DealLoan | null, balance: bigint | null) {
  const told = { audits: [] as Array<[string, Record<string, unknown>]>, warnings: [] as string[] };
  const d: Pick<DisburseDeps, 'loan' | 'lender' | 'audit'> = {
    loan: async () => l,
    lender: balance === null ? null : {
      balance: async () => balance,
      delivered: async () => 0n, standing: async () => 'PENDING', held: async () => true, pendingNonce: async () => 0,
      send: async () => { throw new Error('the gate never sends'); },
    },
    audit: async (type, payload) => { told.audits.push([type, payload]); },
  };
  return { d, told, warn: (_o: object, msg: string) => { told.warnings.push(msg); } };
}

describe('the buyer approving finalisation of a financed deal', () => {
  it('passes when the lender holds the principal, or there is no accepted loan', async () => {
    const enough = gate(loan(), 500n);
    expect(await loanFundingRefusal(enough.d, 'd1', enough.warn)).toBeNull();
    expect(await loanFundingRefusal(gate(null, 0n).d, 'd1', () => undefined)).toBeNull();
    expect(await loanFundingRefusal(gate(loan({ status: 'OFFERED' }), 0n).d, 'd1', () => undefined)).toBeNull();
    expect(enough.told.audits).toEqual([]);
  });

  it('is refused LOAN_LENDER_SHORT when the lender is short: audited with the figures, and logged', async () => {
    const g = gate(loan(), 100n);
    const e = await loanFundingRefusal(g.d, 'd1', g.warn);
    expect(e).toBeInstanceOf(LoanLenderShortError);
    expect(g.told.audits).toEqual([['LOAN_LENDER_SHORT', { loanId: 'l1', dealId: 'd1', needed: '500', balance: '100' }]]);
    expect(g.told.warnings).toHaveLength(1);
    expect(loanFundingReply(e)).toEqual({ status: 409, body: { error: e!.message, code: 'LOAN_LENDER_SHORT' } });
  });

  it('is refused LENDING_DISABLED on a deployment with no lender wallet', async () => {
    const g = gate(loan(), null);
    const e = await loanFundingRefusal(g.d, 'd1', g.warn);
    expect(e).toBeInstanceOf(LendingDisabledError);
    expect(loanFundingReply(e)).toEqual({ status: 503, body: { error: e!.message, code: 'LENDING_DISABLED' } });
  });
});

describe('a loan error out of the funding (finalise/cosign)', () => {
  it('answers 409, 503 and 502, and leaves any other error alone', () => {
    expect(loanFundingReply(new LoanLenderShortError(1n, 2n))?.status).toBe(409);
    expect(loanFundingReply(new LendingDisabledError())?.body.code).toBe('LENDING_DISABLED');
    const unconfirmed = loanFundingReply(new LoanDisburseUnconfirmedError('the loan is on its way'));
    expect(unconfirmed).toEqual({ status: 502, body: { error: 'the loan is on its way' } });
    expect(loanFundingReply(new Error('anything else'))).toBeNull();
  });
});

describe('what the buyer still brings to fund the deal', () => {
  it('is the funding less what the deal address holds and the accepted principal still to come', () => {
    expect(fundingPositionOf(1100n, 0n, 500n)).toEqual({ undisbursed: 500n, shortfall: 600n });
    expect(fundingPositionOf(1100n, 600n, 500n)).toEqual({ undisbursed: 500n, shortfall: 0n });
  });

  it('does not count the principal twice once it is on the deal address', () => {
    // Paid in: the store no longer counts it as undisbursed, and the balance holds it.
    expect(fundingPositionOf(1100n, 500n, 0n)).toEqual({ undisbursed: 0n, shortfall: 600n });
  });

  it('is never below zero', () => {
    expect(fundingPositionOf(1100n, 2000n, 500n).shortfall).toBe(0n);
  });
});
