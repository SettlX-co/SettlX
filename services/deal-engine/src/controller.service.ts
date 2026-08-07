import { eq, and, desc } from 'drizzle-orm';
import { db, schema } from './db/client';
import { keys, sealRow, openRow, openRows } from './crypto';

/**
 * Controller assignment — deterministic score over the controller pool.
 *
 *   home port match      +40   (the controller operates at the discharge port)
 *   product type match   +20   (knows the commodity)
 *   zone match           +10   (same country as the port, fallback coverage)
 *   rating               +0–20 (rating / 5 * 20)
 *   trust score          +0–10 (trustScore / 100 * 10)
 *
 * Highest score wins; ties broken by missionsCompleted (most experienced first).
 */
export interface ControllerCandidate {
  userId: string;
  score: number;
  breakdown: { port: number; product: number; zone: number; rating: number; trust: number };
  rating: string;
  trustScore: number;
  missionsCompleted: number;
  missionFee: string;
}

export function scoreController(
  p: {
    homePorts: unknown; zones: unknown; productTypes: unknown;
    rating: string; trustScore: number;
  },
  deal: { destinationPort?: string | null; productType?: string | null },
): ControllerCandidate['breakdown'] {
  const ports = (p.homePorts as string[]) ?? [];
  const zones = (p.zones as string[]) ?? [];
  const products = (p.productTypes as string[]) ?? [];
  const dp = deal.destinationPort ?? '';
  // UN/LOCODE = 2-letter country + 3-letter place; zone match uses the country prefix.
  const portCountry = dp.slice(0, 2);

  return {
    port: dp && ports.includes(dp) ? 40 : 0,
    product: deal.productType && products.includes(deal.productType) ? 20 : 0,
    zone: portCountry && zones.includes(portCountry) ? 10 : 0,
    rating: Math.round((Number(p.rating) / 5) * 20),
    trust: Math.round((p.trustScore / 100) * 10),
  };
}

export async function rankControllers(
  deal: { destinationPort?: string | null; productType?: string | null },
  exclude: string[] = [],
): Promise<ControllerCandidate[]> {
  const pool = (await db.select().from(schema.controllerProfiles)
    .where(eq(schema.controllerProfiles.status, 'ACTIVE')))
    .filter((p) => !exclude.includes(p.userId));

  const ranked = pool.map((p) => {
    const breakdown = scoreController(p, deal);
    const score = breakdown.port + breakdown.product + breakdown.zone + breakdown.rating + breakdown.trust;
    return {
      userId: p.userId, score, breakdown,
      rating: p.rating, trustScore: p.trustScore,
      missionsCompleted: p.missionsCompleted, missionFee: p.missionFee,
    };
  });

  ranked.sort((a, b) => b.score - a.score || b.missionsCompleted - a.missionsCompleted);
  return ranked;
}

export async function getProfile(userId: string) {
  const [p] = await db.select().from(schema.controllerProfiles)
    .where(eq(schema.controllerProfiles.userId, userId)).limit(1);
  return p ?? null;
}

export async function upsertProfile(input: {
  userId: string; homePorts: string[]; zones: string[]; productTypes: string[];
  rating?: string; trustScore?: number; missionFee?: string;
}) {
  const [row] = await db.insert(schema.controllerProfiles)
    .values({
      userId: input.userId,
      homePorts: input.homePorts, zones: input.zones, productTypes: input.productTypes,
      rating: input.rating ?? '0', trustScore: input.trustScore ?? 50,
      missionFee: input.missionFee ?? '150',
    })
    .onConflictDoUpdate({
      target: [schema.controllerProfiles.userId],
      set: {
        homePorts: input.homePorts, zones: input.zones, productTypes: input.productTypes,
        ...(input.rating !== undefined ? { rating: input.rating } : {}),
        ...(input.trustScore !== undefined ? { trustScore: input.trustScore } : {}),
        ...(input.missionFee !== undefined ? { missionFee: input.missionFee } : {}),
        updatedAt: new Date(),
      },
    })
    .returning();
  return row;
}

