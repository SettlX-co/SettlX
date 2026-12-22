import type { DealRepository } from '../../deal.repository';
import { pg } from '../../db/client';
import { stellarRail } from '../stellar';
import { EVM_CHAINS, type EvmChainEntry } from '@settlx/shared';
import { evmRail, railVar, tokenUnitsOf } from '../evm';
import { DEFAULT_POLICY, hotTarget, type Policy } from './plan';
import { reservesTick, type MoveRow, type ReserveDriver, type ReserveStore, type VaultRow } from './runner';
import { stellarReserveDriver } from './stellar-vaults';
import { evmReserveDriver, evmVaultDeps } from './evm-vaults';
import { classifyStamped, expectedKeysFromEnv, isMovable, SEPOLIA_NETWORK, STELLAR_NETWORK, type ExpectedKeys } from './stamped-keys';

/**
 * The rails' reserves, spread and rotated (see plan.ts for the rules).
 *
 *   RAILS_VAULT_ROTATE_DAYS  how old a vault gets before it is replaced (default 30)
 *   RAILS_<prefix>_REGISTRY  an EVM chain's VaultRegistry } both, on a rail that is on, or that
 *   RAILS_<prefix>_FACTORY   its VaultFactory              } chain has no vaults and its escrow
 *                                                            is swept whole (Sepolia: RAILS_SEPOLIA_*)
 *   RAILS_STELLAR_REGISTRY   the Stellar vault registry contract; without it Stellar has no vaults
 *   RAILS_<prefix>_COSIGNER, RAILS_<prefix>_COLD, RAILS_STELLAR_COSIGNER,
 *   RAILS_STELLAR_COLD (and the _NEXT_ pair during a replacement)
 *                            the stamped pair SettlX's vaults must carry
 *                            (stamped-keys.ts); a rail with vaults refuses to
 *                            run without it
 *   RAILS_COSIGNER_URL, RAILS_COSIGNER_HMAC_KEY   the co-signer (cosigner.ts)
 *
 * The vault delay is the contracts' own (set at deployment, see delay.ts):
 * this service neither chooses nor enforces it.
 */

const ROTATE_DAYS = Number(process.env.RAILS_VAULT_ROTATE_DAYS ?? 30);

export function reservePolicy(decimals: number): Policy {
  return { ...DEFAULT_POLICY(10n ** BigInt(decimals)), rotateAfterMs: ROTATE_DAYS * 24 * 3600 * 1000 };
}

/**
 * The networks whose reserves run in vaults, from `env`, each with the
 * stamped pair its vaults must carry. Throws, naming the variables, when a
 * network with vaults has no valid pair: the rails then refuse to start
 * (startRails), and nothing builds a driver without one.
 */
export function reserveNetworks(env: Record<string, string | undefined> = process.env, railOn?: (network: string) => boolean) {
  const stellar = env.RAILS_STELLAR_REGISTRY ? expectedKeysFromEnv(STELLAR_NETWORK, env) : undefined;
  // Every EVM chain with vaults is checked here; Sepolia's pair keeps its own field for the callers that read it.
  return { stellar, sepolia: evmReserveKeys(env, railOn).get(SEPOLIA_NETWORK) };
}

/**
 * Whether `chain`'s reserves run in vaults: its rail is on (`railOn`) and
 * both RAILS_<prefix>_FACTORY and RAILS_<prefix>_REGISTRY are set. The one
 * test everywhere: with only one of the two, there is no reserve driver to
 * spread the escrow into vaults, so it is swept whole like a rail without
 * vaults (runtime.ts), never left to fill.
 */
export function evmVaultsOn(
  chain: EvmChainEntry, env: Record<string, string | undefined> = process.env,
  railOn: (network: string) => boolean = (n) => evmRail(n) !== null,
): boolean {
  return !!env[railVar(chain, 'FACTORY')] && !!env[railVar(chain, 'REGISTRY')] && railOn(chain.network);
}

/**
 * Each EVM chain whose reserves run in vaults (evmVaultsOn), with the
 * stamped pair its vaults must carry. Throws, naming the variables, when
 * such a chain has no valid pair; a chain whose rail is off asks nothing.
 */
