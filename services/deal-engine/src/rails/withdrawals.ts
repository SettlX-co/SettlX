/**
 * Paying withdrawals out to Stellar.
 *
 * Burn first, pay second. The holder's balance is burned on SecureX with the
 * permit they signed, which also takes it off the Stellar origin's backing;
 * only once that burn is mined does the treasury pay the destination, net of
 * 0.2%, with the redemption reference as the payment's memo. A crash between
 * the two leaves a BURNED row that the next run pays; a crash after paying
 * is caught by finding the memo on the treasury before paying again.
 *
 * The burn does not wait for the hot wallet to hold enough: the permit would
 * expire first. A burned withdrawal is owed; the reserve planner refills the
 * hot wallet from the vaults for it, and it is paid as soon as that lands.
 * Requests are only accepted up to what a rail's reserves hold in total.
 */
import { isPublicPurpose } from './public-payouts';
import { HELD_WALLET_ERROR } from './public-views';

export type WithdrawalStatus = 'REQUESTED' | 'BURNED' | 'PAID' | 'FAILED' | 'STUCK' | 'RETURNED' | 'HELD';

/**
 * A public deal's payout or refund (rails/public-payouts.ts), or a
 * back-to-back supplier's payout (b2b/), is owed to the
 * wallet stamped on the deal and to nobody else: there is no account to give
 * it back to. So where an account withdrawal would be FAILED (refused burn)
 * or STUCK (payout keeps failing), a public one is HELD instead -- shown to
 * the operators with its deal -- and retried at most every HELD_RETRY_MS.
 * Its wallet is checked before anything happens to it in a pass: before the
 * burn (a payout that cannot go is not burned, so the chain does not owe
 * it), and again before the payment of one burned earlier. A wallet that
 * cannot receive holds it. Its burn needs no permit (it burns from the hot
 * wallet, which has approved the Issuer), so it never expires either.
 */
const isPublic = (w: { purpose?: string | null }) => isPublicPurpose(w.purpose);
/** What a public row's burnTx says when the Issuer had already burned it: burned, with no new transaction. */
export const BURNED_EARLIER = 'burned-earlier';
/** A HELD public payout is tried again at most this often (its updatedAt is the last try). */
export const HELD_RETRY_MS = 5 * 60_000;

/**
 * A burned withdrawal whose payout keeps failing is STUCK after this many
 * tries (one per pass, every 15 s: about five minutes), or at once on an
 * error that cannot clear by itself. It stays owed -- the collateral never
 * left the chain -- and stops being retried: an operator either retries it or
 * returns it to the account (POST /v1/rails/withdrawals/:id/return).
 */
export const STUCK_AFTER_ATTEMPTS = 20;
/** Every kind's permanent errors together (rails/stellar-adapter.ts, evm-adapter.ts hold them per kind); what a runner given no rail uses. */
export const PERMANENT_PAYOUT_ERROR = /op_no_trust|op_no_destination|op_line_full|op_not_authorized|DeclaredCompromised|NotADestination|invalid address|bad address/i;

export interface WithdrawalRow {
  id: string;
  status: WithdrawalStatus;
  holder: string;
  destination: string;
  /** Burned on SecureX, in mirror base units. */
  gross: bigint;
  /** Paid on Stellar. */
  net: bigint;
  fee: bigint;
  redemptionRef: string;
  permitDeadline: bigint;
  permitSignature: string;
  /** EVM only: the payout contract's nonce for this withdrawal. */
  payoutNonce?: bigint;
  /** What the signed permit allows, when it covers a whole split; else this leg's gross. */
  permitValue?: bigint;
  /** Failed payout attempts so far. */
  attempts?: number;
  /** ACCOUNT (default), or PUBLIC_PAYOUT / PUBLIC_REFUND for a public deal. */
  purpose?: string | null;
  /** Set once burned; a HELD row without it has not been burned yet. */
  burnTx?: string | null;
  /** Last change, in ms: a HELD row waits HELD_RETRY_MS from it. */
  updatedAt?: number;
}

export interface WithdrawalDeps {
  pending(): Promise<WithdrawalRow[]>;
  burn(w: WithdrawalRow): Promise<{ txHash: string | null }>;
  /**
   * Asked just before a row is burned: why it cannot be paid now, or null. A
   * row that is not ready stays as it is, nothing burned, and is asked about
   * again next pass; so is one it throws for, counted in the run's `unasked`. Only a rail that must see its
   * coins first gives it (Bitcoin); the others burn at once.
   */
  ready?(w: WithdrawalRow): Promise<string | null>;
  /** Pays `net` to the destination and `fee` to the fee account; idempotent on the memo. */
  pay(w: WithdrawalRow): Promise<string>;
  /**
   * What the treasury can pay, in mirror base units, for `w` when given: a
   * rail whose payment of `w` already holds its coins (Bitcoin's claimed
   * outputs) counts them, so a row it has started paying is never held back
   * as waiting for a refill. Rails that keep no such record ignore it.
   */
  treasuryBalance(w?: WithdrawalRow): Promise<bigint>;
  /**
   * Public payouts only: can the destination receive on its chain right now?
   * false holds the payout; null (cannot tell, e.g. Horizon down) skips this pass.
   */
  canReceive?(w: WithdrawalRow): Promise<boolean | null>;
  update(id: string, patch: {
    status?: WithdrawalStatus; burnTx?: string | null; payTx?: string; error?: string | null; attempts?: number;
  }): Promise<void>;
  now?: () => number;
  /** Whether a payout's error can never clear by retrying, by the rail's own errors; PERMANENT_PAYOUT_ERROR where not given. */
  permanentError?(message: string): boolean;
  log?: (msg: string, detail?: unknown) => void;
}

