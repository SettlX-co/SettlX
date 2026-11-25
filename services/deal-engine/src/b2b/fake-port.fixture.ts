import type { Entry } from '../accounts/ledger';
import type { WireOrderRow } from '../fiat/payouts';
import { allocate, type B2bSplitPort, type SplitContext } from './split';
import type { WithdrawalInsert } from './tx-writes';
import type { TxSink } from './writers';

/**
 * An in-memory stand-in for the repository's split (deal.repository.ts splitCollection) and its database writes,
 * for the pass tests. It keeps the same rules: a transfer is split once (marked used even when it all went to the
 * held money), what the link held is allocated with it, DUE rows are paid in seq order, the trader only when none
 * is left unpaid, and the writers do the writing. A test fixture: `*.fixture.ts` is left out of the build
 * (tsconfig.json) and is no test suite of its own.
 */
export function fakeSplitPort(ctx: SplitContext) {
  const credits: Entry[] = [];
  const withdrawals: WithdrawalInsert[] = [];
  const wires: WireOrderRow[] = [];
  const sink: TxSink = {
    credit: async (_tx, e) => { if (credits.some((c) => c.kind === e.kind && c.ref === e.ref)) return false; credits.push(e); return true; },
    hasEntry: async (_tx, kind, ref) => credits.some((c) => c.kind === kind && c.ref === ref),
    insertWithdrawal: async (_tx, row) => {
      if (withdrawals.some((w) => w.collectRef === row.collectRef)) return null;
      withdrawals.push(row);
      return `w-${withdrawals.length}`;
    },
    withdrawalRecorded: async (_tx, ref) => withdrawals.some((w) => w.collectRef === ref),
    insertWireOrder: async (_tx, row) => {
      if (wires.some((w) => w.collectRef === row.collectRef)) return null;
      wires.push(row);
      return `o-${wires.length}`;
    },
    wireOrderRecorded: async (_tx, ref) => wires.some((w) => w.collectRef === ref),
  };
  const state: SplitContext = { ...ctx, due: [...ctx.due], splitRefs: [...ctx.splitRefs] };
  const tx = {} as any;
  const port: B2bSplitPort = {
    context: async () => ({ ...state, due: [...state.due], splitRefs: [...state.splitRefs] }),
    split: async (_saleId, t, w) => {
      if (state.splitRefs.includes(t.ref) || await w.recorded(tx)) return null;
      const plan = allocate(t.amount + state.held, state.due);
      for (const row of plan.paid) {
        await w.supplier(tx, row);
        state.due = state.due.filter((r) => r.id !== row.id);
      }
      if (plan.trader > 0n) await w.trader(tx, plan.trader);
      state.held = plan.held;
      state.splitRefs.push(t.ref);
      return plan;
    },
  };
  return { port, sink, state, credits, withdrawals, wires };
}
