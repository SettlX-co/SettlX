/**
 * Pure parts of what the app is told about a public deal's money
 * (GET /v1/deals/:id/payouts, GET /v1/rails/map, the deal's deposit progress),
 * kept apart from server.ts so they are tested without the server.
 */

/** Why a payout is HELD, written by the payer when the wallet cannot receive. */
export const HELD_WALLET_ERROR =
  'the wallet cannot receive on this chain (on Stellar: the account must exist and hold the USDC trustline); retried every few minutes';

/** Why a payout is HELD: the wallet cannot receive, or the payment itself keeps failing. */
export type HeldReason = 'WALLET' | 'PAYMENT';

/** What a payout row says about why it is held; null for a row that is not held. */
export function heldReasonOf(w: { status: string; error?: string | null }): HeldReason | null {
  if (w.status !== 'HELD') return null;
  return w.error === HELD_WALLET_ERROR ? 'WALLET' : 'PAYMENT';
}

/**
 * Stuck payouts need an operator. HELD ones are a public deal's payout waiting
 * for a party's wallet (or a failing payment), retried by themselves: counted
 * apart so a routine one does not turn the map red.
 */
export function splitStuckAndHeld<T extends { status: string }>(rows: T[]): { stuck: T[]; held: T[] } {
  return { stuck: rows.filter((w) => w.status !== 'HELD'), held: rows.filter((w) => w.status === 'HELD') };
}

/** Only the deal's buyer follows the deposit made for the deal. */
export function dealDepositProgressRefusal(party: 'BUYER' | 'SELLER' | null): { status: number; error: string } | null {
  return party === 'BUYER' ? null : { status: 403, error: 'only the buyer funds the deal' };
}

export interface WaitingInput {
  party: 'SELLER' | 'BUYER';
  /** The stamped wallet, if any. */
  wallet: string | null | undefined;
  /** The party's deal address holds something. */
  holds: boolean;
  /** Whether the wallet can receive: false only when known not to (null: cannot tell now). */
  receives: boolean | null;
  /** The buyer's address while the deal is still being funded holds the deposit, not a refund. */
  buyerStillFunding: boolean;
}

/** Does this party's released money wait on a wallet that cannot receive? */
export function isWaitingForWallet(i: WaitingInput): boolean {
  if (!i.wallet || !i.holds) return false;
  if (i.party === 'BUYER' && i.buyerStillFunding) return false;
  return i.receives === false;
}

/** The escrow has not taken the funding yet: the buyer's deposit is still building it up. */
export function buyerStillFunding(onChain: string | null, dealState: string): boolean {
  return !(dealState === 'CANCELLED' || (onChain !== null && onChain !== 'Created' && onChain !== 'None'));
}
