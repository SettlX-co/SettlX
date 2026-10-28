import { randomBytes, randomUUID } from 'node:crypto';
import { planReserves, type Action, type Policy, type RailState, type VaultState } from './plan';

/**
 * Carries out the reserve plan on one rail, and runs moves that are due.
 *
 * Everything is recorded before or as it is done: a vault is stored before
 * it is used, a transfer out is stored with its once-only reference before
 * it is proposed, and a move is marked executed only after the chain did it.
 * A pass that dies half-way is repeated: the plan is recomputed from what the
 * chain and the records say, and a reference already proposed or executed is
 * recognised as such by the driver.
 */

export interface VaultRow {
  id: string;
  address: string;
  status: VaultState['status'];
  activeAt: Date;
  replaces: string | null;
}

export interface MoveRow {
  id: string;
  fromVault: string;
  toAddress: string;
  toVault: string | null;
  amount: bigint;
  reason: 'REFILL' | 'ROTATION' | 'SPREAD';
  status: 'PROPOSED' | 'EXECUTED' | 'CANCELLED' | 'FAILED';
  readyAt: Date;
  ref: string;
  signed: string | null;
}

/** What a rail must be able to do for its reserves. */
export interface ReserveDriver {
  network: string;
  oneOutflowPerVault: boolean;
  hotAddress(): string;
  hotBalance(): Promise<bigint>;
  /** Deposits landed and not yet swept (Sepolia's deposit contract); 0 where deposits land in the hot wallet. */
  inflowBalance(): Promise<bigint>;
  vaultBalance(address: string): Promise<bigint>;
  /**
   * Open a fresh vault: owner 0 is a new key held here; owners 1 and 2 are the
   * co-signer's and the cold key, stamped by the registry. `serverSecret` is
   * owner 0's key, the only one this service ever holds. Returns when it may be used.
   */
  createVault(): Promise<{ address: string; owners: string[]; serverSecret: string; activeAt: Date }>;
  sweep(vault: string, amount: bigint): Promise<string>;
  park(vault: string, amount: bigint): Promise<string>;
  /** Sign as owner 0 with `serverSecret` and obtain the co-signer's signature for `reason`. */
  proposeMove(vault: VaultRow, serverSecret: string, to: string, amount: bigint, ref: string, reason: MoveRow['reason']): Promise<{ readyAt: Date; signed?: string; tx?: string }>;
  executeMove(vault: VaultRow, move: MoveRow): Promise<string>;
  retire(vault: VaultRow): Promise<void>;
}

export interface ReserveStore {
  vaults(network: string): Promise<VaultRow[]>;
  moves(network: string, status: MoveRow['status']): Promise<MoveRow[]>;
  /** The vault's owner-0 key: the one owner key kept here. */
  serverSecret(vaultId: string): Promise<string>;
  addVault(v: { network: string; address: string; owners: string[]; serverSecret: string; activeAt: Date; replaces: string | null }): Promise<string>;
  setVaultStatus(id: string, status: VaultState['status']): Promise<void>;
  addMove(m: Omit<MoveRow, 'status'> & { network: string }): Promise<void>;
  setMove(id: string, patch: Partial<Pick<MoveRow, 'status' | 'readyAt' | 'signed'>> & { proposeTx?: string; executeTx?: string; error?: string | null }): Promise<void>;
  /** Burned withdrawals on this rail not yet paid. */
  owed(network: string): Promise<bigint>;
}