// --- missions ---

export async function createMission(input: {
  dealId: string; milestoneId: string; controllerId: string;
  assignmentScore: number; feeAmount: string;
}) {
  const [m] = await db.insert(schema.inspectionMissions)
    .values({
      dealId: input.dealId, milestoneId: input.milestoneId,
      controllerId: input.controllerId,
      assignmentScore: input.assignmentScore, feeAmount: input.feeAmount,
    })
    .onConflictDoNothing()   // one mission per milestone
    .returning();
  return m ?? null;
}

export async function getMission(id: string) {
  const [m] = await db.select().from(schema.inspectionMissions)
    .where(eq(schema.inspectionMissions.id, id)).limit(1);
  return openRow(keys(), 'inspection_missions', m);
}

export async function missionsForController(controllerId: string) {
  const rows = await db.select().from(schema.inspectionMissions)
    .where(eq(schema.inspectionMissions.controllerId, controllerId))
    .orderBy(desc(schema.inspectionMissions.assignedAt));
  return openRows(keys(), 'inspection_missions', rows);
}

export async function missionsForDeal(dealId: string) {
  const rows = await db.select().from(schema.inspectionMissions)
    .where(eq(schema.inspectionMissions.dealId, dealId))
    .orderBy(desc(schema.inspectionMissions.assignedAt));
  return openRows(keys(), 'inspection_missions', rows);
}

export async function missionForMilestone(milestoneId: string) {
  const [m] = await db.select().from(schema.inspectionMissions)
    .where(eq(schema.inspectionMissions.milestoneId, milestoneId)).limit(1);
  return openRow(keys(), 'inspection_missions', m);
}

export async function updateMission(id: string, patch: Partial<{
  status: string;
  lcVerified: boolean; deliveryNoteVerified: boolean; contentsMatch: boolean;
  notes: string; photos: unknown; declinedBy: unknown;
  controllerId: string; assignmentScore: number; feeAmount: string;
  paidTxHash: string;
  buyerRating: number; sellerRating: number;
  assignedAt: Date; acceptedAt: Date; submittedAt: Date; paidAt: Date;
}>) {
  // `notes` and `photos` are encrypted under the deal's key and bound to this
  // row, so a patch touching them needs the mission's dealId — which the patch
  // itself does not carry. Reading the row first is the cost of that binding.
  const needsSealing = 'notes' in patch || 'photos' in patch;
  if (!needsSealing) {
    await db.update(schema.inspectionMissions).set(patch as any)
      .where(eq(schema.inspectionMissions.id, id));
    return;
  }

  const [row] = await db.select({ dealId: schema.inspectionMissions.dealId })
    .from(schema.inspectionMissions)
    .where(eq(schema.inspectionMissions.id, id)).limit(1);
  if (!row) throw new Error(`mission ${id} not found`);

  const sealed = await sealRow(keys(), 'inspection_missions', { id, dealId: row.dealId, ...patch });
  // Drop the scope/identity columns again — they are inputs to the encryption,
  // not values to write back.
  const { id: _id, dealId: _dealId, ...set } = sealed;
  await db.update(schema.inspectionMissions).set(set as any)
    .where(eq(schema.inspectionMissions.id, id));
}

export async function bumpControllerStats(userId: string) {
  const p = await getProfile(userId);
  if (!p) return;
  await db.update(schema.controllerProfiles).set({
    missionsCompleted: p.missionsCompleted + 1,
    trustScore: Math.min(100, p.trustScore + 1),
    // simple reputation drift: +0.05 per completed mission, capped at 5.00
    rating: Math.min(5, Number(p.rating) + 0.05).toFixed(2),
    updatedAt: new Date(),
  }).where(eq(schema.controllerProfiles.userId, userId));
}
