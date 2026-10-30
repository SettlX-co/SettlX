import { amountsOf } from '../securex/actions';
import type { RailLimits } from './availability';

/**
 * Setting a public deal's money aside on its chain (platform modes part B,
 * spec section 3).
 *
 * A public crypto deal's money sits in the same per-chain vaults as secure
 * money, and is paid out only on its own chain. What it still holds there --
 * in its escrow, or released to a party's deal address and not collected yet
 * -- is owed to the deal's parties, so it is taken out of what secure users
 * can withdraw on that chain.
 *
 * Counted once. Money a public deal has paid out of its escrow is "paid out"
 * here from the moment a payout row exists for it (collected into the hot
 * wallet), and from then on the rest of the rail accounting carries it: a
 * REQUESTED (or held, unburned) row is in `queued`, a BURNED / STUCK (or held,
 * burned) row is in `railOwed`. So the reserve is the part of the funding with
 * no row yet.
 */

/** One funded public crypto deal that is not yet fully paid out. */
export interface PublicReserveRow {
  chain: string;
  /** What the escrow holds for the parties: price + guaranty fund - fee, in base units. */
  funded: bigint;
  /** Its PUBLIC_PAYOUT / PUBLIC_REFUND rows that are not FAILED (an over-payment's refund aside), in base units. */
  paidOut: bigint;
}

/**
 * Per chain: what public deals hold there and have not been paid out yet.
 * Pure. Each deal counts for what it still holds and never for less than
 * nothing, so a deal paid out in full (or beyond) takes nothing from another's.
 */
export function reservedByChain(rows: PublicReserveRow[]): Map<string, bigint> {
  const out = new Map<string, bigint>();
  for (const r of rows) {
    const held = r.funded - r.paidOut;
    if (held <= 0n) continue;
    out.set(r.chain, (out.get(r.chain) ?? 0n) + held);
  }
  return out;
}

/**
 * What a funded public deal's escrow holds for its parties: the price (to the
 * seller) plus the guaranty fund (back to the buyer), less the platform fee,
 * which the escrow pays out of the fund when the deal activates. The same
 * amounts the escrow was created with (securex/actions amountsOf).
 */
export function publicFundedNet(deal: { totalAmount: string | number; feeBps: number }, decimals: number): bigint {
  const { total, buffer, fee } = amountsOf(deal, decimals);
  return total + buffer - fee;
}

/**
 * The rails as secure users see them: each rail's capacity, backing and the
 * hot wallet's part, less what public deals hold on it. Public payouts do not
 * go through this: they are what the reserve is for.
 */
export function applyReserve<T extends RailLimits & { now?: bigint }>(limits: T[], reserved: Map<string, bigint>): T[] {
  const less = (v: bigint, r: bigint) => (v > r ? v - r : 0n);
  return limits.map((l) => {
    const r = reserved.get(l.network) ?? 0n;
    if (r === 0n) return l;
    return {
      ...l,
      capacity: less(l.capacity, r),
      backing: less(l.backing, r),
      ...(l.now !== undefined ? { now: less(l.now, r) } : {}),
    };
  });
}

/** What the repository knows of one public crypto deal's money on its chain. */
export interface PublicReserveFacts {
  chain: string;
  /** The escrow has been funded (the deal's `escrowFunded` flag). */
  escrowFunded: boolean;
  /** What the funded escrow holds for the parties (publicFundedNet). */
  fundedNet: bigint;
  /** What the deal's deposits brought in: the credited net of its deposit intents, on its chain. */
  credited: bigint;
  /** PUBLIC_* rows not FAILED, an over-payment's refund aside: what the funded escrow has paid out. */
  payoutRows: bigint;
  /** PUBLIC_REFUND rows not FAILED, over-payments included: what has gone back out of the deposits. */
  refundRows: bigint;
}

/**
 * One deal's reserve row, in the phase it is in -- never both, so a deal is
 * counted once. Before the escrow is funded, the money is what its deposits
 * brought (on the buyer's deal address, in the vaults), less any refund
 * already collected. From the funding on, it is the funded net less the
 * payouts, as `reservedByChain` adds up.
 */
export function publicReserveRow(f: PublicReserveFacts): PublicReserveRow {
  return f.escrowFunded
    ? { chain: f.chain, funded: f.fundedNet, paidOut: f.payoutRows }
    : { chain: f.chain, funded: f.credited, paidOut: f.refundRows };
}
