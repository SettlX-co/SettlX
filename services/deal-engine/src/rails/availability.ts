import { planLegs } from '@settlx/securex';
import type { EvmNetwork } from '@settlx/shared';

/**
 * What each rail can pay out right now, and how a withdrawal is split.
 *
 * The mirror token is one balance, but what backs it sits on a particular
 * chain: the Issuer counts, per origin, what deposits on that chain brought
 * in less what withdrawals to it took out. A rail is only "fed" up to that
 * figure. It is also only as good as what it can actually hand over -- the
 * Stellar treasury's balance, the Sepolia payout contract's float -- and less
 * whatever is already queued to leave on it. A rail with nothing available is
 * not offered at all.
 *
 * The backing is pooled per rail, not kept per deal: a rail is fed by every
 * customer's deposits on it.
 */

export type Network = 'stellar-testnet' | EvmNetwork;

export interface RailLimits {
  network: Network;
  /** The Issuer's backing on this rail's origin. */
  backing: bigint;
  /** What the rail can hand over: treasury balance, or payout float. */
  capacity: bigint;
  /** Already requested on this rail and not yet burned. */
  queued: bigint;
  /** The most one withdrawal may pay on this rail, if it has a cap. */
  maxPerWithdrawal: bigint | null;
}

/** What the rail can pay out now, across all the payments asked of it. */
export function freeOn(r: RailLimits): bigint {
  const free = (r.backing < r.capacity ? r.backing : r.capacity) - r.queued;
  return free > 0n ? free : 0n;
}

/** What one payment can take on this rail now: what it holds, within its per-payment cap. */
export function availableOn(r: RailLimits): bigint {
  const free = freeOn(r);
  return r.maxPerWithdrawal !== null && r.maxPerWithdrawal < free ? r.maxPerWithdrawal : free;
}

/**
 * The legs to propose for `amount`: Ethereum first (the default chain), then
 * the rail with the most available, then the next, and so on. Null when the
 * rails together cannot cover it.
 */
export function proposeSplit(rails: RailLimits[], amount: bigint): Array<{ network: Network; amount: bigint }> | null {
  const eth = rails.filter((r) => r.network.startsWith('ethereum'));
  let left = amount;
  const first: Array<{ network: Network; amount: bigint }> = [];
  for (const r of eth) {
    const take = availableOn(r) < left ? availableOn(r) : left;
    if (take > 0n) { first.push({ network: r.network, amount: take }); left -= take; }
  }
  if (left === 0n) return first;
  const rest = planLegs(rails.filter((r) => !eth.includes(r)).map((r) => ({ origin: r.network, name: r.network, available: availableOn(r) })), left);
  return rest ? [...first, ...rest.map((l) => ({ network: l.origin as Network, amount: l.amount }))] : null;
}

/** Why these legs cannot be paid as asked, or null when they can. */
export function checkLegs(
  rails: RailLimits[], legs: Array<{ network: Network; amount: bigint }>, balance: bigint, decimals: number, fmt: (v: bigint) => string,
): string | null {
  const total = legs.reduce((s, l) => s + l.amount, 0n);
  if (total > balance) return `your deal address holds ${fmt(balance)}`;
  for (const network of new Set(legs.map((l) => l.network))) {
    const rail = rails.find((r) => r.network === network);
    const mine = legs.filter((l) => l.network === network);
    const asked = mine.reduce((s, l) => s + l.amount, 0n);
    const can = rail ? freeOn(rail) : 0n;
    if (asked > can) {
      return can === 0n
        ? `nothing can be withdrawn to ${network} right now: no deposits back it`
        : `at most ${fmt(can)} can be withdrawn to ${network} right now`;
    }
    // A cap per payment, not per rail: several payments may each go up to it.
    const cap = rail?.maxPerWithdrawal ?? null;
    if (cap !== null && mine.some((l) => l.amount > cap)) {
      return `one payment to ${network} can be at most ${fmt(cap)}; spread it over several destinations`;
    }
  }
  void decimals;
  return null;
}
