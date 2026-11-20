import { encodeEd25519PublicKey } from './strkey';

/**
 * The public half of an Ed25519 seed, via WebCrypto.
 *
 * ## Why not a library
 *
 * `@noble/curves` would do this in one call, but it is only in this workspace
 * as a transitive dependency of ethers and is not resolvable directly under
 * pnpm's strict layout. Adding it as a direct dependency to derive a public key
 * the platform already has an implementation of — in the browser, for free —
 * is not worth the supply-chain surface.
 *
 * ## Why the PKCS#8 wrapper
 *
 * WebCrypto has no "import a raw Ed25519 seed" form: `importKey` takes PKCS#8
 * or JWK for a private key. For Ed25519 the PKCS#8 envelope is a fixed 16-byte
 * prefix followed by the seed, so wrapping is a concatenation rather than a DER
 * encoder. The public half then comes out of a JWK export, which for an Ed25519
 * private key carries both `d` and `x`.
 *
 * The seed has to be imported as extractable for that export to be allowed.
 * That is not a weakening: the caller already holds the seed, having just
 * derived it from the vault.
 */

/**
 * PKCS#8 prefix for an Ed25519 private key:
 *   SEQUENCE { INTEGER 0, SEQUENCE { OID 1.3.101.112 }, OCTET STRING { OCTET STRING seed } }
 */
const PKCS8_PREFIX = Uint8Array.from([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

/**
 * This device cannot do Ed25519 in WebCrypto.
 *
 * Named rather than left as the platform's own error, because the remedy is a
 * different browser and not a retry — and the alternative, falling back to a
 * bundled implementation, would mean two derivations that could disagree about
 * a party's address.
 */
export class Ed25519UnsupportedError extends Error {
  constructor(cause: string) {
    super(`this browser cannot derive Ed25519 keys (${cause})`);
    this.name = 'Ed25519UnsupportedError';
  }
}

function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=');
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) {
    throw new Error(
      'crypto.subtle is unavailable. In a browser it exists only in a secure ' +
        'context, so this page is being served over plain HTTP; serve it over HTTPS.',
    );
  }
  return s;
}

/** The 32-byte Ed25519 public key for a 32-byte seed. */
export async function ed25519PublicKeyFromSeed(seed: Uint8Array): Promise<Uint8Array> {
  if (seed.length !== 32) {
    throw new Error(`an Ed25519 seed is 32 bytes, got ${seed.length}`);
  }
  const pkcs8 = new Uint8Array(PKCS8_PREFIX.length + 32);
  pkcs8.set(PKCS8_PREFIX);
  pkcs8.set(seed, PKCS8_PREFIX.length);

  let jwk: JsonWebKey;
  try {
    const key = await subtle().importKey('pkcs8', pkcs8 as BufferSource, 'Ed25519', true, ['sign']);
    jwk = await subtle().exportKey('jwk', key);
  } catch (e) {
    throw new Ed25519UnsupportedError((e as Error).message);
  } finally {
    pkcs8.fill(0);
  }

  if (!jwk.x) throw new Ed25519UnsupportedError('the exported key carried no public half');
  const raw = b64urlToBytes(jwk.x);
  if (raw.length !== 32) {
    throw new Ed25519UnsupportedError(`the exported public key is ${raw.length} bytes, not 32`);
  }
  return raw;
}

/** The Stellar `G...` address for a 32-byte Ed25519 seed. */
export async function stellarAddressFromSeed(seed: Uint8Array): Promise<string> {
  return encodeEd25519PublicKey(await ed25519PublicKeyFromSeed(seed));
}