export function evmReserveKeys(
  env: Record<string, string | undefined> = process.env, railOn?: (network: string) => boolean,
): Map<string, ExpectedKeys> {
  const out = new Map<string, ExpectedKeys>();
  for (const c of EVM_CHAINS) {
    if (evmVaultsOn(c, env, railOn)) out.set(c.network, expectedKeysFromEnv(c.network, env));
  }
  return out;
}

export function reserveDrivers(decimals: number): ReserveDriver[] {
  const out: ReserveDriver[] = [];
  const keys = reserveNetworks();
  const stellar = stellarRail();
  const stellarRegistry = process.env.RAILS_STELLAR_REGISTRY;
  if (stellar && stellarRegistry && keys.stellar) out.push(stellarReserveDriver(stellar, stellarRegistry, decimals, keys.stellar));
  for (const [network, expected] of evmReserveKeys()) {
    const rail = evmRail(network);
    if (!rail) continue;
    const deps = evmVaultDeps(rail, process.env[railVar(rail.chain, 'FACTORY')]!, process.env[railVar(rail.chain, 'REGISTRY')]!);
    out.push(evmReserveDriver(rail, deps, expected, { units: () => tokenUnitsOf(rail) }));
  }
  return out;
}

/**
 * How a move whose proposal is not yet confirmed (runner.ts) is marked in
 * its record: a prefix on rail_vault_moves.error, so no column is added. The
 * rest of the error says why. Only the store reads or writes the mark.
 */
export const UNCONFIRMED = '[unconfirmed] ';
/**
 * Likewise for a move the engine is cancelling on the chain (runner.ts): the
 * rest of the error is the cause. Once its id reads spent the move becomes
 * CANCELLED, never EXECUTED.
 */
export const CANCELLING = '[cancelling] ';

export function reserveStore(repo: DealRepository): ReserveStore {
  const toMove = (m: any): MoveRow => {
    const error = typeof m.error === 'string' ? m.error : null;
    const unconfirmed = !!error?.startsWith(UNCONFIRMED);
    const cancelling = !!error?.startsWith(CANCELLING);
    return {
      id: m.id, fromVault: m.fromVault, toAddress: m.toAddress, toVault: m.toVault, amount: BigInt(m.amount),
      reason: m.reason, status: m.status, readyAt: m.readyAt, ref: m.ref, signed: m.signed,
      unconfirmed, cancelling,
      error: unconfirmed ? error!.slice(UNCONFIRMED.length) : cancelling ? error!.slice(CANCELLING.length) : error,
    };
  };
  const errorOf = (unconfirmed: boolean | undefined, cancelling: boolean | undefined, error: string | null | undefined): { error?: string | null } =>
    unconfirmed === true ? { error: `${UNCONFIRMED}${error ?? 'outcome unknown'}` }
      : cancelling === true ? { error: `${CANCELLING}${error ?? 'cancel sent'}` }
      : error !== undefined ? { error }
      : unconfirmed === false || cancelling === false ? { error: null }
      : {};
  return {
    vaults: async (network) => (await repo.railVaults(network)).map((v): VaultRow => ({
      id: v.id, address: v.address, status: v.status as VaultRow['status'], activeAt: v.activeAt, replaces: v.replaces,
    })),
    moves: async (network, status) => (await repo.railVaultMoves(network, status)).map(toMove),
    serverSecret: (id) => repo.railVaultServerSecret(id),
    addVault: (v) => repo.addRailVault(v),
    setVaultStatus: (id, status) => repo.setRailVaultStatus(id, status),
    deleteVaultKeys: (id) => repo.deleteRailVaultKeys(id),
    addMove: (m) => repo.addRailVaultMove({
      id: m.id, network: m.network, fromVault: m.fromVault, toAddress: m.toAddress, toVault: m.toVault, amount: m.amount.toString(),
      reason: m.reason, readyAt: m.readyAt, ref: m.ref, signed: m.signed,
      status: 'PROPOSED', error: m.unconfirmed ? `${UNCONFIRMED}proposing` : null,
    }),
    setMove: (id, { unconfirmed, cancelling, error, ...patch }) => repo.setRailVaultMove(id, { ...patch, ...errorOf(unconfirmed, cancelling, error) }),
    owed: (network) => repo.railOwed(network),
  };
}

/** One connection reserved from the pool (postgres-js `sql.reserve()`): every query on it runs in one Postgres session. */
export interface PassLockConn {
  (strings: TemplateStringsArray, ...values: any[]): PromiseLike<readonly any[]>;
  release(): void;
}
export interface PassLockSql { reserve(): Promise<PassLockConn> }

