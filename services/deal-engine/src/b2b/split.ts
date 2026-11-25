import type { LedgerTx } from '../accounts/ledger';
import { trancheOf } from '../securex/actions';
import type { SupplierChannel } from './lifecycle';

/**
 * Splitting a released sale tranche between the supplier and the trader (spec §4).
 *
 * The escrow pays the whole tranche to the trader's deal address for the sale, as for any seller. Each collection
 * pass that collects that address (accounts/sweep.ts, rails/public-payouts.ts, fiat/payouts.ts) splits each
 * collected transfer in one transaction (repo.splitCollection): the supplier's DUE rows first, in seq order, each in
 * full or not at all, then the trader the rest. Before collecting, a pass checks that the database has recorded
 * every release the chain made; otherwise the trader could be paid what the supplier is owed.
 */
export interface DueRow { id: string; seq: number; amount: bigint }
export interface CollectedTransfer { ref: string; tx: string; amount: bigint }
export interface SaleShape { total: bigint; milestones: Array<{ seq: number; pct: number; state: string }> }

export interface SplitContext {
  linkId: string; saleDealId: string; purchaseDealId: string; supplierId: string; channel: SupplierChannel;
  supplierWallet: string | null; supplierChain: string | null; supplierBankAccountId: string | null;
  currency: string | null; bankId: string | null;
  sale: SaleShape;
  /** The supplier rows still owed, in seq order. */
  due: DueRow[];
  /** The collecting transfers a split already used (b2b_supplier_payouts.collect_ref). */
  splitRefs: string[];
}

/** What a pass writes for one split, inside its transaction. */
export interface SplitWriters {
  /** The trader's part of this transfer is already recorded (a split, or an earlier credit of it). */
  recorded(tx: LedgerTx): Promise<boolean>;
  /** Writes the supplier's money for one row; answers its ref (ledger ref, withdrawal id, wire order id). */
  supplier(tx: LedgerTx, row: DueRow): Promise<string>;
  /** Writes the trader's part (only called above zero). */
  trader(tx: LedgerTx, amount: bigint): Promise<void>;
}
export interface SplitOutcome { paid: DueRow[]; trader: bigint }

/** The repository side of the split, as the passes use it (deal.repository.ts). */
export interface B2bSplitPort {
  context(saleDealId: string, decimals: number): Promise<SplitContext | null>;
  split(saleDealId: string, t: CollectedTransfer, w: SplitWriters): Promise<SplitOutcome | null>;
}

/** What the database records as released on the sale: its RELEASED milestones' tranches, as the escrow paid them. */
export function releasedInDb(sale: SaleShape): bigint {
  return sale.milestones.filter((m) => m.state === 'RELEASED')
    .reduce((s, m) => s + trancheOf(sale, sale.total, m.seq), 0n);
}

/** One collected transfer: DUE rows in seq order while each fits in full, the trader the remainder. */
export function allocate(collected: bigint, due: DueRow[]): SplitOutcome {
  const paid: DueRow[] = [];
  let left = collected;
  for (const r of [...due].sort((a, b) => a.seq - b.seq)) {
    if (r.amount > left) break;
    paid.push(r);
    left -= r.amount;
  }
  return { paid, trader: left };
}

/**
 * How much a pass collects from the trader's deal address. Nothing while the chain released more than the
 * database recorded (a release whose bookkeeping has not run, e.g. after a crash): tried again next pass. When the
 * balance cannot cover every DUE row, only the rows it covers, so the trader is never paid from what is owed.
 */
export function collectDecision(i: { balance: bigint; due: DueRow[]; releasedOnChain: bigint; releasedInDb: bigint })
  : { collect: bigint; hold: 'CHAIN_AHEAD' | 'SHORT' | null } {
  if (i.releasedOnChain > i.releasedInDb) return { collect: 0n, hold: 'CHAIN_AHEAD' };
  const owed = i.due.reduce((s, r) => s + r.amount, 0n);
  if (owed <= i.balance) return { collect: i.balance, hold: null };
  const covered = allocate(i.balance, i.due).paid.reduce((s, r) => s + r.amount, 0n);
  return { collect: covered, hold: 'SHORT' };
}

/** A supplier withdrawal's or wire order's collect reference: the collecting transfer's, one per row (both unique). */
export function supplierCollectRef(t: CollectedTransfer, row: DueRow): string {
  return `${t.ref}#b2b:${row.id}`;
}
