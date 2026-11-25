import type { LedgerTx } from '../accounts/ledger';
import type { AccountProblem } from '../fiat/payouts';
import { carveOutRef, carveOutVerdict, type CarveOutOnChain } from './carve-out';
import type { SupplierChannel } from './lifecycle';
import {
  supplierRedemption, supplierWriter, SupplierUnpayableError, type RedemptionOf, type TxSink, type UnpaidReason,
} from './writers';

export { SupplierUnpayableError, type UnpaidReason } from './writers';

/**
 * Paying a back-to-back supplier (spec 2026-11-26 §5.3).
 *
 * The escrow paid the supplier's carve-out into SettlX's collection address (the hot wallet) in the release itself
 * (DealEscrow rider); the release's bookkeeping made the supplier's row DUE (repo.markMilestoneReleased). This pays
 * that row by the supplier's channel, from the hot wallet, as soon as the chain shows the carve-out paid: right after
 * the release is recorded (milestone-released.ts) and again on every rails pass for whatever is still DUE.
 *
 * One transaction per row, on the locked row (repo.paySupplierRow): a row is paid once, whichever caller gets there
 * first. A carve-out on chain that differs from the row is never paid: it is alarmed once, for an operator. A row
 * that fails on UNPAID_PASSES passes in a row, whatever the reason, is alarmed once too (B2B_SUPPLIER_UNPAID).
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
  /** B2B_SUPPLIER_UNPAID on the platform log: the sale, the seq and the reason only, never an amount. */
  unpaidAlarm(saleDealId: string, seq: number, reason: UnpaidReason): Promise<unknown>;
  /** B2B_CARVE_OUT_PAID on the platform log (best effort). */
  paidAudit(ctx: SupplierPayContext, row: DueRow, ref: string): Promise<unknown>;
  log(msg: string, detail?: unknown): void;
  now?: () => number;
  sink?: TxSink;
}

export type PayOutcome = 'PAID' | 'NOT_DUE' | 'NOT_RELEASED' | 'MISMATCH';

/** Mismatches already alarmed, by sale and seq: said once per process (the audit is the record). */
const alarmed = new Set<string>();

/**
 * Passes (about 15 s apart) a DUE row may fail in a row before its platform alarm: a carve-out on chain is paid at
 * once, so a row still unpaid after that will not pay itself (no wallet, no bank, a mismatch, a release the chain
 * does not show).
 */
export const UNPAID_PASSES = 20;
/** Consecutive failed passes by row id, and the rows already alarmed: reset once a pass does not fail. */
const failedPasses = new Map<string, number>();
const unpaidAlarmed = new Set<string>();

/** Forget what was alarmed and counted (the tests; a process starts empty). */
export function resetSupplierPayAlarms(): void {
  alarmed.clear();
  failedPasses.clear();
  unpaidAlarmed.clear();
}

/** A read that answers within `ms`, or a refusal: a hung RPC must not hold a release route or a pass. */
export function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms} ms`)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

export async function paySupplierRow(d: SupplierPayDeps, saleDealId: string, seq: number): Promise<PayOutcome> {
  const ctx = await d.context(saleDealId);
  const row = ctx?.due.find((r) => r.seq === seq);
  if (!ctx || !row) return 'NOT_DUE';
  let onChain: CarveOutOnChain;
  try {
    onChain = await d.carveOut(ctx.escrowDealId, seq);
  } catch (e) {
    throw new SupplierUnpayableError('CHAIN_READ', (e as Error)?.message ?? String(e));
  }
  const verdict = carveOutVerdict(onChain, row, d.collectionAddress);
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
  let redemption;
  try {
    redemption = await supplierRedemption(ctx, row, collectRef, d.redemption);
  } catch (e) {
    throw new SupplierUnpayableError('CHAIN_READ', (e as Error)?.message ?? String(e));
  }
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

/**
 * Every DUE supplier row whose carve-out the chain shows paid. Each row is tried on its own: one sale's failure, or one
 * row's, does not stop the others. A row's consecutive failures are counted (a release the database has not recorded
 * is not a failure: it waits for its bookkeeping) and alarmed once at UNPAID_PASSES.
 */
export async function payDueSuppliers(d: SupplierPayDeps): Promise<{ paid: number }> {
  let paid = 0;
  for (const saleDealId of await d.salesWithDue()) {
    let ctx: SupplierPayContext | null;
    try {
      ctx = await d.context(saleDealId);
    } catch (e) {
      d.log("back-to-back: a sale's supplier rows could not be read; retried next pass", { saleDealId, error: String(e) });
      continue;
    }
    for (const row of ctx?.due ?? []) {
      let failed: UnpaidReason | null = null;
      try {
        const outcome = await paySupplierRow(d, saleDealId, row.seq);
        if (outcome === 'PAID') paid++;
        if (outcome === 'MISMATCH') failed = 'MISMATCH';
        if (outcome === 'NOT_RELEASED' && row.releaseTx) failed = 'NOT_RELEASED';
      } catch (e) {
        failed = e instanceof SupplierUnpayableError ? e.reason : 'ERROR';
        d.log("back-to-back: a supplier's payment failed; retried next pass", { saleDealId, seq: row.seq, reason: failed, error: String(e) });
      }
      if (failed) await countFailure(d, saleDealId, row, failed);
      else {
        failedPasses.delete(row.id);
        unpaidAlarmed.delete(row.id);
      }
    }
  }
  return { paid };
}

async function countFailure(d: SupplierPayDeps, saleDealId: string, row: DueRow, reason: UnpaidReason): Promise<void> {
  const n = (failedPasses.get(row.id) ?? 0) + 1;
  failedPasses.set(row.id, n);
  if (n < UNPAID_PASSES || unpaidAlarmed.has(row.id)) return;
  d.log("ERROR: a back-to-back supplier's DUE row has failed on every pass; an operator must settle it", { saleDealId, seq: row.seq, reason, passes: n });
  await d.unpaidAlarm(saleDealId, row.seq, reason).then(
    () => { unpaidAlarmed.add(row.id); },
    (e) => d.log('back-to-back: the unpaid-supplier alarm was not recorded; tried again next pass', { saleDealId, seq: row.seq, error: String(e) }),
  );
}
