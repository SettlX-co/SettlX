/**
 * The buyer's SecureX account funding a deal (securex/runtime.ts
 * fundFromAccount): one DEAL_FUND debit per deal (ref = the deal), then the
 * hot wallet's transfer of that amount to the buyer's deal address.
 *
 * A retry after a crash finds the debit done and only completes the transfer,
 * but only of the very amount debited. A debit of another amount (an attempt
 * that debited the whole funding, after which a SettlX loan was accepted, so
 * the account now brings less) is never taken as paying what is missing now:
 * that would have the account pay for what the loan pays in. It is refused,
 * nothing is sent, and SettlX settles it by hand.
 */

export interface DealFundSteps {
  /** Base units of the deal's DEAL_FUND debit, or null when there is none. Throws when the ledger cannot be read. */
  debited(): Promise<bigint | null>;
  /** Debit the account once for the deal (a no-op when a debit is already there); AccountShortError when short. */
  debit(amount: bigint): Promise<void>;
  /** The hot wallet's transfer to the buyer's deal address. */
  transfer(amount: bigint): Promise<void>;
  /** An amount as the account shows it; base units when absent. */
  format?(amount: bigint): string;
}

export class DealFundMismatchError extends Error {
  constructor(readonly debited: bigint, readonly missing: bigint, format: (v: bigint) => string = String) {
    super(
      `your SecureX account was already debited ${format(debited)} for this deal, and it now needs ${format(missing)}: `
      + 'nothing more was moved. SettlX has to settle the difference before the deal is funded.',
    );
    this.name = 'DealFundMismatchError';
  }
}

export async function fundDealFromAccount(s: DealFundSteps, missing: bigint): Promise<void> {
  const before = await s.debited();
  if (before === null) await s.debit(missing);
  // Read back: a debit made meanwhile by another attempt, of another amount, is refused too.
  const debited = before ?? (await s.debited());
  if (debited !== missing) throw new DealFundMismatchError(debited ?? 0n, missing, s.format);
  await s.transfer(missing);
}
