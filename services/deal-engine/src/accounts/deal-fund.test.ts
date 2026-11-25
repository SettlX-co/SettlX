import { DEAL_FUND_RECHECK_MS, DealFundMismatchError, DealFundUnconfirmedError, fundDealFromAccount, type DealFundSteps } from './deal-fund';

/**
 * The buyer's account funding a deal (securex/runtime.ts fundFromAccount): one
 * DEAL_FUND debit per deal, then the hot wallet's transfer, written on that
 * debit before it is broadcast. A retry resolves the transfer written down
 * before it sends anything, so the buyer's part is sent at most once per debit,
 * and never for another amount than the one debited.
 */
type Sent = { tx: string; nonce: number };

function account(debitedBefore: bigint | null, opts: {
  sent?: Sent | null;
  /** What each hot-wallet transaction paid the deal address. */
  paid?: Record<string, bigint>;
  standing?: Array<'MINED' | 'PENDING' | 'FAILED'>;
  transferFails?: 'before' | 'after';
  /** A transfer that lands while the retry waits. */
  landsOnPause?: string;
  recordLost?: boolean;
} = {}) {
  const standings = [...(opts.standing ?? ['MINED'])];
  const state = {
    debited: debitedBefore, sent: opts.sent ?? null, debits: [] as bigint[], broadcast: [] as bigint[],
    records: [] as Array<[Sent, string | null]>, pauses: [] as number[], paid: { ...(opts.paid ?? {}) },
  };
  const steps: DealFundSteps = {
    debited: async () => state.debited,
    debit: async (amount) => { state.debits.push(amount); if (state.debited === null) state.debited = amount; },
    sent: async () => state.sent,
    paid: async (tx) => state.paid[tx] ?? 0n,
    standing: async () => (standings.length > 1 ? standings.shift()! : standings[0]),
    record: async (s, previous) => {
      if (opts.recordLost || (state.sent?.tx ?? null) !== previous) throw new Error('taken over: not sent');
      state.records.push([s, previous]);
      state.sent = s;
    },
    transfer: async (amount, record) => {
      if (opts.transferFails === 'before') throw new Error('the node refused it');
      const s = { tx: `0xfund${state.records.length + 1}`, nonce: 40 + state.records.length };
      await record(s);
      if (opts.transferFails === 'after') throw new Error('no receipt yet');
      state.broadcast.push(amount);
    },
    pause: async (ms) => {
      state.pauses.push(ms);
      if (opts.landsOnPause) state.paid[opts.landsOnPause] = 1100n;
    },
  };
  return { steps, state };
}

