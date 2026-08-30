import 'dotenv/config';
import { eq } from 'drizzle-orm';
import { db, schema } from './db/client';
import { keys, openRow, sealRow } from './crypto';
import { DealRepository } from './deal.repository';

/**
 * Remove Banque Delubac's approvals from open proposals.
 *
 * Delubac is the fiat custodian now: it views deals and executes the transfer
 * orders the platform sends it, and it does not validate settlement. Proposals
 * raised before that change carry a real DELUBAC approval, which leaves the UI
 * showing it as a validator and — worse — leaves proposals sitting at threshold
 * with a signature that no longer represents anyone's judgement.
 *
 * This is not cosmetic. A FINALISE proposal at 2 of 2 cannot be co-signed
 * (duplicate approver) and will not execute on its own, so those deals are
 * stuck. Dropping the Delubac approval returns them to 1 of 2, where the buyer
 * can cast the second and the deal moves.
 *
 * WHAT THIS REWRITES, stated plainly: an approval record is evidence that
 * somebody approved something. Deleting one is rewriting history, and it is
 * only defensible because these are testnet demo deals and the authority that
 * signature represented has been withdrawn. Every removal is therefore written
 * to the audit log with the original approval payload, so the record of what
 * happened survives the removal of its effect.
 *
 * EXECUTED proposals are never touched. Those signatures authorised money that
 * has already moved, and no amount of policy change makes them not have
 * happened.
 *
 *   CONFIRM=yes pnpm proposals:strip-delubac        (omit CONFIRM for a dry run)
 */

type Approval = { approver: string; at: string; rationale?: string };

async function main() {
  const confirm = process.env.CONFIRM === 'yes';
  const repo = new DealRepository();
  const k = keys();

  const rows = await db.select().from(schema.releaseProposals);
  let touched = 0;
  let skippedExecuted = 0;

  for (const row of rows) {
    const opened = await openRow(k, 'release_proposals', row as any);
    const approvals = (opened?.approvals as Approval[]) ?? [];
    const delubac = approvals.filter((a) => a.approver === 'DELUBAC');
    if (!delubac.length) continue;

    if (row.status === 'EXECUTED') {
      skippedExecuted++;
      console.log(`skip  ${row.kind} ${row.dealId} — EXECUTED, that signature authorised money that already moved`);
      continue;
    }

    const remaining = approvals.filter((a) => a.approver !== 'DELUBAC');
    console.log(
      `${confirm ? 'strip' : 'would'} ${row.kind.padEnd(8)} deal ${row.dealId} ` +
      `— ${approvals.length} approval(s) -> ${remaining.length} (${remaining.map((a) => a.approver).join(', ') || 'none'})`,
    );
    touched++;
    if (!confirm) continue;

    const sealed = await sealRow(k, 'release_proposals', {
      id: row.id, dealId: row.dealId, approvals: remaining,
    });
    await db.update(schema.releaseProposals)
      .set({ approvals: sealed.approvals, updatedAt: new Date() })
      .where(eq(schema.releaseProposals.id, row.id));

    // The removal is itself a recorded event. Otherwise this tool would quietly
    // delete governance evidence, which is the thing it is trying not to do.
    await repo.recordAudit(row.dealId, 'system', 'DELUBAC_APPROVAL_WITHDRAWN', {
      proposalId: row.id, kind: row.kind, milestoneId: row.milestoneId,
      removed: delubac,
      reason: 'Banque Delubac is the fiat custodian and no longer approves settlement decisions',
    }).catch((e) => console.error(`  audit write failed for ${row.id}: ${e.message}`));
  }

  console.log(
    `\n${confirm ? 'stripped' : 'would strip'} ${touched} proposal(s); ` +
    `${skippedExecuted} executed proposal(s) left untouched.`,
  );
  if (!confirm && touched) console.log('Re-run with CONFIRM=yes to apply.');
  process.exit(0);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
