/**
 * The buyer's SecureX account funding a deal (securex/runtime.ts
 * fundFromAccount): one DEAL_FUND debit per deal (ref = the deal), then the
 * hot wallet's transfer of that amount to the buyer's deal address, written
 * on the debit (account_entries.tx, tx_nonce) before it is broadcast.
 *
 * A retry after a crash finds the debit done and completes the transfer, but
 * only of the very amount debited. A debit of another amount (an attempt that
 * debited the whole funding, after which a SettlX loan was accepted, so the
 * account now brings less) is never taken as paying what is missing now: that
 * would have the account pay for what the loan pays in. It is refused, nothing
 * is sent, and SettlX settles it by hand.
 *
 * Nor is the transfer sent twice: one written down is resolved first, by what
 * its own receipt paid the deal address, then by how it stands (a transfer
 * that may still land is waited on). Only one that can never land is replaced,
 * after its receipt is read once more DEAL_FUND_RECHECK_MS later: the node is
 * one consistent SECUREX_RPC, and a lagging read must not send twice.
 */

type Sent = { tx: string; nonce: number };

export interface DealFundSteps {
  /** Base units of the deal's DEAL_FUND debit, or null when there is none. Throws when the ledger cannot be read. */
  debited(): Promise<bigint | null>;
  /** Debit the account once for the deal (a no-op when a debit is already there); AccountShortError when short. */
  debit(amount: bigint): Promise<void>;
  /** The hot-wallet transfer written on the debit, or null when none was. */
  sent(): Promise<Sent | null>;
  /** What hot-wallet transaction `tx` paid the buyer's deal address (its receipt); 0n when not mined. Throws when unreadable. */
  paid(tx: string): Promise<bigint>;
  standing(s: Sent): Promise<'MINED' | 'PENDING' | 'FAILED'>;
  /** Write `s` on the debit in place of `previous` (null: none yet); throws, so it is never broadcast, when that is not what is there. */
  record(s: Sent, previous: string | null): Promise<void>;
  /** transferFromHotRecorded to the buyer's deal address: `record` runs before the broadcast. */
  transfer(amount: bigint, record: (s: Sent) => Promise<void>): Promise<void>;
  pause(ms: number): Promise<void>;
  /** An amount as the account shows it; base units when absent. */
  format?(amount: bigint): string;
}

/** How long a retry waits before it reads a FAILED transfer's receipt once more and replaces it. */
export const DEAL_FUND_RECHECK_MS = 2000;

export class DealFundMismatchError extends Error {
  constructor(readonly debited: bigint, readonly missing: bigint, format: (v: bigint) => string = String) {
    super(
      `your SecureX account was already debited ${format(debited)} for this deal, and it now needs ${format(missing)}: `
      + 'nothing more was moved. SettlX has to settle the difference before the deal is funded.',
    );
    this.name = 'DealFundMismatchError';
  }
}

/** The account's transfer to the deal address was written down and may still land: finalise again once it has. */
export class DealFundUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DealFundUnconfirmedError';
  }
}

export async function fundDealFromAccount(s: DealFundSteps, missing: bigint): Promise<void> {
  const before = await s.debited();
  if (before === null) await s.debit(missing);
  // Read back: a debit made meanwhile by another attempt, of another amount, is refused too.
  const debited = before ?? (await s.debited());
  if (debited !== missing) throw new DealFundMismatchError(debited ?? 0n, missing, s.format);

  const earlier = await s.sent();
  if (earlier) {
    const delivered = async () => {
      if ((await s.paid(earlier.tx)) < missing) return;
      // It paid the deal address, and the funding still found the address short: the money moved on. Never sent again.
      throw new Error(`this deal's part was already sent to the deal address (${earlier.tx}) and the address no longer holds it: SettlX must look at it`);
    };
    const waiting = () => new DealFundUnconfirmedError(
      'your account\'s transfer to the deal address is on its way; nothing retries it by itself: finalise again once it has landed',
    );
    await delivered();
    const standing = await s.standing(earlier);
    if (standing === 'MINED') {
      await delivered();
      throw new Error(`the transfer ${earlier.tx} was mined and did not pay the deal address: SettlX must look at it`);
    }
    if (standing === 'PENDING') throw waiting();
    // FAILED: it can never land. Read once more after a moment before replacing it.
    await s.pause(DEAL_FUND_RECHECK_MS);
    await delivered();
    if ((await s.standing(earlier)) !== 'FAILED') throw waiting();
  }

  let recorded = false;
  try {
    await s.transfer(missing, async (sent) => { await s.record(sent, earlier?.tx ?? null); recorded = true; });
  } catch (e) {
    if (!recorded) throw e;
    throw new DealFundUnconfirmedError(
      `your account's transfer to the deal address was sent and is not confirmed yet; nothing retries it by itself: finalise again once it has landed (${String(e)})`,
    );
  }
}
