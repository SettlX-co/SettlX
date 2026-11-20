import { randomBytes } from 'node:crypto';

/**
 * Declaring a deposit, and quoting it.
 *
 * The user says what they intend to bring onto SecureX and from which chain.
 * In return they get an opaque reference to put on the deposit, and a quote:
 * what to send, what the fee takes, what lands.
 *
 * ## The quote has to be the chain's arithmetic, not a description of it
 *
 * `DepositEscrow` computes `fee = (gross * feeBps) / 10_000` in integer base
 * units, and Solidity divides towards zero. A quote computed any other way --
 * in floating point, in display units, rounded to the nearest cent -- can
 * differ by a unit from what actually lands, and the user is shown a figure
 * the system then fails to honour. So the same integer arithmetic is done
 * here, on the same units.
 *
 * ## What a quote is not
 *
 * It is not a promise to credit that amount. The mint follows the CONFIRMED
 * DEPOSIT and nothing else: send less than declared and less is credited,
 * send more and more is. The declaration exists to attribute the payment and
 * to record what the user was told, not to authorise anything.
 */

/** Base units per whole token. USDC and its mirrors carry 6 places. */
export const BASE_UNITS = 6;

export interface Quote {
  /** What the user must send, in base units. */
  gross: bigint;
  /** Taken by the escrow on the origin chain. */
  fee: bigint;
  /** What the mirror will be minted for. */
  net: bigint;
}

/**
 * Quote a declared deposit.
 *
 * Mirrors DepositEscrow._pullAndRecord exactly, including the truncation.
 * Rounding the fee UP would take more than the contract does and leave a unit
 * stranded; rounding it DOWN in the quote while the chain rounds towards zero
 * is the same thing said twice -- they agree only because both truncate.
 */
export function quoteDeposit(gross: bigint, feeBps: number): Quote {
  if (gross <= 0n) throw new Error('a deposit must be for more than zero');
  if (!Number.isInteger(feeBps) || feeBps < 0 || feeBps > 1000) {
    // The same cap the contract enforces in its constructor. A quote the
    // chain would refuse is worse than no quote.
    throw new Error(`feeBps must be an integer in 0..1000, got ${feeBps}`);
  }
  const fee = (gross * BigInt(feeBps)) / 10_000n;
  return { gross, fee, net: gross - fee };
}

/**
 * A fresh account reference.
 *
 * 32 random bytes, because that is what the escrow's `accountRef` field is,
 * and RANDOM rather than derived from the user id. A reference anyone could
 * compute from an account would let an observer of the public chain link
 * every deposit to one customer -- which is precisely the privacy an opaque
 * handle is there to provide. Derivation would also make the reference
 * predictable to anyone who learns the scheme, so a griefer could send dust
 * against a reference before its owner ever declared it.
 */
export function newAccountRef(): string {
  return `0x${randomBytes(32).toString('hex')}`;
}

/** Parse a decimal string into base units, truncating beyond the precision. */
export function toBaseUnits(amount: string, decimals = BASE_UNITS): bigint {
  const trimmed = amount.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) throw new Error(`not a positive decimal: ${amount}`);
  const [whole, frac = ''] = trimmed.split('.');
  const padded = (frac + '0'.repeat(decimals)).slice(0, decimals);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(padded || '0');
}

/** Base units back to the decimal string the API and the database carry. */
export function fromBaseUnits(units: bigint, decimals = BASE_UNITS): string {
  const scale = 10n ** BigInt(decimals);
  const whole = units / scale;
  const frac = (units % scale).toString().padStart(decimals, '0');
  return `${whole}.${frac}`;
}

export type IntentStatus = 'AWAITING' | 'CREDITED' | 'EXPIRED';

export interface IntentRow {
  status: IntentStatus;
  expiresAt: Date;
}

/**
 * May an arriving deposit be credited against this intent?
 *
 * EXPIRY DOES NOT REFUSE MONEY. A quote goes stale; a payment does not. A
 * bank transfer funding a wallet can take days, and treating the expiry as a
 * reason to reject would turn a slow depositor into a lost deposit and a
 * support case. What expiry means is that the figures the user was shown no
 * longer bind -- the fee is taken by the contract on arrival regardless.
 *
 * The one status that does refuse is CREDITED, and that is exactly-once
 * protection rather than policy: the same reference minting twice is the way
 * a mirror stops being backed one-to-one.
 */
export function canCredit(intent: IntentRow): { ok: boolean; reason?: string } {
  if (intent.status === 'CREDITED') {
    return { ok: false, reason: 'this intent has already been credited' };
  }
  return { ok: true };
}