export async function runWithdrawals(d: WithdrawalDeps)
  : Promise<{ burned: number; paid: number; failed: number; stuck?: number; held?: number; unasked?: { rows: number; error: string } }> {
  const log = d.log ?? (() => {});
  const now = d.now ?? (() => Date.now());
  const permanent = (message: string) => (d.permanentError ? d.permanentError(message) : PERMANENT_PAYOUT_ERROR.test(message));
  let burned = 0, paid = 0, failed = 0, stuck = 0, held = 0;
  /** Rows `ready` threw for: the caller's to raise, since they wait for as long as it does. */
  let unasked: { rows: number; error: string } | undefined;
  for (const w of await d.pending()) {
    const pub = isPublic(w);
    let status = w.status;
    if (status === 'HELD') {
      if (!pub) continue;
      if (w.updatedAt !== undefined && now() - w.updatedAt < HELD_RETRY_MS) continue;
      status = w.burnTx ? 'BURNED' : 'REQUESTED';
    }
    // A public payout's wallet, checked before it is burned or paid this pass.
    if (pub && d.canReceive && (status === 'REQUESTED' || status === 'BURNED')) {
      let receives: boolean | null;
      try { receives = await d.canReceive(w); } catch { receives = null; }
      if (receives === null) {
        // Blames nobody; a held row keeps its back-off.
        if (w.status === 'HELD') await d.update(w.id, {});
        log(`withdrawal ${w.id}: cannot tell now whether the wallet can receive; next try later`);
        continue;
      }
      if (!receives) {
        await d.update(w.id, {
          status: 'HELD',
          error: HELD_WALLET_ERROR,
        });
        held++;
        continue;
      }
    }
    if (status === 'REQUESTED') {
      if (!pub && BigInt(Math.floor(now() / 1000)) > w.permitDeadline) {
        await d.update(w.id, { status: 'FAILED', error: 'the signed permit expired before the withdrawal ran; nothing was taken' });
        failed++;
        continue;
      }
      if (d.ready) {
        let why: string | null;
        try { why = await d.ready(w); } catch (e) {
          const error = (e as Error)?.message ?? String(e);
          why = `it cannot be told: ${error}`;
          unasked = { rows: (unasked?.rows ?? 0) + 1, error };
        }
        if (why !== null) {
          // A held one goes back to the queue: it is not its wallet, nor its burn, that it waits for.
          if (w.status === 'HELD') await d.update(w.id, { status: 'REQUESTED', error: null });
          log(`withdrawal ${w.id}: not started, nothing burned: ${why}`);
          continue;
        }
      }
      // Burned at once, while the holder's signed permit is still valid (it
      // lasts two hours; a refill from a vault can take a day). From here the
      // payout is owed, and the reserve planner refills the hot wallet for it.
      try {
        const r = await d.burn(w);
        const burnTx = r.txHash ?? (pub ? BURNED_EARLIER : null);
        await d.update(w.id, { status: 'BURNED', burnTx, error: null });
        w.burnTx = burnTx;
        status = 'BURNED';
        burned++;
      } catch (e) {
        const message = (e as Error)?.message ?? String(e);
        if (pub) {
          await d.update(w.id, { status: 'HELD', error: `the burn was refused, retried every few minutes: ${message}` });
          log(`withdrawal ${w.id}: public payout HELD, its burn was refused`, message);
          held++;
          continue;
        }
        await d.update(w.id, { status: 'FAILED', error: `the burn was refused: ${message}` });
        failed++;
        continue;
      }
    }
    if (status === 'BURNED') {
      if ((await d.treasuryBalance(w)) < w.gross) {
        // Back in the queue: nothing is wrong with it, the float is short.
        if (w.status === 'HELD') await d.update(w.id, { status: 'BURNED', error: null });
        log(`withdrawal ${w.id}: waiting for the hot wallet to be refilled`);
        continue;
      }
      try {
        await d.update(w.id, { status: 'PAID', payTx: await d.pay(w), error: null });
        paid++;
      } catch (e) {
        // The balance is already burned: keep trying until it is paid, or
        // until it is clear that trying again will not help.
        const message = (e as Error)?.message ?? String(e);
        const attempts = (w.attempts ?? 0) + 1;
        if (pub && (permanent(message) || attempts >= STUCK_AFTER_ATTEMPTS)) {
          await d.update(w.id, { status: 'HELD', attempts, error: `payout held after ${attempts} attempt(s), retried every few minutes: ${message}` });
          log(`withdrawal ${w.id}: public payout HELD`, message);
          held++;
        } else if (permanent(message) || attempts >= STUCK_AFTER_ATTEMPTS) {
          await d.update(w.id, { status: 'STUCK', attempts, error: `payout stuck after ${attempts} attempt(s): ${message}` });
          log(`withdrawal ${w.id}: payout STUCK, needs an operator`, message);
          stuck++;
        } else {
          await d.update(w.id, { attempts, error: `payment pending: ${message}` });
          log(`withdrawal ${w.id}: payment failed, will retry`, message);
        }
      }
    }
  }
  return { burned, paid, failed, ...(stuck ? { stuck } : {}), ...(held ? { held } : {}), ...(unasked ? { unasked } : {}) };
}
