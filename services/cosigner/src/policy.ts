/**
 * What the co-signer will put its key to. Pure: every fact comes from the
 * chain (read by the caller from the co-signer's own RPC) and from its own
 * audit log -- never from the deal-engine, which is exactly what a compromise
 * would be speaking through.
 *
 * The rules, in order of what they stop:
 *   - only vaults the registry built, still listed, that this key co-owns;
 *   - only to a listed, undeclared destination of the right kind for the
 *     reason (a refill goes to the hot wallet, a rotation or spread to a
 *     vault), and a destination vault must itself have been built by the
 *     registry -- a stolen creator key can list a vault of
 *     [attacker, cosigner, cold], and "listed" alone would trust it;
 *   - never more than `perMove` at once;
 *   - refills: never past `hotCeiling` in the hot wallet, and never more than
 *     `per24h` in a rolling day -- the one way money leaves the vault set.
 *     Rotations and spreads stay inside the registry's vault set, so they are
 *     exempt from the 24 h total (a monthly rotation moves the whole reserve)
 *     but are still bounded per move.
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
  destinationCompromised: boolean;
  hotBalance: bigint;
}
export interface Limits { perMove: bigint; per24h: bigint; hotCeiling: bigint }
export interface Decision { ok: boolean; reason?: string }

const no = (reason: string): Decision => ({ ok: false, reason });

export function decide(req: MoveRequest, facts: ChainFacts, limits: Limits, signedLast24h: bigint): Decision {
  if (req.amount <= 0n) return no('zero amount');
  if (!facts.vaultFromRegistry) return no('vault not built by the registry');
  if (!facts.vaultListed) return no('vault not listed');
  if (!facts.iAmOwner) return no('not an owner of this vault');
  if (facts.destinationKind === 'none') return no('destination not listed');
  if (facts.destinationCompromised) return no('destination compromised');
  if (facts.destinationKind === 'vault' && !facts.destinationFromRegistry) {
    return no('destination vault not built by the registry');
  }
  if (req.amount > limits.perMove) return no('above the per-move limit');
  if (req.reason === 'REFILL') {
    if (facts.destinationKind !== 'hot') return no('refill must go to the hot wallet');
    if (facts.hotBalance + req.amount > limits.hotCeiling) return no('refill would overfill the hot wallet');
    if (signedLast24h + req.amount > limits.per24h) return no('24 h refill limit reached');
  } else if (req.reason === 'ROTATION' || req.reason === 'SPREAD') {
    if (facts.destinationKind !== 'vault') return no('rotation must go to a vault');
  } else {
    return no('unknown reason');
  }
  return { ok: true };
}
