import { keccak256, toUtf8Bytes } from 'ethers';
import type { TokenUnits } from '@settlx/shared';

/**
 * What the rails charge, in integer base units.
 *
 * 0.2% on the way in and 0.2% on the way out. The fee is truncated, so it
 * never exceeds 0.2%: on a deposit of 1 base unit nobody pays anything.
 */
export const DEPOSIT_FEE_BPS = 20n;
export const WITHDRAW_FEE_BPS = 20n;

export function feeOf(gross: bigint, bps: bigint): bigint {
  if (gross < 0n) throw new Error('an amount cannot be negative');
  return (gross * bps) / 10_000n;
}

/** What a deposit of `gross` mints, once its fee is taken. */
export function depositNet(gross: bigint): bigint {
  return gross - feeOf(gross, DEPOSIT_FEE_BPS);
}

/**
 * The smallest deposit that mints at least `net`.
 *
 * What the buyer is asked to send when the deal needs `net` on SecureX. The
 * first guess comes from dividing the fee back out; truncation can make it
 * one unit high, so it steps down while the smaller figure still covers.
 */
export function depositGross(net: bigint): bigint {
  if (net <= 0n) return 0n;
  let gross = (net * 10_000n + (10_000n - DEPOSIT_FEE_BPS) - 1n) / (10_000n - DEPOSIT_FEE_BPS);
  while (gross > net && depositNet(gross - 1n) >= net) gross--;
  while (depositNet(gross) < net) gross++;
  return gross;
}

/**
 * What a deposit of `gross` mirror units mints on a rail whose token has
 * `units.decimals`: the escrow takes its 0.2% exactly, in token units, and
 * the net is rounded down to mirror units (rails/evm-deposits.ts). On a
 * 6-decimal token this is depositNet.
 */
export function depositNetOn(gross: bigint, units: TokenUnits): bigint {
  const tokens = units.toToken(gross);
  return units.toMirror(tokens - feeOf(tokens, DEPOSIT_FEE_BPS));
}

/**
 * The smallest deposit, in mirror units, that mints at least `net` on that
 * rail. Never below depositGross(net): the exact fee and the rounding down
 * only ever take more.
 */
export function depositGrossOn(net: bigint, units: TokenUnits): bigint {
  if (net <= 0n) return 0n;
  let gross = depositGross(net);
  while (depositNetOn(gross, units) < net) gross++;
  return gross;
}

/** What a withdrawal of `gross` pays out on the other chain. */
export function withdrawNet(gross: bigint): bigint {
  return gross - feeOf(gross, WITHDRAW_FEE_BPS);
}

/**
 * The Issuer's bucket for a Stellar network.
 *
 * Named by the network passphrase, so testnet and mainnet can never be
 * confused: a deposit on one can never pay a withdrawal on the other.
 */
export function stellarOriginId(passphrase: string): string {
  return keccak256(toUtf8Bytes(`stellar:${passphrase}`));
}

/**
 * Mirror base units (6 places) as a Stellar amount (7 places).
 *
 * Exact: every 6-place figure is a 7-place figure. The reverse is not, which
 * is why only this direction exists here; the watcher truncates the seventh
 * place of an incoming payment, and that dust stays where it landed.
 */
export function toStellarAmount(units: bigint, decimals = 6): string {
  if (units < 0n) throw new Error('an amount cannot be negative');
  if (decimals > 7) throw new Error('Stellar carries 7 decimal places');
  const stroops = units * 10n ** BigInt(7 - decimals);
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, '0');
  return `${whole}.${frac}`;
}
