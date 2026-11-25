import { ethers } from 'ethers';

/**
 * The check the trader's browser makes before it signs the supplier's carve-out (DealEscrow rider, ApproveRider):
 * pure, so the engine's jest runs it (services/deal-engine/src/web-rider-check.test.ts). The server sends the message
 * and the table it hashes; nothing is signed unless the table hashes to the message, the message is this deal's, the
 * table names exactly this sale's milestones and carries the purchase amounts the trader sees on the page, in the
 * decimals the browser knows the token has (never the response's own), to a payee the web build pins when it pins one.
 * A figure the trader was not shown is never signed.
 */
export class RiderMismatchError extends Error {
  constructor() {
    super("the supplier's share to sign does not match the purchase shown");
    this.name = 'RiderMismatchError';
  }
}

export interface RiderOffer {
  payload: { domain: any; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> };
  rider?: { payee: string; nonces: string[]; amounts: string[]; decimals: number };
}

/** What the browser knows on its own, apart from the server's answer. */
export interface RiderContext {
  /** The SettlX deal id: the message's dealId is its escrow id (keccak256 of the id's UTF-8). */
  dealId: string;
  /** The token's decimals (riderDecimals of the funding currency), null when the currency is not one the web knows. */
  decimals: number | null;
  /**
   * The web build's pinned collection addresses (VITE_SETTLX_COLLECTION_ADDRESSES): "chainId:0xaddress" entries, comma
   * separated. Unset (the devnet default), the payee is only compared with the message's and shown to the trader; set,
   * any other payee on that chain is refused, so a compromised API alone cannot redirect the carve-out.
   */
  pins?: string;
  /** The escrow contract the message must be for, when the web knows it. */
  escrow?: string;
}

/** What the trader is shown and signs: where the carve-outs go, and what they add up to. */
export interface RiderSummary { payee: string; total: bigint; decimals: number }

/** The message's own shape (APPROVE_RIDER_TYPES), so a different struct is never signed under this name. */
const APPROVE_RIDER = [['dealId', 'bytes32'], ['payee', 'address'], ['tableHash', 'bytes32'], ['nonce', 'uint256']];

/** The release nonce of sale milestone `seq` (securex/nonces.ts NONCE.release): the table is keyed by it. */
const releaseNonce = (seq: number) => 100n + BigInt(seq);

/**
 * The decimals of the token a deal is funded in. USDC and EURC have 6 on SecureX, and so do the fiat mirror tokens
 * (fiat/deploy-token.ts gives each the USDC's decimals): pinned here so a response saying 7 cannot make every
 * carve-out ten times what the trader was shown. Null for anything else: nothing is signed.
 */
export function riderDecimals(currency: string | undefined): number | null {
  return typeof currency === 'string' && /^[A-Z]{3,5}$/.test(currency) ? 6 : null;
}

/** The pinned payees of `chainId`, or null when the build pins none. A malformed pin list refuses everything. */
export function collectionPins(raw: string | undefined, chainId: bigint): string[] | null {
  const entries = (raw ?? '').split(',').map((e) => e.trim()).filter(Boolean);
  if (!entries.length) return null;
  const out: string[] = [];
  for (const e of entries) {
    const m = /^(\d+):(0x[0-9a-fA-F]{40})$/.exec(e);
    if (!m) throw new RiderMismatchError();
    if (BigInt(m[1]) === chainId) out.push(m[2].toLowerCase());
  }
  return out;
}

/** `0x1234…abcd`: the middle of an address left out, for a line; the whole address stays one click away. */
export function shortAddress(a: string): string {
  return a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}

/** A decimal string as printed, at least two decimals and no trailing zeros beyond them ("10.25", "10.255001"): never rounded. */
export function showDecimal(s: string): string {
  const [w, f = ''] = s.split('.');
  return `${w}.${f.replace(/0+$/, '').padEnd(2, '0')}`;
}

/** An amount of base units in full (showDecimal of the exact conversion). */
export function showUnits(base: bigint, decimals: number): string {
  return showDecimal(ethers.formatUnits(base, decimals));
}

