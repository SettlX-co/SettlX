import type { Log, VerifiedChain } from './deposits';
import {
  abandonConflictedBitcoinPayment, abandonUnsignedBitcoinPayment, type BitcoinPaymentDeps, type ConflictedWithdrawalPatch,
} from './payments';
import { abandonBitcoinSweep, type SweepStore } from './sweep';

/**
 * What an operator does to the Bitcoin rail by hand, and what the payment
 * watch writes back to a withdrawal row. Each operator action runs under the
 * rail's pass lock (tick.ts BITCOIN_PASS_LOCK_NAMESPACE, the lock the deposit,
 * sweep, withdrawal and payment passes hold), so it never races a pass, and
 * answers exactly what happened or why nothing did. The routes are thin
 * (server.ts /v1/rails/bitcoin/...).
 */

/** The withdrawal row as these need it. */
export interface BitcoinWithdrawalRow { id: string; network: string; status: string; payTx: string | null }

export interface BitcoinWithdrawalRows {
  byRedemptionRef(ref: string): Promise<BitcoinWithdrawalRow | null>;
  update(id: string, patch: { status?: 'PAID' | 'STUCK'; payTx?: string; error?: string | null }): Promise<void>;
}

/**
 * The payment watch's `recordPayTx`: the version that confirmed is the row's
 * pay_tx (a replacement may be the one). A row that went STUCK while its
 * payment was signed (the runner gave up on a node that kept refusing a
 * broadcast; HELD, for a public payout) or that an operator put back to BURNED
 * is PAID once it confirms.
 * A RETURNED row whose payment confirms was paid twice: raised, not changed.
 */
export function bitcoinPayTxRecorder(rows: BitcoinWithdrawalRows, log: Log, alert: Log = log) {
  return async (redemptionRef: string, txid: string): Promise<void> => {
    const w = await rows.byRedemptionRef(redemptionRef);
    if (!w) {
      alert('bitcoin: a payment confirmed for a redemption reference no withdrawal carries', { redemptionRef, txid });
      return;
    }
    if (w.status === 'PAID') {
      if (w.payTx !== txid) await rows.update(w.id, { payTx: txid });
      return;
    }
    if (w.status === 'STUCK' || w.status === 'HELD' || w.status === 'BURNED') {
      await rows.update(w.id, { status: 'PAID', payTx: txid, error: null });
      log(`bitcoin ${w.network}: a ${w.status} withdrawal's payment confirmed: PAID`, { withdrawalId: w.id, txid });
      return;
    }
    alert(`bitcoin ${w.network}: a payment confirmed for a withdrawal that is ${w.status}: an operator must look (a RETURNED one was paid twice)`, {
      withdrawalId: w.id, redemptionRef, txid,
    });
  };
}

/** An operator route's answer: its HTTP status and body. */
export interface OperatorAnswer { status: number; body: Record<string, unknown> }

export interface BitcoinOperatorDeps {
  network: string;
  /** Run under the rail's pass lock, or not at all (withPassLock). */
  lock: <T>(fn: () => Promise<T>) => Promise<{ ran: true; value: T } | { ran: false }>;
  /** The explorer, every URL verified on the network's genesis block. */
  chain: () => Promise<VerifiedChain>;
  /** The payment passes' dependencies on that chain. */
  payments: (chain: VerifiedChain) => BitcoinPaymentDeps;
  sweeps: SweepStore;
  rows: BitcoinWithdrawalRows;
  log: Log;
  alert: Log;
}

const BUSY: OperatorAnswer = {
  status: 409,
  body: { error: 'a Bitcoin pass is running on this rail: nothing was changed; try again once it ends', code: 'BITCOIN_PASS_RUNNING' },
};

async function locked(d: BitcoinOperatorDeps, fn: () => Promise<OperatorAnswer>): Promise<OperatorAnswer> {
  const r = await d.lock(fn);
  return r.ran ? r.value : BUSY;
}

/** What the routes take: a sweep id is a uuid (bitcoin_sweeps.id), a redemption reference 0x and 64 hex digits. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REDEMPTION_REF = /^0x[0-9a-fA-F]{64}$/;
const BAD_SWEEP_ID: OperatorAnswer = { status: 400, body: { error: 'the sweep id must be a uuid' } };
const BAD_REF: OperatorAnswer = { status: 400, body: { error: 'the redemption reference must be 0x and 64 hex digits' } };
/** The answer to a malformed parameter, or null: asked before the passkey ceremony, which is bound to it. */
export const sweepIdRefusal = (id: string): OperatorAnswer | null => (UUID.test(id) ? null : BAD_SWEEP_ID);
export const redemptionRefRefusal = (ref: string): OperatorAnswer | null => (REDEMPTION_REF.test(ref) ? null : BAD_REF);

const outcome = (abandoned: boolean, reason: string, extra: Record<string, unknown> = {}): OperatorAnswer => (abandoned
  ? { status: 200, body: { ok: true, abandoned: true, reason, ...extra } }
  : { status: 409, body: { error: reason, code: 'NOT_ABANDONED', abandoned: false, ...extra } });

