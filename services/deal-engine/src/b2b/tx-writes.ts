import { schema } from '../db/client';
import type { LedgerTx } from '../accounts/ledger';
import type { WireOrderRow } from '../fiat/payouts';

/**
 * The inserts a back-to-back supplier payment makes inside its transaction (deal.repository.ts paySupplierRow), keyed
 * by their unique collect reference (the carve-out's, b2b/carve-out.ts carveOutRef) as rails/public-payouts.ts and
 * fiat/payouts.ts key theirs: a second insert of the same payment is a no-op.
 */
export type WithdrawalInsert = typeof schema.securexWithdrawals.$inferInsert;

export async function insertWithdrawalInTx(tx: LedgerTx, row: WithdrawalInsert): Promise<string | null> {
  const rows = await tx.insert(schema.securexWithdrawals).values(row)
    .onConflictDoNothing({ target: schema.securexWithdrawals.collectRef }).returning({ id: schema.securexWithdrawals.id });
  return rows[0]?.id ?? null;
}

export async function insertWireOrderInTx(tx: LedgerTx, row: WireOrderRow): Promise<string | null> {
  const rows = await tx.insert(schema.fiatWireOrders).values({
    dealId: row.dealId, bankId: row.bankId, currency: row.currency, party: row.party, userId: row.userId,
    bankAccountId: row.bankAccountId, purpose: row.purpose, reason: row.reason, milestoneSeq: row.milestoneSeq,
    gross: row.gross, fee: row.fee, net: row.net, status: row.status, heldReason: row.heldReason,
    attempt: row.attempt, sentBy: row.sentBy, collectRef: row.collectRef, collectTx: row.collectTx,
  }).onConflictDoNothing({ target: schema.fiatWireOrders.collectRef }).returning({ id: schema.fiatWireOrders.id });
  return rows[0]?.id ?? null;
}
