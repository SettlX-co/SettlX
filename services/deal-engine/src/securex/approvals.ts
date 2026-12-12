import { chainOf } from '../chain-wallets';
import {
  FUNDING_PERMIT_MARGIN_SECS, payloadFor, type DealForSigning, type RiderTable, type SecurexAction, type SecurexEnv,
} from './actions';
import { verifyEscrowSignature, verifyPartySignature, type PartyKey } from './seats';
import type { DealPq } from './pq-deal';

/**
 * Whether an approval may be recorded on a SecureX deal, and with what.
 *
 * On Stellar an approval is a click: this service holds the keys and signs
 * when the quorum is reached. On SecureX the escrow counts signatures from
 * the parties' own addresses, so a buyer's or seller's approval is only real
 * if it carries their signature over exactly the message the escrow will
 * check -- and that is verified HERE, as the approval arrives, rather than
 * discovered as a revert when the quorum is finally sent.
 *
 * The SettlX seat signs at execution with its own key, so its approval needs
 * nothing. Banque Delubac has no seat on a SecureX deal at all.
 */

export type Approver = 'SETTLX' | 'BUYER' | 'SELLER' | 'DELUBAC';

export type SignatureVerdict =
  | { ok: true; party?: 'BUYER' | 'SELLER'; signature?: string; meta?: Record<string, unknown> }
  | { ok: false; status: number; code: string; error: string };

export interface ApprovalDeal extends Omit<DealForSigning, 'buyer' | 'seller'> {
  buyerId: string | null;
  sellerId: string | null;
  settlementChain?: string | null;
  context?: any;
}

export interface ApprovalDeps {
  env: () => Promise<SecurexEnv>;
  /** The address of the key this user registered for this deal, or null. */
  dealKey: (userId: string, dealId: string) => Promise<string | null>;
  /** Whether this deal's escrow was created in the hybrid scheme: its signatures then carry an ML-DSA half. */
  dealPq: (deal: ApprovalDeal) => Promise<DealPq>;
  /** The address and post-quantum key this user registered for this deal, or null. */
  partyKey: (userId: string, dealId: string) => Promise<PartyKey | null>;
  now?: () => number;
}

/**
 * A permit must still be good when the funding runs, and not for long after.
 * The funding refuses one with under FUNDING_PERMIT_MARGIN_SECS left
 * (settlement.ts); an approval asks for 5 minutes more, the time for the other
 * approver to finalise, so a permit accepted here is not refused there.
 */
export const APPROVAL_PERMIT_MIN_SECS = FUNDING_PERMIT_MARGIN_SECS + 300;
const PERMIT_MAX_SECS = 2 * 3600;

export async function checkApprovalSignature(
  deps: ApprovalDeps,
  deal: ApprovalDeal,
  approver: Approver,
  action: SecurexAction,
  body: { signature?: unknown; permitDeadline?: unknown },
  extra: { chargeAmount?: bigint; rider?: RiderTable } = {},
): Promise<SignatureVerdict> {
  if (chainOf(deal) !== 'securex') return { ok: true };
  if (approver === 'DELUBAC') {
    return {
      ok: false, status: 409, code: 'NO_SECUREX_SEAT',
      error: 'Banque Delubac has no seat on a SecureX deal: buyer, seller and SettlX sign',
    };
  }
  if (approver === 'SETTLX') return { ok: true };
  // The rider divides the seller's own proceeds: the seller alone approves it, and the buyer never sees its table.
  if (action.kind === 'rider' && approver !== 'SELLER') {
    return { ok: false, status: 403, code: 'SIGNATURE_INVALID', error: "only the sale's seller approves its supplier's carve-out" };
  }

  const party = approver;
  const userId = party === 'BUYER' ? deal.buyerId : deal.sellerId;
  const own = userId ? await deps.dealKey(userId, deal.id) : null;
  if (!own) {
    return {
      ok: false, status: 409, code: 'DEAL_KEY_REQUIRED',
      error: `the ${party.toLowerCase()} has not registered a key for this deal`,
    };
  }
  const signature = typeof body.signature === 'string' ? body.signature : '';
  if (!signature) {
    return { ok: false, status: 400, code: 'SIGNATURE_REQUIRED', error: 'this step needs your signature' };
  }

  const meta: Record<string, unknown> = {};
  let permitDeadline: bigint | undefined;
  if (action.kind === 'permit') {
    const now = Math.floor((deps.now?.() ?? Date.now()) / 1000);
    const d = Number(body.permitDeadline);
    if (!Number.isInteger(d) || d < now + APPROVAL_PERMIT_MIN_SECS || d > now + PERMIT_MAX_SECS) {
      return { ok: false, status: 400, code: 'SIGNATURE_INVALID', error: 'the funding permit has expired or runs too long; sign it again' };
    }
    permitDeadline = BigInt(d);
    meta.permitDeadline = d;
  }

  // Both addresses, because some messages name the other party: a release
  // pays the SELLER whoever signs it.
  const [buyer, seller] = await Promise.all([
    deal.buyerId ? deps.dealKey(deal.buyerId, deal.id) : null,
    deal.sellerId ? deps.dealKey(deal.sellerId, deal.id) : null,
  ]);
  let payload;
  try {
    payload = await payloadFor(await deps.env(), { ...deal, buyer, seller }, action, {
      chargeAmount: extra.chargeAmount, permitDeadline, rider: extra.rider,
    });
  } catch (e) {
    return { ok: false, status: 409, code: 'DEAL_KEY_REQUIRED', error: (e as Error).message };
  }
  // The funding permit is the token's message: ECDSA, whatever the deal. Every other step is the escrow's.
  if (action.kind === 'permit') {
    if (!verifyPartySignature(payload, signature, own)) {
      return {
        ok: false, status: 400, code: 'SIGNATURE_INVALID',
        error: 'that signature is not from your key for this deal, or not for this step',
      };
    }
    return { ok: true, party, signature, meta };
  }
  const hybrid = (await deps.dealPq(deal)) !== null;
  const key = hybrid && userId ? await deps.partyKey(userId, deal.id) : { address: own, pqPublicKey: null };
  if (hybrid && !key?.pqPublicKey) {
    return { ok: false, status: 409, code: 'DEAL_KEY_REQUIRED', error: 'register your post-quantum key for this deal first' };
  }
  if (!verifyEscrowSignature(payload, signature, key!, hybrid)) {
    return {
      ok: false, status: 400, code: 'SIGNATURE_INVALID',
      error: 'that signature is not from your keys for this deal, or not for this step',
    };
  }
  return { ok: true, party, signature, meta };
}
