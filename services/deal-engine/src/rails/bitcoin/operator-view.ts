import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
import type { VerifiedChain } from './deposits';
import type { BitcoinWithdrawalRow } from './operator';
import { provenConflict, type BitcoinPaymentRecord, type BitcoinPaymentState } from './payments';
import { sweepMayConfirm, type SweepRecord, type SweepState } from './sweep';

/**
 * What the operators' rows say of a payout's Bitcoin payment and of the open
 * sweep, and which way out of operator.ts the engine would take now: a button
 * is offered on that row and nowhere else. Read only. The engine proves it
 * again under the pass lock when the button is pressed; this only spares
 * offering what it would refuse.
 */

/** Signed, or sent, and not confirmed: what only the chain's proof can give up. */
const SIGNED_STATES: readonly BitcoinPaymentState[] = ['SIGNED', 'BROADCAST', 'REORGED_AFTER_PAY'];

export interface BitcoinPaymentView {
  state: BitcoinPaymentState;
  /** The version that confirmed, else the current one; null while nothing is signed. */
  txid: string | null;
  /** When the payment was first planned. */
  createdAt: string;
  /** The abandon the engine would accept on this row now; null for none. */
  abandon: 'unsigned' | 'conflicted' | null;
  /** The explorer did not answer, so whether the payment is dead is not known. */
  unchecked?: true;
}

export interface BitcoinSweepView {
  id: string; state: SweepState; txid: string;
  /** What it brings to the treasury, in BTC. */
  amount: string;
  createdAt: string;
  abandon: boolean;
  unchecked?: true;
}

/** Whether the chain proves something dead; null when it could not be asked. */
export interface Proofs {
  payment(r: BitcoinPaymentRecord): Promise<boolean | null>;
  sweep(s: SweepRecord): Promise<boolean | null>;
}

/** How long an answer of the chain is kept: the operators' page reads its rows every 15 seconds. */
const KEEP_MS = 60_000;

/** The chain's answers, each asked at most once a minute for the same version of a record, an explorer that is down included. */
export class ChainProofs {
  private readonly kept = new Map<string, { at: number; answer: Promise<boolean | null> }>();
  constructor(private readonly now: () => number = Date.now) {}

  on(network: string, confirmations: number, chain: () => Promise<VerifiedChain>): Proofs {
    let view: Promise<VerifiedChain> | undefined;
    const ask = (key: string, dead: (c: VerifiedChain) => Promise<boolean>) => {
      for (const [k, v] of this.kept) if (this.now() - v.at >= KEEP_MS) this.kept.delete(k);
      const had = this.kept.get(`${network}:${key}`);
      if (had) return had.answer;
      const answer = (view ??= chain()).then(dead).catch(() => null);
      this.kept.set(`${network}:${key}`, { at: this.now(), answer });
      return answer;
    };
    return {
      payment: (r) => ask(`payment:${r.id}:${r.version}`, async (c) => 'conflict' in (await provenConflict({ chain: c, confirmations }, r))),
      sweep: (s) => ask(`sweep:${s.id}:${s.state}`, async (c) => (await sweepMayConfirm(c, s)) === null),
    };
  }
}

/** `proofs` is null where no Bitcoin rail runs: the engine then has no abandon to offer. */
export async function bitcoinPaymentView(
  r: BitcoinPaymentRecord, w: Pick<BitcoinWithdrawalRow, 'id' | 'status'>, proofs: Proofs | null,
): Promise<BitcoinPaymentView> {
  const view = { state: r.state, txid: r.confirmedTxid ?? r.txid, createdAt: r.createdAt.toISOString() };
  if (!proofs || r.withdrawalId !== w.id) return { ...view, abandon: null };
  if (r.state === 'PLANNED') return { ...view, abandon: w.status === 'STUCK' ? 'unsigned' : null };
  // Given up already, and its row still says PAID (the process died between the two): pressing it again moves the row. Not a
  // BURNED or a HELD one: both are paid afresh by the next passes, and giving up again would only stop them.
  if (r.state === 'ABANDONED_CONFLICTED') return { ...view, abandon: w.status === 'PAID' ? 'conflicted' : null };
  if (!SIGNED_STATES.includes(r.state) || !['PAID', 'BURNED', 'HELD', 'STUCK'].includes(w.status)) return { ...view, abandon: null };
  const dead = await proofs.payment(r);
  return { ...view, abandon: dead ? 'conflicted' : null, ...(dead === null ? { unchecked: true as const } : {}) };
}

export async function bitcoinSweepView(s: SweepRecord & { createdAt: Date }, proofs: Proofs): Promise<BitcoinSweepView> {
  const dead = await proofs.sweep(s);
  return {
    id: s.id, state: s.state, txid: s.txid, amount: ethers.formatUnits(s.amountSats, BTC.decimals), createdAt: s.createdAt.toISOString(),
    abandon: dead === true, ...(dead === null ? { unchecked: true as const } : {}),
  };
}
