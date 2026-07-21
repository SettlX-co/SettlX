// Deterministic Ed25519 keypair derived from a passphrase.
// Private key never leaves the browser; only the public JWK is registered.

const PBKDF2_ITERS = 210_000;

function b64(buf: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(buf)));
}
function b64ToBytes(s: string): Uint8Array {
  return Uint8Array.from(atob(s), c => c.charCodeAt(0));
}

// PKCS#8 prefix for an Ed25519 private key (RFC 8410).
// SEQUENCE { version=0, AlgId { 1.3.101.112 }, OCTET STRING { OCTET STRING seed(32) } }
const PKCS8_ED25519_PREFIX = new Uint8Array([
  0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06,
  0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20,
]);

function seedToPkcs8(seed: Uint8Array): Uint8Array<ArrayBuffer> {
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  const out = new Uint8Array(PKCS8_ED25519_PREFIX.length + 32);
  out.set(PKCS8_ED25519_PREFIX, 0);
  out.set(seed, PKCS8_ED25519_PREFIX.length);
  return out;
}

/**
 * Derive a deterministic Ed25519 keypair from a passphrase + salt.
 * salt should be deal-scoped, e.g. `settlx:deal:${dealId}` or `settlx:account:${userId}`.
 */
export async function deriveKeyPair(passphrase: string, salt: string) {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    'raw', enc.encode(passphrase), 'PBKDF2', false, ['deriveBits'],
  );
  const seedBits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode(salt), iterations: PBKDF2_ITERS, hash: 'SHA-256' },
    baseKey, 256,
  );
  const seed = new Uint8Array(seedBits);

  const privateKey = await crypto.subtle.importKey(
    'pkcs8', seedToPkcs8(seed), { name: 'Ed25519' }, false, ['sign'],
  );

  // Derive the public key by signing a probe is unreliable; instead re-derive
  // the public JWK by importing the same seed and exporting. WebCrypto gives us
  // the public key only via the keypair, so we extract it from the private import:
  // simplest path is to keep both via generateKey-style export of the public part.
  // We export the public JWK by importing the seed as a CryptoKeyPair is not
  // possible, so we compute it from the private key's matching public key:
  const publicJwk = await derivePublicJwk(seed);

  return { privateKey, publicJwk, salt };
}

// Compute the public JWK from the seed. WebCrypto can't expose the public key
// from a pkcs8-imported private key, so we use a one-shot generateKey trick:
// import seed, sign a known message, but that doesn't yield the pubkey either.
// The reliable route is to derive the Ed25519 public point. Since WebCrypto
// lacks scalar mult, we import the pkcs8 key as extractable and read 'd'+'x'.
async function derivePublicJwk(seed: Uint8Array) {
  const priv = await crypto.subtle.importKey(
    'pkcs8', seedToPkcs8(seed), { name: 'Ed25519' }, true, ['sign'],
  );
  const jwk = await crypto.subtle.exportKey('jwk', priv);
  // Strip private scalar 'd', keep only the public material.
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x };
}

export function canonical(payload: unknown): string {
  return JSON.stringify(sortKeys(payload));
}
function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.keys(v).sort().reduce((acc: any, k) => {
      acc[k] = sortKeys(v[k]); return acc;
    }, {});
  }
  return v;
}

export async function signPayload(privateKey: CryptoKey, payload: unknown): Promise<string> {
  const data = new TextEncoder().encode(canonical(payload));
  const sig = await crypto.subtle.sign({ name: 'Ed25519' }, privateKey, data);
  return b64(sig);
}

export { b64, b64ToBytes };
