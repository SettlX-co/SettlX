import { ethers } from 'ethers';
import type { TypedPayload } from '@settlx/securex';
import { mlDsa65FromSeed, signHybrid, verifyHybrid, type PqKeyPair } from '@settlx/shared';
import { secretOrUndefined } from '../secrets';

/**
 * The three seats on a SecureX deal, from this service's side.
 *
 * Buyer and seller sign in their own browsers, with the key their vault
 * derives for that one deal; this service holds no key for either and can
 * only check what they send. The SettlX seat is the one key it does hold.
 *
 * ## The SettlX seat is not the relay
 *
 * `SECUREX_REGISTRAR_KEY` puts transactions on chain: it creates deals and
 * carries everyone's signatures to the escrow. `SECUREX_PLATFORM_KEY` is a
 * party: one of the three addresses whose signatures the escrow counts. If
 * they were one key, whoever stole it would hold one of the two signatures a
 * release needs AND the means to send it -- half of every escrow's quorum in
 * one place. Kept apart, the relay key alone moves nothing.
 */

export function platformSigner(): ethers.Wallet {
  const key = process.env.SECUREX_PLATFORM_KEY;
  if (!key) {
    throw new Error('SECUREX_PLATFORM_KEY is not set: the SettlX seat on SecureX deals has no key to sign with');
  }
  const relay = process.env.SECUREX_REGISTRAR_KEY;
  if (relay && relay.trim().toLowerCase() === key.trim().toLowerCase()) {
    throw new Error('SECUREX_PLATFORM_KEY must not be the relay key (SECUREX_REGISTRAR_KEY)');
  }
  try {
    return new ethers.Wallet(key);
  } catch {
    // Never echo the value or the library's message (it embeds the key), and no cause that would carry it.
    throw new Error('SECUREX_PLATFORM_KEY must be a 32-byte 0x-prefixed hex private key');
  }
}

export function platformAddress(): string {
  return platformSigner().address;
}

/**
 * The address a registered deal key stands for, or null when the escrow
 * could never recover it -- a Stellar Ed25519 key, or nothing registered.
 */
export function keyAddress(jwk: { crv?: string; address?: string } | null | undefined): string | null {
  if (!jwk || jwk.crv !== 'secp256k1' || !jwk.address) return null;
  try {
    return ethers.getAddress(jwk.address);
  } catch {
    return null;
  }
}

/**
 * Whether `signature` over `payload` was made by `expected`.
 *
 * Checked here, when the approval arrives, and not left to the chain. The
 * escrow would refuse a wrong signature too, but only when the quorum is
 * finally sent -- long after the approval was recorded, with "not a party"
 * as the only explanation and the deal stuck until someone signs again.
 */
export function verifyPartySignature(payload: TypedPayload, signature: string, expected: string): boolean {
  try {
    const signer = ethers.verifyTypedData(payload.domain, payload.types as any, payload.value, signature);
    return signer.toLowerCase() === expected.toLowerCase();
  } catch {
    return false;
  }
}

/**
 * The SettlX seat's ML-DSA-65 key (hybrid deals): long-lived like SECUREX_PLATFORM_KEY, from the secret
 * SECUREX_PLATFORM_PQ_SEED (32 bytes, 0x hex) through the secret provider, never straight from process.env. It signs
 * escrow EIP-712 digests and nothing else (key-use discipline: the verifier takes no ML-DSA context).
 */
let pqCache: { seed: string; key: PqKeyPair } | undefined;
export function platformPqKey(): PqKeyPair {
  const hex = secretOrUndefined('SECUREX_PLATFORM_PQ_SEED');
  if (!hex) throw new Error('SECUREX_PLATFORM_PQ_SEED is not set: the SettlX seat has no post-quantum key for hybrid deals');
  if (pqCache?.seed === hex) return pqCache.key;
  let seed: Uint8Array;
  try {
    seed = ethers.getBytes(hex);
  } catch {
    // Never echo the value or the library's message: both embed the seed.
    throw new Error('SECUREX_PLATFORM_PQ_SEED must be 32 bytes of 0x-prefixed hex');
  }
  if (seed.length !== 32) throw new Error(`SECUREX_PLATFORM_PQ_SEED must be 32 bytes, got ${seed.length}`);
  const key = mlDsa65FromSeed(seed);
  seed.fill(0);
  pqCache = { seed: hex, key };
  return key;
}

/** The SettlX seat's signature over an escrow message: both halves on a hybrid deal, ECDSA alone on a legacy one. */
export async function platformSign(payload: TypedPayload, hybrid: boolean): Promise<string> {
  const w = platformSigner();
  return hybrid
    ? signHybrid(w, payload as any, platformPqKey())
    : w.signTypedData(payload.domain, payload.types as any, payload.value);
}

/** A party's registered keys on one deal: its deal address, and its ML-DSA-65 public key when it registered one. */
export interface PartyKey { address: string; pqPublicKey: string | null }

/**
 * Whether `signature` over an escrow message is `party`'s, as the escrow will check it: on a hybrid deal both halves,
 * from the keys registered (the post-quantum one is the one committed at createHybrid); on a legacy deal ECDSA alone.
 * Token permits are not escrow messages: they stay on verifyPartySignature.
 */
export function verifyEscrowSignature(payload: TypedPayload, signature: string, party: PartyKey, hybrid: boolean): boolean {
  if (!hybrid) return verifyPartySignature(payload, signature, party.address);
  return !!party.pqPublicKey && verifyHybrid(payload as any, signature, party.address, party.pqPublicKey);
}