export async function reservesTick(
  d: ReserveDriver, s: ReserveStore, policy: Policy, log: (m: string, x?: unknown) => void, now = new Date(),
): Promise<{ done: Action[]; executed: number }> {
  const rows = (await s.vaults(d.network)).filter((v) => v.status !== 'RETIRED');
  const pending = await s.moves(d.network, 'PROPOSED');

  // ---- moves whose delay has passed ------------------------------------------
  let executed = 0;
  for (const m of pending.filter((x) => x.readyAt.getTime() <= now.getTime())) {
    const from = rows.find((v) => v.id === m.fromVault);
    if (!from) continue;
    try {
      const tx = await d.executeMove(from, m);
      await s.setMove(m.id, { status: 'EXECUTED', executeTx: tx, error: null });
      executed++;
    } catch (e) {
      await s.setMove(m.id, { error: String((e as Error)?.message ?? e).slice(0, 500) });
      log(`${d.network}: move ${m.id} could not run yet`, String(e));
    }
  }
  const stillPending = (await s.moves(d.network, 'PROPOSED'));

  // ---- the plan --------------------------------------------------------------
  const vaults: VaultState[] = await Promise.all(rows.map(async (v) => {
    const out = stillPending.filter((m) => m.fromVault === v.id);
    const into = stillPending.filter((m) => m.toVault === v.id);
    return {
      id: v.id, status: v.status, balance: await d.vaultBalance(v.address), activeAt: v.activeAt, replaces: v.replaces,
      pendingOut: out.reduce((t, m) => t + m.amount, 0n), pendingIn: into.reduce((t, m) => t + m.amount, 0n),
      hasPendingOut: out.length > 0,
    };
  }));
  const state: RailState = {
    hot: await d.hotBalance(), inflow: await d.inflowBalance(), owed: await s.owed(d.network),
    refillsPending: stillPending.filter((m) => m.reason === 'REFILL').reduce((t, m) => t + m.amount, 0n),
    vaults, now,
  };
  const actions = planReserves(state, { ...policy, oneOutflowPerVault: d.oneOutflowPerVault });

  const done: Action[] = [];
  for (const a of actions) {
    try {
      const v = 'vaultId' in a ? rows.find((r) => r.id === a.vaultId) : undefined;
      switch (a.kind) {
        case 'activate':
          await s.setVaultStatus(a.vaultId, 'ACTIVE');
          break;
        case 'sweep':
          await d.sweep(v!.address, a.amount);
          break;
        case 'park':
          await d.park(v!.address, a.amount);
          break;
        case 'refill':
        case 'drain': {
          const to = a.kind === 'refill' ? d.hotAddress() : rows.find((r) => r.id === a.toVaultId)!.address;
          const ref = `0x${randomBytes(32).toString('hex')}`;
          // Recorded first: a transfer proposed on the chain must never be one no record knows of.
          const id = randomUUID();
          await s.addMove({
            id, network: d.network, fromVault: v!.id, toAddress: to, toVault: a.kind === 'drain' ? a.toVaultId : null,
            amount: a.amount, reason: a.kind === 'refill' ? 'REFILL' : 'ROTATION',
            readyAt: new Date(now.getTime() + 7 * 24 * 3600 * 1000), ref, signed: null,
          });
          try {
            const p = await d.proposeMove(v!, await s.serverSecret(v!.id), to, a.amount, ref, a.kind === 'refill' ? 'REFILL' : 'ROTATION');
            await s.setMove(id, { readyAt: p.readyAt, signed: p.signed ?? null, proposeTx: p.tx });
          } catch (e) {
            await s.setMove(id, { status: 'FAILED', error: String((e as Error)?.message ?? e).slice(0, 500) });
            throw e;
          }
          break;
        }
        case 'newVault': {
          const nv = await d.createVault();
          await s.addVault({ network: d.network, ...nv, replaces: a.replaces });
          if (a.replaces) await s.setVaultStatus(a.replaces, 'ROTATING');
          break;
        }
        case 'retire':
          await d.retire(v!);
          await s.setVaultStatus(a.vaultId, 'RETIRED');
          break;
      }
      done.push(a);
    } catch (e) {
      // One action failing does not stop the others; the next pass plans again.
      log(`${d.network}: ${a.kind} failed`, String((e as Error)?.message ?? e).slice(0, 300));
    }
  }
  return { done, executed };
}
