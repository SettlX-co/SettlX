import { isMovable } from './stamped-keys';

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
 * transfer, and is retired once empty, with nothing pending out of it or on
 * its way into it. A vault on its way out whose
 * replacement is itself on its way out drains into the next live one down
 * the chain; one left with money and no replacement that is live or coming
 * (it was retired, or its owner 0 is declared) gets a fresh replacement.
 *
 * A vault whose owner 0 (the server key held here) is declared compromised
 * (two guardians or the admin) can no longer move money with that key: nothing is planned out of it (no refill,
 * no drain, no rotation) and nothing into it. Its money waits for the
 * co-signer and the cold key (runbook §4.2). Since it is never rotated, an
 * ACTIVE one is never retired here: once the rescue has emptied it, it is
 * retired by hand (runbook §4.2). One already ROTATING is retired once empty.
 *
 * A vault whose owner-0 state could not be read this pass is treated as
 * declared for moves out of it and takes nothing in, but its room is only
 * unknown, not gone: money it could have taken never opens a new vault.
 *
 * A vault the registry no longer lists (the vault itself was declared, by two
 * guardians or the admin, or the admin removed it) can only be emptied: the co-signer refuses a
 * REFILL out of it and the chain refuses anything into it, but signs a
 * ROTATION out of it. So it is never a refill source and takes nothing in;
 * an ACTIVE one gets a replacement at once, however young, and is drained
 * into it like any rotation, then retired once empty. With its owner 0
 * declared or unknown as well, the owner-0 rules above win: nothing is
 * planned out of it and no replacement is opened. A listing that could not
 * be read this pass is like an unknown owner 0 for refills and for money in
 * (its room never opens a vault), plans no replacement, and still lets a
 * ROTATING vault drain (a rotation is signed out of a listed or delisted
 * vault alike).
 *
 * A vault whose owner 1 (the co-signer key) or owner 2 (the cold key) the
 * admin declared (runbook §4.4) is treated like a delisted one: it is never a
 * refill source and takes nothing in (no sweep, no park), and an ACTIVE one
 * gets a replacement at once (audit DE:M-4, DE:L-2). With the cold key
 * declared it is drained into the replacement as usual (owner 0 and the
 * co-signer still sign). With owner 1 declared nothing is planned out of it
 * at all: the co-signer that key belongs to can no longer sign, and the new
 * co-signer is no owner of the vault, so its money leaves only through the
 * owner-0 and cold-key ceremony (runbook §4.4); once that has emptied it, it
 * is retired like any rotating vault. Either key unread this pass: like an
 * unread listing, plus no drain out of it.
 *
 * A vault whose stamped pair (owner 1, owner 2) is not one SettlX stamps
 * (stamped-keys.ts: the multisig changed the keys, final review I-1) is
 * treated the same way, whatever the registry says of it: never a refill
 * source, never a sweep, park or drain target, and replaced if ACTIVE. Two
 * keys SettlX does not hold may be two of its three owners, so money put into
 * it could leave by an ordinary 2-of-3 transfer. It is drained only when its
 * owner 1 is still SettlX's co-signer (the co-signer can sign, and checks the
 * destination itself); otherwise nothing is planned out of it, and its money,
 * if any, is a human's to move. A pair that could not be read this pass is
 * like an unread stamped key.
 *
 * This file only decides. It reads balances and returns actions; the rail's
 * driver carries them out and records them. Running it twice on the same
 * state returns the same actions, so a pass that dies half-way is simply
 * repeated.
 */

/**
 * QUARANTINED: a vault the engine created whose stamped pair came back not
 * SettlX's (runner.ts). It is never planned at all -- not filled, drained,
 * replaced or retired -- and is left for a human (runbook §8, KeysChanged).
 */
