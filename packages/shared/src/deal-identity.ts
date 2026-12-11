import { ethers } from 'ethers';
import { decodeEd25519PublicKey, encodeEd25519PublicKey } from './strkey';
import { derivePrivateKey, toHex, webcryptoPbkdf2, type Pbkdf2 } from './deal-key';

/**
 * A per-deal identity: the thing the browser derives and the server records.
 *
 * ## Why two signing surfaces, one key
 *
 * A counterparty signs two different kinds of thing with the same deal key:
 *
 *   1. **Application actions** — "I approve this presentation", "this document
 *      hash is the one I saw". `deal-engine` verifies these against the
 *      registered key. They are EIP-191 personal-sign over canonical JSON.
 *   2. **Escrow actions** — `Activate`, `Release`. `DealEscrow.sol` verifies
 *      these with `ECDSA.recover` over an EIP-712 digest, on chain, and
 *      compares the recovered address to the deal's party address.
 *
 * They must be the same key, because the address the escrow checks has to be
 * an address the user demonstrably controls. Two keys would mean the app's
 * record of who approved and the chain's record of who approved could disagree
 * — which is the one disagreement an audit trail exists to prevent.
 *
 * ## Why EIP-191 for (1) and not a bare hash
 *
 * `personal_sign` prefixes the message with `\x19Ethereum Signed Message:\n`,
 * so a signature over an application payload can never be replayed as a
 * signature over a transaction or over an EIP-712 digest. Signing raw hashes
 * with a key that also signs transactions is how a "sign this to log in"
 * prompt becomes a transfer. The prefix is the domain separation, and it costs
 * nothing.
 */
export interface DealIdentity {
  /** `0x`-prefixed, EIP-55 checksummed. What the escrow compares. */
  readonly address: string;
  /** Compressed SEC1 point, `0x02`/`0x03` prefixed. */
  readonly publicKey: string;
  /** The salt this identity was derived under, carried so a caller cannot mislabel it. */
  readonly salt: string;
}

/**
 * What gets stored in `signing_keys.public_key_jwk`.
 *
 * Two curves, because two chains, and they are NOT interchangeable. The
 * SecureX escrow recovers a signer with `ECDSA.recover`, which only works for
 * secp256k1; Stellar verifies Ed25519. A record registered on the wrong curve
 * is approvable in this application and unreleasable on chain, so the curve is
 * part of the stored shape rather than inferred from context.
 */
export interface Secp256k1RegisteredKey {
  readonly crv: 'secp256k1';
  /** Compressed SEC1, `0x02`/`0x03` + 32 bytes. */
  readonly publicKey: string;
  /** Ethereum address, checksummed. */
  readonly address: string;
  /** The deal key's ML-DSA-65 public key, when the deal is hybrid. */
  readonly pq?: PqRegisteredKey;
}

export interface Ed25519RegisteredKey {
  readonly crv: 'ed25519';
  /** 32 bytes of hex, no prefix. */
  readonly publicKey: string;
  /** Stellar strkey, `G...`. */
  readonly address: string;
}

export type RegisteredKey = Secp256k1RegisteredKey | Ed25519RegisteredKey;

/**
 * Derive the identity for one deal. The private key stays in the returned
 * wallet and is never part of `DealIdentity`, so a caller cannot register it
 * by accident — the shape that goes to the server has no field to put it in.
 */
export async function deriveDealIdentity(
  passphrase: string,
  salt: string,
  pbkdf2: Pbkdf2 = webcryptoPbkdf2,
): Promise<{ wallet: ethers.Wallet; identity: DealIdentity }> {
  const priv = await derivePrivateKey(pbkdf2, passphrase, salt);
  const wallet = new ethers.Wallet(toHex(priv));
  return {
    wallet,
    identity: {
      address: wallet.address,
      publicKey: wallet.signingKey.compressedPublicKey,
      salt,
    },
  };
}

/** A deal key's ML-DSA-65 public key (hybrid deals), 0x + 1952 bytes of hex. */
export interface PqRegisteredKey {
  readonly scheme: 'ML-DSA-65';
  readonly publicKey: string;
}

/** The registration payload for `POST /v1/signing-keys`; `pq` when this browser also holds the deal's post-quantum key. */
export function toRegisteredKey(identity: DealIdentity, pq?: Uint8Array): RegisteredKey {
  const key = { crv: 'secp256k1' as const, publicKey: identity.publicKey, address: identity.address };
  return pq ? { ...key, pq: { scheme: 'ML-DSA-65', publicKey: ethers.hexlify(pq) } } : key;
}

/**
 * Validate a registration, including that its two halves agree.
 *
 * The stored record carries both the public key and the address because the
 * escrow adapter wants an address and the verifier wants a key, and deriving
 * one from the other at each call site is how they drift. Carrying both means
 * they *can* disagree, so this is the one place that refuses it: a record
 * whose address is not the address of its public key would let an approval
 * verify against a key that is not the party on chain.
 */
