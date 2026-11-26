import {
  DISBURSE_RECHECK_MS, disburseLoan, lenderShortfall, loanStillToPayIn, LendingDisabledError, LoanDisburseUnconfirmedError,
  LoanLenderShortError, LoanNotCoveredError, type DisburseDeps,
} from './disburse';
import type { DealLoan } from './types';

const NOW = new Date('2026-12-01T00:00:00Z');
const BUYER = '0xBuyer';
function base(over: Partial<DealLoan> = {}): DealLoan {
  return {
    id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: 500n, principal: 500n, aprBps: 1200, termDays: 30, status: 'ACCEPTED',
    requestedAt: NOW, offeredAt: NOW, offeredBy: 'op', acceptedAt: NOW, disbursedAt: null, dueAt: null, closedAt: null,
    disburseTx: null, disburseNonce: null, deliveredAt: null, note: null, ...over,
  };
}
const claimed = (over: Partial<DealLoan> = {}) => base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7, ...over });

function world(loan: DealLoan | null, opts: {
  balance?: bigint;
  /** What each lender transaction paid the buyer's deal address. */
  paid?: Record<string, bigint>;
  standing?: 'MINED' | 'PENDING' | 'FAILED' | Array<'MINED' | 'PENDING' | 'FAILED'>;
  held?: boolean;
  pendingNonce?: number;
  purchase?: boolean;
  sendFails?: 'before' | 'after';
  signs?: string;
  /** A transaction that lands while a retry waits. */
  landsOnPause?: string;
  /** The loan as a second read finds it (another attempt wrote on it meanwhile). */
  rereadAs?: DealLoan;
  /** The platform log holds the loan's LOAN_DISBURSED already (default true). */
  disbursedAudited?: boolean;
} = {}) {
  const standings = Array.isArray(opts.standing) ? [...opts.standing] : [opts.standing ?? 'MINED'];
  const state = {
    loan, sent: [] as Array<[string, bigint]>, nonces: [] as Array<number | undefined>, audits: [] as string[], unclaimed: 0,
    asked: [] as string[], pauses: [] as number[], reads: 0,
    /** Loans written down as delivered: [loan id, the transfer]. */
    delivered: [] as Array<[string, string]>,
    warnings: [] as string[],
    payloads: [] as Array<Record<string, unknown>>,
    /** What was written on the loan, in order: 'reduce <to>', 'claim', 'cancel <note>'. */
    writes: [] as string[],
    /** Each transfer written on the loan: [its hash, the one it replaced]. */
    records: [] as Array<[string, string | null]>,
  };
  const d: DisburseDeps = {
    loan: async () => { state.reads++; return state.reads > 1 && opts.rereadAs ? opts.rereadAs : state.loan; },
    pause: async (ms) => { state.pauses.push(ms); if (opts.landsOnPause) opts.paid = { ...opts.paid, [opts.landsOnPause]: 500n }; },
    isPurchase: async () => opts.purchase ?? false,
    claim: async (_id, now) => {
      state.writes.push('claim');
      return state.loan?.status === 'ACCEPTED' ? (state.loan = { ...state.loan, status: 'DISBURSED', disbursedAt: now }) : null;
    },
    cancelUnneeded: async (l, now) => {
      if (state.loan?.status !== 'ACCEPTED' || state.loan.principal !== l.principal) return false;
      state.writes.push('cancel');
      state.loan = { ...state.loan, status: 'CANCELLED', closedAt: now, note: 'not needed: the buyer brought the whole amount' };
      return true;
    },
    reducePrincipal: async (l, to) => {
      if (state.loan?.status !== 'ACCEPTED' || state.loan.principal !== l.principal) return false;
      state.writes.push(`reduce ${to}`);
      state.loan = { ...state.loan, principal: to };
      return true;
    },
    unclaim: async () => { state.unclaimed++; if (state.loan && !state.loan.disburseTx) state.loan = { ...state.loan, status: 'ACCEPTED' }; },
    // As the store does it: a compare-and-set on the transfer read, and a new transfer restarts the loan's dates.
    record: async (_id, s, previous, now) => {
      state.records.push([s.tx, previous]);
      if ((state.loan?.disburseTx ?? null) !== previous) throw new Error('the loan changed: nothing sent');
      state.loan = { ...state.loan!, disburseTx: s.tx, disburseNonce: s.nonce, ...(s.tx !== previous ? { disbursedAt: now } : {}) };
    },
    markDelivered: async (id, tx) => { state.delivered.push([id, tx]); },
    warn: (msg) => { state.warnings.push(msg); },
    lender: {
      balance: async () => opts.balance ?? 10_000n,
      delivered: async (tx, to) => { state.asked.push(`delivered ${tx}`); return to === BUYER ? opts.paid?.[tx] ?? 0n : 0n; },
      standing: async () => { state.asked.push('standing'); return standings.length > 1 ? standings.shift()! : standings[0]; },
      held: async () => opts.held ?? true,
      pendingNonce: async () => opts.pendingNonce ?? 7,
      send: async (to, amount, record, nonce) => {
        if (opts.sendFails === 'before') throw new Error('rpc refused the estimate');
        await record({ tx: opts.signs ?? '0xdis', nonce: nonce ?? 8 });
        if (opts.sendFails === 'after') throw new Error('no receipt');
        state.sent.push([to, amount]);
        state.nonces.push(nonce);
        return opts.signs ?? '0xdis';
      },
    },
    audit: async (type, payload) => { state.audits.push(type); state.payloads.push(payload); },
    disbursedAudited: async () => opts.disbursedAudited ?? true,
    now: () => NOW,
  };
  return { d, state };
}