export type VaultStatus = 'ANNOUNCED' | 'ACTIVE' | 'ROTATING' | 'RETIRED' | 'QUARANTINED';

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
   * Whether the vault's owner 0 is declared compromised (nothing is
   * planned out of or into it), or this pass could not tell (nothing out of
   * or into it this pass, and its room still counts against opening a new
   * vault). Absent means healthy.
   */
  serverKey?: 'healthy' | 'declared' | 'unknown';
  /**
   * Whether the registry still lists the vault as a vault, no longer does
   * (declared or removed: only a ROTATION may leave it, nothing may enter),
   * or this pass could not tell. Absent means listed.
   */
  listed?: 'listed' | 'delisted' | 'unknown';
  /**
   * Whether the registry has the vault's owner 1 (the co-signer key) declared
   * compromised, or 'unknown' when this pass could not tell. Absent means healthy.
   */
  owner1Declared?: boolean | 'unknown';
  /** The same for owner 2 (the cold key). */
  owner2Declared?: boolean | 'unknown';
  /**
   * Whether its (owner 1, owner 2) is a pair SettlX stamps ('ours'); is not,
   * though owner 1 is still a SettlX co-signer key, so the vault can still be
   * drained ('foreign'); is not, and owner 1 is no co-signer of SettlX's
   * either ('foreign-cosigner'); or could not be read. Absent means ours.
   */
  stampedPair?: 'ours' | 'foreign' | 'foreign-cosigner' | 'unknown';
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
  /** The token's decimals: only to write amounts in the runner's log lines. */
  decimals: number;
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
  decimals: unit.toString().length - 1,
});

const min = (a: bigint, b: bigint) => (a < b ? a : b);

/**
 * The hot wallet's target: a share of the reserves, which are the hot wallet,
 * the deposits not yet swept and the vaults the engine can move. A vault whose
 * stamped pair is not SettlX's is no reserve (isMovable), so it does not raise
 * the target; the reserve report shows the same figure. A pair that could not
 * be read this pass ('unknown') still counts here, though the report shows it
 * at risk: otherwise one failed read would drop the target, park the hot
 * wallet's float into vaults, and leave withdrawals waiting a vault delay for
 * the refill.
 */
