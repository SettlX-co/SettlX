import { LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError, LoanNotCoveredError, type DisburseDeps } from './disburse';
import { ethers } from 'ethers';
import {
  depositsFigures, fundingErrorReply, fundingPositionOf, loanFundingRefusal, loanFundingReply, logRiderFailure, riderBeforeActivation,
} from './funding-gate';
import type { DealLoan } from './types';
import { DealFundMismatchError, DealFundUnconfirmedError } from '../accounts/deal-fund';
import {
  FundingPermitStaleError, PqBindingError, RiderMismatchError, RiderUnavailableError, SecurexSettlement, type SettlementDeal,
} from '../securex/settlement';
import { RiderPlanError } from '../b2b/rider';

describe('an error out of the funding at finalise/cosign', () => {
  it('asks the buyer to approve again for a stale funding permit (SIGNATURE_INVALID, which the app re-signs on)', () => {
    const e = new FundingPermitStaleError('the buyer\'s funding permit has expired: the buyer approves the funding again');
    expect(fundingErrorReply(e)).toEqual({ status: 409, body: { error: e.message, code: 'SIGNATURE_INVALID' } });
  });

  it('refuses a hybrid escrow whose post-quantum binding is not SettlX\'s with PQ_BINDING_MISMATCH', () => {
    const e = new PqBindingError('not funded');
    expect(fundingErrorReply(e)).toEqual({ status: 409, body: { error: 'not funded', code: 'PQ_BINDING_MISMATCH' } });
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
    const plan = new RiderPlanError('the trader signs the carve-out again');
    expect(fundingErrorReply(plan)).toEqual({ status: 409, body: { error: plan.message } });
    const other = new RiderMismatchError('the escrow holds another carve-out', 'TABLE');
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

// The relay route POST /v1/securex/deals/:dealId/activate (spec 2026-11-26 D1): a linked sale's escrow funded outside
// the engine (DealEscrow.fund is open to anyone) is given its rider before it is activated, or not activated at all.
// Activating it without one would leave every release paying the trader the whole tranche.
describe("a back-to-back sale's rider, before the relay activates its escrow", () => {
  const plan = { payee: '0x' + 'ab'.repeat(20), nonces: [101n, 102n], amounts: [5n, 7n], signature: '0xsig' };
  const NONE = { payee: ethers.ZeroAddress, outstanding: 0n, nonces: [] as bigint[], amounts: [] as bigint[] };
  const sale: SettlementDeal = {
    id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', totalAmount: '1000.00', feeBps: 200, buyerId: 'b', sellerId: 's',
    escrowContractId: '0x' + '42'.repeat(32), b2bRole: 'SALE',
  };

  function relay(o: { plan?: () => Promise<any>; on?: any; riderOf?: () => Promise<any> } = {}) {
    const calls: string[] = [];
    const logged: Array<[string, unknown, string]> = [];
    let on = o.on ?? NONE;
    const sx = {
      riderOf: o.riderOf ?? (async () => on),
      setRider: async (_id: string, payee: string, nonces: bigint[], amounts: bigint[]) => {
        calls.push('setRider'); on = { payee, outstanding: 0n, nonces, amounts }; return { txHash: '0xs' };
      },
      activateDeal: async () => { calls.push('activateDeal'); return { txHash: '0xa' }; },
    };
    const s = new SecurexSettlement({
      sx: sx as any, riderPlan: o.plan ?? (async () => plan),
      env: async () => { throw new Error('unused'); }, dealKey: async () => null, signatures: async () => ({}),
      platform: () => { throw new Error('unused'); }, milestones: async () => [],
      dealPq: async () => null, partyKey: async () => null, platformSign: async () => { throw new Error('unused'); },
      platformPqPublicKey: () => new Uint8Array(1952), platformPqCommitments: () => [], pqVerifier: () => null, pqBindingMismatch: async () => undefined,
    });
    const log = {
      warn: (d: unknown, m: string) => { logged.push(['warn', d, m]); },
      error: (d: unknown, m: string) => { logged.push(['error', d, m]); },
    };
    // As the route runs: the rider first, the activation only when it answers nothing.
    const run = async () => {
      const r = await riderBeforeActivation(() => s.ensureRider(sale), log, sale.id);
      if (!r) await sx.activateDeal();
      return r;
    };
    return { run, calls, logged };
  }

  it('sets a missing rider, then the activation goes ahead', async () => {
    const t = relay();
    expect(await t.run()).toBeNull();
    expect(t.calls).toEqual(['setRider', 'activateDeal']);
  });

  it('leaves an unlinked deal untouched: no rider is asked for', async () => {
    const asked: string[] = [];
    const t = relay({ plan: async () => null, riderOf: async () => { asked.push('riderOf'); return NONE; } });
    expect(await t.run()).toBeNull();
    expect(t.calls).toEqual(['activateDeal']);
    expect(asked).toEqual([]);
  });

  it('refuses the activation 409 when the plan cannot be had, or the escrow holds another rider', async () => {
    const p = relay({ plan: async () => { throw new RiderPlanError('the trader has not approved the carve-out: the trader signs it again'); } });
    expect(await p.run()).toEqual({ status: 409, body: { error: 'the trader has not approved the carve-out: the trader signs it again' } });
    expect(p.calls).toEqual([]);
    const m = relay({ on: { ...plan, outstanding: 12n, amounts: [5n, 8n] } });
    const r = (await m.run())!;
    expect(r.status).toBe(409);
    expect(r.body.code).toBeUndefined();
    expect(m.calls).toEqual([]);
    expect(m.logged.map((l) => l[0])).toEqual(['error']);
  });

  it('answers 502 in general terms when the escrow cannot be read, and logs no message of the failure', async () => {
    const t = relay({ riderOf: async () => { throw new Error('connect ECONNREFUSED http://10.0.0.5:8545'); } });
    const r = (await t.run())!;
    expect(r.status).toBe(502);
    expect(JSON.stringify(r)).not.toContain('10.0.0.5');
    expect(t.calls).toEqual([]);
    expect(JSON.stringify(t.logged)).not.toContain('10.0.0.5');
  });

  it('answers an unexpected failure 502 too, never its message', async () => {
    const r = await riderBeforeActivation(async () => { throw new Error('secret detail'); }, { warn: () => {}, error: () => {} }, sale.id);
    expect(r!.status).toBe(502);
    expect(JSON.stringify(r)).not.toContain('secret detail');
  });
});

describe('what of a rider failure reaches the log', () => {
  it("logs a revert's code and short message, never its full message, which carries the setRider calldata", () => {
    // ethers v6: a CALL_EXCEPTION's message appends the transaction, whose data holds the rider's amounts.
    const calldata = '0x8c1a2b3c' + (5_000_000_000n).toString(16).padStart(64, '0');
    const revert = Object.assign(new Error(`execution reverted (unknown custom error) (action="estimateGas", data="0x", transaction={ "data": "${calldata}" }, code=CALL_EXCEPTION, version=6.13.4)`), {
      code: 'CALL_EXCEPTION', shortMessage: 'execution reverted (unknown custom error)',
    });
    const logged: unknown[] = [];
    logRiderFailure({ warn: (d) => { logged.push(d); }, error: (d) => { logged.push(d); } }, 'sale-1', new RiderUnavailableError(revert));
    expect(logged).toEqual([{ dealId: 'sale-1', code: 'CALL_EXCEPTION', shortMessage: 'execution reverted (unknown custom error)' }]);
    expect(JSON.stringify(logged)).not.toContain(calldata.slice(10));
  });

  it('logs nothing for an error that is not a rider failure', () => {
    const logged: unknown[] = [];
    logRiderFailure({ warn: (d) => { logged.push(d); }, error: (d) => { logged.push(d); } }, 'sale-1', new Error('else'));
    expect(logged).toEqual([]);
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
