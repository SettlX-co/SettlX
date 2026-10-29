/**
 * Where a rail's reserves should sit, and what to move to get there.
 *
 * A rail's money is spread over:
 *   - the HOT wallet (the payout wallet: the Stellar treasury, the Sepolia
 *     payout contract), which pays withdrawals at once and holds only a
 *     target: 5% of the rail's reserves, at most 500,000 -- plus whatever is
 *     owed to withdrawals already burned and waiting to be paid;
 *   - VAULTS, 2-of-3 with a delay on every transfer out, each holding at
 *     most 500,000. Deposits are swept into the vault with the most room; a
 *     new vault is opened when none has room.
 *
 * Every vault is rotated after a month: a fresh vault (new keys) is opened to
 * replace it, the old one is emptied into it through the same delayed 2-of-3
 * transfer, and is retired once empty.
 *
 * A vault whose owner 0 (the server key held here) a guardian declared can no
 * longer move money with that key: nothing is planned out of it (no refill,
 * no drain, no rotation) and nothing into it. Its money waits for the
 * co-signer and the cold key (runbook §4.2). Since it is never rotated, an
 * ACTIVE one is never retired here: once the rescue has emptied it, it is
 * retired by hand (runbook §4.2). One already ROTATING is retired once empty.
 *
 * A vault whose owner-0 state could not be read this pass is treated as
 * declared for moves out of it and takes nothing in, but its room is only
 * unknown, not gone: money it could have taken never opens a new vault.
 *
 * This file only decides. It reads balances and returns actions; the rail's
 * driver carries them out and records them. Running it twice on the same
 * state returns the same actions, so a pass that dies half-way is simply
 * repeated.
 */

export type VaultStatus = 'ANNOUNCED' | 'ACTIVE' | 'ROTATING' | 'RETIRED';

export interface VaultState {
  id: string;
  status: VaultStatus;
  balance: bigint;
  activeAt: Date;
  replaces: string | null;
  /** Proposed transfers out, not yet executed or cancelled. */
  pendingOut: bigint;
  /** Proposed transfers in from other vaults, not yet executed. */
  pendingIn: bigint;
  /** Stellar can hold only one pre-signed transfer out per vault at a time. */
  hasPendingOut: boolean;
  /**
   * Whether a guardian declared the vault's owner 0 compromised (nothing is
   * planned out of or into it), or this pass could not tell (nothing out of
   * or into it this pass, and its room still counts against opening a new
   * vault). Absent means healthy.
   */
  serverKey?: 'healthy' | 'declared' | 'unknown';
}

export interface RailState {
  hot: bigint;
  /** Deposits landed but not yet swept anywhere (Sepolia's deposit contract). */
  inflow: bigint;
  /** Burned withdrawals still to be paid from the hot wallet. */
  owed: bigint;
  /** Refills on their way to the hot wallet. */
  refillsPending: bigint;
  vaults: VaultState[];
  now: Date;
}

export interface Policy {
  vaultCap: bigint;
  /** The hot wallet's target, as basis points of the rail's reserves... */
  hotBps: bigint;
  /** ...and never more than this. */
  hotMax: bigint;
  rotateAfterMs: number;
  /** One pending transfer out per vault at a time (Stellar sequence numbers). */
  oneOutflowPerVault: boolean;
}

export type Action =
  | { kind: 'activate'; vaultId: string }
  | { kind: 'sweep'; vaultId: string; amount: bigint }
  | { kind: 'park'; vaultId: string; amount: bigint }
  | { kind: 'refill'; vaultId: string; amount: bigint }
  | { kind: 'newVault'; replaces: string | null }
  | { kind: 'drain'; vaultId: string; toVaultId: string; amount: bigint }
  | { kind: 'retire'; vaultId: string };

export const DEFAULT_POLICY = (unit: bigint): Policy => ({
  vaultCap: 500_000n * unit,
  hotBps: 500n,
  hotMax: 500_000n * unit,
  rotateAfterMs: 30 * 24 * 3600 * 1000,
  oneOutflowPerVault: false,
});

const min = (a: bigint, b: bigint) => (a < b ? a : b);

export function hotTarget(s: RailState, p: Policy): bigint {
  const live = s.vaults.filter((v) => v.status === 'ACTIVE' || v.status === 'ROTATING');
  const reserves = s.hot + s.inflow + live.reduce((t, v) => t + v.balance, 0n);
  return min((reserves * p.hotBps) / 10_000n, p.hotMax);
}

