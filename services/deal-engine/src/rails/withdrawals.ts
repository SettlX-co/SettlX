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
 * Before burning, the treasury must hold enough to pay. A burn the treasury
 * then cannot honour would leave the holder with neither balance.
 */

export type WithdrawalStatus = 'REQUESTED' | 'BURNED' | 'PAID' | 'FAILED';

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
}

export interface WithdrawalDeps {
  pending(): Promise<WithdrawalRow[]>;
  burn(w: WithdrawalRow): Promise<{ txHash: string | null }>;
  /** Pays `net` to the destination and `fee` to the fee account; idempotent on the memo. */
  pay(w: WithdrawalRow): Promise<string>;
  /** What the treasury can pay, in mirror base units. */
  treasuryBalance(): Promise<bigint>;
  update(id: string, patch: {
    status?: WithdrawalStatus; burnTx?: string | null; payTx?: string; error?: string | null;
  }): Promise<void>;
  now?: () => number;
  log?: (msg: string, detail?: unknown) => void;
}

export async function runWithdrawals(d: WithdrawalDeps): Promise<{ burned: number; paid: number; failed: number }> {
  const log = d.log ?? (() => {});
  const now = d.now ?? (() => Date.now());
  let burned = 0, paid = 0, failed = 0;
  for (const w of await d.pending()) {
    let status = w.status;
    if (status === 'REQUESTED') {
      if (BigInt(Math.floor(now() / 1000)) > w.permitDeadline) {
        await d.update(w.id, { status: 'FAILED', error: 'the signed permit expired before the withdrawal ran; nothing was taken' });
        failed++;
        continue;
      }
      if ((await d.treasuryBalance()) < w.gross) {
        log(`withdrawal ${w.id}: the treasury cannot pay it yet`);
        continue;
      }
      try {
        const r = await d.burn(w);
        await d.update(w.id, { status: 'BURNED', burnTx: r.txHash, error: null });
        status = 'BURNED';
        burned++;
      } catch (e) {
        await d.update(w.id, { status: 'FAILED', error: `the burn was refused: ${(e as Error)?.message ?? e}` });
        failed++;
        continue;
      }
    }
    if (status === 'BURNED') {
      try {
        await d.update(w.id, { status: 'PAID', payTx: await d.pay(w), error: null });
        paid++;
      } catch (e) {
        // The balance is already burned: keep trying until it is paid.
        await d.update(w.id, { error: `payment pending: ${(e as Error)?.message ?? e}` });
        log(`withdrawal ${w.id}: payment failed, will retry`, String(e));
      }
    }
  }
  return { burned, paid, failed };
}
