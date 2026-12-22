/**
 * Cancelling a deal before it is funded (POST /v1/deals/:id/cancel).
 *
 * A deal can be called off while its escrow holds nothing: a draft, a
 * proposal, or an accepted deal the buyer has not funded yet. The buyer may
 * cancel their own deal; a SettlX operator may cancel any (with a step-up,
 * in server.ts). Once the escrow is funded -- or its funding is under way,
 * the finalisation having met its quorum -- only a refund ends the deal.
 *
 * What the buyer already deposited is not lost: on a public crypto deal the
 * payout pass (rails/public-payouts.ts) refunds what is on the buyer's deal
 * address to their refund wallet (reason REFUND); on a secure deal the
 * account sweep (accounts/sweep.ts) credits it back to the buyer's account.
 * Both treat a CANCELLED deal as over.
 *
 * Pure, so it is tested without a server; the route and the repository
 * apply it (the repository again, on the locked row).
 */
import { CurrencyTokenMissingError } from './fiat/banks';

/** The states a deal can be cancelled from: nothing has been funded yet. */
export const CANCELLABLE_STATES = ['DRAFT', 'PROPOSED', 'ACCEPTED'] as const;

/** The SecureX escrow states in which it holds nothing yet. */
const UNFUNDED_ON_CHAIN = new Set(['None', 'Created']);

export type CancelActor = 'BUYER' | 'SETTLX';

/** Who is cancelling: the deal's own buyer, or a SettlX operator. Anyone else: null. */
export function cancelActor(
  caller: { role?: string; userId?: string; institution?: string },
  deal: { buyerId: string | null },
): CancelActor | null {
  if (caller.role === 'CUSTOMER' && !!caller.userId && caller.userId === deal.buyerId) return 'BUYER';
  if (caller.role === 'OPERATOR' && caller.institution === 'SETTLX') return 'SETTLX';
  return null;
}

/** A finalisation that has met its quorum is funding the escrow now: too late to cancel. */
export function finaliseUnderWay(p: { status: string; threshold: number; approvals: unknown } | null | undefined): boolean {
  if (!p || p.status !== 'PROPOSED') return false;
  return Array.isArray(p.approvals) && p.approvals.length >= p.threshold;
}

/**
 * What a deal's context says of its funding. `fundingClaimed` is set, under
 * the deal row lock, by whoever is about to provision or fund its escrow
 * (the finalisation that met its quorum, or an operator confirming the
 * fiat wire): from then on the deal cannot be cancelled, and nobody else may
 * start funding it. Released if the funding fails before any money moved.
 */
export interface DealFundingContext { escrowFunded?: boolean; fundingClaimed?: boolean }

/**
 * Why the funding of this deal may not be started now, or null when it may:
 * only an accepted deal, not funded, whose funding nobody has claimed yet.
 */
export function fundingClaimRefusal(deal: { state: string; context?: DealFundingContext | null }): string | null {
  if (deal.state !== 'ACCEPTED') return `the deal is ${deal.state}, not ACCEPTED: it cannot be funded`;
  if (deal.context?.escrowFunded) return 'the deal is already funded';
  if (deal.context?.fundingClaimed) return 'the deal is already being funded';
  return null;
}

/**
 * The deal holds nothing yet and nothing is funding it: a cancellable state,
 * the escrow not funded (by its flag, and on chain when it has one), and no
 * finalisation under way (its quorum met, or its funding claimed).
 */
export function stillUnfunded(
  deal: { state: string; context?: DealFundingContext | null },
  onChain: string | null, fundingUnderWay: boolean,
): boolean {
  return (CANCELLABLE_STATES as readonly string[]).includes(deal.state)
    && !deal.context?.escrowFunded
    && !deal.context?.fundingClaimed
    && (onChain === null || UNFUNDED_ON_CHAIN.has(onChain))
    && !fundingUnderWay;
}

export interface CancelFacts {
  caller: { role?: string; userId?: string; institution?: string };
  deal: { buyerId: string | null; state: string; context?: DealFundingContext | null } | null;
  /** The SecureX escrow's state on chain, when the deal has one (null otherwise). */
  onChain: string | null;
  /** The deal's finalisation has met its quorum and is funding the escrow. */
  fundingUnderWay: boolean;
}

export type CancelRefusal = { status: number; error: string; code?: string };

/** Why this deal may not be cancelled by this caller now, or null when it may. */
export function cancelRefusal(f: CancelFacts): CancelRefusal | null {
  if (!f.deal) return { status: 404, error: 'not_found' };
  if (!cancelActor(f.caller, f.deal)) return { status: 403, error: 'only the buyer of this deal or SettlX can cancel it' };
  if (!stillUnfunded(f.deal, f.onChain, f.fundingUnderWay)) {
    return {
      status: 409, code: 'DEAL_NOT_CANCELLABLE',
      error: 'only a deal whose escrow is not funded yet can be cancelled: once it is funded, a refund ends it',
    };
  }
  return null;
}

/**
 * The refund permit a public deal's buyer gives when cancelling (`gate`: true
 * once given, false when it has answered). While the deal's token cannot be
 * resolved (its rail is off) no permit can be signed or read: a deal nothing
 * was paid into (`holdsMoney`) is cancelled without it, so the buyer is not
 * held to a deal that cannot be funded. Money that arrives later is still
 * the buyer's, and the permit can be given then. Once something was paid in,
 * the missing token is the answer.
 */
export async function permitBeforeCancel(gate: () => Promise<boolean>, holdsMoney: () => Promise<boolean>): Promise<boolean> {
  try {
    return await gate();
  } catch (e) {
    if (!(e instanceof CurrencyTokenMissingError) || await holdsMoney()) throw e;
    return true;
  }
}
