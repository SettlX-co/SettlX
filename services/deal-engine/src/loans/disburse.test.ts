import { disburseLoan, lenderShortfall, LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError, type DisburseDeps } from './disburse';
import type { DealLoan } from './types';

const NOW = new Date('2026-12-01T00:00:00Z');
const BUYER = '0xBuyer';
function base(over: Partial<DealLoan> = {}): DealLoan {
  return {
    id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: 500n, principal: 500n, aprBps: 1200, termDays: 30, status: 'ACCEPTED',
    requestedAt: NOW, offeredAt: NOW, offeredBy: 'op', acceptedAt: NOW, disbursedAt: null, dueAt: null, closedAt: null,
    disburseTx: null, disburseNonce: null, note: null, ...over,
  };
}

function world(loan: DealLoan | null, opts: {
  balance?: bigint; delivered?: bigint; standing?: 'MINED' | 'PENDING' | 'FAILED'; held?: boolean; sendFails?: 'before' | 'after';
} = {}) {
  const state = { loan, sent: [] as Array<[string, bigint]>, nonces: [] as Array<number | undefined>, audits: [] as string[], unclaimed: 0 };
  const d: DisburseDeps = {
    loan: async () => state.loan,
    claim: async (_id, now) => (state.loan?.status === 'ACCEPTED' ? (state.loan = { ...state.loan, status: 'DISBURSED', disbursedAt: now }) : null),
    unclaim: async () => { state.unclaimed++; if (state.loan && !state.loan.disburseTx) state.loan = { ...state.loan, status: 'ACCEPTED' }; },
    record: async (_id, s) => { state.loan = { ...state.loan!, disburseTx: s.tx, disburseNonce: s.nonce }; },
    lender: {
      balance: async () => opts.balance ?? 10_000n,
      delivered: async () => opts.delivered ?? 0n,
      standing: async () => opts.standing ?? 'MINED',
      held: async () => opts.held ?? true,
      send: async (to, amount, record, nonce) => {
        if (opts.sendFails === 'before') throw new Error('rpc refused the estimate');
        await record({ tx: '0xdis', nonce: nonce ?? 7 });
        if (opts.sendFails === 'after') throw new Error('no receipt');
        state.sent.push([to, amount]);
        state.nonces.push(nonce);
        return '0xdis';
      },
    },
    audit: async (type) => { state.audits.push(type); },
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
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 });
    expect(w.state.audits).toEqual(['LOAN_DISBURSED']);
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

  it('gives the claim back when nothing was sent', async () => {
    const w = world(base(), { sendFails: 'before' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow('rpc refused');
    expect(w.state.unclaimed).toBe(1);
    expect(w.state.loan?.status).toBe('ACCEPTED');
  });

  it('keeps the claim when the transfer was written down and its outcome is unknown', async () => {
    const w = world(base(), { sendFails: 'after' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    expect(w.state.unclaimed).toBe(0);
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xdis' });
  });

  it('on the next attempt, finds the money delivered and sends nothing more', async () => {
    const w = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }), { delivered: 500n });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('already');
    expect(w.state.sent).toEqual([]);
  });

  it('waits on a transfer that may still land, and sends again one that never will', async () => {
    const pending = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }), { standing: 'PENDING' });
    await expect(disburseLoan(pending.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    const failed = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }), { standing: 'FAILED' });
    expect(await disburseLoan(failed.d, 'd1', BUYER)).toBe('sent');
    expect(failed.state.sent).toEqual([[BUYER, 500n]]);
  });

  it('tells finalisation when the lender cannot pay an accepted loan', async () => {
    expect(await lenderShortfall(world(base(), { balance: 100n }).d, 'd1')).toEqual({ loanId: 'l1', needed: 500n, balance: 100n });
    expect(await lenderShortfall(world(base()).d, 'd1')).toBeNull();
    expect(await lenderShortfall(world(base({ status: 'REQUESTED' })).d, 'd1')).toBeNull();
    const off = world(base()); off.d.lender = null;
    expect(await lenderShortfall(off.d, 'd1')).toBe('disabled');
  });

  it('sends a written-down transfer the node never got again at its own nonce, so only one of the two can be mined', async () => {
    const w = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 3 }), { standing: 'PENDING', held: false });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.sent).toEqual([[BUYER, 500n]]);
    expect(w.state.nonces).toEqual([3]);
    expect(w.state.loan).toMatchObject({ disburseNonce: 3 });
  });

  it('sends a claimed loan with nothing written down, and a failed one, at a fresh nonce', async () => {
    const unrecorded = world(base({ status: 'DISBURSED' }));
    unrecorded.d.lender!.standing = async () => { throw new Error('nothing to ask about'); };
    expect(await disburseLoan(unrecorded.d, 'd1', BUYER)).toBe('sent');
    expect(unrecorded.state.nonces).toEqual([undefined]);
    const failed = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 3 }), { standing: 'FAILED' });
    await disburseLoan(failed.d, 'd1', BUYER);
    expect(failed.state.nonces).toEqual([undefined]);
  });

  it('does not send a claimed loan again when the lender is now short: refused and told', async () => {
    const w = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }), { standing: 'FAILED', balance: 10n });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanLenderShortError);
    expect(w.state.sent).toEqual([]);
    expect(w.state.audits).toEqual(['LOAN_LENDER_SHORT']);
  });

  it('fails closed on a claimed loan when lending is off: whether it was paid in cannot be checked', async () => {
    const w = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }));
    w.d.lender = null;
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LendingDisabledError);
  });

  it('fails closed when the lender transfers cannot be read', async () => {
    const w = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }));
    w.d.lender!.delivered = async () => { throw new Error('rpc down'); };
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow('rpc down');
    expect(w.state.sent).toEqual([]);
  });

  it('keeps the claim when a resend fails before it is written down: the earlier transfer is still on the loan', async () => {
    const w = world(base({ status: 'DISBURSED', disburseTx: '0xold', disburseNonce: 3 }), { standing: 'FAILED', sendFails: 'before' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow('rpc refused');
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xold' });
  });
});
