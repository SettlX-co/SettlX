import { ethers } from 'ethers';
import { ml_dsa65 } from '@noble/post-quantum/ml-dsa.js';
import { hybridSignature, pqKeyHash, splitHybridSignature } from '@securex/core';

/**
 * Post-quantum halves for SecureX's hybrid deals (DealEscrow createHybrid, scheme 2 = ML-DSA-65).
 *
 * A hybrid signature is the ECDSA signature the escrow always took, followed by the signer's ML-DSA-65 public key and
 * its signature over THE SAME 32-byte EIP-712 digest. The encoding is @securex/core's, never re-stated here.
 *
 * Key-use discipline is the only domain separation there is: eth-act's verifier takes no ML-DSA context, so a
 * post-quantum deal key signs exactly two things, escrow digests (32 bytes) and the proof of possession (never 32
 * bytes), and nothing else.
 */

export const PQ_SCHEME_ML_DSA_65 = 2;
export const PQ_SCHEME_NAME = 'ML-DSA-65';
export const ML_DSA_65_PUBLIC_KEY_BYTES = 1952;

export interface PqKeyPair { publicKey: Uint8Array; secretKey: Uint8Array }

export type EscrowPayload = {
  domain: ethers.TypedDataDomain;
  types: Record<string, Array<{ name: string; type: string }>>;
  value: Record<string, unknown>;
};

export function mlDsa65FromSeed(seed: Uint8Array): PqKeyPair {
  if (seed.length !== 32) throw new Error(`an ML-DSA-65 seed is 32 bytes, got ${seed.length}`);
  return ml_dsa65.keygen(seed);
}

/** A message the escrow verifies: its EIP-712 domain is DealEscrow's. Token permits and the rest are not. */
export function isEscrowPayload(p: { domain?: { name?: string | null } }): boolean {
  return p?.domain?.name === 'DealEscrow';
}

export function escrowDigest(p: EscrowPayload): Uint8Array {
  return ethers.getBytes(ethers.TypedDataEncoder.hash(p.domain, p.types, p.value));
}

export async function signHybrid(
  wallet: { signTypedData(d: any, t: any, v: any): Promise<string> }, p: EscrowPayload, key: PqKeyPair,
): Promise<string> {
  if (!isEscrowPayload(p)) throw new Error('only an escrow message is signed with a post-quantum key');
  const ecdsa = await wallet.signTypedData(p.domain, p.types, p.value);
  return hybridSignature(ecdsa, key.publicKey, ml_dsa65.sign(escrowDigest(p), key.secretKey));
}

/**
 * Whether `signature` is `address`'s ECDSA signature AND `pqPublicKey`'s ML-DSA-65 signature over `p`, in the
 * canonical encoding (re-encoded and compared, so trailing or reordered bytes are refused). False, never a throw.
 */
export function verifyHybrid(p: EscrowPayload, signature: string, address: string, pqPublicKey: string): boolean {
  try {
    if (!isEscrowPayload(p)) return false;
    const parts = splitHybridSignature(signature);
    if (parts.pqPublicKey.toLowerCase() !== pqPublicKey.toLowerCase()) return false;
    const pub = ethers.getBytes(parts.pqPublicKey);
    const pqSig = ethers.getBytes(parts.pqSignature);
    if (hybridSignature(parts.ecdsa, pub, pqSig).toLowerCase() !== signature.toLowerCase()) return false;
    if (ethers.verifyTypedData(p.domain, p.types, p.value, parts.ecdsa).toLowerCase() !== address.toLowerCase()) return false;
    return ml_dsa65.verify(pqSig, escrowDigest(p), pub);
  } catch {
    return false;
  }
}

/** What a browser signs to prove it holds the post-quantum key it registers for one deal and one deal address. */
export function pqProofMessage(dealId: string, address: string): Uint8Array {
  return ethers.toUtf8Bytes(`SettlX post-quantum deal key\ndeal ${dealId}\naddress ${ethers.getAddress(address)}`);
}

export function signPqProof(key: PqKeyPair, dealId: string, address: string): string {
  return ethers.hexlify(ml_dsa65.sign(pqProofMessage(dealId, address), key.secretKey));
}

export function verifyPqProof(pqPublicKey: string, dealId: string, address: string, proof: string): boolean {
  try {
    return ml_dsa65.verify(ethers.getBytes(proof), pqProofMessage(dealId, address), ethers.getBytes(pqPublicKey));
  } catch {
    return false;
  }
}

/** DealEscrow.pqBindingOf: the verifier snapshotted at createHybrid (zero on a legacy deal) and the seat commitments. */
export interface PqBinding { verifier: string; commitments: [string, string, string] }

/**
 * The own-seat check a client runs before it signs on a deal that exists on chain: the escrow must name the verifier
 * SettlX publishes and hold THIS browser's post-quantum key in its own seat. Null when it does; otherwise what is wrong,
 * in words for the person. The chain proves neither (DealEscrow PqBinding comment): a wrong key in a seat strands the
 * escrowed money after the deadline.
 */
export function pqBindingProblem(i: {
  binding: PqBinding; seat: 'BUYER' | 'SELLER'; ownPqPublicKey: Uint8Array; expectedVerifier?: string | null;
}): string | null {
  if (BigInt(i.binding.verifier) === 0n) return 'this deal was created without post-quantum keys';
  if (i.expectedVerifier && i.binding.verifier.toLowerCase() !== i.expectedVerifier.toLowerCase()) {
    return 'this deal names another post-quantum verifier than the one SettlX publishes';
  }
  const seat = i.seat === 'BUYER' ? 0 : 1;
  if (i.binding.commitments[seat].toLowerCase() !== pqKeyHash(i.ownPqPublicKey).toLowerCase()) {
    return "this deal's escrow does not hold your post-quantum key";
  }
  return null;
}