/**
 * Throws unless `got` is exactly the carve-out of `purchase` (the sale's per-milestone purchase amounts, as shown on
 * the page), and returns what the trader signs. Throws RiderMismatchError.
 */
export function checkRider(got: RiderOffer, purchase: Array<{ seq: number; purchase: string }>, ctx: RiderContext): RiderSummary {
  const bad = () => new RiderMismatchError();
  const r = got.rider;
  // The decimals are the browser's, not the response's: the response may only agree with them.
  if (!r || ctx.decimals === null || !Number.isInteger(r.decimals) || r.decimals !== ctx.decimals) throw bad();
  const decimals = ctx.decimals;
  const { domain, types, value } = got.payload;
  const fields = types?.ApproveRider;
  if (!types || Object.keys(types).length !== 1 || !Array.isArray(fields) || fields.length !== APPROVE_RIDER.length
    || fields.some((f, i) => f.name !== APPROVE_RIDER[i][0] || f.type !== APPROVE_RIDER[i][1])
    || !value || Object.keys(value).length !== APPROVE_RIDER.length) throw bad();
  let nonces: bigint[], amounts: bigint[], shown: Map<bigint, bigint>, chainId: bigint;
  try {
    nonces = r.nonces.map((n) => BigInt(n));
    amounts = r.amounts.map((a) => BigInt(a));
    // A seq outside 1..99 has no release nonce; one named twice would hide behind the map's size.
    if (purchase.some((p) => !Number.isInteger(p.seq) || p.seq < 1 || p.seq > 99)) throw bad();
    shown = new Map(purchase.map((p) => [releaseNonce(p.seq), ethers.parseUnits(p.purchase, decimals)]));
    if (shown.size !== purchase.length) throw bad();
    if (BigInt(value.nonce) !== 1n) throw bad();
    chainId = BigInt(domain?.chainId);
  } catch { throw bad(); }
  // This deal's message for the DealEscrow domain: the id is the escrow's id for this deal, never another deal's.
  if (String(value.dealId).toLowerCase() !== ethers.keccak256(ethers.toUtf8Bytes(ctx.dealId))) throw bad();
  if (domain?.name !== 'DealEscrow' || domain?.version !== '1' || chainId <= 0n
    || !ethers.isAddress(domain?.verifyingContract) || BigInt(domain.verifyingContract) === 0n) throw bad();
  if (ctx.escrow && ctx.escrow.toLowerCase() !== String(domain.verifyingContract).toLowerCase()) throw bad();
  if (!ethers.isAddress(r.payee) || BigInt(r.payee) === 0n) throw bad();
  if (String(value.payee).toLowerCase() !== r.payee.toLowerCase()) throw bad();
  const pinned = collectionPins(ctx.pins, chainId);
  if (pinned && !pinned.includes(r.payee.toLowerCase())) throw bad();
  const hash = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256[]', 'uint256[]'], [nonces, amounts]));
  if (hash !== String(value.tableHash).toLowerCase()) throw bad();
  // The same milestones and the same amounts, none of them zero, none named twice (a repeat would pass the length check
  // while another milestone of the sale went unchecked).
  if (!nonces.length || nonces.length !== amounts.length || nonces.length !== shown.size || new Set(nonces).size !== nonces.length) throw bad();
  if (nonces.some((n, i) => amounts[i] <= 0n || shown.get(n) !== amounts[i])) throw bad();
  return { payee: ethers.getAddress(r.payee), total: amounts.reduce((a, b) => a + b, 0n), decimals };
}

/**
 * The generic step signer signs whatever message the server returns for its step; it must never sign this one, which
 * only signRider signs, after checkRider. Throws when `types` has an ApproveRider.
 */
export function refuseRiderMessage(types: Record<string, unknown> | undefined): void {
  if (types && Object.prototype.hasOwnProperty.call(types, 'ApproveRider')) {
    throw new Error("the server asked for the supplier's carve-out where another step was expected: nothing was signed");
  }
}
