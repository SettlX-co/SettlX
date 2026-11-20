/**
 * What the co-signer will put its key to. Pure: every fact comes from the
 * chain (read by the caller from the co-signer's own RPC) and from its own
 * audit log -- never from the deal-engine, which is exactly what a compromise
 * would be speaking through.
 *
 * The rules, in order of what they stop:
 *   - the amount must be a positive bigint (a runtime NaN or string would
 *     slip past every comparison below, so it is refused first);
 *   - only vaults the registry built that this key co-owns, still listed --
 *     except for a ROTATION: a vault the registry built and no longer lists
 *     (retired, removed, or itself declared) can only be emptied, and a
 *     rotation into a vault of the set is the way to empty it. Nothing on
 *     chain stops a delisted vault from proposing; the destination rules
 *     below still hold in full;
 *   - no refill or spread out of a vault whose owner 0 (the deal-engine's
 *     server key) is declared (two guardians or the admin): paired with that
 *     key it would only revert on chain, while an EVM co-signature never
 *     expires and a refill would hold headroom until spent. Refused before
 *     any limit is counted.
 *     A ROTATION out of it stays possible -- the co-signer + cold key rescue
 *     of runbook 4.2 -- under the rotation rules below: into a listed,
 *     undeclared, registry-built vault co-owned by this co-signer and the
 *     cold key, within `perMove`, and counted toward no refill limit;
 *   - only to a listed, undeclared destination of the right kind for the
 *     reason (a refill goes to the hot wallet, a rotation or spread to a
 *     vault), and a destination vault must itself have been built by the
 *     registry and be co-owned by this co-signer and the configured cold key
 *     -- a stolen creator key can list a vault of [attacker, cosigner, cold],
 *     and "listed" alone would trust it. Owner 0 is a per-vault key and is
 *     deliberately not checked. For a ROTATION only, a destination co-owned
 *     by the NEXT co-signer (owner 1 = NEXT_COSIGNER, owner 2 = the cold key
 *     or NEXT_COLD) also qualifies: that is how a retiring co-signer empties
 *     its vaults into the ones its successor co-owns (runbook 4.9). Either
 *     way neither of those two keys of the destination may be declared;
 *   - never more than `perMove` at once;
 *   - refills: never past `hotCeiling` in the hot wallet (counting refills
 *     already signed but not yet executed -- vault transfers wait at least
 *     24 h, so two refills that each fit alone could overfill it together),
 *     and never more than `per24h` in a rolling day -- the one way money
 *     leaves the vault set. Rotations and spreads stay inside the registry's
 *     vault set, so they are exempt from the 24 h total (a monthly rotation
 *     moves the whole reserve) but are still bounded per move.
 *
 * Contract with the caller:
 *   - `signedLast24h` counts REFILLS only; rotations and spreads are not
 *     counted toward it.
 *   - Limits and counters (`signedLast24h`, `pendingRefills`, `hotBalance`)
 *     are per network, in that network's token units.
 *   - The caller must check and record atomically: `decide()` is pure, so two
 *     concurrent requests that each read the same counters would both pass.
 *     Take a lock (or a transaction) around read counters -> decide -> record
 *     the signature.
 *   - A source vault declared compromised is covered by `vaultListed` being
 *     false, since declaring a vault delists it: only a ROTATION may leave
 *     it, as out of any delisted vault (its honest owners empty it, runbook
 *     4.1). Its owner 0 declared is `sourceServerHealthy` being false:
 *     declaring a key delists nothing.
 *   - ROTATION and SPREAD signatures are never counted toward `per24h` or
 *     `pendingRefills` (audit.ts counts REFILL lines only), so a rotation
 *     signed out of such a vault holds no refill headroom even if unused.
 */
