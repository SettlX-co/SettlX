/**
 * loans/repay.ts against an in-memory loan, ledger and repayment table: the
 * database's transaction is the callback run once (a throw stands for its
 * rollback), so these check what each repayment computes, writes and refuses.
 */
import type { DealLoan, LoanRepayment } from './types';

const mockDb = {
  loan: null as DealLoan | null,
  /** What loanStore.ofDeal answers outside the transaction, when it differs from the row the transaction locks. */
  seen: undefined as DealLoan | null | undefined,
  repayments: [] as LoanRepayment[],
  entries: [] as Array<{ sign: '+' | '-'; userId: string; kind: string; amount: string; ref: string; dealId?: string | null; tx?: string | null }>,
  closed: [] as Array<{ id: string; at: Date }>,
  lender: null as null | { address: string },
  paid: new Map<string, bigint>(),
  reads: [] as string[],
  /** The deal each recorded repayment's loan finances (default the test loan's, d1). */
  repaymentDeal: new Map<string, string>(),
  /** Loans persisted as delivered: [loan id, the transfer read]. */
  marked: [] as Array<[string, string]>,
  /** LOAN_REPAID audits written, with the transaction each was written in. */
  audits: [] as Array<[unknown, Record<string, unknown>]>,
};

jest.mock('../db/client', () => ({ db: { transaction: async (fn: (tx: unknown) => unknown) => fn('TX') } }));
jest.mock('../accounts/ledger', () => ({
  creditWithin: async (_tx: unknown, e: any) => {
    if (mockDb.entries.some((x) => x.kind === e.kind && x.ref === e.ref)) return false;
    mockDb.entries.push({ sign: '+', ...e });
    return true;
  },
  debitWithin: async (_tx: unknown, e: any) => {
    if (mockDb.entries.some((x) => x.kind === e.kind && x.ref === e.ref)) return false;
    mockDb.entries.push({ sign: '-', ...e });
    return true;
  },
  hasEntry: async (kind: string, ref: string) => (mockDb.entries.some((x) => x.kind === kind && x.ref === ref) ? { at: new Date() } : null),
}));
jest.mock('./store', () => ({
  loanStore: {
    ofDeal: async () => { mockDb.reads.push('loan'); return mockDb.seen === undefined ? mockDb.loan : mockDb.seen; },
  },
  loanForUpdate: async (_tx: unknown, by: { id?: string; dealId?: string }, statuses: readonly string[]) => {
    const l = mockDb.loan;
    if (!l || !statuses.includes(l.status)) return null;
    return (by.id ? by.id === l.id : by.dealId === l.dealId) ? l : null;
  },
  repaymentsIn: async () => [...mockDb.repayments],
  repaymentByRef: async (_q: unknown, ref: string) => mockDb.repayments.find((r) => r.ref === ref) ?? null,
  repaymentWithDealByRef: async (_q: unknown, ref: string) => {
    const repayment = mockDb.repayments.find((r) => r.ref === ref);
    return repayment ? { repayment, dealId: mockDb.repaymentDeal.get(ref) ?? 'd1' } : null;
  },
  markLoanDelivered: async (id: string, tx: string) => { mockDb.marked.push([id, tx]); },
  insertRepayment: async (_tx: unknown, r: any) => {
    const row: LoanRepayment = {
      id: r.id ?? `r${mockDb.repayments.length + 1}`, loanId: r.loanId, amount: r.amount, interestPart: r.interestPart,
      principalPart: r.principalPart, excess: r.excess, source: r.source, ref: r.ref, transfer: r.transfer, tx: r.tx,
      txNonce: null, claim: null, claimedAt: null, createdAt: r.at,
    };
    mockDb.repayments.push(row);
    return row;
  },
  closeLoanIn: async (_tx: unknown, id: string, at: Date) => {
    mockDb.closed.push({ id, at });
    if (mockDb.loan?.id === id) mockDb.loan = { ...mockDb.loan, status: 'REPAID', closedAt: at };
  },
}));
jest.mock('./lender-wallet', () => ({
  lenderWallet: () => mockDb.lender,
  lenderPaidIn: async (_lw: unknown, tx: string, to: string) => { mockDb.reads.push(`paid ${tx} ${to}`); return mockDb.paid.get(`${tx}>${to}`) ?? 0n; },
}));

