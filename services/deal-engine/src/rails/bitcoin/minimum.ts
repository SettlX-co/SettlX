import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
import { amountsOf, BUFFER_BPS } from '../../securex/actions';
import { withdrawNet } from '../fees';
import { dustLimitSats, SATS_PER_MIRROR_UNIT } from './payments';

/**
 * The least a payout to a Bitcoin address can be, in mirror units: under it,
 * what is left after the 0.2% and the miner fee is an output the network does
 * not relay (the dust limit of the address type), so a deal that owes it
 * could never pay it. The miner fee is a quote of now: asked when a deal is
 * created and accepted, before any money moves.
 */
export interface BitcoinMinimum { gross: bigint; minerFee: bigint; dustSats: bigint }

export function bitcoinMinimumPayout(network: string, address: string, minerFee: bigint): BitcoinMinimum {
  const dustSats = dustLimitSats(network, address);
  const need = minerFee + (dustSats + SATS_PER_MIRROR_UNIT - 1n) / SATS_PER_MIRROR_UNIT;
  let gross = need;
  while (withdrawNet(gross) < need) gross++;
  return { gross, minerFee, dustSats };
}

/** An exact decimal of BTC. */
const dec = (units: bigint) => ethers.formatUnits(units, BTC.mirrorDecimals);
const btc = (units: bigint) => `${dec(units)} ${BTC.code}`;
const NAMED = {
  PRICE: 'the price of this deal', TRANCHE: 'the smallest payment of this deal',
  /** One milestone left when the deal is refunded, with what is left of the fund. */
  REFUND: 'the smallest refund of this deal',
  /** A deposit that does not complete the funding: what a cancellation would give back. */
  DEPOSIT: 'what the buyer would have paid into this deal with this deposit',
} as const;

/**
 * The figures of a refusal, beside its sentence, for the app to word in the reader's language: exact decimals of BTC, and
 * satoshis for the dust limit. `payment` is what is too small; FUND is what is left of the guaranty fund after the fee.
 */
export interface TooSmallFigures {
  payment: keyof typeof NAMED | 'FUND';
  /** What it is, and the least it must be now, `minerFee` and the dust limit counted. */
  given: string; minimum: string; minerFee: string; dustSats: string;
  /** FUND only: the fund, the fee taken out of it, and a price that is enough. */
  fund?: string; platformFee?: string; enoughPrice?: string;
}
export interface AmountRefusal { status: number; code: string; error: string; figures?: TooSmallFigures }

const figuresOf = (payment: TooSmallFigures['payment'], given: bigint, min: BitcoinMinimum): TooSmallFigures =>
  ({ payment, given: dec(given), minimum: dec(min.gross), minerFee: dec(min.minerFee), dustSats: min.dustSats.toString() });

const makeUp = (min: BitcoinMinimum) =>
  `the 0.2% transfer fee, ${btc(min.minerFee)} of miner fee, and ${min.dustSats} sat, the least Bitcoin pays to this type of address`;
const NO_QUOTE = { status: 503, code: 'RAIL_UNAVAILABLE', error: 'the Bitcoin miner fee cannot be quoted now, so this amount cannot be checked: try again' };

/**
 * Why a BTC deal cannot pay `amount` (mirror units) to a wallet, or null: its
 * price to the buyer's refund wallet, its smallest tranche to the seller's (and what a refund or a cancellation gives back).
 * With no quote to be had it cannot be told: refused for now, never let through.
 */
export async function payoutTooSmall(
  amount: bigint, what: keyof typeof NAMED, minimum: () => Promise<BitcoinMinimum>,
): Promise<AmountRefusal | null> {
  let min: BitcoinMinimum;
  try { min = await minimum(); } catch {
    return NO_QUOTE;
  }
  if (amount >= min.gross) return null;
  return {
    status: 409, code: 'BTC_AMOUNT_TOO_SMALL',
    error: `${NAMED[what]} is ${btc(amount)}, and a payment to this wallet takes at least ${btc(min.gross)} now: ${makeUp(min)}`,
    figures: figuresOf(what, amount, min),
  };
}

/**
 * Why a BTC deal of this price (mirror units) cannot give the buyer back all it owes them, or null.
 *
 * The escrow takes the platform fee out of the guaranty fund when the deal is activated, and returns what is left of the
 * fund at the end: nothing at all, or an amount Bitcoin can carry to their wallet; anything between would stay on their
 * deal address for good. Before the activation the price and the whole fund go back together, which is more than either.
 * With nothing left of the fund, it is the price that must be payable.
 */
export async function refundsTooSmall(
  deal: { totalAmount: string; feeBps: number }, minimum: () => Promise<BitcoinMinimum>,
): Promise<AmountRefusal | null> {
  const { total, buffer, fee } = amountsOf(deal, BTC.mirrorDecimals);
  const left = buffer - fee;
  if (left === 0n) return payoutTooSmall(total, 'PRICE', minimum);
  let min: BitcoinMinimum;
  try { min = await minimum(); } catch { return NO_QUOTE; }
  if (left >= min.gross) return null;
  const enough = enoughPrice(deal.feeBps, min.gross);
  return {
    status: 409, code: 'BTC_AMOUNT_TOO_SMALL',
    error: `the guaranty fund of this deal is ${btc(buffer)} and the platform fee, ${btc(fee)}, is taken out of it: the ${btc(left)} left goes back to the buyer `
      + `at the end, and a payment to this wallet takes at least ${btc(min.gross)} now: ${makeUp(min)}. A price of ${btc(enough)} or more is enough`,
    figures: { ...figuresOf('FUND', left, min), fund: dec(buffer), platformFee: dec(fee), enoughPrice: dec(enough) },
  };
}

/**
 * A price from which every fund, less the fee, is at least `least`: the two are rounded down each on its own, so what is
 * left can be one unit under its share of the price, and that unit is counted.
 */
function enoughPrice(feeBps: number, least: bigint): bigint {
  const share = BigInt(BUFFER_BPS - feeBps);
  return ((least + 1n) * 10_000n + share - 1n) / share;
}
