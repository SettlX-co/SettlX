/**
 * The nonce each action of a SecureX deal is signed with.
 *
 * `DealEscrow` keeps each operation's nonces in a domain of its own, keyed by
 * the operation's typehash: each operation accepts each of its nonces once per
 * deal, in any order, and a number one operation spent is still unused for
 * another. Fixing the nonce by WHAT is being signed -- rather than handing out
 * the next free number -- lets two parties sign the same message without
 * coordinating: the buyer and the seller each ask for "release milestone 2"
 * and both get nonce 102, whenever they ask.
 *
 * A number must still be unique within its operation. A guaranty-fund
 * charge pays one inspection order, and a milestone can have several (a
 * re-inspection after a fail, a new order after a cancellation), so a charge
 * is numbered by milestone AND by the order's slot: 1000 + 100 * slot + seq.
 * Slot 0 is the nonce charges always had. That holds only while a milestone
 * is numbered 1 to MAX_MILESTONE_SEQ: milestone 101's charge would be
 * milestone 1's slot-1 charge, 1101. A nonce used on chain is read as "this
 * action happened" (inspections/order-machine.ts), and only in that action's
 * own domain (`nonceUsed(deal, op, nonce)`): the escrow, not the ranges
 * below, keeps a release's number from reading as a charge. A number outside
 * its range is thrown on, never built: a charge's could be another order's.
 */

/** The last milestone number: release nonces stay below 200, charges below 1900. */
export const MAX_MILESTONE_SEQ = 99;

/** The last charge slot: nine inspection orders on one milestone keep every charge nonce below 1900. */
export const MAX_CHARGE_SLOT = 8;

/** The last top-up number: top-up nonces stay below 3000. */
export const MAX_TOP_UP_SEQ = 998;

const within = (n: number, lo: number, hi: number) => Number.isInteger(n) && n >= lo && n <= hi;

/** Whether a milestone may carry this number: an integer from 1 to MAX_MILESTONE_SEQ. */
export const isMilestoneSeq = (seq: unknown): seq is number => typeof seq === 'number' && within(seq, 1, MAX_MILESTONE_SEQ);

function milestoneSeq(seq: number): bigint {
  if (!isMilestoneSeq(seq)) throw new Error(`milestone ${seq} is out of range (1-${MAX_MILESTONE_SEQ})`);
  return BigInt(seq);
}

export const NONCE = {
  activate: 1n,
  // The seller's approval of a back-to-back sale's rider (DealEscrow.setRider): once per deal, its own domain.
  rider: 1n,
  release: (seq: number): bigint => 100n + milestoneSeq(seq),
  dispute: 800n,
  refund: 900n,
  charge: (seq: number, slot = 0): bigint => {
    if (!within(slot, 0, MAX_CHARGE_SLOT)) throw new Error(`charge slot ${slot} is out of range (0-${MAX_CHARGE_SLOT})`);
    return 1000n + 100n * BigInt(slot) + milestoneSeq(seq);
  },
  // One "share destroyed" attestation per holder once the deal is closed.
  destroy: { BUYER: 701n, SELLER: 702n, SETTLX: 703n },
  // The buyer's top-ups of the guaranty fund, numbered from 0 per deal
  // (securex/top-up.ts). Their own domain on the escrow; from 2000 so one
  // number still names one step of a deal.
  topUp: (n: number): bigint => {
    if (!within(n, 0, MAX_TOP_UP_SEQ)) throw new Error(`top-up ${n} is out of range (0-${MAX_TOP_UP_SEQ})`);
    return 2000n + BigInt(n);
  },
} as const;
