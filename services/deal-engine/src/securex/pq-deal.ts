import { ethers } from 'ethers';

/**
 * Which SecureX deals are hybrid (DealEscrow createHybrid, ML-DSA-65), decided once per deal and stored in its
 * context as `securexPq` ({ scheme: 2 } or null). Every signer and every check of that deal follows the stored
 * decision, so a deal never changes format halfway: signatures collected before the escrow exists (the seller's
 * activation, the buyer's at finalisation) are already in the format the escrow will take.
 */
export type DealPq = { scheme: 2 } | null;

/**
 * SECUREX_PQ_VERIFIER, the ML-DSA-65 verifier address SettlX publishes (checksummed), whenever it is set: read
 * independently of SECUREX_HYBRID, so turning the switch off stops new hybrid deals without blocking the funding and
 * checks of those already hybrid. Null when unset; throws when it is set but not an address.
 */
export function pqVerifierSetting(): string | null {
  const v = process.env.SECUREX_PQ_VERIFIER?.trim();
  if (!v) return null;
  if (!ethers.isAddress(v)) throw new Error('SECUREX_PQ_VERIFIER must be an address: the ML-DSA-65 verifier registered on the escrow');
  return ethers.getAddress(v);
}

/**
 * SECUREX_HYBRID=ml-dsa-65 makes NEW deals hybrid; it needs SECUREX_PQ_VERIFIER, the ML-DSA-65 adapter's address.
 * It decides new deals only: a deal already hybrid stays hybrid with the switch off (pqVerifierSetting).
 */
export function hybridSetting(): { verifier: string } | null {
  const v = process.env.SECUREX_HYBRID?.trim();
  if (!v) return null;
  if (v !== 'ml-dsa-65') throw new Error(`SECUREX_HYBRID must be ml-dsa-65 or unset, not ${v}`);
  let verifier: string | null = null;
  try { verifier = pqVerifierSetting(); } catch { /* refused below */ }
  if (!verifier) {
    throw new Error('SECUREX_HYBRID=ml-dsa-65 needs SECUREX_PQ_VERIFIER, the ML-DSA-65 verifier address registered on the escrow');
  }
  return { verifier };
}

/**
 * The hybrid settings, checked once at startup (server.ts start, after the secrets are loaded) so a misconfiguration
 * stops the engine rather than a funding: a switch value other than ml-dsa-65; the switch on without a valid
 * SECUREX_PQ_VERIFIER, or without a SettlX seat post-quantum key that derives (`platformPqKey`, seats.ts); and a
 * SECUREX_PQ_VERIFIER set but not an address, whatever the switch; and a malformed seed that is set, the current one or an
 * entry of SECUREX_PLATFORM_PQ_SEEDS_RETIRED, whatever the switch. With none set nothing is required. No message carries a secret's value.
 */
export function checkHybridSettings(platformPqKey: () => unknown, configuredPqKeys: () => unknown = () => undefined): void {
  pqVerifierSetting();
  // Every configured seed, current or retired, signs for the deals created with it whatever the switch says: a malformed
  // one stops the engine now, not the first settlement that needs it. Its message names the setting (and a retired
  // entry's position) only.
  configuredPqKeys();
  if (!hybridSetting()) return;
  try {
    platformPqKey();
  } catch {
    throw new Error('SECUREX_HYBRID=ml-dsa-65 needs SECUREX_PLATFORM_PQ_SEED, the SettlX seat\'s post-quantum seed: it is missing or is not 32 bytes of 0x-prefixed hex');
  }
}

export interface PqDealDeps {
  hybridOn: () => boolean;
  /** The registration (signing_keys.public_key_jwk) of this user on this deal, or null. */
  keyOf: (userId: string, dealId: string) => Promise<{ pq?: unknown } | null>;
  /** The escrow's own post-quantum binding (DealEscrow.pqBindingOf): its verifier, zero on a legacy escrow. */
  chainBinding: (escrowContractId: string) => Promise<{ verifier: string } | null>;
  /** Stores the decision unless one is stored already (first writer wins) and answers the one stored. */
  save: (dealId: string, pq: DealPq) => Promise<DealPq>;
}

/**
 * The deal's decision: the stored one; otherwise, once its escrow exists, what the escrow itself was created as (a
 * non-zero verifier is hybrid), so a decision lost or never stored (a deal in flight when this shipped) follows the
 * chain; otherwise, for a new deal, hybrid when the switch is on and no party registered a key without a post-quantum
 * half (that party keeps the deal legacy rather than being asked to register again). Stored first-writer-wins, and the
 * stored decision is the one answered.
 */
export async function securexPqOf(
  d: PqDealDeps,
  deal: { id: string; buyerId: string | null; sellerId: string | null; escrowContractId?: string | null; context?: any },
): Promise<DealPq> {
  const stored = deal.context?.securexPq;
  if (stored !== undefined) return stored;
  let pq: DealPq = null;
  if (deal.escrowContractId) {
    const binding = await d.chainBinding(deal.escrowContractId);
    if (binding && BigInt(binding.verifier) !== 0n) pq = { scheme: 2 };
  } else if (d.hybridOn()) {
    const keys = await Promise.all([deal.buyerId, deal.sellerId].map((u) => (u ? d.keyOf(u, deal.id) : null)));
    if (keys.every((k) => !k || k.pq)) pq = { scheme: 2 };
  }
  return d.save(deal.id, pq);
}
