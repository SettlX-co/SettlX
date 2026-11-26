import { ethers } from 'ethers';
import {
  activatePayload, releasePayload, refundPayload, chargeBufferPayload, riderPayload, riderTableHash, type TypedPayload,
} from '@settlx/securex';
import { isMilestoneSeq, MAX_CHARGE_SLOT, NONCE } from './nonces';

/**
 * What a party signs for each step of a SecureX deal, built in one place.
 *
 * The browser asks for a payload, signs it, and sends the signature back with
 * its approval; the server rebuilds the same payload to check it, and again
 * to send it. All three must be the same bytes, so every value comes from the
 * deal as stored -- never from the request -- and the nonce from the table.
 */

/** Ten per cent on top of the price, the guaranty fund. Matches the demo route. */
export const BUFFER_BPS = 1000;

export type SecurexAction =
  | { kind: 'activate' }
  | { kind: 'permit' }
  | { kind: 'release'; seq: number }
  /** `slot`: which inspection order of the milestone this charge pays (securex/nonces.ts). Absent means 0. */
  | { kind: 'charge'; seq: number; slot?: number }
  | { kind: 'refund' }
  | { kind: 'rider' };

/** A back-to-back sale's carve-outs (DealEscrow rider): paid to `payee` out of the seller's release under each nonce. */
export interface RiderTable { payee: string; nonces: bigint[]; amounts: bigint[] }

export interface SecurexEnv {
  chainId: bigint;
  escrow: string;
  decimals: number;
  /** The SettlX seat's address: where guaranty-fund charges are paid. */
  platform: string;
  /** Built by the client, which reads the token's name and the owner's permit nonce. */
  permitPayload: (owner: string, value: bigint, deadline: bigint) => Promise<TypedPayload>;
}

export interface DealForSigning {
  id: string;
  totalAmount: string | number;
  feeBps: number;
  milestones: Array<{ seq: number; pct: number }>;
  /** The deal addresses the parties registered; null until they have. */
  buyer: string | null;
  seller: string | null;
}

/** The on-chain deal id: keccak256 of the row's uuid, as the demo route derives it. */
export function chainDealId(rowId: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(rowId));
}

/**
 * A step named in a URL, or null. The numbers are written as chargeActionName
 * writes them (no leading zero, slot 0 left out) and must be in the nonce
 * table's range: `charge-3-9` is past the last charge slot, a nonce
 * NONCE.charge refuses to build, and `release-03` another name for
 * `release-3`'s signatures.
 */
export function parseAction(raw: string): SecurexAction | null {
  if (raw === 'activate' || raw === 'permit' || raw === 'refund' || raw === 'rider') return { kind: raw };
  const m = /^(release|charge)-([1-9]\d*)(?:-([1-9]\d*))?$/.exec(raw);
  if (!m) return null;
  const seq = Number(m[2]);
  if (!isMilestoneSeq(seq)) return null;
  if (m[1] === 'release') return m[3] ? null : { kind: 'release', seq };
  if (!m[3]) return { kind: 'charge', seq };
  const slot = Number(m[3]);
  return slot <= MAX_CHARGE_SLOT ? { kind: 'charge', seq, slot } : null;
}

/** The name a charge's signature is kept under: `charge-<seq>` for the first order of a milestone, `charge-<seq>-<slot>` after. */
export function chargeActionName(seq: number, slot = 0): string {
  NONCE.charge(seq, slot); // throws outside the range: the name and the nonce stand for the same charge
  return slot ? `charge-${seq}-${slot}` : `charge-${seq}`;
}

/**
 * The deal's money in token base units, by integer arithmetic.
 *
 * From the stored total (to the cent), never from the stored fee and buffer
 * columns: those carry seven decimals for Stellar and were computed in
 * floating point. The escrow pulls these exact figures.
 */
export function amountsOf(deal: Pick<DealForSigning, 'totalAmount' | 'feeBps'>, decimals: number) {
  const total = ethers.parseUnits(String(deal.totalAmount), decimals);
  const buffer = (total * BigInt(BUFFER_BPS)) / 10_000n;
  const fee = (total * BigInt(deal.feeBps)) / 10_000n;
  return { total, buffer, fee, toFund: total + buffer };
}

