import { RiderTableError } from '@settlx/securex';
import { payloadFor, type RiderTable, type SecurexEnv } from '../securex/actions';
import { verifyEscrowSignature } from '../securex/seats';
import { carveOutDecimals, riderTable } from './carve-out';

/**
 * The rider a linked sale is funded with (DealEscrow.setRider; securex/settlement.ts ensureRider): its purchase's
 * table, paid to the hot wallet, and the trader's ApproveRider signature given at acceptance. The signature is
 * checked again against the table as it stands now: a purchase or a hot wallet that changed since, or an acceptance
 * that failed after the signature was kept, makes the trader sign the carve-out again on the sale's page (POST
 * /v1/deals/:id/rider; an accepted sale cannot be accepted again), and nothing is funded meanwhile. So the escrow is
 * never sent a table the trader did not sign.
 */
export interface RiderPlan extends RiderTable { signature: string }

/**
 * The rider cannot be had for a reason the trader acts on (sign the carve-out again) or SettlX does (a hot wallet, a
 * purchase amount). Its message is answered to whoever finalises: it names no amount.
 */
export class RiderPlanError extends Error {
  constructor(message: string) { super(message); this.name = 'RiderPlanError'; }
}

export interface RiderPlanDeps {
  liveLink(saleId: string): Promise<{ state: string; purchaseDealId: string } | null>;
  purchaseMilestones(purchaseId: string): Promise<Array<{ seq: number; trancheAmount: string | number | null }>>;
  /** The hot wallet's address, or null on a deployment without one. */
  collectionAddress(): string | null;
  /** The sale token's environment: its decimals, and the domain the trader signed in. */
  env(): Promise<SecurexEnv>;
  /** The decimals a supplier's DUE row is converted with (server.ts supplierRowDecimals): the table's too. */
  dueRowDecimals(): Promise<number>;
  /** The trader's stored 'rider' signature (securex_signatures, party SELLER), or null. */
  signature(saleId: string): Promise<string | null>;
  /** The sale's seller's key for this deal, or null when they have none. */
  sellerAddress(sale: { id: string }): Promise<string | null>;
  /** The seller's registered post-quantum key for this deal, or null. */
  sellerPqKey(): Promise<string | null>;
  /** Whether the sale's escrow was created hybrid: the trader's signature then carries an ML-DSA half. */
  hybrid(): Promise<boolean>;
}

const SIGN_AGAIN = "the trader's approval of the supplier's carve-out does not match the purchase or the collection address as they stand: the trader signs the supplier's carve-out again on the sale's page";

/**
 * Null for a deal that is not a sale with a live link (nothing else is read). A RiderPlanError when the plan cannot
 * be had for a reason someone must act on; any other error (a read that failed) is thrown as it is.
 */
export async function riderPlanOf(
  d: RiderPlanDeps, deal: { id: string; b2bRole?: string | null; totalAmount?: string | number; feeBps?: number },
): Promise<RiderPlan | null> {
  if (deal.b2bRole !== 'SALE') return null;
  const link = await d.liveLink(deal.id);
  if (!link || link.state === 'CANCELLED') return null;
  const payee = d.collectionAddress();
  if (!payee) throw new RiderPlanError("this deployment has no hot wallet to collect the supplier's share: a back-to-back sale cannot be funded");
  const env = await d.env();
  // The table as the acceptance built it (server.ts riderTableOf): the same builder and the same decimals.
  let table: RiderTable;
  try {
    const decimals = carveOutDecimals({ saleToken: env.decimals, dueRows: await d.dueRowDecimals() });
    table = riderTable(await d.purchaseMilestones(link.purchaseDealId), decimals, payee);
  } catch (e) {
    if (e instanceof RiderTableError) throw new RiderPlanError(`the supplier's carve-out cannot be set: ${e.message}`);
    throw e;
  }
  const signature = await d.signature(deal.id);
  if (!signature) throw new RiderPlanError("the trader has not approved the supplier's carve-out: the trader signs the supplier's carve-out again on the sale's page");
  const seller = await d.sellerAddress(deal);
  if (!seller) throw new RiderPlanError("the sale's seller has no key for this deal: contact SettlX");
  // Only the deal id, the payee and the table enter the ApproveRider message; the rest is the shape payloadFor takes.
  const payload = await payloadFor(env, {
    id: deal.id, totalAmount: deal.totalAmount ?? '0', feeBps: deal.feeBps ?? 0, milestones: [], buyer: null, seller,
  }, { kind: 'rider' }, { rider: table });
  const hybrid = await d.hybrid();
  const sellerKey = { address: seller, pqPublicKey: hybrid ? await d.sellerPqKey() : null };
  if (!verifyEscrowSignature(payload, signature, sellerKey, hybrid)) throw new RiderPlanError(SIGN_AGAIN);
  return { ...table, signature };
}

/**
 * The platform alarm for a sale stuck on a rider mismatch (securex/settlement.ts ensureRider): on the platform log,
 * since the sale's own history is its end buyer's to read; the sale and the reason only, never an amount or a table
 * hash (which a one-tranche sale's supplier price can be recovered from). Every finalisation retries the funding, so
 * one already logged for the same sale and reason is not written again.
 */
export function riderMismatchAlarm(repo: {
  platformAuditHas(eventType: string, match: Record<string, string>): Promise<boolean>;
  recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<unknown>;
}): (saleDealId: string, reason: 'PAYEE' | 'TABLE') => Promise<void> {
  return async (saleDealId, reason) => {
    const payload = { saleDealId, reason };
    if (await repo.platformAuditHas('B2B_CARVEOUT_MISMATCH', payload)) return;
    await repo.recordAudit(null, 'system', 'B2B_CARVEOUT_MISMATCH', payload);
  };
}
