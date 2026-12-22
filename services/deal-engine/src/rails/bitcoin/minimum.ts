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

/**
 * What is asked again when the seller accepts a BTC deal, on one quote taken now (a miner fee can rise after the deal was
 * created): its smallest tranche to the seller's wallet, then all it can owe the buyer: the smallest refund, and what is
 * left of the guaranty fund, with the code and the figures of the creation (refundsTooSmall).
 */
export async function acceptTooSmall(
  deal: { totalAmount: string; feeBps: number; buyerRefundWallet: string | null }, smallest: { tranche: bigint; refund: bigint },
  sellerWallet: string, minimum: (address: string) => Promise<BitcoinMinimum>,
): Promise<{ status: number; code: string; error: string } | null> {
  const toSeller = await payoutTooSmall(smallest.tranche, 'TRANCHE', () => minimum(sellerWallet));
  if (toSeller) return toSeller;
  // The buyer's wallet may be of a type that takes more.
  const buyerWallet = deal.buyerRefundWallet;
  if (!buyerWallet) return null;
  return await payoutTooSmall(smallest.refund, 'REFUND', () => minimum(buyerWallet)) ?? refundsTooSmall(deal, () => minimum(buyerWallet));
}

/**
 * Why a deposit of `want` that does not complete the funding is refused, or null: were the deal cancelled then, what the
 * buyer has paid in must be payable back to them. Only what is credited counts (`balance`): an open deposit may never be
 * paid. When those already open (`onItsWay`) would make this one enough, the refusal says so, since it clears by itself.
 */
export async function partDepositTooSmall(
  p: { balance: bigint; onItsWay: bigint; want: bigint; toFund: bigint }, minimum: () => Promise<BitcoinMinimum>,
): Promise<{ status: number; code: string; error: string } | null> {
  if (p.balance + p.want >= p.toFund) return null;
  const refusal = await payoutTooSmall(p.balance + p.want, 'DEPOSIT', minimum);
  if (refusal?.code !== 'BTC_AMOUNT_TOO_SMALL' || p.onItsWay <= 0n) return refusal;
  const then = p.balance + p.onItsWay + p.want;
  if (then < p.toFund && await payoutTooSmall(then, 'DEPOSIT', minimum)) return refusal;
  return {
    ...refusal,
    error: `${refusal.error}. Deposits already open bring ${btc(p.onItsWay)} more and are not credited yet: this amount can be brought once they are`,
  };
}
