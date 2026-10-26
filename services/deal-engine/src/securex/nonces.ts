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
 * charge numbers could meet, far beyond any real schedule.
 */
export const NONCE = {
  activate: 1n,
  release: (seq: number): bigint => 100n + BigInt(seq),
  dispute: 800n,
  refund: 900n,
  charge: (seq: number): bigint => 1000n + BigInt(seq),
  // One "share destroyed" attestation per holder once the deal is closed.
  destroy: { BUYER: 701n, SELLER: 702n, SETTLX: 703n },
} as const;
