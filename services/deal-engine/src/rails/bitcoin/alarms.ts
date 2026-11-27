/**
 * The Bitcoin rail's operator alarms, kept from repeating every pass.
 *
 * A stuck item (a MINTING payment off the chain, a refused sweep, an address
 * that cannot be read) would otherwise raise the same alarm every 15 s pass.
 * `should(key)` lets one through per key at most every ALERT_MIN_INTERVAL_MS;
 * `failed(key)` counts consecutive failures of a thing so it is raised only
 * once it keeps failing, and `cleared(key)` starts that count over. One per
 * network for the life of the process (tick.ts), in memory: a restart may
 * raise an alarm once more, which is the safe side.
 */

export const ALERT_MIN_INTERVAL_MS = 15 * 60_000;

export class Alarms {
  private readonly lastRaised = new Map<string, number>();
  private readonly failures = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now, private readonly minIntervalMs = ALERT_MIN_INTERVAL_MS) {}

  /** Whether the alarm `key` may be raised now; if so, it counts as raised. */
  should(key: string): boolean {
    const t = this.now();
    const last = this.lastRaised.get(key);
    if (last !== undefined && t - last < this.minIntervalMs) return false;
    this.lastRaised.set(key, t);
    return true;
  }

  /** One more consecutive failure of `key`; how many in a row now. */
  failed(key: string): number {
    const n = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, n);
    return n;
  }

  /** `key` worked: its failures and its interval start over. */
  cleared(key: string): void {
    this.failures.delete(key);
    this.lastRaised.delete(key);
  }
}
