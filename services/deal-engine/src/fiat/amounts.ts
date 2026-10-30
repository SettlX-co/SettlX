import { ethers } from 'ethers';
import { depositGross, depositNet, withdrawNet } from '../rails/fees';

/**
 * Bank money and mirror tokens (platform modes part C).
 *
 * A bank moves whole cents: an arrival, an expected wire, a wire order's net
 * are two-decimal figures. The currency's mirror token counts base units in
 * its own decimals (6). These are the only conversions between the two, so a
 * figure never crosses that line by a float or a rounding of its own.
 *
 * The 0.2% transfer fee is the rails' (rails/fees.ts): taken on every arrival
 * before it is issued, and on every wire order before it is sent.
 */

/**
 * A bank's own transaction reference in its one canonical form: trimmed,
 * upper case, each inner run of white space one space. An arrival is unique
 * per (bank, reference) as stored, so the same transaction typed as
 * `dlb-1` and `DLB-1`, or `DLB  1` and `DLB 1`, is confirmed once. Its
 * punctuation is the bank's and is kept: `DLB-1` and `DLB 1` stay two
 * references. The arrival's step-up binds this same form.
 */
export function canonicalBankRef(v: string): string {
  return v.trim().replace(/\s+/g, ' ').toUpperCase();
}

/** One cent in the token's base units: 10^(decimals-2). */
export function centUnit(decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 2) throw new Error('a mirror token for bank money carries at least 2 decimals');
  return 10n ** BigInt(decimals - 2);
}

/**
 * A bank amount as typed by an operator: digits with at most two decimals,
 * more than zero, normalised to two decimals ("1234.5" -> "1234.50"). Null
 * for anything else, a number included: an amount is read as written, never
 * through a float.
 */
export function parseMoney(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!/^\d{1,15}(\.\d{1,2})?$/.test(s)) return null;
  const [whole, frac = ''] = s.split('.');
  const cents = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
  if (cents <= 0n) return null;
  return centsText(cents);
}

/** Cents of a two-decimal figure ("1102.21" -> 110221n); as Postgres returns numeric(20,2), or as parseMoney answers. */
function centsOf(amount: string): bigint {
  const s = String(amount).trim();
  if (!/^\d+(\.\d{1,2})?$/.test(s)) throw new Error(`not a bank amount in cents: ${amount}`);
  const [whole, frac = ''] = s.split('.');
  return BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0'));
}

/** A two-decimal bank amount in the token's base units. */
export function moneyToBase(amount: string, decimals: number): bigint {
  return centsOf(amount) * centUnit(decimals);
}

/** Cents as a two-decimal figure: 110221n -> "1102.21". */
export function centsText(cents: bigint): string {
  if (cents < 0n) throw new Error('an amount cannot be negative');
  return `${cents / 100n}.${(cents % 100n).toString().padStart(2, '0')}`;
}

/** Base units as a bank amount; only whole cents, since no bank sends a fraction of one. */
export function baseToMoney(units: bigint, decimals: number): string {
  const cent = centUnit(decimals);
  if (units < 0n) throw new Error('an amount cannot be negative');
  if (units % cent !== 0n) throw new Error(`${units} base units is not a whole number of cents`);
  return centsText(units / cent);
}

/**
 * The smallest wire, to the cent, whose issue (less 0.2%) covers `need`
 * base units: what the buyer is asked to send.
 */
export function fiatWireAmount(need: bigint, decimals: number): string {
  const cent = centUnit(decimals);
  const cents = (depositGross(need) + cent - 1n) / cent;
  return centsText(cents);
}

/** What an arrival of `amount` issues: its amount less 0.2%, in base units. */
export function arrivalAmounts(amount: string, decimals: number): { gross: bigint; issued: bigint; fee: bigint } {
  const gross = moneyToBase(amount, decimals);
  const issued = depositNet(gross);
  return { gross, issued, fee: gross - issued };
}

/**
 * A wire order of `gross` base units: what the bank sends (less 0.2%, down to
 * a whole cent) and what stays as its fee (the 0.2% and the sub-cent rest).
 */
export function wireOrderAmounts(gross: bigint, decimals: number): { gross: bigint; fee: bigint; net: bigint } {
  const cent = centUnit(decimals);
  const net = (withdrawNet(gross) / cent) * cent;
  return { gross, fee: gross - net, net };
}

/** The Issuer's depositRef for an arrival: one arrival, one issue, a retry included. */
export function arrivalDepositRef(arrivalId: string): string {
  return ethers.id(`settlx-fiat-arrival:${arrivalId}`);
}

/** The Issuer's redemptionRef for one attempt at sending a wire order. */
export function wireRedemptionRef(orderId: string, attempt: number): string {
  return ethers.id(`settlx-wire:${orderId}:${attempt}`);
}

/** The Issuer's depositRef for re-issuing what a returned wire order had burned. */
export function wireReissueRef(orderId: string, attempt: number): string {
  return ethers.id(`settlx-wire-returned:${orderId}:${attempt}`);
}
