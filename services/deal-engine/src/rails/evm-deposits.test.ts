import type { Checkpoint } from '@securex/core';
import { creditEvmDeposits, type EvmDepositDeps } from './evm-deposits';
import type { Credit } from './deposits';

function deposit(n: number, accountRef: string, block: number, gross = 1_000_000_000n) {
  const fee = (gross * 20n) / 10_000n;
  return {
    args: { depositRef: `0xdep${n}`, accountRef, depositor: '0xwallet', gross, fee, net: gross - fee },
    blockNumber: block, transactionHash: `0xtx${n}`,
  };
}

function world(events: ReturnType<typeof deposit>[], head = 100) {
  const used = new Set<string>();
  const minted: Array<{ to: string; amount: bigint }> = [];
  const credits: Credit[] = [];
  let cp: Checkpoint | null = null;
  let sweeps = 0;
  const intents: Record<string, { id: string; recipient: string }> = {
    '0xrefA': { id: 'intentA', recipient: '0xBuyer' },
    '0xrefB': { id: 'intentB', recipient: '0xBuyer' },
  };
  const deps: EvmDepositDeps = {
    origin: { getBlockNumber: async () => head, getBlock: async (n: number) => ({ hash: `h${n}` }) },
    escrow: {
      filters: { Deposited: () => ({}) },
      queryFilter: async (_f: unknown, from: number, to: number) =>
        events.filter((e) => e.blockNumber >= from && e.blockNumber <= to),
    },
    confirmations: 3,
    startBlock: 10,
    originId: '0xorigin',
    cursor: { read: async () => cp, write: async (c) => { cp = c; } },
    intentFor: async (ref) => intents[ref] ?? null,
    deposit: async (ref) => {
      const e = events.find((x) => x.args.depositRef === ref);
      return e ? { accountRef: e.args.accountRef, gross: e.args.gross, fee: e.args.fee, net: e.args.net } : null;
    },
    issueDeposit: async (to, amount, _o, ref) => {
      if (used.has(ref)) return { txHash: null };
      used.add(ref);
      minted.push({ to, amount });
      return { txHash: `0xmint${minted.length}` };
    },
    recordCredit: async (c) => { if (!credits.some((x) => x.depositRef === c.depositRef)) credits.push(c); },
    sweep: async () => { sweeps++; return '0xsweep'; },
  };
  return { deps, minted, credits, sweeps: () => sweeps, rewind: () => { cp = null; } };
}

describe('Sepolia deposits', () => {
  it('mints what the escrow recorded as net, once, filed under each deposit', async () => {
    const w = world([deposit(1, '0xrefA', 20), deposit(2, '0xrefB', 30, 500_000_000n)]);
    expect(await creditEvmDeposits(w.deps)).toEqual({ minted: 2, swept: true });
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000_000n }, { to: '0xBuyer', amount: 499_000_000n }]);
    expect(w.credits.map((c) => [c.intentId, c.gross, c.fee, c.net])).toEqual([
      ['intentA', 1_000_000_000n, 2_000_000n, 998_000_000n],
      ['intentB', 500_000_000n, 1_000_000n, 499_000_000n],
    ]);
    w.rewind();
    await creditEvmDeposits(w.deps);
    expect(w.minted).toHaveLength(2);
  });

  it('passes over a reference nobody opened, and still credits the next deposit', async () => {
    const w = world([deposit(1, '0xstranger', 20), deposit(2, '0xrefA', 30)]);
    await creditEvmDeposits(w.deps);
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000_000n }]);
  });

  it('waits for the confirmation depth', async () => {
    const w = world([deposit(1, '0xrefA', 99)], 100);
    await creditEvmDeposits(w.deps);
    expect(w.minted).toEqual([]);
  });
});
