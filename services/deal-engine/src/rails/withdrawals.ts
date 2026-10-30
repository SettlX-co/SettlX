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

export type WithdrawalStatus = 'REQUESTED' | 'BURNED' | 'PAID' | 'FAILED' | 'STUCK' | 'RETURNED' | 'HELD';

/**
 * A public deal's payout or refund (rails/public-payouts.ts) is owed to the
 * wallet stamped on the deal and to nobody else: there is no account to give
 * it back to. So where an account withdrawal would be FAILED (refused burn)
 * or STUCK (payout keeps failing), a public one is HELD instead -- shown to
 * the operators with its deal -- and retried every pass: the burn again (a
 * no-op once done), the wallet checked again, then the payment. A wallet that
 * cannot receive holds it without trying to pay. Its burn needs no permit
 * (it burns from the hot wallet, which has approved the Issuer), so it never
 * expires either.
 */
const isPublic = (w: { purpose?: string | null }) => w.purpose === 'PUBLIC_PAYOUT' || w.purpose === 'PUBLIC_REFUND';
/** What a public row's burnTx says when the Issuer had already burned it: burned, with no new transaction. */
export const BURNED_EARLIER = 'burned-earlier';

/**
 * A burned withdrawal whose payout keeps failing is STUCK after this many
 * tries (one per pass, every 15 s: about five minutes), or at once on an
 * error that cannot clear by itself. It stays owed -- the collateral never
 * left the chain -- and stops being retried: an operator either retries it or
 * returns it to the account (POST /v1/rails/withdrawals/:id/return).
 */
export const STUCK_AFTER_ATTEMPTS = 20;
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
}

export interface WithdrawalDeps {
  pending(): Promise<WithdrawalRow[]>;
  burn(w: WithdrawalRow): Promise<{ txHash: string | null }>;
  /** Pays `net` to the destination and `fee` to the fee account; idempotent on the memo. */
  pay(w: WithdrawalRow): Promise<string>;
  /** What the treasury can pay, in mirror base units. */
  treasuryBalance(): Promise<bigint>;
  /**
   * Public payouts only: can the destination receive on its chain right now?
   * false holds the payout; null (cannot tell, e.g. Horizon down) skips this pass.
   */
  canReceive?(w: WithdrawalRow): Promise<boolean | null>;
  update(id: string, patch: {
    status?: WithdrawalStatus; burnTx?: string | null; payTx?: string; error?: string | null; attempts?: number;
  }): Promise<void>;
  now?: () => number;
  log?: (msg: string, detail?: unknown) => void;
}

export async function runWithdrawals(d: WithdrawalDeps)
  : Promise<{ burned: number; paid: number; failed: number; stuck?: number; held?: number }> {
  const log = d.log ?? (() => {});
  const now = d.now ?? (() => Date.now());
  let burned = 0, paid = 0, failed = 0, stuck = 0, held = 0;
  for (const w of await d.pending()) {
    const pub = isPublic(w);
    let status = w.status;
    if (status === 'HELD') {
      if (!pub) continue;
      status = w.burnTx ? 'BURNED' : 'REQUESTED';
    }
    if (status === 'REQUESTED') {
      if (!pub && BigInt(Math.floor(now() / 1000)) > w.permitDeadline) {
        await d.update(w.id, { status: 'FAILED', error: 'the signed permit expired before the withdrawal ran; nothing was taken' });
        failed++;
        continue;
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
          await d.update(w.id, { status: 'HELD', error: `the burn was refused, retried every pass: ${message}` });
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
      if (pub && d.canReceive) {
        let receives: boolean | null;
        try { receives = await d.canReceive(w); } catch { receives = null; }
        if (receives === null) {
          log(`withdrawal ${w.id}: cannot tell now whether the wallet can receive; next pass`);
          continue;
        }
        if (!receives) {
          await d.update(w.id, {
            status: 'HELD',
            error: 'the wallet cannot receive on this chain (on Stellar: the account must exist and hold the USDC trustline); retried every pass',
          });
          held++;
          continue;
        }
      }
      if ((await d.treasuryBalance()) < w.gross) {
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
        if (pub && (PERMANENT_PAYOUT_ERROR.test(message) || attempts >= STUCK_AFTER_ATTEMPTS)) {
          await d.update(w.id, { status: 'HELD', attempts, error: `payout held after ${attempts} attempt(s), retried every pass: ${message}` });
          log(`withdrawal ${w.id}: public payout HELD`, message);
          held++;
        } else if (PERMANENT_PAYOUT_ERROR.test(message) || attempts >= STUCK_AFTER_ATTEMPTS) {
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
  return { burned, paid, failed, ...(stuck ? { stuck } : {}), ...(held ? { held } : {}) };
}
