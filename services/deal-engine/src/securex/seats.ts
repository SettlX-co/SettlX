import { ethers } from 'ethers';
import type { TypedPayload } from '@settlx/securex';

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
  return new ethers.Wallet(key);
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
