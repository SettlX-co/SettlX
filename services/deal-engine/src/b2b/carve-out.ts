import { ethers } from 'ethers';
import { assertRiderTable, riderTableHash, RiderTableError } from '@settlx/securex';
import { displayToBase, type RiderTable } from '../securex/actions';
import type { SignatureVerdict } from '../securex/approvals';
import { isMilestoneSeq, NONCE } from '../securex/nonces';
import { RIDER_SIGNATURE_REQUIRED, type B2bRefusal } from './refusals';

/**
 * The supplier's carve-out on a back-to-back sale (spec 2026-11-26 §5). The escrow pays it straight to SettlX's
 * collection address out of each release of the sale (DealEscrow rider); the engine pays the supplier from there.
 *
 * The table is the purchase's milestones, each converted as markMilestoneReleased converts it into a DUE row, so a
 * DUE row's amount is its carve-out exactly; keyed by the sale milestone's release nonce, in seq order. That holds
 * only with the DUE rows' own decimals (carveOutDecimals).
 *
 * Every refusal of a table is a RiderTableError (as the SecureX client's own check throws): a route may show it to the
 * trader, who alone reaches the table. Anything else stays in the log.
 */
export type { RiderTable } from '../securex/actions';

export function riderTable(
  lines: Array<{ seq: number; trancheAmount: string | number | null }>, decimals: number, payee: string,
): RiderTable {
  if (!ethers.isAddress(payee) || BigInt(payee) === 0n) throw new RiderTableError('the collection address is not an address');
  if (!lines.length) throw new RiderTableError('the purchase has no milestones');
  const nonces: bigint[] = [];
  const amounts: bigint[] = [];
  for (const l of [...lines].sort((a, b) => a.seq - b.seq)) {
    if (!isMilestoneSeq(l.seq)) throw new RiderTableError(`purchase milestone ${l.seq} is out of range`);
    const amount = l.trancheAmount == null ? 0n : displayToBase(String(l.trancheAmount), decimals);
    if (amount <= 0n) throw new RiderTableError(`purchase milestone ${l.seq} has no amount`);
    nonces.push(NONCE.release(l.seq));
    amounts.push(amount);
  }
  // The escrow's own rules too (a nonce named twice, too many entries): refused here, before the trader signs it.
  assertRiderTable(payee, nonces, amounts);
  return { payee: ethers.getAddress(payee), nonces, amounts };
}

/**
 * The decimals a carve-out is converted with: the DUE rows' (markMilestoneReleased reads the USDC mirror's), which
 * must also be the sale token's, the token the escrow pays the carve-out in. Mirror tokens share the USDC mirror's
 * decimals (fiat/deploy-token.ts); a deployment where they differ would leave every DUE row unequal to its carve-out
 * (carveOutVerdict MISMATCH, never paid), so its table is refused before anyone signs it.
 */
export function carveOutDecimals(d: { saleToken: number; dueRows: number }): number {
  if (d.saleToken !== d.dueRows) {
    throw new RiderTableError(`the sale token has ${d.saleToken} decimals and the supplier rows ${d.dueRows}: contact SettlX`);
  }
  return d.dueRows;
}

/** No SecureX hot wallet here: nothing can collect a back-to-back supplier's share. */
export class NoCollectionAddressError extends Error {
  constructor() { super("this deployment has no SecureX hot wallet to collect a back-to-back supplier's share"); }
}

type Warn = (detail: Record<string, unknown>, message: string) => void;
type Refused = { ok: false; refusal: B2bRefusal };

/**
 * The table, or the refusal to answer with. Only a reason the trader can act on is shown (no hot wallet, a table the
 * escrow would refuse); any other failure (an RPC read, a configuration) is logged and answered in general terms.
 */
async function readRider(readTable: () => Promise<RiderTable | null>, warn: Warn): Promise<{ ok: true; rider: RiderTable | null } | Refused> {
  try { return { ok: true, rider: await readTable() }; }
  catch (e) {
    if (e instanceof NoCollectionAddressError || e instanceof RiderTableError) {
      return { ok: false, refusal: { status: 409, error: e.message } };
    }
    warn({ err: (e as Error)?.message }, "a back-to-back sale's carve-out could not be built");
    return { ok: false, refusal: { status: 502, error: "the supplier's share could not be read just now: try again" } };
  }
}