export function planReserves(input: RailState, p: Policy): Action[] {
  const actions: Action[] = [];
  const now = input.now.getTime();
  // Vaults whose delay has passed count as active from this pass on.
  const vaults = input.vaults.map((v) => {
    if (v.status === 'ANNOUNCED' && v.activeAt.getTime() <= now) {
      actions.push({ kind: 'activate', vaultId: v.id });
      return { ...v, status: 'ACTIVE' as VaultStatus };
    }
    return { ...v };
  });
  const s = { ...input, vaults };
  const target = hotTarget(s, p);
  const usable = (v: VaultState) => v.serverKey === undefined || v.serverKey === 'healthy';
  const room = new Map<string, bigint>();
  // Room in vaults whose owner-0 state is unknown this pass: nothing goes in, but it is not missing either.
  let unknownRoom = 0n;
  for (const v of vaults) {
    if (v.status !== 'ACTIVE') continue;
    if (usable(v)) room.set(v.id, p.vaultCap - v.balance - v.pendingIn);
    else if (v.serverKey === 'unknown' && p.vaultCap - v.balance - v.pendingIn > 0n) unknownRoom += p.vaultCap - v.balance - v.pendingIn;
  }
  const canSend = (v: VaultState) => usable(v) && !(p.oneOutflowPerVault && v.hasPendingOut);
  // What found no vault with room: it decides how many new vaults to open.
  let homeless = 0n;

  // ---- rotation ---------------------------------------------------------
  for (const v of vaults) {
    const replacement = vaults.find((r) => r.replaces === v.id && r.status !== 'RETIRED');
    if (v.status === 'ACTIVE' && usable(v) && !replacement && now - v.activeAt.getTime() >= p.rotateAfterMs) {
      actions.push({ kind: 'newVault', replaces: v.id });
      room.delete(v.id); // nothing new goes into a vault on its way out
    }
    if (v.status === 'ROTATING') {
      const free = v.balance - v.pendingOut;
      if (free === 0n && v.pendingOut === 0n) {
        actions.push({ kind: 'retire', vaultId: v.id });
      } else if (free > 0n && replacement?.status === 'ACTIVE' && canSend(v)) {
        const amount = min(free, room.get(replacement.id) ?? 0n);
        if (amount > 0n) {
          actions.push({ kind: 'drain', vaultId: v.id, toVaultId: replacement.id, amount });
          room.set(replacement.id, (room.get(replacement.id) ?? 0n) - amount);
          v.pendingOut += amount;
          if (p.oneOutflowPerVault) v.hasPendingOut = true;
        }
      }
    }
  }

  // ---- fill vaults, most room first ---------------------------------------
  const fill = (kind: 'sweep' | 'park', amount: bigint): bigint => {
    let left = amount;
    const order = [...room.entries()].filter(([, r]) => r > 0n).sort((a, b) => (b[1] > a[1] ? 1 : b[1] < a[1] ? -1 : 0));
    for (const [id, r] of order) {
      if (left === 0n) break;
      const take = min(r, left);
      actions.push({ kind, vaultId: id, amount: take });
      room.set(id, r - take);
      left -= take;
    }
    return left;
  };
  if (input.inflow > 0n) homeless += fill('sweep', input.inflow);

  // ---- the hot wallet: refill below target, park above it -------------------
  const want = target + input.owed;
  const have = input.hot + input.refillsPending;
  if (have < want) {
    let need = want - have;
    // Vaults on their way out first, then the fullest.
    const sources = vaults
      .filter((v) => (v.status === 'ROTATING' || v.status === 'ACTIVE') && v.balance - v.pendingOut > 0n && canSend(v))
      .sort((a, b) => (a.status !== b.status ? (a.status === 'ROTATING' ? -1 : 1)
        : b.balance - b.pendingOut > a.balance - a.pendingOut ? 1 : -1));
    for (const v of sources) {
      if (need === 0n) break;
      const take = min(v.balance - v.pendingOut, need);
      actions.push({ kind: 'refill', vaultId: v.id, amount: take });
      need -= take;
    }
  } else if (input.refillsPending === 0n && input.hot > want) {
    // Park the excess, with a little slack so a payout and a park do not chase each other.
    const excess = input.hot - want;
    if (excess > target / 10n) homeless += fill('park', excess);
  }

  // ---- open as many vaults as the money without a home needs, counting those already on their way ----
  // Never open a vault for money a vault of unknown state could have taken: one failed read must not open one.
  homeless = homeless > unknownRoom ? homeless - unknownRoom : 0n;
  const opening = vaults.filter((v) => v.status === 'ANNOUNCED' && v.replaces === null).length;
  const needed = Number((homeless + p.vaultCap - 1n) / p.vaultCap) - opening;
  for (let i = 0; i < needed; i++) actions.push({ kind: 'newVault', replaces: null });
  return actions;
}
