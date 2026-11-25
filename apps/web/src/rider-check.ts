import { ethers } from 'ethers';

/**
 * The check the trader's browser makes before it signs the supplier's carve-out (DealEscrow rider, ApproveRider):
 * pure, so the engine's jest runs it (rider-check.test.ts). The server sends the message and the table it hashes;
 * nothing is signed unless the table hashes to the message, names exactly this sale's milestones, and carries the
 * purchase amounts the trader sees on the page. A figure the trader was not shown is never signed.
 */
export class RiderMismatchError extends Error {
  constructor() {
    super("the supplier's share to sign does not match the purchase shown");
    this.name = 'RiderMismatchError';
  }
}

export interface RiderOffer {
  payload: { domain: unknown; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> };
  rider?: { payee: string; nonces: string[]; amounts: string[]; decimals: number };
}

/** The message's own shape (APPROVE_RIDER_TYPES), so a different struct is never signed under this name. */
const APPROVE_RIDER = [['dealId', 'bytes32'], ['payee', 'address'], ['tableHash', 'bytes32'], ['nonce', 'uint256']];

/** The release nonce of sale milestone `seq` (securex/nonces.ts NONCE.release): the table is keyed by it. */
const releaseNonce = (seq: number) => 100n + BigInt(seq);

/** Throws RiderMismatchError unless `got` is exactly the carve-out of `purchase` (the sale's per-milestone purchase amounts). */
export function checkRider(got: RiderOffer, purchase: Array<{ seq: number; purchase: string }>): void {
  const bad = () => new RiderMismatchError();
  const r = got.rider;
  if (!r || !Number.isInteger(r.decimals) || r.decimals < 0 || r.decimals > 36) throw bad();
  const { types, value } = got.payload;
  const fields = types?.ApproveRider;
  if (!types || Object.keys(types).length !== 1 || !Array.isArray(fields) || fields.length !== APPROVE_RIDER.length
    || fields.some((f, i) => f.name !== APPROVE_RIDER[i][0] || f.type !== APPROVE_RIDER[i][1])
    || !value || Object.keys(value).length !== APPROVE_RIDER.length) throw bad();
  let nonces: bigint[], amounts: bigint[], shown: Map<bigint, bigint>;
  try {
    nonces = r.nonces.map((n) => BigInt(n));
    amounts = r.amounts.map((a) => BigInt(a));
    // A seq outside 1..99 has no release nonce; one named twice would hide behind the map's size.
    if (purchase.some((p) => !Number.isInteger(p.seq) || p.seq < 1 || p.seq > 99)) throw bad();
    shown = new Map(purchase.map((p) => [releaseNonce(p.seq), ethers.parseUnits(p.purchase, r.decimals)]));
    if (shown.size !== purchase.length) throw bad();
    if (BigInt(value.nonce) !== 1n) throw bad();
  } catch { throw bad(); }
  if (!ethers.isAddress(r.payee) || BigInt(r.payee) === 0n) throw bad();
  if (String(value.payee).toLowerCase() !== r.payee.toLowerCase()) throw bad();
  const hash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256[]', 'uint256[]'], [nonces, amounts]));
  if (hash !== String(value.tableHash).toLowerCase()) throw bad();
  // The same milestones and the same amounts, none of them zero, none named twice (a repeat would pass the length check
  // while another milestone of the sale went unchecked).
  if (!nonces.length || nonces.length !== amounts.length || nonces.length !== shown.size || new Set(nonces).size !== nonces.length) throw bad();
  if (nonces.some((n, i) => amounts[i] <= 0n || shown.get(n) !== amounts[i])) throw bad();
}
