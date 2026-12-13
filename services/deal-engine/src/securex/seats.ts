import { ethers } from 'ethers';
import type { TypedPayload } from '@settlx/securex';
import { mlDsa65FromSeed, signHybrid, verifyHybrid, type PqKeyPair } from '@settlx/shared';
import { pqKeyHash } from '@securex/core';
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
  const key = secretOrUndefined('SECUREX_PLATFORM_KEY');
  if (!key) {
    throw new Error('SECUREX_PLATFORM_KEY is not set: the SettlX seat on SecureX deals has no key to sign with');
  }
  const relay = secretOrUndefined('SECUREX_REGISTRAR_KEY');
  if (relay && relay.trim().toLowerCase() === key.trim().toLowerCase()) {
    throw new Error('SECUREX_PLATFORM_KEY must not be the relay key (SECUREX_REGISTRAR_KEY)');
  }
  try {
    return new ethers.Wallet(key);
  } catch {
    // Never echo the value or the library's message (it embeds the key), and no cause that would carry it.
    throw new Error('SECUREX_PLATFORM_KEY must be a 32-byte hex private key');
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
 * The SettlX seat's ML-DSA-65 keys (hybrid deals), each derived from a 32-byte seed (0x hex) read through the secret
 * provider, never straight from process.env. They sign escrow EIP-712 digests and nothing else (key-use discipline:
 * the verifier takes no ML-DSA context).
 *
 * ## Current and retired seeds
 *
 * Every hybrid deal records the hash of SettlX's post-quantum public key in its escrow at createHybrid, and that hash
 * never changes. So the seed is replaceable only if the old one stays available to the deals that recorded it:
 *
 * - SECUREX_PLATFORM_PQ_SEED is the current seed. New deals are created with its key.
 * - SECUREX_PLATFORM_PQ_SEEDS_RETIRED (optional) lists earlier seeds, separated by commas. They create nothing; each
 *   still signs for the open deals that recorded its key.
 *
 * Each signature on a hybrid deal uses the seed whose key hash the escrow recorded for SettlX's seat
 * (`platformPqKeyFor`). A retired seed may be dropped once no open hybrid deal names its hash.
 */
const RETIRED = 'SECUREX_PLATFORM_PQ_SEEDS_RETIRED';
const seedCache = new Map<string, PqKeyPair>();

/** The key of one seed. The messages name where the seed came from, never its value or the library's message. */
function keyOfSeed(hex: string, where: string): PqKeyPair {
  const hit = seedCache.get(hex);
  if (hit) return hit;
  let seed: Uint8Array;
  try {
    seed = ethers.getBytes(hex);
  } catch {
    throw new Error(`${where} must be 32 bytes of 0x-prefixed hex`);
  }
  if (seed.length !== 32) throw new Error(`${where} must be 32 bytes, got ${seed.length}`);
  const key = mlDsa65FromSeed(seed);
  seed.fill(0);
  seedCache.set(hex, key);
  return key;
}

/** The current seed's key: the one new hybrid deals are created with. Throws when the seed is missing or malformed. */
export function platformPqKey(): PqKeyPair {
  const hex = secretOrUndefined('SECUREX_PLATFORM_PQ_SEED')?.trim();
  if (!hex) throw new Error('SECUREX_PLATFORM_PQ_SEED is not set: the SettlX seat has no post-quantum key for hybrid deals');
  return keyOfSeed(hex, 'SECUREX_PLATFORM_PQ_SEED');
}

/** The retired seeds' keys, in the order listed; none when unset. Throws on a malformed entry, naming its position only. */
export function retiredPlatformPqKeys(): PqKeyPair[] {
  const list = secretOrUndefined(RETIRED);
  if (!list?.trim()) return [];
  // Positions count every comma-separated field, empty ones included, so the one named is the one in the setting.
  return list.split(',').map((h, i) => ({ h: h.trim(), at: i + 1 })).filter(({ h }) => h)
    .map(({ h, at }) => keyOfSeed(h, `${RETIRED} entry ${at}`));
}

/** Every configured key, the current one first (when set). Throws on any malformed seed, current or retired. */
function configuredPqKeys(): PqKeyPair[] {
  const current = secretOrUndefined('SECUREX_PLATFORM_PQ_SEED')?.trim() ? [platformPqKey()] : [];
  return [...current, ...retiredPlatformPqKeys()];
}

/**
 * The key hashes SettlX can sign for (pqKeyHash, as the escrow records them), lower-case, the current one first. Also
 * the startup check of every configured seed (server.ts, checkHybridSettings): it throws on any malformed one.
 */
export function platformPqCommitments(): string[] {
  return configuredPqKeys().map((k) => pqKeyHash(k.publicKey).toLowerCase());
}

/** The configured key whose hash is `commitment` (the escrow's record for SettlX's seat), or null when none is. */
export function platformPqKeyFor(commitment: string): PqKeyPair | null {
  const want = commitment.toLowerCase();
  return configuredPqKeys().find((k) => pqKeyHash(k.publicKey).toLowerCase() === want) ?? null;
}

/**
 * The SettlX seat's signature over an escrow message. `seat` is null on a legacy deal (ECDSA alone); on a hybrid deal
 * it is the key hash the escrow recorded for SettlX's seat, and the ML-DSA-65 half is made with that key.
 */
export async function platformSign(payload: TypedPayload, seat: string | null): Promise<string> {
  const w = platformSigner();
  if (seat === null) return w.signTypedData(payload.domain, payload.types as any, payload.value);
  const key = platformPqKeyFor(seat);
  if (!key) {
    throw new Error(`no configured SettlX post-quantum seed has the key this deal recorded (${seat}): `
      + `put that seed back in ${RETIRED}`);
  }
  return signHybrid(w, payload as any, key);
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