import { loanPosition } from './interest';
import {
  creditReturnRepayingLoan, loanDeliveredTo, LoanReturnConflictError, LoanReturnWaitingError, recordDepositRepayment, repayFromAccount, repayFromPublicReturn,
  repaymentMoment,
} from './repay';

const DAY = 86_400_000;
const T0 = new Date('2027-01-01T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
/** 1,000 tokens (6 decimals) at 12% a year, paid in at T0. */
function loan(over: Partial<DealLoan> = {}): DealLoan {
  return {
    id: 'l1', dealId: 'd1', borrowerId: 'u-buyer', requestedAmount: 1_000_000_000n, principal: 1_000_000_000n, aprBps: 1200, termDays: 90,
    status: 'DISBURSED', requestedAt: T0, offeredAt: T0, offeredBy: 'op', acceptedAt: T0, disbursedAt: T0, dueAt: at(90),
    closedAt: null, disburseTx: '0xloan', disburseNonce: 1, deliveredAt: null, note: null, ...over,
  };
}
/** 30 days of 12% on 1,000: 9.863013 tokens. */
const INTEREST_30 = 9_863_013n;
const OWED_30 = 1_000_000_000n + INTEREST_30;
const audit = async (tx: unknown, payload: Record<string, unknown>) => { mockDb.audits.push([tx, payload]); };
const delivered = { delivered: async () => true, audit };
const undelivered = { delivered: async () => false, audit };

beforeEach(() => {
  mockDb.loan = loan();
  mockDb.seen = undefined;
  mockDb.repayments = [];
  mockDb.entries = [];
  mockDb.closed = [];
  mockDb.lender = null;
  mockDb.paid.clear();
  mockDb.reads = [];
  mockDb.repaymentDeal.clear();
  mockDb.marked = [];
  mockDb.audits = [];
});

const owedAt = (when: Date) => loanPosition(mockDb.loan!, mockDb.repayments, when).owed;

describe('repaymentMoment', () => {
  it('is now, or the latest repayment when the clock reads earlier', () => {
    expect(repaymentMoment(at(5), [])).toEqual(at(5));
    expect(repaymentMoment(at(5), [{ createdAt: at(3) }])).toEqual(at(5));
    expect(repaymentMoment(at(5), [{ createdAt: at(3) }, { createdAt: at(7) }])).toEqual(at(7));
  });
});

describe('repayFromAccount', () => {
  it('debits LOAN_REPAY under the repayment, interest first, and queues its transfer to the lender', async () => {
    const r = await repayFromAccount({ loanId: 'l1', userId: 'u-buyer', amount: 100_000_000n, decimals: 6, now: at(30) });
    expect(r).toMatchObject({ amount: 100_000_000n, interestPart: INTEREST_30, principalPart: 100_000_000n - INTEREST_30, excess: 0n,
      source: 'ACCOUNT', ref: `account:${r.id}`, transfer: 'QUEUED', createdAt: at(30) });
    expect(mockDb.entries).toEqual([{ sign: '-', userId: 'u-buyer', kind: 'LOAN_REPAY', amount: '100.0', ref: r.id, dealId: 'd1' }]);
    expect(mockDb.closed).toEqual([]);
  });

  it('closes the loan when it pays what is owed, at the moment it was computed: nothing is left after REPAID', async () => {
    await repayFromAccount({ loanId: 'l1', userId: 'u-buyer', amount: OWED_30, decimals: 6, now: at(30) });
    expect(mockDb.closed).toEqual([{ id: 'l1', at: at(30) }]);
    expect(mockDb.repayments[0].createdAt).toEqual(at(30));
    expect(owedAt(at(30))).toBe(0n);
  });

  it('refuses more than is owed (LOAN_OVERPAY) and writes nothing', async () => {
    await expect(repayFromAccount({ loanId: 'l1', userId: 'u-buyer', amount: OWED_30 + 1n, decimals: 6, now: at(30) }))
      .rejects.toMatchObject({ status: 409, body: { code: 'LOAN_OVERPAY' } });
    expect(mockDb.entries).toEqual([]);
    expect(mockDb.repayments).toEqual([]);
  });

  it("refuses someone else's loan, and a loan with nothing owed", async () => {
    await expect(repayFromAccount({ loanId: 'l1', userId: 'u-other', amount: 1n, decimals: 6, now: at(30) })).rejects.toMatchObject({ status: 409 });
    mockDb.loan = loan({ status: 'REPAID' });
    await expect(repayFromAccount({ loanId: 'l1', userId: 'u-buyer', amount: 1n, decimals: 6, now: at(30) })).rejects.toMatchObject({ status: 409 });
    expect(mockDb.entries).toEqual([]);
  });

  it('never computes before the latest repayment: one stored later by another clock is counted, and stamped after it', async () => {
    await repayFromAccount({ loanId: 'l1', userId: 'u-buyer', amount: 500_000_000n, decimals: 6, now: at(30) });
    // A clock a day behind: still taken at day 30, so the first repayment is counted and the loan closes exactly.
    const rest = owedAt(at(30));
    await repayFromAccount({ loanId: 'l1', userId: 'u-buyer', amount: rest, decimals: 6, now: at(29) });
    expect(mockDb.repayments[1].createdAt).toEqual(at(30));
    expect(mockDb.closed).toEqual([{ id: 'l1', at: at(30) }]);
    expect(owedAt(at(30))).toBe(0n);
  });
});

describe('creditReturnRepayingLoan', () => {
  const ret = (amount: string, over: Record<string, unknown> = {}) =>
    ({ userId: 'u-buyer', kind: 'DEAL_RETURN' as const, amount, ref: '0xc:1', dealId: 'd1', tx: '0xc', ...over });

  it('repays the loan first, capped at what is owed, in the same transaction as the credit; the rest stays in the account', async () => {
    const r = await creditReturnRepayingLoan(ret('1500.0'), 6, delivered, at(30));
    expect(r).toEqual({ credited: true, repaid: { loanId: 'l1', amount: OWED_30, closes: true } });
    expect(mockDb.entries).toEqual([
      { sign: '+', userId: 'u-buyer', kind: 'DEAL_RETURN', amount: '1500.0', ref: '0xc:1', dealId: 'd1', tx: '0xc' },
      { sign: '-', userId: 'u-buyer', kind: 'LOAN_REPAY', amount: '1009.863013', ref: 'loan:0xc:1', dealId: 'd1', tx: '0xc' },
    ]);
    expect(mockDb.repayments).toEqual([expect.objectContaining({
      amount: OWED_30, interestPart: INTEREST_30, principalPart: 1_000_000_000n, excess: 1_500_000_000n - OWED_30,
      source: 'DEAL_RETURN', ref: 'loan:0xc:1', transfer: 'QUEUED', createdAt: at(30),
    })]);
    expect(mockDb.closed).toEqual([{ id: 'l1', at: at(30) }]);
    expect(owedAt(at(30))).toBe(0n);
    // LOAN_REPAID is written in the repayment's own transaction: committed with it, or not at all.
    expect(mockDb.audits).toEqual([['TX', { loanId: 'l1', dealId: 'd1', source: 'DEAL_RETURN', amount: OWED_30.toString(), ref: 'loan:0xc:1' }]]);
  });

  it('takes all of a return smaller than what is owed, and leaves the loan open', async () => {
    const r = await creditReturnRepayingLoan(ret('300.0'), 6, delivered, at(30));
    expect(r.repaid).toEqual({ loanId: 'l1', amount: 300_000_000n, closes: false });
    expect(mockDb.repayments[0]).toMatchObject({ amount: 300_000_000n, interestPart: INTEREST_30, excess: 0n });
    expect(mockDb.closed).toEqual([]);
  });

  it('does nothing more for a return credited before: no loan read, no chain read', async () => {
    await creditReturnRepayingLoan(ret('300.0'), 6, delivered, at(30));
    mockDb.reads = [];
    expect(await creditReturnRepayingLoan(ret('300.0'), 6, { delivered: async () => { throw new Error('no chain read'); }, audit }, at(31))).toEqual({ credited: false });
    expect(mockDb.reads).toEqual([]);
    expect(mockDb.repayments).toHaveLength(1);
  });

  it('credits in full when the deal has no loan owed, or the loan is not this party\'s', async () => {
    mockDb.loan = loan({ status: 'ACCEPTED', disbursedAt: null });
    expect(await creditReturnRepayingLoan(ret('300.0'), 6, undelivered, at(30))).toEqual({ credited: true });
    mockDb.loan = loan();
    expect(await creditReturnRepayingLoan(ret('7.0', { userId: 'u-seller', ref: '0xs:1' }), 6, undelivered, at(30))).toEqual({ credited: true });
    expect(mockDb.repayments).toEqual([]);
    expect(mockDb.entries.map((e) => e.kind)).toEqual(['DEAL_RETURN', 'DEAL_RETURN']);
    expect(mockDb.audits).toEqual([]);
  });

  it('waits, crediting nothing, while the loan is not seen on the deal address: the buyer never repays money they did not get', async () => {
    expect(await creditReturnRepayingLoan(ret('300.0'), 6, undelivered, at(30))).toEqual({ credited: false, waiting: true });
    expect(mockDb.entries).toEqual([]);
    expect(mockDb.repayments).toEqual([]);
  });

  it('stops, to be tried again, when the loan changed between the look and the transaction', async () => {
    mockDb.seen = loan({ status: 'ACCEPTED', disbursedAt: null, disburseTx: null });
    await expect(creditReturnRepayingLoan(ret('300.0'), 6, delivered, at(30))).rejects.toThrow(/loan changed/);
    mockDb.entries = [];
    mockDb.seen = loan({ disburseTx: '0xolder' });
    await expect(creditReturnRepayingLoan(ret('300.0'), 6, delivered, at(30))).rejects.toThrow(/loan changed/);
  });
});

describe('repayFromPublicReturn', () => {
  it("takes what is owed from a public buyer's collection, once, and answers the same when asked again", async () => {
    expect(await repayFromPublicReturn('d1', '0xp:0', 1_200_000_000n, delivered, at(30)))
      .toEqual({ amount: OWED_30, loanId: 'l1', fresh: true });
    expect(mockDb.repayments).toEqual([expect.objectContaining({
      source: 'PUBLIC_RETURN', ref: 'loan:0xp:0', excess: 1_200_000_000n - OWED_30, transfer: 'QUEUED', createdAt: at(30),
    })]);
    expect(mockDb.closed).toEqual([{ id: 'l1', at: at(30) }]);
    expect(mockDb.audits).toEqual([['TX', { loanId: 'l1', dealId: 'd1', source: 'PUBLIC_RETURN', amount: OWED_30.toString(), ref: 'loan:0xp:0' }]]);
    expect(await repayFromPublicReturn('d1', '0xp:0', 1_200_000_000n, delivered, at(31))).toEqual({ amount: OWED_30, loanId: 'l1', fresh: false });
    expect(mockDb.repayments).toHaveLength(1);
    expect(mockDb.audits).toHaveLength(1);
  });

  it("never reads another deal's repayment of the same collection as this deal's: a shared deal address is refused", async () => {
    await repayFromPublicReturn('d1', '0xp:0', 1_200_000_000n, delivered, at(30));
    mockDb.repaymentDeal.set('loan:0xp:0', 'd-other');
    await expect(repayFromPublicReturn('d1', '0xp:0', 1_200_000_000n, delivered, at(31))).rejects.toBeInstanceOf(LoanReturnConflictError);
    expect(mockDb.repayments).toHaveLength(1);
  });

  it('takes nothing without a loan owed', async () => {
    mockDb.loan = null;
    expect(await repayFromPublicReturn('d1', '0xp:0', 5n, undelivered, at(30))).toEqual({ amount: 0n, loanId: null, fresh: false });
  });

  it('refuses to decide while the loan is not seen on the deal address', async () => {
    await expect(repayFromPublicReturn('d1', '0xp:0', 5n, undelivered, at(30))).rejects.toBeInstanceOf(LoanReturnWaitingError);
    expect(mockDb.repayments).toEqual([]);
  });
});

describe('recordDepositRepayment', () => {
  /** The deposit's audits, each with its type and the transaction it was written in. */
  const typed: Array<[unknown, string, Record<string, unknown>]> = [];
  const depositAudit = async (tx: unknown, type: string, payload: Record<string, unknown>) => { typed.push([tx, type, payload]); };
  beforeEach(() => { typed.length = 0; });

  it('records a deposit to the lender wallet once, capped at what is owed; the rest is its excess; nothing to transfer', async () => {
    expect(await recordDepositRepayment({ loanId: 'l1', depositRef: 'dep1', net: OWED_30 + 5n, mintTx: '0xm' }, depositAudit, at(30)))
      .toEqual({ amount: OWED_30, excess: 5n });
    expect(mockDb.repayments).toEqual([expect.objectContaining({ source: 'DEPOSIT', ref: 'deposit:dep1', transfer: 'NONE', tx: '0xm', createdAt: at(30) })]);
    expect(mockDb.closed).toEqual([{ id: 'l1', at: at(30) }]);
    expect(await recordDepositRepayment({ loanId: 'l1', depositRef: 'dep1', net: OWED_30 + 5n, mintTx: '0xm' }, depositAudit, at(31)))
      .toEqual({ amount: OWED_30, excess: 5n });
    expect(mockDb.repayments).toHaveLength(1);
  });

  it('writes its LOAN_REPAID and LOAN_DEPOSIT_EXCESS in its own transaction, once', async () => {
    await recordDepositRepayment({ loanId: 'l1', depositRef: 'dep1', net: OWED_30 + 5n, mintTx: '0xm' }, depositAudit, at(30));
    await recordDepositRepayment({ loanId: 'l1', depositRef: 'dep1', net: OWED_30 + 5n, mintTx: '0xm' }, depositAudit, at(31));
    expect(typed).toEqual([
      ['TX', 'LOAN_REPAID', { loanId: 'l1', dealId: 'd1', source: 'DEPOSIT', amount: OWED_30.toString(), ref: 'deposit:dep1' }],
      ['TX', 'LOAN_DEPOSIT_EXCESS', { loanId: 'l1', dealId: 'd1', depositRef: 'dep1', excess: '5' }],
    ]);
  });

  it('keeps all of a deposit for a loan with nothing owed as its excess', async () => {
    mockDb.loan = loan({ status: 'REPAID' });
    expect(await recordDepositRepayment({ loanId: 'l1', depositRef: 'dep2', net: 9n, mintTx: null }, depositAudit, at(30))).toEqual({ amount: 0n, excess: 9n });
    expect(mockDb.repayments[0]).toMatchObject({ amount: 0n, interestPart: 0n, principalPart: 0n, excess: 9n });
    expect(typed.map((t) => t[1])).toEqual(['LOAN_DEPOSIT_EXCESS']);
  });

  it('records nothing when its audit cannot be written: the transaction rolls back and the deposit comes back next pass', async () => {
    const failing = async () => { throw new Error('db down'); };
    await expect(recordDepositRepayment({ loanId: 'l1', depositRef: 'dep1', net: OWED_30, mintTx: '0xm' }, failing, at(30)))
      .rejects.toThrow('db down');
  });
});

describe('loanDeliveredTo', () => {
  it("reads the loan's own transfer to that deal address, and is false when it cannot be read or was never written down", async () => {
    const seen = loanDeliveredTo('0xBuyerAddr');
    expect(await seen(loan())).toBe(false);
    mockDb.lender = { address: '0xLender' };
    expect(await seen(loan({ disburseTx: null }))).toBe(false);
    mockDb.paid.set('0xloan>0xBuyerAddr', 999_999_999n);
    expect(await seen(loan())).toBe(false);
    expect(mockDb.marked).toEqual([]);
    mockDb.paid.set('0xloan>0xBuyerAddr', 1_000_000_000n);
    expect(await seen(loan())).toBe(true);
    // Proven once, kept: written on the loan against that transfer.
    expect(mockDb.marked).toEqual([['l1', '0xloan']]);
  });

  it('answers a loan already seen delivered without the chain, even with no lender wallet left on this deployment', async () => {
    mockDb.lender = null;
    expect(await loanDeliveredTo('0xBuyerAddr')(loan({ deliveredAt: at(0) }))).toBe(true);
    expect(mockDb.reads).toEqual([]);
    expect(mockDb.marked).toEqual([]);
  });
});