/**
 * One milestone's share of the total.
 *
 * Every milestone but the last gets its percentage, rounded down; the last
 * gets what remains. Rounding each and summing can miss the total by a unit,
 * and a deal that never releases its last unit never settles.
 */
export function trancheOf(deal: Pick<DealForSigning, 'milestones'>, total: bigint, seq: number): bigint {
  const ms = [...deal.milestones].sort((a, b) => a.seq - b.seq);
  if (ms.reduce((s, m) => s + m.pct, 0) !== 100) {
    throw new Error('milestone percentages must add up to 100');
  }
  const at = ms.findIndex((m) => m.seq === seq);
  if (at < 0) throw new Error(`no milestone ${seq}`);
  const share = (m: { pct: number }) => (total * BigInt(m.pct)) / 100n;
  if (at < ms.length - 1) return share(ms[at]);
  return total - ms.slice(0, -1).reduce((s, m) => s + share(m), 0n);
}

/**
 * A display amount (e.g. a fee stored with Stellar's seven decimals) in base
 * units, rounded DOWN to the token's precision: charging a fraction of a unit
 * more than was stated is the one rounding a buyer has not agreed to.
 */
export function displayToBase(value: string, decimals: number): bigint {
  const [whole, frac = ''] = value.trim().split('.');
  return ethers.parseUnits(`${whole}.${frac.slice(0, decimals) || '0'}`, decimals);
}

/** How long a buyer's permit stays good: the funding happens moments later. */
const PERMIT_TTL_SECS = 3600n;

/**
 * How long the buyer's funding permit must still run when a funding starts:
 * long enough for the buyer's part, a SettlX loan and the escrow pull to land
 * under it (settlement.ts). The approval that stores the permit asks for more
 * (approvals.ts APPROVAL_PERMIT_MIN_SECS), so a permit taken is one the funding
 * takes. Here, the one module both read, so the two floors cannot drift apart.
 */
export const FUNDING_PERMIT_MARGIN_SECS = 600;

export async function payloadFor(
  env: SecurexEnv,
  deal: DealForSigning,
  action: SecurexAction,
  extra: { chargeAmount?: bigint; permitDeadline?: bigint; rider?: RiderTable } = {},
): Promise<TypedPayload> {
  const id = chainDealId(deal.id);
  const need = (who: 'buyer' | 'seller'): string => {
    const a = deal[who];
    if (!a) throw new Error(`the ${who} has not registered a key for this deal yet`);
    return a;
  };
  switch (action.kind) {
    case 'activate':
      return activatePayload(env.chainId, env.escrow, id, NONCE.activate);
    case 'refund':
      return refundPayload(env.chainId, env.escrow, id, NONCE.refund);
    case 'release': {
      const { total } = amountsOf(deal, env.decimals);
      return releasePayload(env.chainId, env.escrow, id, need('seller'), trancheOf(deal, total, action.seq), NONCE.release(action.seq));
    }
    case 'charge': {
      if (!extra.chargeAmount || extra.chargeAmount <= 0n) throw new Error('a charge needs an amount');
      return chargeBufferPayload(env.chainId, env.escrow, id, env.platform, extra.chargeAmount, NONCE.charge(action.seq, action.slot ?? 0));
    }
    case 'rider': {
      if (!extra.rider) throw new Error("the supplier's carve-out cannot be signed without its table");
      return riderPayload(env.chainId, env.escrow, id, extra.rider.payee, riderTableHash(extra.rider.nonces, extra.rider.amounts), NONCE.rider);
    }
    case 'permit': {
      const { toFund } = amountsOf(deal, env.decimals);
      const deadline = extra.permitDeadline ?? BigInt(Math.floor(Date.now() / 1000)) + PERMIT_TTL_SECS;
      return env.permitPayload(need('buyer'), toFund, deadline);
    }
  }
}
