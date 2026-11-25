import { ethers } from 'ethers';
import { displayToBase, type RiderTable } from '../securex/actions';
import { NONCE } from '../securex/nonces';

/**
 * The supplier's carve-out on a back-to-back sale (spec 2026-11-26 §5). The escrow pays it straight to SettlX's
 * collection address out of each release of the sale (DealEscrow rider); the engine pays the supplier from there.
 *
 * The table is the purchase's milestones, each converted as markMilestoneReleased converts it into a DUE row, so a
 * DUE row's amount is its carve-out exactly; keyed by the sale milestone's release nonce, in seq order.
 */
export type { RiderTable } from '../securex/actions';

export function riderTable(
  lines: Array<{ seq: number; trancheAmount: string | number | null }>, decimals: number, payee: string,
): RiderTable {
  if (!ethers.isAddress(payee) || BigInt(payee) === 0n) throw new Error('the collection address is not an address');
  if (!lines.length) throw new Error('the purchase has no milestones');
  const nonces: bigint[] = [];
  const amounts: bigint[] = [];
  for (const l of [...lines].sort((a, b) => a.seq - b.seq)) {
    const amount = l.trancheAmount == null ? 0n : displayToBase(String(l.trancheAmount), decimals);
    if (amount <= 0n) throw new Error(`purchase milestone ${l.seq} has no amount`);
    nonces.push(NONCE.release(l.seq));
    amounts.push(amount);
  }
  return { payee: ethers.getAddress(payee), nonces, amounts };
}

export function sameRider(a: RiderTable, b: RiderTable): boolean {
  return a.payee.toLowerCase() === b.payee.toLowerCase() && a.nonces.length === b.nonces.length
    && a.amounts.length === b.amounts.length
    && a.nonces.every((n, i) => n === b.nonces[i] && a.amounts[i] === b.amounts[i]);
}

/**
 * The reference a supplier payment is written under (a withdrawal's or wire order's collect_ref, the payout row's):
 * the escrow deal and the release nonce name one release exactly, and are known without reading a receipt.
 */
export function carveOutRef(escrowDealId: string, seq: number): string {
  return `carveout:${escrowDealId.toLowerCase()}:${NONCE.release(seq)}`;
}

export interface CarveOutOnChain { payee: string; releaseNonceUsed: boolean; carveOut: bigint }

/**
 * Whether the escrow paid a DUE row's carve-out to the collection address. Chain state is the proof: a release
 * nonce that carries a carve-out is spent only by a release that paid it to the rider's payee (DealEscrow.release).
 */
export function carveOutVerdict(on: CarveOutOnChain, row: { amount: bigint }, collection: string): 'PAID' | 'NOT_RELEASED' | 'MISMATCH' {
  if (!on.releaseNonceUsed) return 'NOT_RELEASED';
  if (on.payee.toLowerCase() !== collection.toLowerCase() || on.carveOut !== row.amount) return 'MISMATCH';
  return 'PAID';
}