/** The advisory lock key of a rail's reserves pass: this namespace and the network, through hashtext. */
export const PASS_LOCK_NAMESPACE = 'rails-reserves:';

/**
 * Run `fn` holding the Postgres session advisory lock of `network`'s reserve
 * pass (or another pass's, under its own `namespace`: the Bitcoin deposit
 * pass), or not at all: `{ ran: false }` when another pass holds it. Two
 * passes at once (the background tick and the rotate endpoint, or two
 * processes) would each read the same moves before either records its own,
 * and plan every drain, refill and new vault twice (audit DE:M-3).
 *
 * The lock is a session lock, so it is taken and released on one connection
 * reserved for the whole pass: on a pooled query, the unlock could run on
 * another session and leave the lock held. If the unlock fails, the
 * connection still goes back to the pool: a broken connection took its locks
 * with it, and a live one is closed by postgres-js within its max_lifetime
 * (30 to 60 minutes), which releases them.
 */
export async function withPassLock<T>(
  sql: PassLockSql, network: string, fn: () => Promise<T>, namespace: string = PASS_LOCK_NAMESPACE,
): Promise<{ ran: true; value: T } | { ran: false }> {
  const key = `${namespace}${network}`;
  const conn = await sql.reserve();
  let held = false;
  try {
    const [row] = await conn`SELECT pg_try_advisory_lock(hashtext(${key}::text)) AS locked`;
    held = row?.locked === true;
    if (!held) return { ran: false };
    return { ran: true, value: await fn() };
  } finally {
    try {
      if (held) await conn`SELECT pg_advisory_unlock(hashtext(${key}::text)) AS unlocked`;
    } finally {
      conn.release();
    }
  }
}

/**
 * One pass over every rail's reserves, one rail at a time and each under its
 * own advisory lock (withPassLock). A rail whose lock another pass holds is
 * skipped and named in `busy`: the background tick simply tries again next
 * time; the rotate endpoint answers 409. `rotateNow` replaces every active
 * vault at once (operators, tests). `deps` is for tests.
 */
export async function reservesPass(
  repo: DealRepository, decimals: number, log: (m: string, x?: unknown) => void, opts: { rotateNow?: string } = {},
  deps: { sql?: PassLockSql; drivers?: ReserveDriver[]; store?: ReserveStore } = {},
): Promise<{ busy: string[] }> {
  const store = deps.store ?? reserveStore(repo);
  const sql: PassLockSql = deps.sql ?? pg;
  const busy: string[] = [];
  for (const d of deps.drivers ?? reserveDrivers(decimals)) {
    const policy = reservePolicy(decimals);
    if (opts.rotateNow && opts.rotateNow !== d.network) continue;
    try {
      const r = await withPassLock(sql, d.network, () => reservesTick(d, store, opts.rotateNow ? { ...policy, rotateAfterMs: 0 } : policy, log));
      if (!r.ran) {
        busy.push(d.network);
        log(`reserves: ${d.network}: skipped, another reserves pass is running`);
        continue;
      }
      if (r.value.done.some((a) => a.kind !== 'activate') || r.value.executed) {
        log(`reserves: ${d.network}`, { actions: r.value.done.map((a) => a.kind), executed: r.value.executed });
      }
    } catch (e) {
      log(`reserves pass failed: ${d.network}`, String(e));
    }
  }
  return { busy };
}

/**
 * What each of a rail's stored vaults holds, and whether the engine could move
 * it (stamped-keys.ts isMovable): a vault that is RETIRED holds nothing and is
 * not read; a QUARANTINED one is not movable and its keys need no read; any
 * other has its stamped pair read from the chain, as the runner does each pass
 * (never from rail_vaults.owners), and a read that fails counts as 'unknown',
 * so not movable. Money in a vault that is not movable is at risk, not held:
 * every figure that says what a rail holds or can pay out sums the movable ones.
 */
