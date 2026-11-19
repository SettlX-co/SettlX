import { ethers } from 'ethers';
import { payloadFor, type DealForSigning, type SecurexEnv } from './actions';
import { isMilestoneSeq, NONCE } from './nonces';

/**
 * What the SecureX relay routes (server.ts, /v1/securex/deals/:dealId/activate
 * and /release) put on chain, bound to the nonce table.
 *
 * Not a guard against nonces of other operations: DealEscrow keeps each
 * operation's nonces in a domain of its own, so a release relayed with a
 * charge's or a top-up's number spends it as a release and never reads as a
 * fee paid or a top-up landed. What this binds is the step itself. A release
 * is taken only with the release nonce of one of the deal's milestones, and
 * only for that milestone's own amount to its own recipient (expectedRelease,
 * releaseMismatch), and the route then records it as the cosign route does
 * (recordMilestoneReleased). Because each milestone has exactly one release
 * nonce and the escrow takes it once, a milestone is paid once, by whichever
 * route, and is recorded as released. A relay that took any nonce would let a
 * quorum pay any amount under a number SettlX never maps to a milestone:
 * nothing recorded, and the milestone's own nonce still free to pay it on top.
 * An activation takes only NONCE.activate, the number SettlX builds every
 * activation over. Keep both checks: they are not dead code.
 */

export interface RelayRefusal { status: 400 | 409; code?: string; error: string }

const nonceRefused = (error: string): RelayRefusal => ({ status: 409, code: 'RELAY_NONCE_REFUSED', error });
const notWhole: RelayRefusal = { status: 400, error: 'nonce must be a whole number' };

/** A nonce or an amount as a request body carries it (a number or a decimal string), or null when it is not a whole number. */
export function wholeNumber(raw: unknown): bigint | null {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  if (typeof raw === 'string' && /^(0|[1-9]\d{0,76})$/.test(raw)) return BigInt(raw);
  return null;
}

/** Null when the activation may be relayed with this nonce (none given is the activation's own). */
export function activateNonceRefusal(raw: unknown): RelayRefusal | null {
  const nonce = raw === undefined || raw === null ? NONCE.activate : wholeNumber(raw);
  if (nonce === null) return notWhole;
  if (nonce !== NONCE.activate) return nonceRefused(`an activation is signed with nonce ${NONCE.activate}; ${nonce} belongs to another action`);
  return null;
}

/** The milestone a relayed release pays: its nonce must be the release nonce of one of the deal's milestones. */
export function releaseNonceSeq(raw: unknown, milestoneSeqs: readonly number[]): { seq: number; nonce: bigint } | { refusal: RelayRefusal } {
  const nonce = wholeNumber(raw);
  if (nonce === null) return { refusal: notWhole };
  const base = NONCE.release(1) - 1n;
  // Bounded before Number(): a 77-digit nonce must not round onto a milestone's.
  const seq = nonce > base && nonce - base <= 1000n ? Number(nonce - base) : NaN;
  if (!isMilestoneSeq(seq) || NONCE.release(seq) !== nonce) {
    return { refusal: nonceRefused(`nonce ${nonce} is not a milestone release's: a release is signed with ${base} plus the milestone's number`) };
  }
  if (!milestoneSeqs.includes(seq)) return { refusal: nonceRefused(`this deal has no milestone ${seq} to release`) };
  return { seq, nonce };
}

export interface ExpectedRelease { to: string; amount: bigint; nonce: bigint }

/**
 * What milestone `seq`'s release pays: the message payloadFor builds for it,
 * the same one the milestone release routes sign and send
 * (securex/settlement.ts releaseMilestone), so the two can never disagree.
 */
export async function expectedRelease(env: SecurexEnv, deal: DealForSigning, seq: number): Promise<ExpectedRelease> {
  const v = (await payloadFor(env, deal, { kind: 'release', seq })).value as { to: string; amount: bigint; nonce: bigint };
  return { to: ethers.getAddress(v.to), amount: BigInt(v.amount), nonce: BigInt(v.nonce) };
}

/** Null when the relayed release pays exactly what the milestone's release pays, to whom it pays it. */
export function releaseMismatch(body: { to?: unknown; amount?: unknown }, expected: ExpectedRelease): RelayRefusal | null {
  const amount = wholeNumber(body.amount);
  if (amount === null) return { status: 400, error: 'amount must be a whole number of token base units' };
  const to = typeof body.to === 'string' && ethers.isAddress(body.to) ? ethers.getAddress(body.to) : null;
  if (to !== expected.to || amount !== expected.amount) {
    return {
      status: 409, code: 'RELAY_RELEASE_MISMATCH',
      error: `this milestone's release pays ${expected.amount} to the deal's seller ${expected.to}; a relayed release pays exactly that`,
    };
  }
  return null;
}
