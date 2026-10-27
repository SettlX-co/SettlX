import type { StellarPayment } from '@securex/core';
import { creditStellarDeposits, type Credit, type DepositDeps, type UnsweptCredit } from './deposits';
import { runWithdrawals, type WithdrawalDeps, type WithdrawalRow } from './withdrawals';

const ASSET = { code: 'USDC', issuer: 'GISSUER' };
const ACCOUNT = 'GDEPOSIT';

function payment(n: number, over: Partial<StellarPayment> = {}): StellarPayment {
  return {
    pagingToken: String(n), id: `op${n}`, txHash: `tx${n}`, from: 'GBUYER', to: ACCOUNT,
    assetCode: 'USDC', assetIssuer: 'GISSUER', amount: '100.0000000', memo: null, memoType: null, ...over,
  };
}

/** A fake world: one deposit account, a chain that refuses a reused reference, a credits table. */
function depositWorld(payments: StellarPayment[]) {
  const used = new Set<string>();
  const minted: Array<{ to: string; amount: bigint }> = [];
  const credits = new Map<string, Credit & { id: string; sweptTx?: string }>();
  const sweeps: UnsweptCredit[] = [];
  let cursor: string | null = null;
  const deps: DepositDeps = {
    open: async () => [{ id: 'dep1', account: ACCOUNT, recipient: '0xBuyer', origin: '0xorigin', cursor }],
    saveCursor: async (_id, c) => { cursor = c; },
    source: () => ({ since: async (c) => payments.filter((p) => c === null || Number(p.pagingToken) > Number(c)) }),
    issueDeposit: async (to, amount, _origin, ref) => {
      if (used.has(ref)) return { txHash: null };
      used.add(ref);
      minted.push({ to, amount });
      return { txHash: `0xmint${minted.length}` };
    },
    recordCredit: async (c) => { if (!credits.has(c.depositRef)) credits.set(c.depositRef, { ...c, id: `c${credits.size}` }); },
    unswept: async () => [...credits.values()].filter((c) => !c.sweptTx).map((c) => ({ ...c, account: ACCOUNT })),
    sweep: async (c) => { sweeps.push(c); return `sweep-${c.depositRef.slice(0, 8)}`; },
    markSwept: async (id, tx) => { for (const c of credits.values()) if (c.id === id) c.sweptTx = tx; },
    asset: ASSET, networkId: 'Test SDF Network ; September 2015', decimals: 6,
  };
  return { deps, minted, credits, sweeps, resetCursor: () => { cursor = null; } };
}

describe('Stellar deposits', () => {
  it('mints a payment once, less 0.2%, to the deposit\'s recipient, and sweeps it once', async () => {
    const w = depositWorld([payment(1)]);
    expect(await creditStellarDeposits(w.deps)).toEqual({ minted: 1, swept: 1 });
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 99_800_000n }]);
    const [c] = [...w.credits.values()];
    expect([c.gross, c.fee, c.net]).toEqual([100_000_000n, 200_000n, 99_800_000n]);

    // A second run, even one that forgot its cursor, mints and sweeps nothing more.
    w.resetCursor();
    expect(await creditStellarDeposits(w.deps)).toEqual({ minted: 0, swept: 0 });
    expect(w.minted).toHaveLength(1);
    expect(w.sweeps).toHaveLength(1);
  });

  it('ignores a payment in the wrong asset, and the account\'s own sweeps', async () => {
    const w = depositWorld([
      payment(1, { assetIssuer: 'GSOMEONEELSE' }),
      payment(2, { from: ACCOUNT, to: 'GTREASURY' }),
      payment(3, { amount: '10.0000000' }),
    ]);
    await creditStellarDeposits(w.deps);
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 9_980_000n }]);
  });

  it('records a credit whose mint landed before a crash, without minting again', async () => {
    const w = depositWorld([payment(1)]);
    const realRecord = w.deps.recordCredit;
    w.deps.recordCredit = async () => { throw new Error('crash'); };
    await creditStellarDeposits(w.deps);
    expect(w.credits.size).toBe(0);
    w.deps.recordCredit = realRecord;
    await creditStellarDeposits(w.deps);
    expect(w.minted).toHaveLength(1);
    expect(w.credits.size).toBe(1);
  });
});

