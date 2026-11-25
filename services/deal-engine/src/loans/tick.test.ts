import { closeFailedDisbursements, loansTick, markOverdueLoans, OVERDUE_EVERY_MS, type LoansTickDeps } from './tick';
import { DISBURSE_RECHECK_MS } from './disburse';
import type { DealLoan } from './types';

const NOW = new Date('2026-12-31T00:00:00Z');
const l = (id: string, over: Partial<DealLoan> = {}) => ({ id, dealId: `d-${id}`, dueAt: new Date('2026-12-30T00:00:00Z'), ...over }) as DealLoan;

function world(over: Partial<LoansTickDeps> = {}) {
  const audits: Array<[string, Record<string, unknown>]> = [];
  let overdueRuns = 0;
  const d: LoansTickDeps = {
    markOverdue: async () => { overdueRuns++; return [l('a')]; },
    cancelStale: async () => [],
    undelivered: async () => [],
    standing: null,
    closeUndelivered: async () => null,
    pause: async () => {},
    unrecordedDeposits: async () => [],
    recordDeposit: async () => ({ amount: 0n, excess: 0n }),
    transfers: null,
    audit: async (type, payload) => { audits.push([type, payload]); },
    now: () => NOW,
    log: () => {},
    ...over,
  };
  return { d, audits, runs: () => overdueRuns };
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

  it('records a deposit made to the lender and flags what it brought beyond the loan', async () => {
    const w = world({
      markOverdue: async () => [],
      unrecordedDeposits: async () => [{ loanId: 'l1', depositRef: 'dep1', net: 1_000n, mintTx: '0xm' }],
      recordDeposit: async () => ({ amount: 990n, excess: 10n }),
    });
    const r = await loansTick(w.d, { last: 0 });
    expect(r.deposits).toBe(1);
    expect(w.audits).toEqual([
      ['LOAN_REPAID', { loanId: 'l1', source: 'DEPOSIT', amount: '990' }],
      ['LOAN_DEPOSIT_EXCESS', { loanId: 'l1', depositRef: 'dep1', excess: '10' }],
    ]);
  });

  it('a deposit that cannot be recorded is logged and does not stop the others, nor the transfers to the lender', async () => {
    const logs: string[] = [];
    const w = world({
      markOverdue: async () => [],
      unrecordedDeposits: async () => [
        { loanId: 'gone', depositRef: 'dep0', net: 5n, mintTx: null },
        { loanId: 'l1', depositRef: 'dep1', net: 990n, mintTx: '0xm' },
      ],
      recordDeposit: async (c) => { if (c.loanId === 'gone') throw new Error('no such loan'); return { amount: 990n, excess: 0n }; },
      log: (m) => { logs.push(m); },
    });
    const r = await loansTick(w.d, { last: 0 });
    expect(r.deposits).toBe(1);
    expect(w.audits).toEqual([['LOAN_REPAID', { loanId: 'l1', source: 'DEPOSIT', amount: '990' }]]);
    expect(logs).toContain('loans pass: a deposit to the lender could not be recorded');
  });
});

