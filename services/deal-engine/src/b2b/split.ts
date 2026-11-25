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
 *
 * The trader is never paid while a DUE row is left unpaid. Releases have no order on chain, so a release recorded
 * between a pass's decision and its split can add a DUE row whose tranche is not in the transfer: what such a split
 * cannot pay out is held on the link (deal_links.b2b_held, in the hot wallet) and added to the next split.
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
  /** Collected money a split could not pay out yet (deal_links.b2b_held): the next split allocates it with its transfer. */
  held: bigint;
  /** The collecting transfers a split already used (deal_links.b2b_split_refs and b2b_supplier_payouts.collect_ref). */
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
/** `held`: what stays on the link because a DUE row was left unpaid; then `trader` is 0. */
export interface SplitOutcome { paid: DueRow[]; trader: bigint; held: bigint }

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

/**
 * One split (a collected transfer plus what the link held): DUE rows in seq order while each fits in full. The
 * trader gets the remainder only when no DUE row is left unpaid; otherwise the remainder is held.
 */
export function allocate(collected: bigint, due: DueRow[]): SplitOutcome {
  const paid: DueRow[] = [];
  let left = collected;
  for (const r of [...due].sort((a, b) => a.seq - b.seq)) {
    if (r.amount > left) break;
    paid.push(r);
    left -= r.amount;
  }
  return paid.length === due.length ? { paid, trader: left, held: 0n } : { paid, trader: 0n, held: left };
}

/**
 * How much a pass collects from the trader's deal address, with `held` what the link already holds.
 *
 * `releasedOnChain` is what the escrow released to the seller (b2b/released.ts releasedToSeller), never the escrow's
 * `released`: a refund sets that to the total, which would hold a refunded sale's DUE rows for good.
 *
 * Nothing while the chain released more than the database recorded (a release whose bookkeeping has not run, e.g.
 * after a crash): tried again next pass. When the balance and the held money cannot cover every DUE row, only what
 * the rows they cover still need, so the trader is never paid from what is owed; when the held money alone pays those
 * rows, the whole balance (the split holds the rest), so that a split runs to pay them.
 */
export function collectDecision(i: { balance: bigint; held: bigint; due: DueRow[]; releasedOnChain: bigint; releasedInDb: bigint })
  : { collect: bigint; hold: 'CHAIN_AHEAD' | 'SHORT' | null } {
  if (i.releasedOnChain > i.releasedInDb) return { collect: 0n, hold: 'CHAIN_AHEAD' };
  const owed = i.due.reduce((s, r) => s + r.amount, 0n);
  if (owed <= i.balance + i.held) return { collect: i.balance, hold: null };
  const covered = allocate(i.balance + i.held, i.due).paid.reduce((s, r) => s + r.amount, 0n);
  if (covered === 0n) return { collect: 0n, hold: 'SHORT' };
  return { collect: covered > i.held ? covered - i.held : i.balance, hold: 'SHORT' };
}

/** A supplier withdrawal's or wire order's collect reference: the collecting transfer's, one per row (both unique). */
export function supplierCollectRef(t: CollectedTransfer, row: DueRow): string {
  return `${t.ref}#b2b:${row.id}`;
}