export function hotTarget(s: RailState, p: Policy): bigint {
  const live = s.vaults.filter((v) => (v.status === 'ACTIVE' || v.status === 'ROTATING') && isMovable(v.status, v.stampedPair === undefined || v.stampedPair === 'unknown' ? 'ours' : v.stampedPair));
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
  // Owner 0 (the key held here) can still sign for the vault.
  const usable = (v: VaultState) => v.serverKey === undefined || v.serverKey === 'healthy';
  const listing = (v: VaultState) => v.listed ?? 'listed';
  // Its co-signer key or cold key declared (the admin, runbook §4.4), or its stamped pair not SettlX's at all
  // (the multisig changed the keys, final review I-1); or either unread this pass.
  const foreign = (v: VaultState) => v.stampedPair === 'foreign' || v.stampedPair === 'foreign-cosigner';
  const stampedDeclared = (v: VaultState) => v.owner1Declared === true || v.owner2Declared === true || foreign(v);
  const stampedUnknown = (v: VaultState) => v.owner1Declared === 'unknown' || v.owner2Declared === 'unknown' || v.stampedPair === 'unknown';
  // May take money in, and send a refill out: a listed vault with a usable owner 0 and both stamped keys healthy.
  const open = (v: VaultState) => usable(v) && listing(v) === 'listed' && !stampedDeclared(v) && !stampedUnknown(v);
  const room = new Map<string, bigint>();
  // Room in vaults whose owner 0, listing or stamped keys are unknown this pass: nothing goes in, but it is not missing either.
  let unknownRoom = 0n;
  for (const v of vaults) {
    if (v.status !== 'ACTIVE') continue;
    const free = p.vaultCap - v.balance - v.pendingIn;
    if (open(v)) room.set(v.id, free);
    else if (v.serverKey !== 'declared' && listing(v) !== 'delisted' && !stampedDeclared(v) && free > 0n) unknownRoom += free;
  }
  // A drain (ROTATION) may leave a listed or a delisted vault, one with its cold key declared too, or one whose
  // stamped pair is not SettlX's while its owner 1 still is; but none whose owner 1 is declared, unread or not a
  // SettlX co-signer at all: that co-signer can no longer sign, or never could. A refill only an open one.
  const canSend = (v: VaultState) => usable(v) && v.owner1Declared !== true && v.owner1Declared !== 'unknown'
    && v.stampedPair !== 'foreign-cosigner' && v.stampedPair !== 'unknown' && !(p.oneOutflowPerVault && v.hasPendingOut);
  const canRefill = (v: VaultState) => canSend(v) && listing(v) === 'listed' && !stampedDeclared(v) && !stampedUnknown(v);
  const replacementOf = (v: VaultState) => vaults.find((r) => r.replaces === v.id && r.status !== 'RETIRED' && r.status !== 'QUARANTINED');
  /**
   * Where a rotating vault drains to. Each of its replacements is looked at:
   * an ACTIVE one that may take money is the target; one itself on its way
   * out (ROTATING, or ACTIVE, delisted or with a stamped key declared, and
   * about to be replaced this pass)
   * is looked through to its own replacements; one ANNOUNCED, or whose
   * owner 0 or listing is unread, means a target is coming (`waiting`); one
   * with its owner 0 declared, or delisted with nobody to replace it, is
   * dead. No target and nothing coming: the vault needs a fresh replacement.
   */
  const drainTarget = (v: VaultState): { target?: VaultState; waiting: boolean } => {
    const seen = new Set<string>([v.id]);
    let waiting = false;
    const walk = (from: VaultState): VaultState | undefined => {
      for (const r of vaults) {
        if (r.replaces !== from.id || r.status === 'RETIRED' || r.status === 'QUARANTINED' || seen.has(r.id)) continue;
        seen.add(r.id);
        if (r.status === 'ROTATING') {
          const t = walk(r);
          if (t) return t;
        } else if (r.status === 'ANNOUNCED') {
          if (r.serverKey !== 'declared' && listing(r) !== 'delisted' && !stampedDeclared(r)) waiting = true;
        } else if (open(r)) {
          return r;
        } else if (r.serverKey === 'declared') {
          // Never drained into, never rotated: dead.
        } else if (listing(r) === 'delisted' || stampedDeclared(r)) {
          // Rotated this pass if its owner 0 is healthy (or later, once read): its replacement is the target.
          const t = walk(r);
          if (t) return t;
          waiting = true;
        } else {
          waiting = true; // unread this pass
        }
      }
      return undefined;
    };
    const target = walk(v);
    return { target, waiting: !target && waiting };
  };
  // What found no vault with room: it decides how many new vaults to open.
  let homeless = 0n;

  // ---- rotation ---------------------------------------------------------
  for (const v of vaults) {
    const replacement = replacementOf(v);
    // A delisted vault, or one whose co-signer key or cold key is declared or whose stamped pair is not SettlX's, is replaced however young.
    const due = now - v.activeAt.getTime() >= p.rotateAfterMs || listing(v) === 'delisted' || stampedDeclared(v);
    if (v.status === 'ACTIVE' && usable(v) && !replacement && due) {
      actions.push({ kind: 'newVault', replaces: v.id });
      room.delete(v.id); // nothing new goes into a vault on its way out
    }
    if (v.status === 'ROTATING') {
      const free = v.balance - v.pendingOut;
      // Empty and quiet only: a drain still on its way in would revert forever once this vault is
      // retired (no longer a destination), and its source would stay frozen behind it (audit DE:M-2).
      if (free === 0n && v.pendingOut === 0n && v.pendingIn === 0n) {
        actions.push({ kind: 'retire', vaultId: v.id });
      } else {
        // Room only exists in an ACTIVE vault that may take money in: never a delisted or declared one.
        const { target, waiting } = drainTarget(v);
        if (free > 0n && usable(v) && !target && !waiting) {
          // Its replacement is gone (retired), or can never take money (owner 0 declared): open a fresh one.
          // It is ANNOUNCED from the next pass on, so this is planned once, not every pass.
          actions.push({ kind: 'newVault', replaces: v.id });
        }
        const amount = free > 0n && target && canSend(v) ? min(free, room.get(target.id) ?? 0n) : 0n;
        if (amount > 0n) {
          actions.push({ kind: 'drain', vaultId: v.id, toVaultId: target!.id, amount });
          room.set(target!.id, (room.get(target!.id) ?? 0n) - amount);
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
      .filter((v) => (v.status === 'ROTATING' || v.status === 'ACTIVE') && v.balance - v.pendingOut > 0n && canRefill(v))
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
  // A delisted one, or one with a stamped key declared or a stamped pair not SettlX's, will never take anything.
  const opening = vaults.filter((v) => v.status === 'ANNOUNCED' && v.replaces === null && listing(v) !== 'delisted' && !stampedDeclared(v)).length;
  const needed = Number((homeless + p.vaultCap - 1n) / p.vaultCap) - opening;
  for (let i = 0; i < needed; i++) actions.push({ kind: 'newVault', replaces: null });
  return actions;
}