export function assertRegisteredKey(value: unknown): RegisteredKey {
  const k = value as Partial<RegisteredKey> | null;
  if (!k || typeof k !== 'object') throw new Error('signing key must be an object');
  if (k.crv !== 'secp256k1' && k.crv !== 'ed25519') {
    throw new Error(
      `signing key curve must be secp256k1 or ed25519, got ${JSON.stringify(k.crv)}. ` +
        `secp256k1 is a SecureX address, which DealEscrow recovers with ` +
        `ECDSA.recover; ed25519 is a Stellar address. Neither chain can verify ` +
        `the other's curve, so a deal registered on the wrong one is approvable ` +
        `here and unreleasable on chain.`,
    );
  }

  if (k.crv === 'ed25519') {
    if ((k as any).pq !== undefined) throw new Error('a post-quantum key goes with a SecureX (secp256k1) key, not a Stellar one');
    if (typeof k.publicKey !== 'string' || !/^[0-9a-fA-F]{64}$/.test(k.publicKey)) {
      throw new Error('an ed25519 signing key publicKey must be 32 bytes of hex');
    }
    if (typeof k.address !== 'string') {
      throw new Error('an ed25519 signing key address must be a Stellar account address');
    }
    let derived: string;
    try {
      // Parsed by hand rather than with Buffer: this package is bundled for the
      // browser, where Buffer exists only because something polyfilled it.
      const raw = new Uint8Array(32);
      for (let i = 0; i < 32; i++) raw[i] = parseInt(k.publicKey.slice(i * 2, i * 2 + 2), 16);
      derived = encodeEd25519PublicKey(raw);
    } catch (e) {
      throw new Error(`could not derive an address from the public key: ${(e as Error).message}`);
    }
    // Decoding the given address too, so a malformed one is named as such
    // rather than surfacing as a mismatch against a value that was never an
    // address in the first place.
    try {
      decodeEd25519PublicKey(k.address);
    } catch (e) {
      throw new Error(`signing key address is not a Stellar account address: ${(e as Error).message}`);
    }
    if (derived !== k.address) {
      throw new Error(
        `signing key address ${k.address} is not the address of its public key (${derived})`,
      );
    }
    return { crv: 'ed25519', publicKey: k.publicKey.toLowerCase(), address: k.address };
  }

  if (typeof k.publicKey !== 'string' || !/^0x0[23][0-9a-fA-F]{64}$/.test(k.publicKey)) {
    throw new Error('signing key publicKey must be a compressed SEC1 point (0x02/0x03 + 32 bytes)');
  }
  if (typeof k.address !== 'string' || !ethers.isAddress(k.address)) {
    throw new Error('signing key address must be an Ethereum address');
  }
  const derived = ethers.computeAddress(k.publicKey);
  if (derived.toLowerCase() !== k.address.toLowerCase()) {
    throw new Error(
      `signing key address ${k.address} is not the address of its public key (${derived})`,
    );
  }
  const out = { crv: 'secp256k1' as const, publicKey: k.publicKey, address: ethers.getAddress(k.address) };
  const pq = (k as any).pq;
  if (pq === undefined) return out;
  if (!pq || pq.scheme !== 'ML-DSA-65') throw new Error('a post-quantum deal key must be ML-DSA-65');
  if (typeof pq.publicKey !== 'string' || !/^0x[0-9a-fA-F]{3904}$/.test(pq.publicKey)) {
    throw new Error('an ML-DSA-65 public key is 1952 bytes of 0x-prefixed hex');
  }
  return { ...out, pq: { scheme: 'ML-DSA-65', publicKey: pq.publicKey.toLowerCase() } };
}

/** Deterministic JSON: the exact bytes both sides sign over. */
export function canonical(payload: unknown): string {
  return JSON.stringify(sortKeys(payload));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.keys(v as Record<string, unknown>)
      .sort()
      .reduce<Record<string, unknown>>((acc, k) => {
        acc[k] = sortKeys((v as Record<string, unknown>)[k]);
        return acc;
      }, {});
  }
  return v;
}

/** Sign an application payload (surface 1 above). */
export async function signPayload(wallet: ethers.Wallet, payload: unknown): Promise<string> {
  return wallet.signMessage(canonical(payload));
}

/**
 * Verify an application payload against a registered key.
 *
 * Recovery, not comparison-to-a-stored-signature: an attacker supplies the
 * signature, so the only question that means anything is which address it
 * recovers to. Returns false rather than throwing on a malformed signature,
 * because a caller that must distinguish "bad signature" from "bad request"
 * has already lost — both are "no".
 */
export function verifyPayload(
  key: RegisteredKey,
  payload: unknown,
  signature: string,
): boolean {
  try {
    const recovered = ethers.verifyMessage(canonical(payload), signature);
    return recovered.toLowerCase() === key.address.toLowerCase();
  } catch {
    return false;
  }
}
