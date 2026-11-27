import { planLegs } from '@settlx/securex';
import type { Network } from './rail';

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

export type { Network };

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

/** What a rail that cannot be read now offers: nothing (readEachRail). */
export function unreadableRail(network: Network): RailLimits & { now: bigint } {
  return { network, backing: 0n, capacity: 0n, queued: 0n, maxPerWithdrawal: 0n, now: 0n };
}

/**
 * Each rail's figures, read rail by rail: one whose chain does not answer
 * (its hot balance, its max payout, its vaults) gets `unreadable(network)`
 * and a warning, so one chain's outage takes that chain out of what can be
 * withdrawn, instead of failing every chain's withdrawal terms.
 */
export async function readEachRail<T>(
  networks: Network[], read: (network: Network) => Promise<T>, unreadable: (network: Network) => T,
  warn: (msg: string, detail: unknown) => void,
): Promise<T[]> {
  return Promise.all(networks.map(async (network) => {
    try {
      return await read(network);
    } catch (e) {
      warn(`${network}: could not read the rail; it pays nothing out until it can be read`, String(e));
      return unreadable(network);
    }
  }));
}

/** What a rail's limits are read from, one figure each, in mirror units of the rail's own mirror. */
export interface RailReads {
  /** What the hot wallet (Bitcoin: the treasury outputs N deep and unclaimed) can pay now. */
  hot(): Promise<bigint>;
  /** What vaults the engine can move hold (none on Bitcoin in Phase A). */
  inVaults(): Promise<bigint>;
  /** Deposits not yet swept. */
  inflow(): Promise<bigint>;
  /** Burned and not yet paid. */
  owed(): Promise<bigint>;
  /** Requested and not yet burned. */
  queued(): Promise<bigint>;
  /** The Issuer's backing of the rail's origin, in the token the rail mints. */
  backing(): Promise<bigint>;
  maxPerWithdrawal(): Promise<bigint | null>;
}

/**
 * A rail's limits from its reads, in this order (as the routes always read
 * them): capacity is what it holds less what it owes, `now` what the hot
 * wallet can pay at once once owed and queued are taken off.
 */
export async function railLimitsOf(network: Network, r: RailReads): Promise<RailLimits & { now: bigint }> {
  const hot = await r.hot();
  const inVaults = await r.inVaults();
  const inflow = await r.inflow();
  const owed = await r.owed();
  const queued = await r.queued();
  const capacity = hot + inVaults + inflow - owed;
  const backing = await r.backing();
  const nowPart = hot - owed - queued;
  return {
    network, backing, capacity: capacity > 0n ? capacity : 0n, queued,
    maxPerWithdrawal: await r.maxPerWithdrawal(),
    now: nowPart > 0n ? nowPart : 0n,
  };
}

/**
 * What a mirror's supply is backed by: the Issuer's backing, in that mirror,
 * of every origin it was ever minted under (read from its own Issued events),
 * and the part of it under origins this deployment no longer runs. Each
 * mirror against its own origins: the USD mirror's supply is never compared
 * with a Bitcoin origin's mBTC backing, nor mBTC's with a USD rail's.
 */
export async function backedByOrigins(
  origins: Iterable<string>, known: Iterable<string>, backingOf: (origin: string) => Promise<bigint>,
): Promise<{ backed: bigint; earlierOrigins: bigint }> {
  const knownSet = new Set([...known].map((o) => o.toLowerCase()));
  let backed = 0n;
  let earlierOrigins = 0n;
  for (const o of origins) {
    const b = await backingOf(o);
    backed += b;
    if (!knownSet.has(o.toLowerCase())) earlierOrigins += b;
  }
  return { backed, earlierOrigins };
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
 * The legs to propose for `amount`: the rail with the most available first,
 * then the next, and so on, so a withdrawal takes as few legs as it can
 * whichever chains hold the money. Null when the rails together cannot cover it.
 */
export function proposeSplit(rails: RailLimits[], amount: bigint): Array<{ network: Network; amount: bigint }> | null {
  const legs = planLegs(rails.map((r) => ({ origin: r.network, name: r.network, available: availableOn(r) })), amount);
  return legs ? legs.map((l) => ({ network: l.origin as Network, amount: l.amount })) : null;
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