export async function vaultHoldings<V extends { id: string; address: string; status: string; activeAt: Date; replaces: string | null }>(
  d: ReserveDriver, rows: V[], log?: (m: string, x?: unknown) => void, now = new Date(),
): Promise<Array<V & { balance: bigint; movable: boolean; unreadable: boolean }>> {
  return Promise.all(rows.map(async (v) => {
    if (v.status === 'RETIRED') return { ...v, balance: 0n, movable: false, unreadable: false };
    const balance = await d.vaultBalance(v.address);
    if (v.status === 'QUARANTINED') return { ...v, balance, movable: false, unreadable: false };
    let unreadable = false;
    const pair = await d.stampedKeys(v as unknown as VaultRow).then(([o1, o2]) => classifyStamped(d.expectedKeys, o1, o2), (e) => {
      unreadable = true;
      // Said once an hour per vault, so a request path that polls (the panels, the withdrawal limits) does not repeat it.
      const key = `${d.network}|${v.id}`;
      const last = unreadLogged.get(key);
      if (log && (last === undefined || now.getTime() - last >= UNREAD_LOG_EVERY_MS)) {
        unreadLogged.set(key, now.getTime());
        log(`${d.network}: vault ${v.address}: could not read its stamped keys; its balance is counted as at risk, not held, until it can be read`, String((e as Error)?.message ?? e).slice(0, 500));
      }
      return 'unknown' as const;
    });
    return { ...v, balance, movable: isMovable(v.status, pair), unreadable };
  }));
}

/** Vaults (network|id) whose unreadable stamped keys vaultHoldings last logged, and when. */
const unreadLogged = new Map<string, number>();
const UNREAD_LOG_EVERY_MS = 3600_000;

/** What the movable vaults hold, and what the others do (at risk): the one sum the report, the rails map and the rail limits share. */
export function sumByMovable(holdings: Array<{ balance: bigint; movable: boolean }>): { movable: bigint; atRisk: bigint } {
  let movable = 0n;
  let atRisk = 0n;
  for (const h of holdings) {
    if (h.movable) movable += h.balance; else atRisk += h.balance;
  }
  return { movable, atRisk };
}

/**
 * Every wallet a rail's reserves sit in, what it holds, and whether the whole
 * covers what is owed. `held` counts the hot wallet, the deposits not yet
 * swept and the vaults the engine can move; `atRisk` is what sits in vaults it
 * cannot (a loss to make good, runbook §9.18), and never makes a rail look
 * covered; `shortfall` is what is missing from `held`. `deps` is for tests, and `log`
 * says a vault whose keys could not be read.
 */
export async function reserveReport(
  repo: DealRepository, decimals: number, backingOf: (network: string) => Promise<bigint>,
  deps: { drivers?: ReserveDriver[]; log?: (m: string, x?: unknown) => void } = {},
) {
  const store = reserveStore(repo);
  const policy = reservePolicy(decimals);
  return Promise.all((deps.drivers ?? reserveDrivers(decimals)).map(async (d) => {
    const rows = await repo.railVaults(d.network);
    const vaults = (await vaultHoldings(d, rows.map((v) => ({ ...v, status: v.status as string })), deps.log)).map((v) => ({
      id: v.id, address: v.address, status: v.status, owners: v.owners, activeAt: v.activeAt, createdAt: v.createdAt,
      retiredAt: v.retiredAt, replaces: v.replaces, balance: v.balance, movable: v.movable, unreadable: v.unreadable,
    }));
    const hot = await d.hotBalance();
    const inflow = await d.inflowBalance();
    const owed = await store.owed(d.network);
    const backing = await backingOf(d.network);
    const { movable: inMovable, atRisk } = sumByMovable(vaults);
    const held = hot + inflow + inMovable;
    const live = vaults.filter((v) => v.movable).map((v) => ({
      id: v.id, status: v.status as any, balance: v.balance, activeAt: v.activeAt, replaces: v.replaces,
      pendingOut: 0n, pendingIn: 0n, hasPendingOut: false,
    }));
    // Every unit minted on this rail, and every unit burned and not yet paid, must be held somewhere the engine can move it.
    const needed = backing + owed;
    return {
      network: d.network,
      hot: { address: d.hotAddress(), balance: hot, target: hotTarget({ hot, inflow, owed, refillsPending: 0n, vaults: live, now: new Date() }, policy) },
      inflow,
      vaultCap: policy.vaultCap,
      vaults,
      moves: (await repo.railVaultMoves(d.network)).slice(0, 50),
      backing, owed, held, atRisk,
      covered: held >= needed,
      shortfall: needed > held ? needed - held : 0n,
    };
  }));
}