describe('a loan paid out whose transfer never landed', () => {
  const sent = (over: Partial<DealLoan> = {}) =>
    l('x', { status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7, deliveredAt: null, ...over });

  function failing(loan: DealLoan, dealState: string | null, standings: Array<'MINED' | 'PENDING' | 'FAILED'> = ['FAILED', 'FAILED']) {
    const asked: string[] = [];
    const closed: Array<[string, string | null, string]> = [];
    const pauses: number[] = [];
    const w = world({
      markOverdue: async () => [],
      undelivered: async () => [{ loan, dealState }],
      standing: async (s) => { asked.push(`${s.tx}@${s.nonce}`); return standings.length > 1 ? standings.shift()! : standings[0]; },
      closeUndelivered: async (id, tx, note) => { closed.push([id, tx, note]); return { ...loan, status: 'CANCELLED' }; },
      pause: async (ms) => { pauses.push(ms); },
    });
    return { ...w, asked, closed, pauses };
  }

  it('on a cancelled deal: read FAILED, and again after a pause, it is cancelled and audited', async () => {
    const w = failing(sent(), 'CANCELLED');
    const r = await loansTick(w.d, { last: NOW.getTime() });
    expect(r.failedClosed).toBe(1);
    expect(w.asked).toEqual(['0xdis@7', '0xdis@7']);
    expect(w.pauses).toEqual([DISBURSE_RECHECK_MS]);
    expect(w.closed).toEqual([['x', '0xdis', expect.stringMatching(/never reached the deal address.*cancelled/)]]);
    expect(w.audits).toEqual([['LOAN_DISBURSE_FAILED_CLOSED', {
      loanId: 'x', dealId: 'd-x', tx: '0xdis', reason: 'the deal was cancelled',
    }]]);
  });

  it('on a deal funded without it: cancelled the same way, and the reason says so', async () => {
    const w = failing(sent({ status: 'OVERDUE' }), 'ACTIVE');
    expect(await closeFailedDisbursements(w.d)).toBe(1);
    expect(w.closed).toEqual([['x', '0xdis', expect.stringMatching(/funded without it/)]]);
    expect(w.audits[0][1]).toMatchObject({ reason: 'the deal was funded without it' });
  });

  it('on a deal still in funding: left to the funding retry, nothing read', async () => {
    for (const state of ['DRAFT', 'PROPOSED', 'ACCEPTED']) {
      const w = failing(sent(), state);
      expect(await closeFailedDisbursements(w.d)).toBe(0);
      expect(w.asked).toEqual([]);
      expect(w.closed).toEqual([]);
      expect(w.audits).toEqual([]);
    }
  });

  it('never cancels one whose transfer was mined, may still land, or landed while it waited', async () => {
    for (const standings of [['MINED'], ['PENDING'], ['FAILED', 'MINED'], ['FAILED', 'PENDING']] as const) {
      const w = failing(sent(), 'CANCELLED', [...standings]);
      expect(await closeFailedDisbursements(w.d)).toBe(0);
      expect(w.closed).toEqual([]);
      expect(w.audits).toEqual([]);
    }
  });

  it('fails closed when the transfer cannot be read: nothing cancelled, said in the log, the next loan still looked at', async () => {
    const logs: Array<[string, unknown]> = [];
    const other = sent({ id: 'y', dealId: 'd-y', disburseTx: '0xok' });
    const closed: string[] = [];
    const w = world({
      undelivered: async () => [{ loan: sent(), dealState: 'CANCELLED' }, { loan: other, dealState: 'CANCELLED' }],
      standing: async (s) => { if (s.tx === '0xdis') throw new Error('node down'); return 'FAILED'; },
      closeUndelivered: async (id) => { closed.push(id); return other; },
      log: (m, x) => { logs.push([m, x]); },
    });
    expect(await closeFailedDisbursements(w.d)).toBe(1);
    expect(closed).toEqual(['y']);
    expect(logs).toEqual([[
      'loans pass: a paid-out loan not seen delivered could not be resolved', expect.objectContaining({ loanId: 'x' }),
    ]]);
  });

  it('fails closed with no lender wallet to read it with', async () => {
    const w = failing(sent(), 'CANCELLED');
    w.d.standing = null;
    expect(await closeFailedDisbursements(w.d)).toBe(0);
    expect(w.closed).toEqual([]);
  });

  it('leaves one whose deal it cannot find, or whose transfer has no nonce to read it by', async () => {
    expect(await closeFailedDisbursements(failing(sent(), null).d)).toBe(0);
    const w = failing(sent({ disburseNonce: null }), 'CANCELLED');
    expect(await closeFailedDisbursements(w.d)).toBe(0);
    expect(w.asked).toEqual([]);
  });

  it('cancels a claimed loan with no transfer written down without reading the chain: nothing was ever broadcast', async () => {
    const w = failing(sent({ disburseTx: null, disburseNonce: null }), 'CANCELLED');
    w.d.standing = null;
    expect(await closeFailedDisbursements(w.d)).toBe(1);
    expect(w.closed).toEqual([['x', null, expect.any(String)]]);
    expect(w.audits[0][1]).toMatchObject({ tx: null });
  });

  it('writes no audit when the compare-and-set did not apply (delivered, or sent again, meanwhile)', async () => {
    const w = failing(sent(), 'CANCELLED');
    w.d.closeUndelivered = async () => null;
    expect(await closeFailedDisbursements(w.d)).toBe(0);
    expect(w.audits).toEqual([]);
  });
});