export type Reason = 'REFILL' | 'ROTATION' | 'SPREAD';
export interface MoveRequest { network: string; vault: string; to: string; amount: bigint; reason: Reason }
export interface ChainFacts {
  vaultFromRegistry: boolean;
  vaultListed: boolean;
  iAmOwner: boolean;
  destinationKind: 'vault' | 'hot' | 'none';
  /** The destination was built by this registry / factory. */
  destinationFromRegistry: boolean;
  /** Destination vault's owner 1 is this co-signer and owner 2 is the configured cold key. */
  destinationOwnersOk: boolean;
  /**
   * Destination vault's owner 1 is the configured next co-signer
   * (NEXT_COSIGNER) and owner 2 is the cold key or the configured NEXT_COLD.
   * Always false when no next co-signer is configured. Counts for a ROTATION only.
   */
  destinationOwnersNext: boolean;
  /**
   * Neither the destination vault's owner 1 (its co-signer) nor its owner 2
   * (its cold key) is declared compromised in the registry. False where no
   * registry-built vault was read (the hot wallet: not checked for it).
   * Owner 0 is not checked: money in a vault whose owner 0 is declared still
   * needs the co-signer and the cold key, which is the rescue.
   */
  destinationOwnersHealthy: boolean;
  destinationCompromised: boolean;
  hotBalance: bigint;
  /** Refills this co-signer signed that have not yet executed. */
  pendingRefills: bigint;
  /**
   * The source vault's owner at index 0 (the server key; owner order is fixed
   * [server, cosigner, cold]) is not declared compromised in the registry.
   * False for a vault the registry did not build: its owners are not trusted.
   */
  sourceServerHealthy: boolean;
}
export interface Limits { perMove: bigint; per24h: bigint; hotCeiling: bigint }
export interface Decision { ok: boolean; reason?: string }

const no = (reason: string): Decision => ({ ok: false, reason });

export function decide(req: MoveRequest, facts: ChainFacts, limits: Limits, signedLast24h: bigint): Decision {
  if (typeof req.amount !== 'bigint') return no('amount must be a bigint');
  if (req.amount <= 0n) return no('zero amount');
  if (!facts.vaultFromRegistry) return no('vault not built by the registry');
  // A delisted vault can only be emptied: a rotation into the vault set, under every destination rule below.
  if (!facts.vaultListed && req.reason !== 'ROTATION') return no('vault not listed');
  if (!facts.iAmOwner) return no('not an owner of this vault');
  // Only the co-signer + cold key rescue (a ROTATION) may leave a vault whose server key is declared.
  if (!facts.sourceServerHealthy && req.reason !== 'ROTATION') return no('source server key declared');
  if (facts.destinationKind === 'none') return no('destination not listed');
  if (facts.destinationCompromised) return no('destination compromised');
  if (facts.destinationKind === 'vault') {
    if (!facts.destinationFromRegistry) return no('destination vault not built by the registry');
    const nextPair = req.reason === 'ROTATION' && facts.destinationOwnersNext;
    if (!facts.destinationOwnersOk && !nextPair) return no('destination vault not co-owned by the co-signer and cold key');
    // The right keys, but one of them declared (stamped keys: by the admin only): money moved in would rest on a written-off key.
    if (!facts.destinationOwnersHealthy) return no('destination vault has a declared co-signer or cold key');
  }
  if (req.amount > limits.perMove) return no('above the per-move limit');
  if (req.reason === 'REFILL') {
    if (facts.destinationKind !== 'hot') return no('refill must go to the hot wallet');
    if (facts.hotBalance + facts.pendingRefills + req.amount > limits.hotCeiling) {
      return no('refill would overfill the hot wallet');
    }
    if (signedLast24h + req.amount > limits.per24h) return no('24 h refill limit reached');
  } else if (req.reason === 'ROTATION' || req.reason === 'SPREAD') {
    if (facts.destinationKind !== 'vault') return no('rotation or spread must go to a vault');
  } else {
    return no('unknown reason');
  }
  return { ok: true };
}
