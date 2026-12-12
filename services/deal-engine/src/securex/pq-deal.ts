import { ethers } from 'ethers';

/**
 * Which SecureX deals are hybrid (DealEscrow createHybrid, ML-DSA-65), decided once per deal and stored in its
 * context as `securexPq` ({ scheme: 2 } or null). Every signer and every check of that deal follows the stored
 * decision, so a deal never changes format halfway: signatures collected before the escrow exists (the seller's
 * activation, the buyer's at finalisation) are already in the format the escrow will take.
 */
export type DealPq = { scheme: 2 } | null;

/** SECUREX_HYBRID=ml-dsa-65 turns hybrid deals on; it needs SECUREX_PQ_VERIFIER, the ML-DSA-65 adapter's address. */
export function hybridSetting(): { verifier: string } | null {
  const v = process.env.SECUREX_HYBRID?.trim();
  if (!v) return null;
  if (v !== 'ml-dsa-65') throw new Error(`SECUREX_HYBRID must be ml-dsa-65 or unset, not ${v}`);
  const verifier = process.env.SECUREX_PQ_VERIFIER?.trim();
  if (!verifier || !ethers.isAddress(verifier)) {
    throw new Error('SECUREX_HYBRID=ml-dsa-65 needs SECUREX_PQ_VERIFIER, the ML-DSA-65 verifier address registered on the escrow');
  }
  return { verifier: ethers.getAddress(verifier) };
}

export interface PqDealDeps {
  hybridOn: () => boolean;
  /** The registration (signing_keys.public_key_jwk) of this user on this deal, or null. */
  keyOf: (userId: string, dealId: string) => Promise<{ pq?: unknown } | null>;
  save: (dealId: string, pq: DealPq) => Promise<void>;
}

export async function securexPqOf(
  d: PqDealDeps,
  deal: { id: string; buyerId: string | null; sellerId: string | null; escrowContractId?: string | null; context?: any },
): Promise<DealPq> {
  const stored = deal.context?.securexPq;
  if (stored !== undefined) return stored;
  let pq: DealPq = null;
  // A deal whose escrow exists was created before this decision existed: legacy. A party that already registered a
  // key without a post-quantum half keeps the deal legacy rather than being asked to register again.
  if (!deal.escrowContractId && d.hybridOn()) {
    const keys = await Promise.all([deal.buyerId, deal.sellerId].map((u) => (u ? d.keyOf(u, deal.id) : null)));
    if (keys.every((k) => !k || k.pq)) pq = { scheme: 2 };
  }
  await d.save(deal.id, pq);
  return pq;
}