function withdrawal(over: Partial<WithdrawalRow> = {}): WithdrawalRow {
  return {
    id: 'w1', status: 'REQUESTED', holder: '0xSeller', destination: 'GDEST',
    gross: 50_000_000n, net: 49_900_000n, fee: 100_000n, redemptionRef: '0xref',
    permitDeadline: BigInt(Math.floor(Date.now() / 1000) + 3600), permitSignature: '0xsig', ...over,
  };
}

function withdrawalWorld(rows: WithdrawalRow[], treasury = 1_000_000_000n) {
  const calls: string[] = [];
  const state = new Map(rows.map((r) => [r.id, { ...r } as WithdrawalRow & { error?: string | null; payTx?: string }]));
  const deps: WithdrawalDeps = {
    pending: async () => [...state.values()].filter((r) => r.status === 'REQUESTED' || r.status === 'BURNED'),
    burn: async (w) => { calls.push(`burn ${w.id}`); return { txHash: '0xburn' }; },
    pay: async (w) => { calls.push(`pay ${w.id}`); return 'paytx'; },
    treasuryBalance: async () => treasury,
    update: async (id, patch) => { Object.assign(state.get(id)!, patch); },
  };
  return { deps, calls, state };
}

describe('Stellar withdrawals', () => {
  it('burns, then pays, and a second run does nothing', async () => {
    const w = withdrawalWorld([withdrawal()]);
    expect(await runWithdrawals(w.deps)).toEqual({ burned: 1, paid: 1, failed: 0 });
    expect(w.calls).toEqual(['burn w1', 'pay w1']);
    expect(w.state.get('w1')!.status).toBe('PAID');
    await runWithdrawals(w.deps);
    expect(w.calls).toHaveLength(2);
  });

  it('after a crash between burn and pay, only pays', async () => {
    const w = withdrawalWorld([withdrawal({ status: 'BURNED' })]);
    await runWithdrawals(w.deps);
    expect(w.calls).toEqual(['pay w1']);
  });

  it('keeps retrying a payment whose burn is done', async () => {
    const w = withdrawalWorld([withdrawal()]);
    w.deps.pay = async () => { throw new Error('horizon down'); };
    await runWithdrawals(w.deps);
    expect(w.state.get('w1')!.status).toBe('BURNED');
    expect(w.state.get('w1')!.error).toMatch(/horizon down/);
  });

  it('marks a payout STUCK after repeated failures, and stops retrying it', async () => {
    const w = withdrawalWorld([withdrawal({ status: 'BURNED', attempts: 19 } as any)]);
    w.deps.pay = async () => { throw new Error('horizon down'); };
    expect(await runWithdrawals(w.deps)).toEqual({ burned: 0, paid: 0, failed: 0, stuck: 1 });
    expect(w.state.get('w1')!.status).toBe('STUCK');
    await runWithdrawals(w.deps);
    expect(w.state.get('w1')!.status).toBe('STUCK');
  });

  it('marks a payout STUCK at once when the destination cannot receive', async () => {
    const w = withdrawalWorld([withdrawal()]);
    w.deps.pay = async () => { throw new Error('tx_failed: op_no_trust'); };
    await runWithdrawals(w.deps);
    expect(w.state.get('w1')!.status).toBe('STUCK');
    expect(w.calls).toEqual(['burn w1']);
  });

  it('burns at once, and pays only once the hot wallet can', async () => {
    const w = withdrawalWorld([withdrawal()], 10n);
    await runWithdrawals(w.deps);
    expect(w.calls).toEqual(['burn w1']);
    expect(w.state.get('w1')!.status).toBe('BURNED');
  });

  it('fails, taking nothing, when the permit has expired or the burn is refused', async () => {
    const w = withdrawalWorld([
      withdrawal({ id: 'old', permitDeadline: 1n }),
      withdrawal({ id: 'refused' }),
    ]);
    w.deps.burn = async () => { throw new Error('NoBackingOnOrigin'); };
    expect(await runWithdrawals(w.deps)).toEqual({ burned: 0, paid: 0, failed: 2 });
    expect(w.state.get('old')!.error).toMatch(/expired/);
    expect(w.state.get('refused')!.error).toMatch(/NoBackingOnOrigin/);
  });
});