/**
 * GET /v1/deals/:id/securex/sign/rider (spec 2026-11-26 D19): the trader alone sees and signs the carve-out. Anyone
 * else gets the same refusal on every deal, before anything is read, so it tells them nothing about a link.
 */
export async function riderSignGate(
  party: 'BUYER' | 'SELLER', readTable: () => Promise<RiderTable | null>, warn: Warn,
): Promise<{ ok: true; rider: RiderTable } | Refused> {
  if (party !== 'SELLER') return { ok: false, refusal: { status: 403, error: "only the sale's seller signs its supplier's carve-out" } };
  const r = await readRider(readTable, warn);
  if (!r.ok) return r;
  if (!r.rider) return { ok: false, refusal: { status: 404, error: 'this sale has no purchase linked to it' } };
  return { ok: true, rider: r.rider };
}

/**
 * POST /v1/deals/:id/accept on a sale whose link is LINKED (spec D20): the trader's ApproveRider signature over the
 * table rebuilt now, checked as every signed step is, and what to keep of it. A linked sale with no table is refused,
 * never accepted unchecked. Any other sale passes untouched.
 */
export async function riderAcceptGate(
  linkState: string | null, signature: unknown,
  deps: {
    readTable: () => Promise<RiderTable | null>;
    verify: (rider: RiderTable, signature: string) => Promise<SignatureVerdict>;
    warn: Warn;
  },
): Promise<{ ok: true; save?: { party: 'BUYER' | 'SELLER'; signature: string; meta: Record<string, unknown> } } | Refused> {
  if (linkState !== 'LINKED') return { ok: true };
  if (typeof signature !== 'string' || !signature) return { ok: false, refusal: RIDER_SIGNATURE_REQUIRED };
  const r = await readRider(deps.readTable, deps.warn);
  if (!r.ok) return r;
  if (!r.rider) {
    return { ok: false, refusal: { status: 409, error: "this sale's purchase could not be read to build your supplier's share: contact SettlX" } };
  }
  const v = await deps.verify(r.rider, signature);
  if (!v.ok) return { ok: false, refusal: { status: v.status, code: v.code, error: v.error } };
  if (!v.party || !v.signature) return { ok: true };
  // The table is rebuilt from the purchase when the escrow is given it; its hash tells which table this signature was over.
  return { ok: true, save: { party: v.party, signature: v.signature, meta: { ...v.meta, tableHash: riderTableHash(r.rider.nonces, r.rider.amounts) } } };
}

const SELLER_ONLY: Refused = { ok: false, refusal: { status: 403, error: "only the sale's seller signs its supplier's carve-out" } };

/**
 * POST /v1/deals/:id/rider (final review I1): the trader signs the carve-out again on an ACCEPTED sale not yet funded.
 * The signature given at acceptance stops matching when the table as it stands now differs (the hot wallet or the
 * escrow changed, an acceptance that failed after it was kept), and the funding then refuses the sale (b2b/rider.ts);
 * past PROPOSED it cannot be accepted again, so this is how it is repaired. Checked exactly as at acceptance, against
 * the table rebuilt now. Anyone but the sale's seller gets the sign route's refusal, before anything is read.
 */
export async function riderResignGate(
  party: 'BUYER' | 'SELLER' | null, sale: { state: string; funded: boolean }, readLinkState: () => Promise<string | null>,
  signature: unknown,
  deps: {
    readTable: () => Promise<RiderTable | null>;
    verify: (rider: RiderTable, signature: string) => Promise<SignatureVerdict>;
    warn: Warn;
  },
): Promise<{ ok: true; save: { party: 'BUYER' | 'SELLER'; signature: string; meta: Record<string, unknown> } } | Refused> {
  if (party !== 'SELLER') return SELLER_ONLY;
  // A sale the engine funded holds its rider already (ensureRider runs first), and the escrow takes one rider only.
  if (sale.state !== 'ACCEPTED' || sale.funded) {
    return { ok: false, refusal: { status: 409, error: "the supplier's carve-out is signed again only on an accepted sale not yet funded" } };
  }
  if ((await readLinkState()) !== 'LINKED') return { ok: false, refusal: { status: 404, error: 'this sale has no purchase linked to it' } };
  const g = await riderAcceptGate('LINKED', signature, deps);
  if (!g.ok) return g;
  if (!g.save) return { ok: false, refusal: { status: 409, error: "the supplier's carve-out could not be signed on this sale" } };
  return { ok: true, save: g.save };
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
