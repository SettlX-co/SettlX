import { BTC, BTC_UNITS, SATOSHIS_PER_MIRROR_UNIT } from '@settlx/shared';
import { ethers } from 'ethers';
import { DEPOSIT_FEE_BPS, depositGross, feeOf } from '../fees';
import { validateBitcoinAddress } from './address';

/**
 * What a Bitcoin deposit is worth on SecureX, and what to ask a customer to
 * send. All integer arithmetic on satoshis (bigint); never a float.
 *
 * THE ORDER OF THE ROUNDING. A payment's satoshis are first rounded down to
 * mirror units (one unit is 100 sat, D4; the rest stays where it landed, like
 * a fee), and the 0.2% is then taken on those mirror units, truncated
 * (`feeOf`): exactly what the Stellar path does (deposits.ts: its watcher
 * truncates the asset's seventh place to mirror units, then the engine takes
 * `feeOf(gross, DEPOSIT_FEE_BPS)` and mints the rest). The EVM escrow takes
 * its fee in token units before rounding (fees.ts depositNetOn); Bitcoin has
 * no escrow contract, the engine takes the fee, so it is the Stellar order.
 *
 * Consequence for a quote: `depositGrossOn(net, BTC_UNITS)` models the EVM
 * order and can ask for up to one mirror unit more than this rail needs; the
 * Bitcoin quote is `btcDepositSats` (the same search, `depositGross`, on this
 * rail's own arithmetic).
 */

/** Satoshis as mirror units, rounded down (100 sat a unit). */
export function satsToMirror(sats: bigint): bigint {
  return BTC_UNITS.toMirror(sats);
}

/** A payment of `sats` as the engine credits it: gross, fee and net in mirror units. */
export interface BtcDepositSplit { sats: bigint; gross: bigint; fee: bigint; net: bigint }

export function btcDepositSplit(sats: bigint): BtcDepositSplit {
  const gross = satsToMirror(sats);
  const fee = feeOf(gross, DEPOSIT_FEE_BPS);
  return { sats, gross, fee, net: gross - fee };
}

/**
 * The fewest satoshis whose net covers `net` mirror units: `depositGross`
 * (the smallest mirror gross whose net after the truncated fee covers it)
 * in satoshis. Nothing under it rounds to as many mirror units.
 */
export function btcDepositSats(net: bigint): bigint {
  if (net < 0n) throw new Error('an amount cannot be negative');
  return BTC_UNITS.toToken(depositGross(net));
}

const SATS_PER_BTC = 100_000_000n;

/** Satoshis as a BTC decimal with the fewest exact places ("0.0005", "1"): string arithmetic, no float. */
export function btcDecimal(sats: bigint): string {
  if (sats < 0n) throw new Error('an amount cannot be negative');
  const whole = sats / SATS_PER_BTC;
  const frac = (sats % SATS_PER_BTC).toString().padStart(8, '0').replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole.toString();
}

/**
 * A BIP-21 payment URI: `bitcoin:<address>?amount=<BTC>`. BIP-21 has one
 * scheme, `bitcoin:`, on every network; the address carries the network, and
 * is checked to be of `network` so a URI never points a wallet at the wrong
 * chain. Without an amount, the URI is the address alone.
 */
export function bip21(network: string, address: string, sats?: bigint | null): string {
  const bad = validateBitcoinAddress(network, address);
  if (bad) throw new Error(bad);
  if (sats === undefined || sats === null) return `bitcoin:${address}`;
  if (sats <= 0n) throw new Error('a payment request must be for more than zero');
  return `bitcoin:${address}?amount=${btcDecimal(sats)}`;
}

/**
 * The payment request of a Bitcoin deposit as stored: its declared amount is
 * mBTC text, read in the mBTC mirror's decimals (never the USD mirror's),
 * times 100 satoshis a unit.
 */
export function bitcoinPaymentRequest(network: string, address: string, declaredAmount: string): { sats: string; paymentRequest: string } {
  const sats = ethers.parseUnits(declaredAmount, BTC.mirrorDecimals) * SATOSHIS_PER_MIRROR_UNIT;
  return { sats: sats.toString(), paymentRequest: bip21(network, address, sats) };
}
