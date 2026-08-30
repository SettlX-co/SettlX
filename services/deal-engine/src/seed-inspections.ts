import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { db, schema } from './db/client';
import { DealRepository } from './deal.repository';
import * as ctrl from './controller.service';
import { keys, openRows } from './crypto';

const repo = new DealRepository();

// Mission status spread per deal, so a controller's dashboard shows one of each
// stage rather than six identical rows. Applied to milestones in seq order.
const STATUS_PLAN = [
  ['SUBMITTED', 'ACCEPTED'],
  ['ACCEPTED', 'ASSIGNED'],
  ['SUBMITTED', 'ASSIGNED'],
] as const;

const NOTES = 'Container seals intact. Bill of lading matches the packing list. Weight verified on the dock scale.';

function daysAgo(n: number): Date {
  return new Date(Date.now() - n * 24 * 60 * 60 * 1000);
}

async function main() {
  // `homePorts`/`productTypes` are encrypted jsonb — read raw and indexed
  // below, ((ciphertext string) as string[])[0] silently returns the
  // string's first CHARACTER instead of throwing, so a deal's
  // destinationPort/productType got seeded with one garbage letter.
  const rawPool = await db.select().from(schema.controllerProfiles)
    .where(eq(schema.controllerProfiles.status, 'ACTIVE'));
  const pool = await openRows(keys(), 'controller_profiles', rawPool);
  if (pool.length === 0) {
    console.error('no active controller profiles — run seed-controllers.ts first');
    process.exit(1);
  }
  const contacts = await repo.listContacts();
  const nameOf = (userId: string) =>
    contacts.find((c) => c.userId === userId)?.name ?? userId.slice(0, 8);

  // Deals that have milestones are the only ones a mission can attach to
  // (inspection_missions is unique per milestone).
  const allMilestones = await db.select().from(schema.milestones);
  const byDeal = new Map<string, typeof allMilestones>();
  for (const m of allMilestones) {
    const list = byDeal.get(m.dealId) ?? [];
    list.push(m);
    byDeal.set(m.dealId, list);
  }
  if (byDeal.size === 0) {
    console.error('no milestones found — nothing to attach missions to');
    process.exit(1);
  }

  const dealIds = [...byDeal.keys()];
  console.log(`${dealIds.length} deal(s) with milestones, ${pool.length} active controller(s)\n`);

  let created = 0;
  let dealIdx = 0;

  for (const dealId of dealIds) {
    const deal = await repo.get(dealId);
    if (!deal) continue;

    // Give each deal a destination port + product type drawn from one controller's
    // profile, so the ranking has real signal. Without these the score collapses to
    // rating+trust and the same controller always wins, which hides the matching
    // logic the demo is meant to show. Only fills NULLs — never overwrites.
    const scenarioOwner = pool[dealIdx % pool.length];
    const port = ((scenarioOwner.homePorts as string[]) ?? [])[0];
    const product = ((scenarioOwner.productTypes as string[]) ?? [])[0];
    const patch: Record<string, unknown> = {};
    if (!deal.destinationPort && port) patch.destinationPort = port;
    if (!deal.productType && product) patch.productType = product;
    if (Object.keys(patch).length > 0) {
      await db.update(schema.deals).set({ ...patch, updatedAt: new Date() })
        .where(eq(schema.deals.id, dealId));
      console.log(`${deal.reference}: set ${Object.entries(patch).map(([k, v]) => `${k}=${v}`).join(' ')}`);
    }

    const refreshed = await repo.get(dealId);
    const ranked = await ctrl.rankControllers(refreshed!);
    const best = ranked[0];
    const expected = scenarioOwner.userId;
    const flag = best.userId === expected ? 'ok' : `NOTE: expected ${nameOf(expected)}`;
    console.log(`${deal.reference}: -> ${nameOf(best.userId)} score=${best.score} ${flag}`);

    const milestones = (byDeal.get(dealId) ?? []).sort((a, b) => a.seq - b.seq);
    const plan = STATUS_PLAN[dealIdx % STATUS_PLAN.length];

    for (let i = 0; i < milestones.length; i++) {
      const ms = milestones[i];
      const status = plan[i % plan.length];

      if (await ctrl.missionForMilestone(ms.id)) {
        console.log(`  seq ${ms.seq}: mission exists — skip`);
        continue;
      }

      const mission = await ctrl.createMission({
        dealId, milestoneId: ms.id, controllerId: best.userId,
        assignmentScore: best.score, feeAmount: best.missionFee,
      });
      if (!mission) { console.log(`  seq ${ms.seq}: conflict — skip`); continue; }

      // Mirror what POST /v1/deals/:id/milestones/:seq/mission/assign records.
      await db.update(schema.deals).set({ inspectorId: best.userId, updatedAt: new Date() })
        .where(eq(schema.deals.id, dealId));
      await repo.recordAudit(dealId, 'system', 'CONTROLLER_ASSIGNED', {
        milestoneSeq: ms.seq, milestoneId: ms.id, controllerId: best.userId,
        score: best.score, breakdown: best.breakdown, missionFee: best.missionFee,
      });

      if (status === 'ACCEPTED' || status === 'SUBMITTED') {
        await ctrl.updateMission(mission.id, { status: 'ACCEPTED', acceptedAt: daysAgo(2) });
        await repo.recordAudit(dealId, best.userId, 'MISSION_ACCEPTED', { missionId: mission.id });
      }

      if (status === 'SUBMITTED') {
        // Set directly rather than via POST /v1/missions/:mid/submit: that endpoint
        // requires deal.state === 'ACTIVE' and at least one uploaded photo, and it
        // triggers a real on-chain USDC payout. Seeded missions carry no photo files.
        await ctrl.updateMission(mission.id, {
          status: 'SUBMITTED', submittedAt: daysAgo(1),
          lcVerified: true, deliveryNoteVerified: true, contentsMatch: true,
          notes: NOTES,
        });
        await repo.setMilestoneState(ms.id, {
          state: 'CLAIMED', claimedBy: 'INSPECTOR', claimedAt: daysAgo(1),
        });
        await repo.recordAudit(dealId, best.userId, 'CONTROL_REPORT_SUBMITTED', {
          missionId: mission.id, milestoneSeq: ms.seq,
          checklist: { lcVerified: true, deliveryNoteVerified: true, contentsMatch: true },
          photoHashes: [], notes: NOTES,
        });
      }

      console.log(`  seq ${ms.seq}: mission ${status} (fee ${best.missionFee})`);
      created++;
    }
    dealIdx++;
  }

  console.log(`\n${created} mission(s) created.`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
