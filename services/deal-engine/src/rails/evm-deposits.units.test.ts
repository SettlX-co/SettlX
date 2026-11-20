import type { Checkpoint } from '@securex/core';
import { tokenUnits } from '@settlx/shared';
import { creditEvmDeposits, type EvmDepositDeps } from './evm-deposits';
import type { Credit } from './deposits';

const E18 = 10n ** 18n;

function deposit(n: number, accountRef: string, block: number, gross: bigint) {
  const fee = (gross * 20n) / 10_000n;
  return {
    args: { depositRef: `0xdep${n}`, accountRef, depositor: '0xwallet', gross, fee, net: gross - fee },
    blockNumber: block, transactionHash: `0xtx${n}`,
  };
}

function world(events: ReturnType<typeof deposit>[], toMirror?: EvmDepositDeps['toMirror']) {
  const minted: Array<{ to: string; amount: bigint }> = [];
  const credits: Credit[] = [];
  let cp: Checkpoint | null = null;
  const deps: EvmDepositDeps = {
    origin: { getBlockNumber: async () => 100, getBlock: async (n: number) => ({ hash: `h${n}` }) },
    escrow: {
      filters: { Deposited: () => ({}) },
      queryFilter: async (_f: unknown, from: number, to: number) => events.filter((e) => e.blockNumber >= from && e.blockNumber <= to),
    },
    confirmations: 3,
    startBlock: 10,
    originId: '0xorigin',
    cursor: { read: async () => cp, write: async (c) => { cp = c; } },
    intentFor: async (ref) => (ref === '0xrefA' ? { id: 'intentA', recipient: '0xBuyer' } : null),
    deposit: async (ref) => {
      const e = events.find((x) => x.args.depositRef === ref);
      return e ? { accountRef: e.args.accountRef, gross: e.args.gross, fee: e.args.fee, net: e.args.net } : null;
    },
    issueDeposit: async (to, amount) => { minted.push({ to, amount }); return { txHash: `0xmint${minted.length}` }; },
    recordCredit: async (c) => { credits.push(c); },
    sweep: async () => null,
    toMirror,
  };
  return { deps, minted, credits };
}

describe('deposits on a token with more decimals than the mirror', () => {
  const u = tokenUnits(18);

  it('mints the net in mirror units, rounded down, and files gross, fee and net in mirror units', async () => {
    const w = world([deposit(1, '0xrefA', 20, 1000n * E18 + 123n)], (v) => u.toMirror(v));
    await creditEvmDeposits(w.deps);
    // net in token units: 998 * 10^18 + 123; rounded down to mirror units: 998_000_000
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000_000n }]);
    expect(w.credits.map((c) => [c.intentId, c.gross, c.fee, c.net])).toEqual([['intentA', 1_000_000_000n, 2_000_000n, 998_000_000n]]);
  });

  it('mints nothing for a deposit worth less than one mirror unit, records it as a credit of nothing, and still credits the next one', async () => {
    const w = world([deposit(1, '0xrefA', 20, 10n ** 11n), deposit(2, '0xrefA', 30, E18)], async (v) => u.toMirror(v));
    await creditEvmDeposits(w.deps);
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000n }]);
    // Every deposit the chain holds has its record: the dust's says nothing was minted for it.
    expect(w.credits).toEqual([
      { intentId: 'intentA', depositRef: '0xdep1', gross: 0n, fee: 0n, net: 0n, mintTx: null },
      { intentId: 'intentA', depositRef: '0xdep2', gross: 1_000_000n, fee: 2_000n, net: 998_000n, mintTx: '0xmint1' },
    ]);
  });

  it('mints a 6-decimal token as recorded when no conversion is given', async () => {
    const w = world([deposit(1, '0xrefA', 20, 1_000_000_000n)]);
    await creditEvmDeposits(w.deps);
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000_000n }]);
  });

  it("files a 6-decimal deposit's fee exactly as the escrow recorded it", async () => {
    const gross = 1_234_567n;
    const w = world([deposit(1, '0xrefA', 20, gross)], (v) => tokenUnits(6).toMirror(v));
    await creditEvmDeposits(w.deps);
    const recorded = deposit(1, '0xrefA', 20, gross).args;
    expect(w.credits.map((c) => [c.gross, c.fee, c.net])).toEqual([[recorded.gross, recorded.fee, recorded.net]]);
    expect(w.credits[0].gross - w.credits[0].net).toBe(recorded.fee);
  });
});
