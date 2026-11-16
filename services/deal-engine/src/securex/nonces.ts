/**
 * The nonce each action of a SecureX deal is signed with.
 *
 * `DealEscrow` accepts each nonce once per deal, in any order. Fixing the
 * nonce by WHAT is being signed -- rather than handing out the next free
 * number -- lets two parties sign the same message without coordinating: the
 * buyer and the seller each ask for "release milestone 2" and both get
 * nonce 102, whenever they ask.
 *
 * Ranges leave room: a deal has at most 99 milestones before release and
 * charge numbers could meet, far beyond any real schedule. A guaranty-fund
 * charge pays one inspection order, and a milestone can have several (a
 * re-inspection after a fail, a new order after a cancellation), so a charge
 * is numbered by milestone AND by the order's slot: 1000 + 100 * slot + seq.
 * Slot 0 is the nonce charges always had.
 */
export const NONCE = {
  activate: 1n,
  release: (seq: number): bigint => 100n + BigInt(seq),
  dispute: 800n,
  refund: 900n,
  charge: (seq: number, slot = 0): bigint => 1000n + 100n * BigInt(slot) + BigInt(seq),
  // One "share destroyed" attestation per holder once the deal is closed.
  destroy: { BUYER: 701n, SELLER: 702n, SETTLX: 703n },
  // The buyer's top-ups of the guaranty fund, numbered from 0 per deal
  // (securex/top-up.ts): above every charge, which stop at 1899.
  topUp: (n: number): bigint => 2000n + BigInt(n),
} as const;

/** The last charge slot: nine inspection orders on one milestone keep every charge nonce below 1900. */
export const MAX_CHARGE_SLOT = 8;

/** The last top-up number: top-up nonces stay below 3000. */
export const MAX_TOP_UP_SEQ = 998;
