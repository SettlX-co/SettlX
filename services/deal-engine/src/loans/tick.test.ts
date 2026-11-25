import { closeFailedDisbursements, loansTick, markOverdueLoans, OVERDUE_EVERY_MS, type LoansTickDeps } from './tick';
import { DISBURSE_RECHECK_MS } from './disburse';
import type { DealLoan } from './types';

const NOW = new Date('2026-12-31T00:00:00Z');
const l = (id: string, over: Partial<DealLoan> = {}) => ({ id, dealId: `d-${id}`, dueAt: new Date('2026-12-30T00:00:00Z'), ...over }) as DealLoan;

function world(over: Partial<LoansTickDeps> = {}) {
  const audits: Array<[string, Record<string, unknown>]> = [];
  const logs: Array<[string, unknown]> = [];
  let overdueRuns = 0;
  const d: LoansTickDeps = {
    markOverdue: async () => { overdueRuns++; return [l('a')]; },
    cancelStale: async () => [],
    undelivered: async () => [],
    standing: null,
    markIfDelivered: async () => false,
    repaid: async () => ({ count: 0, amount: 0n }),
    audited: async () => false,
    closeUndelivered: async () => null,
    pause: async () => {},
    unrecordedDeposits: async () => [],
    recordDeposit: async () => ({ amount: 0n, excess: 0n }),
    transfers: null,
    audit: async (type, payload) => { audits.push([type, payload]); },
    now: () => NOW,
    log: (m, x) => { logs.push([m, x]); },
    ...over,
  };
  return { d, audits, logs, runs: () => overdueRuns };
}

describe('the loans pass', () => {
  it('marks loans past their due date overdue, at most once an hour, and audits each', async () => {
    const w = world();
    const clock = { last: 0 };
    await loansTick(w.d, clock);
    await loansTick(w.d, clock);
    expect(w.runs()).toBe(1);
    expect(w.audits).toEqual([['LOAN_OVERDUE', { loanId: 'a', dealId: 'd-a', dueAt: '2026-12-30T00:00:00.000Z' }]]);
    clock.last = NOW.getTime() - OVERDUE_EVERY_MS;
    await loansTick(w.d, clock);
    expect(w.runs()).toBe(2);
  });

  it('the operator queue can run the overdue mark at once', async () => {
    const w = world();
    expect(await markOverdueLoans(w.d)).toBe(1);
  });

  it('audits loans their deal left behind', async () => {
    const w = world({ markOverdue: async () => [], cancelStale: async () => [l('c')] });
    await loansTick(w.d, { last: 0 });
    expect(w.audits.map((a) => a[0])).toEqual(['LOAN_CANCELLED']);
  });

  it('records a deposit made to the lender: its LOAN_REPAID and excess are written in its own transaction, not here', async () => {
    const asked: unknown[] = [];
    const w = world({
      markOverdue: async () => [],
      unrecordedDeposits: async () => [{ loanId: 'l1', depositRef: 'dep1', net: 1_000n, mintTx: '0xm' }],
      recordDeposit: async (c, now) => { asked.push([c, now]); return { amount: 990n, excess: 10n }; },
    });
    const r = await loansTick(w.d, { last: 0 });
    expect(r.deposits).toBe(1);
    expect(asked).toEqual([[{ loanId: 'l1', depositRef: 'dep1', net: 1_000n, mintTx: '0xm' }, NOW]]);
    // loans/repay.test.ts recordDepositRepayment: both audits in the repayment's transaction.
    expect(w.audits).toEqual([]);
  });

  it('a deposit that cannot be recorded is logged and does not stop the others, nor the transfers to the lender', async () => {
    const w = world({
      markOverdue: async () => [],
      unrecordedDeposits: async () => [
        { loanId: 'gone', depositRef: 'dep0', net: 5n, mintTx: null },
        { loanId: 'l1', depositRef: 'dep1', net: 990n, mintTx: '0xm' },
      ],
      recordDeposit: async (c) => { if (c.loanId === 'gone') throw new Error('no such loan'); return { amount: 990n, excess: 0n }; },
    });
    const r = await loansTick(w.d, { last: 0 });
    expect(r.deposits).toBe(1);
    expect(w.logs.map((x) => x[0])).toContain('loans pass: a deposit to the lender could not be recorded');
  });

  it('an audit that cannot be written is logged and stops nothing else of the pass', async () => {
    const recorded: string[] = [];
    const w = world({
      cancelStale: async () => [l('c')],
      unrecordedDeposits: async () => [{ loanId: 'l1', depositRef: 'dep1', net: 1n, mintTx: null }],
      recordDeposit: async (c) => { recorded.push(c.depositRef); return { amount: 1n, excess: 0n }; },
      audit: async () => { throw new Error('db down'); },
    });
    const r = await loansTick(w.d, { last: 0 });
    expect(r).toMatchObject({ overdue: 1, cancelled: 1, deposits: 1 });
    expect(recorded).toEqual(['dep1']);
    expect(w.logs.filter((x) => x[0] === 'loans pass: an audit could not be written').map((x) => (x[1] as any).type))
      .toEqual(['LOAN_OVERDUE', 'LOAN_CANCELLED']);
  });
});