describe('paying an accepted loan in at funding', () => {
  it('does nothing without a loan, or for one not accepted', async () => {
    expect(await disburseLoan(world(null).d, 'd1', BUYER)).toBe('none');
    expect(await disburseLoan(world(base({ status: 'OFFERED' })).d, 'd1', BUYER)).toBe('none');
  });

  it('claims the loan, then sends the principal to the buyer deal address', async () => {
    const w = world(base());
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.sent).toEqual([[BUYER, 500n]]);
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 8 });
    expect(w.state.audits).toEqual(['LOAN_DISBURSED']);
    // Its receipt is in: the loan is written down as delivered, so its buyer's returns never need the chain for it.
    expect(w.state.delivered).toEqual([['l1', '0xdis']]);
  });

  it('pays in the whole principal when that much is still short', async () => {
    const w = world(base());
    expect(await disburseLoan(w.d, 'd1', BUYER, 500n)).toBe('sent');
    expect(w.state.sent).toEqual([[BUYER, 500n]]);
    expect(w.state.writes).toEqual(['claim']);
  });

  it('pays in only what the deal address still lacks, written on the loan as its principal before anything is sent', async () => {
    // The lender holds 400: enough for what is short (300), not for the principal accepted (500).
    const w = world(base(), { balance: 400n });
    expect(await disburseLoan(w.d, 'd1', BUYER, 300n)).toBe('sent');
    expect(w.state.writes).toEqual(['reduce 300', 'claim']);
    expect(w.state.sent).toEqual([[BUYER, 300n]]);
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', principal: 300n });
    expect(w.state.audits).toEqual(['LOAN_PRINCIPAL_REDUCED', 'LOAN_DISBURSED']);
    expect(w.state.payloads[0]).toEqual({ loanId: 'l1', dealId: 'd1', from: '500', to: '300' });
    expect(w.state.payloads[1]).toMatchObject({ principal: '300' });
  });

  it('cancels a loan the deal no longer needs, and sends nothing: the buyer brought the whole amount', async () => {
    const w = world(base());
    expect(await disburseLoan(w.d, 'd1', BUYER, 0n)).toBe('not-needed');
    expect(w.state.sent).toEqual([]);
    expect(w.state.writes).toEqual(['cancel']);
    expect(w.state.loan).toMatchObject({ status: 'CANCELLED', note: 'not needed: the buyer brought the whole amount' });
    expect(w.state.audits).toEqual(['LOAN_CANCELLED']);
    expect(w.state.payloads[0]).toEqual({ loanId: 'l1', dealId: 'd1', from: 'ACCEPTED', reason: 'not needed: the buyer brought the whole amount' });
  });

  it('stops when the loan changed before it could be cancelled or reduced', async () => {
    const moved = world(base());
    moved.d.cancelUnneeded = async () => false;
    await expect(disburseLoan(moved.d, 'd1', BUYER, 0n)).rejects.toThrow(/changed/);
    moved.d.reducePrincipal = async () => false;
    await expect(disburseLoan(moved.d, 'd1', BUYER, 1n)).rejects.toThrow(/changed/);
    expect(moved.state.sent).toEqual([]);
    expect(moved.state.audits).toEqual([]);
  });

  it('gives a claimed loan with nothing written down back, and pays in what is short now', async () => {
    const w = world(base({ status: 'DISBURSED', disbursedAt: NOW }));
    expect(await disburseLoan(w.d, 'd1', BUYER, 200n)).toBe('sent');
    expect(w.state.unclaimed).toBe(1);
    expect(w.state.writes).toEqual(['reduce 200', 'claim']);
    expect(w.state.sent).toEqual([[BUYER, 200n]]);
  });

  it('refuses when the lender wallet is short, before claiming', async () => {
    const w = world(base(), { balance: 499n });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanLenderShortError);
    expect(w.state.loan?.status).toBe('ACCEPTED');
    expect(w.state.audits).toEqual(['LOAN_LENDER_SHORT']);
  });

  it('refuses an accepted loan when lending is off', async () => {
    const w = world(base());
    w.d.lender = null;
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LendingDisabledError);
  });

  it('never pays a loan on a back-to-back purchase, which holds no money', async () => {
    const w = world(base(), { purchase: true });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow(/purchase/);
    await expect(loanStillToPayIn(w.d, 'd1', BUYER)).rejects.toThrow(/purchase/);
    expect(w.state.sent).toEqual([]);
    expect(w.state.loan?.status).toBe('ACCEPTED');
  });

  it('gives the claim back when nothing was sent', async () => {
    const w = world(base(), { sendFails: 'before' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow('rpc refused');
    expect(w.state.unclaimed).toBe(1);
    expect(w.state.loan?.status).toBe('ACCEPTED');
  });

  it('keeps the claim when the transfer was written down and its outcome is unknown, and says nothing retries by itself', async () => {
    const w = world(base(), { sendFails: 'after' });
    const e = await disburseLoan(w.d, 'd1', BUYER).catch((x) => x);
    expect(e).toBeInstanceOf(LoanDisburseUnconfirmedError);
    expect(e.message).toMatch(/finalise again/);
    expect(e.message).not.toMatch(/is retried/);
    expect(w.state.unclaimed).toBe(0);
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xdis' });
    expect(w.state.delivered).toEqual([]);
  });

  it('on the next attempt, finds the money its own transfer delivered and sends nothing more', async () => {
    const w = world(claimed(), { paid: { '0xdis': 500n } });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('already');
    expect(w.state.sent).toEqual([]);
    expect(w.state.delivered).toEqual([['l1', '0xdis']]);
  });

  it('writes the LOAN_DISBURSED the attempt that paid it in never wrote, once', async () => {
    const w = world(claimed(), { paid: { '0xdis': 500n }, disbursedAudited: false });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('already');
    expect(w.state.audits).toEqual(['LOAN_DISBURSED']);
    expect(w.state.payloads).toEqual([{ loanId: 'l1', dealId: 'd1', principal: '500', tx: '0xdis' }]);
    const again = world(claimed(), { paid: { '0xdis': 500n } });
    expect(await disburseLoan(again.d, 'd1', BUYER)).toBe('already');
    expect(again.state.audits).toEqual([]);
  });

  it('pays in all the same when the missing LOAN_DISBURSED cannot be looked for or written: it is said', async () => {
    const w = world(claimed(), { paid: { '0xdis': 500n } });
    w.d.disbursedAudited = async () => { throw new Error('db down'); };
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('already');
    expect(w.state.warnings).toEqual([expect.stringMatching(/LOAN_DISBURSED/)]);
    const v = world(claimed(), { paid: { '0xdis': 500n }, disbursedAudited: false });
    v.d.audit = async () => { throw new Error('db down'); };
    expect(await disburseLoan(v.d, 'd1', BUYER)).toBe('already');
    expect(v.state.warnings).toEqual([expect.stringMatching(/LOAN_DISBURSED/)]);
  });

  it('pays in all the same when writing the delivery down fails: it is read from the chain again later', async () => {
    const w = world(base());
    w.d.markDelivered = async () => { throw new Error('db down'); };
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.sent).toEqual([[BUYER, 500n]]);
    // Said, not swallowed: the loan stays in the undelivered set (the bridge map's waiting read) until a return proves it.
    expect(w.state.warnings).toEqual([expect.stringMatching(/delivery was not written down/)]);
  });

  it('reads what was delivered before it asks how the transfer stands', async () => {
    const w = world(claimed(), { paid: { '0xdis': 500n }, standing: 'FAILED' });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('already');
    expect(w.state.asked).toEqual(['delivered 0xdis']);
  });

  it('counts only its own transfer: an earlier loan paid to the same address does not pay this one', async () => {
    const w = world(claimed(), { paid: { '0xold': 500n }, standing: 'FAILED' });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.sent).toEqual([[BUYER, 500n]]);
  });

  it('waits on a transfer that may still land, and sends again one that never will', async () => {
    const pending = world(claimed(), { standing: 'PENDING' });
    await expect(disburseLoan(pending.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    const failed = world(claimed(), { standing: 'FAILED' });
    expect(await disburseLoan(failed.d, 'd1', BUYER)).toBe('sent');
    expect(failed.state.sent).toEqual([[BUYER, 500n]]);
  });

  it('fails closed on a transfer mined without paying the deal address', async () => {
    const w = world(claimed(), { standing: 'MINED' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow(/did not pay/);
    expect(w.state.sent).toEqual([]);
  });

  it('tells finalisation when the lender cannot pay an accepted loan', async () => {
    expect(await lenderShortfall(world(base(), { balance: 100n }).d, 'd1')).toEqual({ loanId: 'l1', needed: 500n, balance: 100n });
    expect(await lenderShortfall(world(base()).d, 'd1')).toBeNull();
    expect(await lenderShortfall(world(base({ status: 'REQUESTED' })).d, 'd1')).toBeNull();
    const off = world(base()); off.d.lender = null;
    expect(await lenderShortfall(off.d, 'd1')).toBe('disabled');
  });

  it('sends a written-down transfer the node never got again at its own nonce, so only one of the two can be mined', async () => {
    const w = world(claimed({ disburseNonce: 3 }), { standing: 'PENDING', held: false, pendingNonce: 3 });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.sent).toEqual([[BUYER, 500n]]);
    expect(w.state.nonces).toEqual([3]);
    expect(w.state.loan).toMatchObject({ disburseNonce: 3, disburseTx: '0xdis' });
  });

  it('does not resend at its nonce while another lender transaction holds that nonce in the node', async () => {
    const w = world(claimed({ disburseNonce: 3 }), { standing: 'PENDING', held: false, pendingNonce: 4 });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    expect(w.state.sent).toEqual([]);
  });

  it('never broadcasts a resend that signs to another transaction than the one written down', async () => {
    const w = world(claimed({ disburseNonce: 3 }), { standing: 'PENDING', held: false, pendingNonce: 3, signs: '0xother' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    expect(w.state.sent).toEqual([]);
    expect(w.state.loan).toMatchObject({ disburseTx: '0xdis', status: 'DISBURSED' });
  });

  it('sends a claimed loan with nothing written down, and a failed one, at a fresh nonce', async () => {
    const unrecorded = world(base({ status: 'DISBURSED' }));
    unrecorded.d.lender!.standing = async () => { throw new Error('nothing to ask about'); };
    expect(await disburseLoan(unrecorded.d, 'd1', BUYER)).toBe('sent');
    expect(unrecorded.state.nonces).toEqual([undefined]);
    const failed = world(claimed({ disburseNonce: 3 }), { standing: 'FAILED' });
    await disburseLoan(failed.d, 'd1', BUYER);
    expect(failed.state.nonces).toEqual([undefined]);
  });

  it('does not send a claimed loan again when the lender is now short: refused and told', async () => {
    const w = world(claimed(), { standing: 'FAILED', balance: 10n });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanLenderShortError);
    expect(w.state.sent).toEqual([]);
    expect(w.state.audits).toEqual(['LOAN_LENDER_SHORT']);
  });

  it('fails closed on a claimed loan when lending is off: whether it was paid in cannot be checked', async () => {
    const w = world(claimed());
    w.d.lender = null;
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LendingDisabledError);
    await expect(loanStillToPayIn(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LendingDisabledError);
  });

  it('fails closed when the lender transfer cannot be read', async () => {
    const w = world(claimed());
    w.d.lender!.delivered = async () => { throw new Error('rpc down'); };
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow('rpc down');
    await expect(loanStillToPayIn(w.d, 'd1', BUYER)).rejects.toThrow('rpc down');
    expect(w.state.sent).toEqual([]);
  });

  it('before sending afresh over a FAILED transfer, waits and reads its receipt once more', async () => {
    const w = world(claimed(), { standing: 'FAILED' });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.pauses).toEqual([DISBURSE_RECHECK_MS]);
    expect(w.state.asked).toEqual(['delivered 0xdis', 'standing', 'delivered 0xdis', 'standing']);
  });

  it('does not pay twice when the FAILED-looking transfer landed while it waited (a lagging node)', async () => {
    const w = world(claimed(), { standing: 'FAILED', landsOnPause: '0xdis' });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('already');
    expect(w.state.sent).toEqual([]);
  });

  it('waits on a transfer that no longer reads FAILED after the pause', async () => {
    const w = world(claimed(), { standing: ['FAILED', 'PENDING'] });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    expect(w.state.sent).toEqual([]);
  });

  it('before sending a claimed loan afresh, reads it again: a transfer written down meanwhile is never sent over', async () => {
    const w = world(base({ status: 'DISBURSED' }), { rereadAs: claimed(), standing: 'PENDING' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow(/changed/);
    expect(w.state.sent).toEqual([]);
  });

  it('keeps the claim when a resend fails before it is written down: the earlier transfer is still on the loan', async () => {
    const w = world(claimed({ disburseTx: '0xold', disburseNonce: 3 }), { standing: 'FAILED', sendFails: 'before' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow('rpc refused');
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xold' });
  });
});

// The final review's I1: the buyer's deal address may lose money between the funding's two reads. Then the loan cannot
// cover what is short, and SettlX's money is never sent: only while the balance and the principal together reach the
// funding (short <= principal), on every path that sends.
describe('never lending when the deal address holds less than the buyer\'s part', () => {
  const SHORT = 600n; // principal 500: the buyer's 100 left the address after it was brought

  it('an accepted loan: refused before it is claimed or reduced', async () => {
    const w = world(base());
    await expect(disburseLoan(w.d, 'd1', BUYER, SHORT)).rejects.toBeInstanceOf(LoanNotCoveredError);
    expect(w.state.sent).toEqual([]);
    expect(w.state.writes).toEqual([]);
    expect(w.state.loan?.status).toBe('ACCEPTED');
  });

  it('a claimed loan never sent: refused, and nothing sent', async () => {
    const w = world(base({ status: 'DISBURSED' }));
    await expect(disburseLoan(w.d, 'd1', BUYER, SHORT)).rejects.toBeInstanceOf(LoanNotCoveredError);
    expect(w.state.sent).toEqual([]);
    expect(w.state.writes).not.toContain('claim');
  });

  it('a transfer written down with no nonce: not sent afresh', async () => {
    const w = world(claimed({ disburseNonce: null }));
    await expect(disburseLoan(w.d, 'd1', BUYER, SHORT)).rejects.toBeInstanceOf(LoanNotCoveredError);
    expect(w.state.sent).toEqual([]);
  });

  it('a transfer the node never got: not sent again at its nonce', async () => {
    const w = world(claimed({ disburseNonce: 3 }), { standing: 'PENDING', held: false, pendingNonce: 3 });
    await expect(disburseLoan(w.d, 'd1', BUYER, SHORT)).rejects.toBeInstanceOf(LoanNotCoveredError);
    expect(w.state.sent).toEqual([]);
  });

  it('a FAILED transfer: not sent afresh', async () => {
    const w = world(claimed(), { standing: 'FAILED' });
    await expect(disburseLoan(w.d, 'd1', BUYER, SHORT)).rejects.toBeInstanceOf(LoanNotCoveredError);
    expect(w.state.sent).toEqual([]);
  });

  it('still sends when exactly the principal is short', async () => {
    const w = world(claimed(), { standing: 'FAILED' });
    expect(await disburseLoan(w.d, 'd1', BUYER, 500n)).toBe('sent');
  });
});

// The final review's I3: interest and the term run from the transfer that lent, never from one that did not land.
describe('the transfer written on the loan', () => {
  it('replaces the one read FAILED as a compare-and-set on it, and restarts the loan\'s dates', async () => {
    const w = world(claimed({ disbursedAt: new Date('2026-11-21T00:00:00Z') }), { standing: 'FAILED', signs: '0xnew' });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.records).toEqual([['0xnew', '0xdis']]);
    expect(w.state.loan).toMatchObject({ disburseTx: '0xnew', disbursedAt: NOW });
  });

  it('keeps the dates when the same transaction is written again (a resend at its nonce)', async () => {
    const first = new Date('2026-11-21T00:00:00Z');
    const w = world(claimed({ disburseNonce: 3, disbursedAt: first }), { standing: 'PENDING', held: false, pendingNonce: 3 });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.records).toEqual([['0xdis', '0xdis']]);
    expect(w.state.loan?.disbursedAt).toEqual(first);
  });

  it('writes the first transfer of a fresh claim over none', async () => {
    const w = world(base());
    await disburseLoan(w.d, 'd1', BUYER);
    expect(w.state.records).toEqual([['0xdis', null]]);
  });
});

describe('what the loan still has to bring to the deal address', () => {
  it('is the principal of an accepted loan, and nothing without one', async () => {
    expect(await loanStillToPayIn(world(base()).d, 'd1', BUYER)).toBe(500n);
    expect(await loanStillToPayIn(world(null).d, 'd1', BUYER)).toBe(0n);
    expect(await loanStillToPayIn(world(base({ status: 'REQUESTED' })).d, 'd1', BUYER)).toBe(0n);
  });

  it('is nothing once its own transfer delivered it, and the principal while it has not', async () => {
    expect(await loanStillToPayIn(world(claimed(), { paid: { '0xdis': 500n } }).d, 'd1', BUYER)).toBe(0n);
    expect(await loanStillToPayIn(world(claimed(), { paid: { '0xold': 500n } }).d, 'd1', BUYER)).toBe(500n);
    expect(await loanStillToPayIn(world(base({ status: 'DISBURSED' })).d, 'd1', BUYER)).toBe(500n);
  });
});
