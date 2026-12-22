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

/** A step of the pass that fails this many passes in a row is raised (stepFailed). */
export const STEP_FAILURES_BEFORE_ALERT = 3;

type Say = (msg: string, detail?: unknown) => void;

/**
 * A step of the Bitcoin pass (its deposits, its sweep, its withdrawals, the
 * payment watch) that threw: logged and tried again next pass, and raised at
 * error level once it has failed STEP_FAILURES_BEFORE_ALERT passes in a row: a
 * step that always throws moves nothing, and would otherwise say so at info
 * level for ever. `alarms.cleared(stepKey(step))` when it works.
 */
export const stepKey = (step: string) => `step:${step}`;
export function stepFailed(alarms: Alarms, network: string, step: string, e: unknown, log: Say, alert: Say): void {
  log(`bitcoin ${network}: ${step} failed, will retry`, String(e));
  const n = alarms.failed(stepKey(step));
  if (n >= STEP_FAILURES_BEFORE_ALERT && alarms.should(`${stepKey(step)}:raised`)) {
    alert(`bitcoin ${network}: ${step} failed ${n} passes in a row: nothing of it moves until it works`, { error: String(e) });
  }
}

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
