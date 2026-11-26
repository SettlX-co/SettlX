import type { LoanRepayment } from './types';

/** A claim that never wrote its transfer down is free again after this: nothing was broadcast. */
export const STALE_CLAIM_MS = 5 * 60_000;

/**
 * How long a pass waits before it reads a FAILED transfer once more and
 * queues the repayment to be sent afresh: as a disbursement does
 * (loans/disburse.ts DISBURSE_RECHECK_MS), so a receipt the node shows a
 * moment after the nonce it took is never paid to the lender twice.
 */
export const REPAY_RECHECK_MS = 2000;

type Sent = { tx: string; nonce: number };

export interface RepayTransferDeps {
  /** Repayments whose transfer is QUEUED or SENDING, oldest first. */
  pending(): Promise<LoanRepayment[]>;
  /** QUEUED -> SENDING; the claim token, or null when someone else has it. */
  claim(id: string): Promise<string | null>;
  record(id: string, claim: string, s: Sent): Promise<void>;
  /** SENDING -> DONE, only under `claim`: a newer claim is never marked by an older look. */
  done(id: string, claim: string | null): Promise<void>;
  /** SENDING -> QUEUED, only under `claim`: a transfer another pass claimed and wrote down since is never dropped. */
  requeue(id: string, claim: string | null): Promise<void>;
  /** transferStanding on the hot wallet. */
  standing(s: Sent): Promise<'MINED' | 'PENDING' | 'FAILED'>;
  /** transferFromHotRecorded from the hot wallet to the lender wallet: `record` runs before the broadcast. */
  send(amount: bigint, record: (s: Sent) => Promise<void>): Promise<string>;
  /** Wait `ms` (REPAY_RECHECK_MS before a FAILED transfer is queued again). */
  pause(ms: number): Promise<void>;
  now(): number;
  log(msg: string, detail?: unknown): void;
}

/**
 * Move each repayment taken out of an account or a collection from the hot
 * wallet to the lender wallet, once: claimed, written down before it is
 * broadcast, then settled from the chain on later passes if its outcome was
 * not seen. A written-down transfer is only ever sent afresh once it can no
 * longer land (FAILED, read twice), and a transfer that never reached the
 * node stays PENDING until the hot wallet's next transaction takes its nonce
 * (the next repayment's own does): until then the money is still in the hot
 * wallet, counted in flight (loanTransfersInFlight). Every pass of the loans
 * loop.
 */
export async function settleRepaymentTransfers(d: RepayTransferDeps): Promise<number> {
  let done = 0;
  for (const r of await d.pending()) {
    try {
      if (r.transfer === 'SENDING') {
        if (!r.tx || r.txNonce == null) {
          if (!r.claimedAt || d.now() - r.claimedAt.getTime() >= STALE_CLAIM_MS) await d.requeue(r.id, r.claim);
          continue;
        }
        const s = { tx: r.tx, nonce: r.txNonce };
        let standing = await d.standing(s);
        if (standing === 'FAILED') {
          await d.pause(REPAY_RECHECK_MS);
          standing = await d.standing(s);
        }
        if (standing === 'MINED') {
          await d.done(r.id, r.claim);
          done++;
        } else if (standing === 'FAILED') {
          await d.requeue(r.id, r.claim);
          d.log('a loan repayment transfer to the lender wallet can never land; it is sent afresh next pass', { repaymentId: r.id, tx: r.tx });
        }
        continue;
      }
      const claim = await d.claim(r.id);
      if (!claim) continue;
      let recorded = false;
      try {
        await d.send(r.amount, async (s) => { await d.record(r.id, claim, s); recorded = true; });
      } catch (e) {
        if (!recorded) await d.requeue(r.id, claim);
        d.log('a loan repayment could not reach the lender wallet yet; retried next pass', { repaymentId: r.id, error: String(e) });
        continue;
      }
      await d.done(r.id, claim);
      done++;
    } catch (e) {
      d.log('loan repayment transfer failed', { repaymentId: r.id, error: String(e) });
    }
  }
  return done;
}
