import { DealFundMismatchError, fundDealFromAccount, type DealFundSteps } from './deal-fund';

/**
 * The buyer's account funding a deal (securex/runtime.ts fundFromAccount): one
 * DEAL_FUND debit per deal, then the hot wallet's transfer. A retry completes
 * the transfer of the very amount debited, and refuses any other amount.
 */
function account(debitedBefore: bigint | null, opts: { transferFails?: boolean } = {}) {
  const state = { debited: debitedBefore, debits: [] as bigint[], transfers: [] as bigint[] };
  const steps: DealFundSteps = {
    debited: async () => state.debited,
    debit: async (amount) => { state.debits.push(amount); if (state.debited === null) state.debited = amount; },
    transfer: async (amount) => {
      if (opts.transferFails) throw new Error('the hot wallet send failed');
      state.transfers.push(amount);
    },
  };
  return { steps, state };
}

describe('funding a deal from the buyer\'s account', () => {
  it('debits what is missing once, then transfers it', async () => {
    const a = account(null);
    await fundDealFromAccount(a.steps, 1100n);
    expect(a.state.debits).toEqual([1100n]);
    expect(a.state.transfers).toEqual([1100n]);
  });

  it('on a retry of the same amount, only completes the transfer', async () => {
    const a = account(1100n);
    await fundDealFromAccount(a.steps, 1100n);
    expect(a.state.debits).toEqual([]);
    expect(a.state.transfers).toEqual([1100n]);
  });

  it('refuses, transferring nothing, when the deal was debited for another amount', async () => {
    const a = account(1100n);
    await expect(fundDealFromAccount(a.steps, 600n)).rejects.toBeInstanceOf(DealFundMismatchError);
    expect(a.state.transfers).toEqual([]);
    expect(a.state.debits).toEqual([]);
  });

  // The review's cross-attempt case: an attempt with no loan debits the whole 1100 and its transfer fails; a loan of
  // 500 is accepted after; the next attempt would bring 600. The account must not pay 1100 for 600.
  it('across attempts: a debit of 1100 whose transfer failed is not taken as paying the 600 a loan leaves', async () => {
    const first = account(null, { transferFails: true });
    await expect(fundDealFromAccount(first.steps, 1100n)).rejects.toThrow(/hot wallet/);
    const second = account(first.state.debited);
    await expect(fundDealFromAccount(second.steps, 600n)).rejects.toThrow(/1100.*600|600.*1100/);
    expect(second.state.transfers).toEqual([]);
  });

  it('refuses when another debit of a different amount landed in between', async () => {
    const a = account(null);
    a.steps.debit = async () => { a.state.debited = 999n; };
    await expect(fundDealFromAccount(a.steps, 1100n)).rejects.toBeInstanceOf(DealFundMismatchError);
    expect(a.state.transfers).toEqual([]);
  });
});
