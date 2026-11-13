/** Default limit for one RPC call made by the co-signer (server queue and monitor). */
export const RPC_TIMEOUT_MS = 15_000;

export class TimedOut extends Error {}

/**
 * A start-up finding no retry can fix -- the RPC serves another chain, the
 * token has other decimals, the payout pays out another token: the service
 * exits on it, as it always has. Anything else that fails at start (a read
 * that times out or errors) is the chain's outage, not the service's
 * (start.ts chainStart).
 */
export class Misconfigured extends Error {}

/**
 * Rejects with TimedOut if `p` has not settled within `ms`. The underlying
 * call is not cancelled, but nobody waits for it any more: a hung RPC cannot
 * hold a network's signing queue or the monitor's loop.
 */
export function timed<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimedOut(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, limit]).finally(() => clearTimeout(timer));
}
