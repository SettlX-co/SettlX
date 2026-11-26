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
  /** What the deal's deposits brought, less the deal fee once the escrow is funded, in base units. */
  funded: bigint;
  /** Its PUBLIC_PAYOUT / PUBLIC_REFUND rows that are not FAILED, and a back-to-back sale's supplier payouts, in base units. */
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

/**
 * The deal fee in base units, as the escrow takes it out of the fund at
 * activation (securex/actions amountsOf): SettlX's from then on, not the
 * parties'.
 */
export function publicDealFee(deal: { totalAmount: string | number; feeBps: number }, decimals: number): bigint {
  return amountsOf(deal, decimals).fee;
}

/** What the repository knows of one public crypto deal's money on its chain. */
export interface PublicReserveFacts {
  chain: string;
  /** The escrow has been funded (the deal's `escrowFunded` flag). */
  escrowFunded: boolean;
  /** The deal fee (publicDealFee): taken out of the money once the escrow is funded. */
  fee: bigint;
  /** What the deal's deposits brought in: the credited net of its deposit intents, on its chain. */
  credited: bigint;
  /**
   * Every PUBLIC_PAYOUT / PUBLIC_REFUND row not FAILED, whatever its reason, and a back-to-back sale's supplier
   * payouts (deal.repository.ts publicReserveRows): what has gone back out.
   */
  publicRows: bigint;
}

/**
 * One deal's reserve row. Everything the deal's deposits brought onto its
 * chain is the parties' until it leaves as a payout or refund row -- less,
 * from the funding on, the deal fee, which the escrow pays to SettlX. So an
 * over-payment still on the buyer's deal address, or a deposit that pays
 * after the funding, stays reserved until its refund row exists, and no row
 * is told apart by its reason. A deal is counted once, in the phase it is in.
 */
export function publicReserveRow(f: PublicReserveFacts): PublicReserveRow {
  const funded = f.escrowFunded ? (f.credited > f.fee ? f.credited - f.fee : 0n) : f.credited;
  return { chain: f.chain, funded, paidOut: f.publicRows };
}
