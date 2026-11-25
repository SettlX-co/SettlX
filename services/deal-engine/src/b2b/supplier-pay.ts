import type { LedgerTx } from '../accounts/ledger';
import type { AccountProblem } from '../fiat/payouts';
import { carveOutRef, carveOutVerdict, type CarveOutOnChain } from './carve-out';
import type { SupplierChannel } from './lifecycle';
import { supplierRedemption, supplierWriter, type RedemptionOf, type TxSink } from './writers';

/**
 * Paying a back-to-back supplier (spec 2026-11-26 §5.3).
 *
 * The escrow paid the supplier's carve-out into SettlX's collection address (the hot wallet) in the release itself
 * (DealEscrow rider); the release's bookkeeping made the supplier's row DUE (repo.markMilestoneReleased). This pays
 * that row by the supplier's channel, from the hot wallet, as soon as the chain shows the carve-out paid: right after
 * the release is recorded (milestone-released.ts) and again on every rails pass for whatever is still DUE.
 *
 * One transaction per row, on the locked row (repo.paySupplierRow): a row is paid once, whichever caller gets there
 * first. A carve-out on chain that differs from the row is never paid: it is alarmed once, for an operator.
 */
export interface DueRow { id: string; seq: number; amount: bigint; releaseTx: string | null }

export interface SupplierPayContext {
  linkId: string; saleDealId: string; purchaseDealId: string; supplierId: string; channel: SupplierChannel;
  supplierWallet: string | null; supplierChain: string | null; supplierBankAccountId: string | null;
  currency: string | null; bankId: string | null;
  /** The sale's escrow deal id: where the carve-outs are read. */
  escrowDealId: string;
  /** The supplier rows still owed, in seq order, each with its sale milestone's release transaction. */
  due: DueRow[];
}

export interface SupplierPayDeps {
  context(saleDealId: string): Promise<SupplierPayContext | null>;
  /** The rider's payee, the release nonce and the carve-out of milestone `seq` (throws when the chain cannot be read). */
  carveOut(escrowDealId: string, seq: number): Promise<CarveOutOnChain>;
  /** The hot wallet's address: the rider's payee. */
  collectionAddress: string;
  decimals: number;
  redemption: RedemptionOf;
  wireProblem(ctx: SupplierPayContext): Promise<AccountProblem | null>;
  /** repo.paySupplierRow: false when the row is no longer DUE (paid meanwhile) or the link is gone. */
  pay(saleDealId: string, row: DueRow, collectRef: string, write: (tx: LedgerTx) => Promise<string>): Promise<boolean>;
  salesWithDue(): Promise<string[]>;
  /** B2B_CARVEOUT_MISMATCH on the platform log. */
  mismatchAlarm(saleDealId: string, seq: number): Promise<unknown>;
  /** B2B_CARVE_OUT_PAID on the platform log (best effort). */
  paidAudit(ctx: SupplierPayContext, row: DueRow, ref: string): Promise<unknown>;
  log(msg: string, detail?: unknown): void;
  now?: () => number;
  sink?: TxSink;
}

export type PayOutcome = 'PAID' | 'NOT_DUE' | 'NOT_RELEASED' | 'MISMATCH';

/** Mismatches already alarmed, by sale and seq: said once per process (the audit is the record). */
const alarmed = new Set<string>();

export async function paySupplierRow(d: SupplierPayDeps, saleDealId: string, seq: number): Promise<PayOutcome> {
  const ctx = await d.context(saleDealId);
  const row = ctx?.due.find((r) => r.seq === seq);
  if (!ctx || !row) return 'NOT_DUE';
  const verdict = carveOutVerdict(await d.carveOut(ctx.escrowDealId, seq), row, d.collectionAddress);
  if (verdict === 'NOT_RELEASED') return verdict;
  if (verdict === 'MISMATCH') {
    const key = `${saleDealId}:${seq}`;
    if (!alarmed.has(key)) {
      d.log("ALARM: a back-to-back carve-out on chain differs from the supplier's DUE row; not paid", { saleDealId, seq });
      await d.mismatchAlarm(saleDealId, seq).then(() => alarmed.add(key), (e) => d.log('back-to-back: the carve-out mismatch alarm was not recorded; tried again next pass', { saleDealId, seq, error: String(e) }));
    }
    return verdict;
  }
  const collectRef = carveOutRef(ctx.escrowDealId, seq);
  const redemption = await supplierRedemption(ctx, row, collectRef, d.redemption);
  const wireProblem = ctx.channel === 'WIRE' ? await d.wireProblem(ctx) : null;
  const write = supplierWriter(ctx, {
    decimals: d.decimals, hotWallet: d.collectionAddress, nowMs: (d.now ?? Date.now)(), redemption, wireProblem, collectRef,
  }, d.sink);
  let ref = '';
  const paid = await d.pay(saleDealId, row, collectRef, async (tx) => { ref = await write(tx, row); return ref; });
  if (!paid) return 'NOT_DUE';
  await d.paidAudit(ctx, row, ref).catch((e) => d.log('back-to-back: a supplier was paid but its audit record was not written', { saleDealId, seq, error: String(e) }));
  return 'PAID';
}

/** Every DUE supplier row whose carve-out the chain shows paid: one sale's failure does not stop the others. */
export async function payDueSuppliers(d: SupplierPayDeps): Promise<{ paid: number }> {
  let paid = 0;
  for (const saleDealId of await d.salesWithDue()) {
    try {
      const ctx = await d.context(saleDealId);
      for (const row of ctx?.due ?? []) {
        if ((await paySupplierRow(d, saleDealId, row.seq)) === 'PAID') paid++;
      }
    } catch (e) {
      d.log("back-to-back: a supplier's payment failed; retried next pass", { saleDealId, error: String(e) });
    }
  }
  return { paid };
}
