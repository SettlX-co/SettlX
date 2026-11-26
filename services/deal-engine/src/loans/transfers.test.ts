import { REPAY_RECHECK_MS, settleRepaymentTransfers, STALE_CLAIM_MS, type RepayTransferDeps } from './transfers';
import type { LoanRepayment } from './types';

const T = 1_800_000_000_000;
function row(over: Partial<LoanRepayment> = {}): LoanRepayment {
  return {
    id: 'r1', loanId: 'l1', amount: 480n, interestPart: 3n, principalPart: 477n, excess: 0n, source: 'DEAL_RETURN', ref: 'loan:x',
    transfer: 'QUEUED', tx: null, txNonce: null, claim: null, claimedAt: null, createdAt: new Date(T), ...over,
  };
}
type Standing = 'MINED' | 'PENDING' | 'FAILED';
function world(rows: LoanRepayment[], opts: { send?: 'ok' | 'before' | 'after'; standing?: Standing | Standing[] } = {}) {
  const log: string[] = [];
  const standings = Array.isArray(opts.standing) ? [...opts.standing] : null;
  const d: RepayTransferDeps = {
    pending: async () => rows,
    claim: async (id) => { log.push(`claim ${id}`); return 'c1'; },
    record: async (id, claim, s) => { log.push(`record ${id} ${claim} ${s.tx}`); },
    done: async (id) => { log.push(`done ${id}`); },
    requeue: async (id) => { log.push(`requeue ${id}`); },
    standing: async () => (standings ? standings.shift()! : (opts.standing as Standing | undefined) ?? 'MINED'),
    send: async (amount, record) => {
      if (opts.send === 'before') throw new Error('refused');
      await record({ tx: '0xt', nonce: 3 });
      if (opts.send === 'after') throw new Error('no receipt');
      log.push(`sent ${amount}`);
      return '0xt';
    },
    pause: async (ms) => { log.push(`pause ${ms}`); },
    now: () => T + STALE_CLAIM_MS + 1,
    log: () => {},
  };
  return { d, log };
}
const sending = (over: Partial<LoanRepayment> = {}) =>
  row({ transfer: 'SENDING', tx: '0xt', txNonce: 3, claim: 'c1', claimedAt: new Date(T), ...over });

describe("the hot wallet's transfers to the lender wallet", () => {
  it('claims a queued repayment, writes its transfer down, sends it, and marks it done', async () => {
    const w = world([row()]);
    expect(await settleRepaymentTransfers(w.d)).toBe(1);
    expect(w.log).toEqual(['claim r1', 'record r1 c1 0xt', 'sent 480', 'done r1']);
  });
  it('queues it again when nothing was broadcast', async () => {
    const w = world([row()], { send: 'before' });
    expect(await settleRepaymentTransfers(w.d)).toBe(0);
    expect(w.log).toEqual(['claim r1', 'requeue r1']);
  });
  it('leaves it SENDING when it was written down and its outcome is unknown', async () => {
    const w = world([row()], { send: 'after' });
    await settleRepaymentTransfers(w.d);
    expect(w.log).toEqual(['claim r1', 'record r1 c1 0xt']);
  });
  it('settles a SENDING one from the chain: mined is done, failed is queued again, pending waits', async () => {
    expect((await (async () => { const w = world([sending()], { standing: 'MINED' }); await settleRepaymentTransfers(w.d); return w.log; })())).toEqual(['done r1']);
    expect((await (async () => { const w = world([sending()], { standing: 'FAILED' }); await settleRepaymentTransfers(w.d); return w.log; })()))
      .toEqual([`pause ${REPAY_RECHECK_MS}`, 'requeue r1']);
    expect((await (async () => { const w = world([sending()], { standing: 'PENDING' }); await settleRepaymentTransfers(w.d); return w.log; })())).toEqual([]);
  });
  it('frees a claim that never wrote a transfer down once it is stale', async () => {
    const w = world([row({ transfer: 'SENDING', claim: 'c0', claimedAt: new Date(T) })]);
    await settleRepaymentTransfers(w.d);
    expect(w.log).toEqual(['requeue r1']);
  });

  // As the disbursement's (loans/disburse.ts): a receipt the node shows a moment after the nonce it took is never
  // read as FAILED, so the repayment is never sent to the lender twice.
  it('reads a FAILED transfer once more after a pause, and marks it done when it was mined after all', async () => {
    const w = world([sending()], { standing: ['FAILED', 'MINED'] });
    expect(await settleRepaymentTransfers(w.d)).toBe(1);
    expect(w.log).toEqual([`pause ${REPAY_RECHECK_MS}`, 'done r1']);
  });
  it('waits on a FAILED transfer that reads pending once more', async () => {
    const w = world([sending()], { standing: ['FAILED', 'PENDING'] });
    await settleRepaymentTransfers(w.d);
    expect(w.log).toEqual([`pause ${REPAY_RECHECK_MS}`]);
  });
  it('leaves a claim that is not stale yet alone', async () => {
    const w = world([row({ transfer: 'SENDING', claim: 'c0', claimedAt: new Date(T + 2) })]);
    await settleRepaymentTransfers(w.d);
    expect(w.log).toEqual([]);
  });

  it("settles each SENDING one under its own claim, so another pass's newer claim is never undone", async () => {
    const seen: Array<[string, string, string | null]> = [];
    const w = world([sending({ id: 'a' }), sending({ id: 'b', claim: 'c9' })], { standing: ['MINED', 'FAILED', 'FAILED'] });
    w.d.done = async (id, claim) => { seen.push(['done', id, claim]); };
    w.d.requeue = async (id, claim) => { seen.push(['requeue', id, claim]); };
    await settleRepaymentTransfers(w.d);
    expect(seen).toEqual([['done', 'a', 'c1'], ['requeue', 'b', 'c9']]);
  });

  it('goes on to the next repayment when one fails', async () => {
    const w = world([row({ id: 'r1' }), row({ id: 'r2' })]);
    w.d.claim = async (id) => { if (id === 'r1') throw new Error('db down'); w.log.push(`claim ${id}`); return 'c1'; };
    expect(await settleRepaymentTransfers(w.d)).toBe(1);
    expect(w.log).toEqual(['claim r2', 'record r2 c1 0xt', 'sent 480', 'done r2']);
  });
});
