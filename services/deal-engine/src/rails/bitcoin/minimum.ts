import { ethers } from 'ethers';
import { BTC } from '@settlx/shared';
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

const btc = (units: bigint) => `${ethers.formatUnits(units, BTC.mirrorDecimals)} ${BTC.code}`;
const NAMED = { PRICE: 'the price', TRANCHE: 'the smallest payment' } as const;

/**
 * Why a BTC deal cannot pay `amount` (mirror units) to a wallet, or null: its
 * price to the buyer's refund wallet, its smallest tranche to the seller's.
 * With no quote to be had it cannot be told: refused for now, never let through.
 */
export async function payoutTooSmall(
  amount: bigint, what: keyof typeof NAMED, minimum: () => Promise<BitcoinMinimum>,
): Promise<{ status: number; code: string; error: string } | null> {
  let min: BitcoinMinimum;
  try { min = await minimum(); } catch {
    return { status: 503, code: 'RAIL_UNAVAILABLE', error: 'the Bitcoin miner fee cannot be quoted now, so this amount cannot be checked: try again' };
  }
  if (amount >= min.gross) return null;
  return {
    status: 409, code: 'BTC_AMOUNT_TOO_SMALL',
    error: `${NAMED[what]} of this deal is ${btc(amount)}, and a payment to this wallet takes at least ${btc(min.gross)} now: `
      + `the 0.2% transfer fee, ${btc(min.minerFee)} of miner fee, and ${min.dustSats} sat, the least Bitcoin pays to this type of address`,
  };
}