describe('a loan paid out whose transfer never landed', () => {
  const sent = (over: Partial<DealLoan> = {}) =>
    l('x', { status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7, deliveredAt: null, ...over });

  function failing(loan: DealLoan, dealState: string | null, standings: Array<'MINED' | 'PENDING' | 'FAILED'> = ['FAILED', 'FAILED']) {
    const asked: string[] = [];
    const closed: Array<[string, string | null, string, Record<string, unknown>]> = [];
    const pauses: number[] = [];
    const w = world({
      markOverdue: async () => [],
      undelivered: async () => [{ loan, dealState }],
      standing: async (s) => { asked.push(`${s.tx}@${s.nonce}`); return standings.length > 1 ? standings.shift()! : standings[0]; },
      closeUndelivered: async (id, tx, note, _now, audit) => { closed.push([id, tx, note, audit]); return { ...loan, status: 'CANCELLED' }; },
      pause: async (ms) => { pauses.push(ms); },
    });
    const told = new Map<string, string>();
    const resolve = () => closeFailedDisbursements(w.d, told);
    return { ...w, asked, closed, pauses, resolve };
  }
  const said = (w: { logs: Array<[string, unknown]> }) => w.logs.map((x) => x[0]);

  it('on a cancelled deal: read FAILED, and again after a pause, it is cancelled, its audit written with the cancel', async () => {
    const w = failing(sent(), 'CANCELLED');
    const r = await loansTick(w.d, { last: NOW.getTime() });
    expect(r.failedClosed).toBe(1);
    expect(w.asked).toEqual(['0xdis@7', '0xdis@7']);
    expect(w.pauses).toEqual([DISBURSE_RECHECK_MS]);
    expect(w.closed).toEqual([['x', '0xdis', expect.stringMatching(/never reached the deal address.*cancelled/), {
      loanId: 'x', dealId: 'd-x', tx: '0xdis', reason: 'the deal was cancelled',
    }]]);
    // LOAN_DISBURSE_FAILED_CLOSED is written in the cancel's transaction (loans/store.ts closeUndelivered), not after it.
    expect(w.audits).toEqual([]);
  });

  it('on a deal funded without it: cancelled the same way, and the reason says so', async () => {
    const w = failing(sent({ status: 'OVERDUE' }), 'ACTIVE');
    expect(await w.resolve()).toBe(1);
    expect(w.closed).toEqual([['x', '0xdis', expect.stringMatching(/funded without it/), expect.objectContaining({ reason: 'the deal was funded without it' })]]);
  });

  it('on a deal still in funding: left to the funding retry, nothing read', async () => {
    for (const state of ['DRAFT', 'PROPOSED', 'ACCEPTED']) {
      const w = failing(sent(), state);
      expect(await w.resolve()).toBe(0);
      expect(w.asked).toEqual([]);
      expect(w.closed).toEqual([]);
    }
  });

  it('never cancels one with a repayment on it: an operator is told, once, on the platform log and in the log', async () => {
    const w = failing(sent(), 'CANCELLED', ['FAILED']);
    w.d.repaid = async () => ({ count: 1, amount: 300n });
    expect(await w.resolve()).toBe(0);
    expect(await w.resolve()).toBe(0);
    expect(w.closed).toEqual([]);
    expect(w.audits).toEqual([['LOAN_UNDELIVERED_WITH_REPAYMENTS', { loanId: 'x', dealId: 'd-x', repaid: '300' }]]);
    expect(said(w).filter((m) => /repaid on it/.test(m))).toHaveLength(1);
  });

  it('does not write the repayments audit again when the platform log holds it already (a restart)', async () => {
    const w = failing(sent(), 'CANCELLED', ['FAILED']);
    const looked: unknown[] = [];
    w.d.repaid = async () => ({ count: 1, amount: 300n });
    w.d.audited = async (type, match) => { looked.push([type, match]); return true; };
    await w.resolve();
    expect(looked).toEqual([['LOAN_UNDELIVERED_WITH_REPAYMENTS', { loanId: 'x', repaid: '300' }]]);
    expect(w.audits).toEqual([]);
  });

  it('a loan with no repayment is cancelled; one with a zero-amount repayment row is not', async () => {
    const none = failing(sent(), 'CANCELLED');
    expect(await none.resolve()).toBe(1);
    const zero = failing(sent(), 'CANCELLED');
    zero.d.repaid = async () => ({ count: 1, amount: 0n });
    expect(await zero.resolve()).toBe(0);
    expect(zero.closed).toEqual([]);
  });

  it('a transfer read MINED is written delivered on the loan by the pass itself, and said once', async () => {
    const w = failing(sent(), 'ACTIVE', ['MINED']);
    const marked: string[] = [];
    w.d.markIfDelivered = async (loan) => { marked.push(loan.id); return true; };
    expect(await w.resolve()).toBe(0);
    expect(marked).toEqual(['x']);
    expect(w.closed).toEqual([]);
    expect(said(w)).toEqual([expect.stringMatching(/read delivered: written on the loan/)]);
  });

  it('one MINED that did not pay the deal address, or PENDING, is left and said once while its reason holds', async () => {
    const mined = failing(sent(), 'ACTIVE', ['MINED']);
    await mined.resolve();
    await mined.resolve();
    expect(said(mined)).toEqual([expect.stringMatching(/mined and is not read paying the deal address/)]);
    const pending = failing(sent(), 'CANCELLED', ['PENDING', 'PENDING', 'FAILED', 'MINED']);
    await pending.resolve();
    await pending.resolve();
    expect(said(pending)).toEqual([expect.stringMatching(/may still land/)]);
    await pending.resolve(); // FAILED, then MINED after the pause: a new reason
    expect(said(pending)).toHaveLength(2);
    expect(pending.closed).toEqual([]);
  });

  it('never cancels one whose transfer was mined, may still land, or landed while it waited', async () => {
    for (const standings of [['MINED'], ['PENDING'], ['FAILED', 'MINED'], ['FAILED', 'PENDING']] as const) {
      const w = failing(sent(), 'CANCELLED', [...standings]);
      expect(await w.resolve()).toBe(0);
      expect(w.closed).toEqual([]);
      expect(w.audits).toEqual([]);
    }
  });

  it('fails closed when the transfer cannot be read: nothing cancelled, said once, the next loan still looked at', async () => {
    const other = sent({ id: 'y', dealId: 'd-y', disburseTx: '0xok' });
    const closed: string[] = [];
    const w = world({
      undelivered: async () => [{ loan: sent(), dealState: 'CANCELLED' }, { loan: other, dealState: 'CANCELLED' }],
      standing: async (s) => { if (s.tx === '0xdis') throw new Error('node down'); return 'FAILED'; },
      closeUndelivered: async (id) => { closed.push(id); return other; },
    });
    const told = new Map<string, string>();
    expect(await closeFailedDisbursements(w.d, told)).toBe(1);
    await closeFailedDisbursements(w.d, told);
    expect(closed).toEqual(['y', 'y']);
    expect(w.logs).toEqual([[expect.stringMatching(/loan x .*could not be resolved: Error: node down/), { loanId: 'x', dealId: 'd-x' }]]);
  });

  it('fails closed with no lender wallet to read it with, and says so once', async () => {
    const w = failing(sent(), 'CANCELLED');
    w.d.standing = null;
    expect(await w.resolve()).toBe(0);
    expect(await w.resolve()).toBe(0);
    expect(w.closed).toEqual([]);
    expect(said(w)).toEqual([expect.stringMatching(/no lender wallet/)]);
  });

  it('leaves one whose deal it cannot find, or whose transfer has no nonce to read it by', async () => {
    expect(await failing(sent(), null).resolve()).toBe(0);
    const w = failing(sent({ disburseNonce: null }), 'CANCELLED');
    expect(await w.resolve()).toBe(0);
    expect(w.asked).toEqual([]);
  });

  it('cancels a claimed loan with no transfer written down without reading the chain: nothing was ever broadcast', async () => {
    const w = failing(sent({ disburseTx: null, disburseNonce: null }), 'CANCELLED');
    w.d.standing = null;
    expect(await w.resolve()).toBe(1);
    expect(w.closed).toEqual([['x', null, expect.any(String), expect.objectContaining({ tx: null })]]);
  });

  it('counts nothing when the compare-and-set did not apply (delivered, repaid or sent again, meanwhile)', async () => {
    const w = failing(sent(), 'CANCELLED');
    w.d.closeUndelivered = async () => null;
    expect(await w.resolve()).toBe(0);
  });
});
