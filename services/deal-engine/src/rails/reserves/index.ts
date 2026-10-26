import type { DealRepository } from '../../deal.repository';
import { stellarRail } from '../stellar';
import { sepoliaRail } from '../sepolia';
import { DEFAULT_POLICY, hotTarget, type Policy } from './plan';
import { reservesTick, type MoveRow, type ReserveDriver, type ReserveStore, type VaultRow } from './runner';
import { stellarReserveDriver } from './stellar-vaults';
import { sepoliaReserveDriver } from './sepolia-vaults';

/**
 * The rails' reserves, spread and rotated (see plan.ts for the rules).
 *
 *   RAILS_VAULT_DELAY_SECS   how long a transfer out of a vault waits (default 24 h)
 *   RAILS_VAULT_ROTATE_DAYS  how old a vault gets before it is replaced (default 30)
 *   RAILS_SEPOLIA_REGISTRY   the Sepolia VaultRegistry; without it Sepolia keeps the old single treasury
 */

const DELAY_SECS = Number(process.env.RAILS_VAULT_DELAY_SECS ?? 24 * 3600);
const ROTATE_DAYS = Number(process.env.RAILS_VAULT_ROTATE_DAYS ?? 30);

export function reservePolicy(decimals: number): Policy {
  return { ...DEFAULT_POLICY(10n ** BigInt(decimals)), rotateAfterMs: ROTATE_DAYS * 24 * 3600 * 1000 };
}

export function reserveDrivers(decimals: number): ReserveDriver[] {
  const out: ReserveDriver[] = [];
  const stellar = stellarRail();
  if (stellar) out.push(stellarReserveDriver(stellar, DELAY_SECS, decimals));
  const sepolia = sepoliaRail();
  const registry = process.env.RAILS_SEPOLIA_REGISTRY;
  if (sepolia && registry) out.push(sepoliaReserveDriver(sepolia, registry, DELAY_SECS));
  return out;
}

export function reserveStore(repo: DealRepository): ReserveStore {
  const toMove = (m: any): MoveRow => ({
    id: m.id, fromVault: m.fromVault, toAddress: m.toAddress, toVault: m.toVault, amount: BigInt(m.amount),
    reason: m.reason, status: m.status, readyAt: m.readyAt, ref: m.ref, signed: m.signed,
  });
  return {
    vaults: async (network) => (await repo.railVaults(network)).map((v): VaultRow => ({
      id: v.id, address: v.address, status: v.status as VaultRow['status'], activeAt: v.activeAt, replaces: v.replaces,
    })),
    moves: async (network, status) => (await repo.railVaultMoves(network, status)).map(toMove),
    secrets: (id) => repo.railVaultSecrets(id),
    addVault: (v) => repo.addRailVault(v),
    setVaultStatus: (id, status) => repo.setRailVaultStatus(id, status),
    addMove: (m) => repo.addRailVaultMove({ ...m, amount: m.amount.toString(), status: 'PROPOSED' }),
    setMove: (id, patch) => repo.setRailVaultMove(id, patch as any),
    owed: (network) => repo.railOwed(network),
  };
}

/** One pass over every rail's reserves. `rotateNow` replaces every active vault at once (operators, tests). */
export async function reservesPass(repo: DealRepository, decimals: number, log: (m: string, x?: unknown) => void, opts: { rotateNow?: string } = {}) {
  const store = reserveStore(repo);
  for (const d of reserveDrivers(decimals)) {
    const policy = reservePolicy(decimals);
    if (opts.rotateNow && opts.rotateNow !== d.network) continue;
    try {
      const r = await reservesTick(d, store, opts.rotateNow ? { ...policy, rotateAfterMs: 0 } : policy, log);
      if (r.done.some((a) => a.kind !== 'activate') || r.executed) {
        log(`reserves: ${d.network}`, { actions: r.done.map((a) => a.kind), executed: r.executed });
      }
    } catch (e) {
      log(`reserves pass failed: ${d.network}`, String(e));
    }
  }
}

/** Every wallet a rail's reserves sit in, what it holds, and whether the whole covers what is owed. */
export async function reserveReport(repo: DealRepository, decimals: number, backingOf: (network: string) => Promise<bigint>) {
  const store = reserveStore(repo);
  const policy = reservePolicy(decimals);
  return Promise.all(reserveDrivers(decimals).map(async (d) => {
    const rows = await repo.railVaults(d.network);
    const vaults = await Promise.all(rows.map(async (v) => ({
      id: v.id, address: v.address, status: v.status, owners: v.owners, activeAt: v.activeAt, createdAt: v.createdAt,
      retiredAt: v.retiredAt, replaces: v.replaces, balance: v.status === 'RETIRED' ? 0n : await d.vaultBalance(v.address),
    })));
    const hot = await d.hotBalance();
    const inflow = await d.inflowBalance();
    const owed = await store.owed(d.network);
    const backing = await backingOf(d.network);
    const held = hot + inflow + vaults.reduce((t, v) => t + v.balance, 0n);
    const live = vaults.filter((v) => v.status !== 'RETIRED').map((v) => ({
      id: v.id, status: v.status as any, balance: v.balance, activeAt: v.activeAt, replaces: v.replaces,
      pendingOut: 0n, pendingIn: 0n, hasPendingOut: false,
    }));
    return {
      network: d.network,
      hot: { address: d.hotAddress(), balance: hot, target: hotTarget({ hot, inflow, owed, refillsPending: 0n, vaults: live, now: new Date() }, policy) },
      inflow,
      vaultCap: policy.vaultCap,
      vaults,
      moves: (await repo.railVaultMoves(d.network)).slice(0, 50),
      backing, owed, held,
      // Every unit minted on this rail, and every unit burned and not yet paid, is held somewhere.
      covered: held >= backing + owed,
    };
  }));
}