/** Give up the open sweep the chain shows nowhere (sweep.ts abandonBitcoinSweep): its deposits are free for the next. */
export function abandonSweepAsOperator(d: BitcoinOperatorDeps, sweepId: string): Promise<OperatorAnswer> {
  const bad = sweepIdRefusal(sweepId);
  if (bad) return Promise.resolve(bad);
  return locked(d, async () => {
    const r = await abandonBitcoinSweep({ network: d.network, chain: await d.chain(), store: d.sweeps, log: d.alert }, sweepId);
    return outcome(r.abandoned, r.reason, { sweepId });
  });
}

/** The withdrawal of `ref` on this rail, or the answer that refuses it. */
async function rowOf(d: BitcoinOperatorDeps, ref: string, allowed: readonly string[]): Promise<BitcoinWithdrawalRow | OperatorAnswer> {
  const w = await d.rows.byRedemptionRef(ref);
  if (!w || w.network !== d.network) {
    return { status: 404, body: { error: `no withdrawal on ${d.network} carries that redemption reference` } };
  }
  if (!allowed.includes(w.status)) {
    return {
      status: 409,
      body: { error: `the withdrawal is ${w.status}: this applies only to one that is ${allowed.join(' or ')}`, code: 'WRONG_WITHDRAWAL_STATUS', withdrawalId: w.id },
    };
  }
  return w;
}
const isAnswer = (x: BitcoinWithdrawalRow | OperatorAnswer): x is OperatorAnswer => 'body' in x;

/**
 * Give up a STUCK withdrawal's payment while it is only PLANNED (nothing
 * signed was stored, payments.ts abandonUnsignedBitcoinPayment): its coins
 * are released and findPayment then says unpaid, so it can be retried or
 * returned. Only for a STUCK row: a row the runner still works on keeps its
 * plan. A HELD one (a public payout) is such a row: it is retried every few
 * minutes from its plan, and planned again in place when its coins are gone.
 */
export function abandonUnsignedAsOperator(d: BitcoinOperatorDeps, redemptionRef: string): Promise<OperatorAnswer> {
  const bad = redemptionRefRefusal(redemptionRef);
  if (bad) return Promise.resolve(bad);
  return locked(d, async () => {
    const w = await rowOf(d, redemptionRef, ['STUCK']);
    if (isAnswer(w)) return w;
    const r = await abandonUnsignedBitcoinPayment({ store: d.payments(await d.chain()).store }, redemptionRef);
    return outcome(r.abandoned, r.reason, { withdrawalId: w.id });
  });
}

/** A withdrawal whose payment was found already ABANDONED_CONFLICTED is moved to STUCK with this error. */
export const CONFLICTED_ERROR = 'the Bitcoin payment can never confirm (proven and abandoned by an operator): retry pays it afresh';

/**
 * Give up a signed payment the chain proves can never confirm (payments.ts
 * abandonConflictedBitcoinPayment) and move its withdrawal to STUCK, so an
 * operator can retry it (paid afresh) or return it. Only for a row that is
 * PAID (Bitcoin rows are PAID at broadcast), BURNED or already STUCK, or HELD
 * (a public payout, where an account's is STUCK).
 *
 * The payment is abandoned first and its row patched second; if the patch
 * fails (or the process dies between them), calling it again finds the
 * payment ABANDONED_CONFLICTED and applies the patch then (`already: true`).
 */
export function abandonConflictedAsOperator(d: BitcoinOperatorDeps, redemptionRef: string): Promise<OperatorAnswer> {
  const bad = redemptionRefRefusal(redemptionRef);
  if (bad) return Promise.resolve(bad);
  return locked(d, async () => {
    const w = await rowOf(d, redemptionRef, ['PAID', 'BURNED', 'HELD', 'STUCK']);
    if (isAnswer(w)) return w;
    const deps = { ...d.payments(await d.chain()), log: d.log, alert: d.alert };
    const record = await deps.store.byRef(redemptionRef);
    if (record && record.withdrawalId !== w.id) {
      return { status: 409, body: { error: `the payment record names withdrawal ${record.withdrawalId}, not ${w.id}: nothing was changed`, code: 'NOT_ABANDONED', abandoned: false } };
    }
    // Re-run safe: the payment was already proven dead and abandoned (a run whose row update failed, or a second
    // press). Its row is moved to STUCK now if it still says PAID, BURNED or HELD; once STUCK, nothing changes.
    if (record?.state === 'ABANDONED_CONFLICTED') {
      if (w.status !== 'STUCK') await d.rows.update(w.id, { status: 'STUCK', error: CONFLICTED_ERROR });
      return {
        status: 200,
        body: { ok: true, abandoned: true, already: true, reason: 'the payment was already abandoned as never able to confirm', withdrawalId: w.id },
      };
    }
    const r = await abandonConflictedBitcoinPayment(deps, redemptionRef, {
      updateWithdrawal: async (id: string, patch: ConflictedWithdrawalPatch) => {
        if (id !== w.id) throw new Error(`the payment record names withdrawal ${id}, not ${w.id}`);
        await d.rows.update(id, patch);
      },
    });
    return outcome(r.abandoned, r.reason, { withdrawalId: w.id, ...(r.conflict ? { conflict: r.conflict } : {}), ...(r.withdrawal ? { withdrawal: r.withdrawal } : {}) });
  });
}