describe('funding a deal from the buyer\'s account', () => {
  it('debits what is missing once, writes the transfer on the debit, then broadcasts it', async () => {
    const a = account(null);
    await fundDealFromAccount(a.steps, 1100n);
    expect(a.state.debits).toEqual([1100n]);
    expect(a.state.records).toEqual([[{ tx: '0xfund1', nonce: 40 }, null]]);
    expect(a.state.broadcast).toEqual([1100n]);
  });

  it('on a retry of the same amount with nothing written down, only sends the transfer', async () => {
    const a = account(1100n);
    await fundDealFromAccount(a.steps, 1100n);
    expect(a.state.debits).toEqual([]);
    expect(a.state.broadcast).toEqual([1100n]);
  });

  it('refuses, transferring nothing, when the deal was debited for another amount', async () => {
    const a = account(1100n);
    await expect(fundDealFromAccount(a.steps, 600n)).rejects.toBeInstanceOf(DealFundMismatchError);
    expect(a.state.broadcast).toEqual([]);
    expect(a.state.debits).toEqual([]);
  });

  // The review's cross-attempt case: an attempt with no loan debits the whole 1100 and its transfer fails; a loan of
  // 500 is accepted after; the next attempt would bring 600. The account must not pay 1100 for 600.
  it('across attempts: a debit of 1100 whose transfer failed is not taken as paying the 600 a loan leaves', async () => {
    const first = account(null, { transferFails: 'before' });
    await expect(fundDealFromAccount(first.steps, 1100n)).rejects.toThrow(/refused/);
    const second = account(first.state.debited);
    await expect(fundDealFromAccount(second.steps, 600n)).rejects.toThrow(/1100.*600|600.*1100/);
    expect(second.state.broadcast).toEqual([]);
  });

  it('refuses when another debit of a different amount landed in between', async () => {
    const a = account(null);
    a.steps.debit = async () => { a.state.debited = 999n; };
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toBeInstanceOf(DealFundMismatchError);
    expect(a.state.broadcast).toEqual([]);
  });

  it('is never broadcast when the transfer cannot be written on the debit', async () => {
    const a = account(null, { recordLost: true });
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toThrow(/not sent/);
    expect(a.state.broadcast).toEqual([]);
  });

  it('says the outcome is unknown when the transfer was written down and then failed', async () => {
    const a = account(null, { transferFails: 'after' });
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toBeInstanceOf(DealFundUnconfirmedError);
    expect(a.state.sent).toEqual({ tx: '0xfund1', nonce: 40 });
  });

  // The controller's case: the first attempt's transfer was broadcast and its receipt timed out; a retry before it is
  // mined reads the deal address empty. It must wait on that transfer, never send the same money again.
  it('on a retry before the written-down transfer is mined, sends nothing and waits on it', async () => {
    const a = account(1100n, { sent: { tx: '0xfund1', nonce: 40 }, standing: ['PENDING'] });
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toBeInstanceOf(DealFundUnconfirmedError);
    expect(a.state.broadcast).toEqual([]);
    expect(a.state.records).toEqual([]);
  });

  it('fails closed when the written-down transfer paid the deal address and the funding still finds it short', async () => {
    const a = account(1100n, { sent: { tx: '0xfund1', nonce: 40 }, paid: { '0xfund1': 1100n } });
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toThrow(/already/);
    expect(a.state.broadcast).toEqual([]);
  });

  it('fails closed on a written-down transfer mined without paying the deal address', async () => {
    const a = account(1100n, { sent: { tx: '0xfund1', nonce: 40 }, standing: ['MINED'] });
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toThrow(/did not pay/);
    expect(a.state.broadcast).toEqual([]);
  });

  it('sends again a transfer that can never land, after reading its receipt once more, replacing it on the debit', async () => {
    const a = account(1100n, { sent: { tx: '0xold', nonce: 39 }, standing: ['FAILED'] });
    await fundDealFromAccount(a.steps, 1100n);
    expect(a.state.pauses).toEqual([DEAL_FUND_RECHECK_MS]);
    expect(a.state.records).toEqual([[{ tx: '0xfund1', nonce: 40 }, '0xold']]);
    expect(a.state.broadcast).toEqual([1100n]);
  });

  it('does not send again when the failed-looking transfer landed while it waited', async () => {
    const a = account(1100n, { sent: { tx: '0xold', nonce: 39 }, standing: ['FAILED'], landsOnPause: '0xold' });
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toThrow(/already/);
    expect(a.state.broadcast).toEqual([]);
  });

  it('waits on a transfer that no longer reads FAILED after the pause', async () => {
    const a = account(1100n, { sent: { tx: '0xold', nonce: 39 }, standing: ['FAILED', 'PENDING'] });
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toBeInstanceOf(DealFundUnconfirmedError);
    expect(a.state.broadcast).toEqual([]);
  });

  it('fails closed when the written-down transfer cannot be read', async () => {
    const a = account(1100n, { sent: { tx: '0xfund1', nonce: 40 } });
    a.steps.paid = async () => { throw new Error('rpc down'); };
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toThrow('rpc down');
    expect(a.state.broadcast).toEqual([]);
  });
});
