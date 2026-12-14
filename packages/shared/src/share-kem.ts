import { ml_kem768 } from '@noble/post-quantum/ml-kem.js';
import { SHARE_KEM_PREFIX, VAULT_HOLDERS, type VaultHolder } from './vault-recovery';

/**
 * The post-quantum layer on a vault's recovery shares: ML-KEM-768 (FIPS 203) around the ECIES wrapping.
 *
 * ## Why
 *
 * Each share is ECIES-wrapped to a holder's secp256k1 key, and all three sit in one database row. A quantum computer
 * recovers a secp256k1 private key from its public key, and the platform's holder public key is published to every
 * client. So a dump of `user_vaults` taken today opens the platform share later; any second holder key whose public
 * half ever leaks opens a second, and two shares are the vault: every deal key that user will ever have.
 *
 * ## The shape: nested, so either layer alone keeps the share
 *
 * The ECIES-wrapped share from `@securex/core` is unchanged. It is then sealed again: ML-KEM-768 encapsulates to the
 * holder's ML-KEM public key, HKDF-SHA256 turns the shared secret into an AES-256-GCM key, and the ECIES ciphertext
 * is encrypted under it. Opening needs the holder's ML-KEM secret key AND its secp256k1 private key. A quantum
 * adversary breaks the ECIES layer and is left with ML-KEM; a flaw in ML-KEM leaves ECIES standing.
 *
 * The holder's ML-KEM key must NOT derive from its secp256k1 private key: a quantum computer gets that private key
 * from the public one, and would then derive the ML-KEM key too. Each holder's ML-KEM seed is independent:
 *  - user: derived from the user's recovery code (`userHolderKeysFromCode`, its own HKDF label apart from the ECIES
 *    key's), which the user keeps and SettlX never stores;
 *  - device: 32 random bytes kept in this browser beside the device's ECIES key (`deviceHolderKemSeed`);
 *  - platform: `VAULT_HOLDER_PLATFORM_KEM_SEED` in the key manager, its public key served by `/v1/vault/holders`.
 *
 * ## Encoding
 *
 * `mlkem768.v1.` + base64( ML-KEM ciphertext (1088) || AES-GCM IV (12) || AES-GCM( ECIES share ) incl. tag (16) ).
 * The holder's name is bound twice: in the HKDF info and as AES-GCM associated data, so a sealed share moved into
 * another holder's slot fails to open rather than opening as the wrong holder's.
 */


export const ML_KEM_768_PUBLIC_KEY_BYTES = 1184;
export const ML_KEM_768_CIPHERTEXT_BYTES = 1088;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SEED_BYTES = 32;

export interface KemKeyPair { publicKey: Uint8Array; secretKey: Uint8Array }

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('crypto.subtle is unavailable: serve this page over HTTPS');
  return s;
}

function b64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function unb64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: string, bits: number): Promise<Uint8Array> {
  const base = await subtle().importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: salt as BufferSource, info: new TextEncoder().encode(info) as BufferSource },
    base, bits,
  ));
}

function holderOf(holder: VaultHolder): VaultHolder {
  if (!VAULT_HOLDERS.includes(holder)) throw new Error(`unknown vault holder ${holder}`);
  return holder;
}

/** A fresh 32-byte ML-KEM holder seed. */
export function newKemSeed(): Uint8Array {
  const out = new Uint8Array(SEED_BYTES);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * A holder's ML-KEM-768 key pair from its 32-byte seed. ML-KEM key generation takes 64 bytes (d || z); HKDF-SHA256
 * expands the seed into them, so every holder keeps one 32-byte secret, as for its other keys.
 */
export async function mlKem768FromSeed(seed: Uint8Array): Promise<KemKeyPair> {
  if (seed.length !== SEED_BYTES) throw new Error(`an ML-KEM holder seed is ${SEED_BYTES} bytes, got ${seed.length}`);
  const dz = await hkdf(seed, new Uint8Array(0), 'settlx:vault-holder:ml-kem-768', 512);
  try {
    return ml_kem768.keygen(dz);
  } finally {
    dz.fill(0);
  }
}

/** The base64 form a holder's ML-KEM public key travels in (`/v1/vault/holders`, `VAULT_HOLDER_PLATFORM_KEM_PUBKEY`). */
export function encodeKemPublicKey(publicKey: Uint8Array): string {
  if (publicKey.length !== ML_KEM_768_PUBLIC_KEY_BYTES) {
    throw new Error(`an ML-KEM-768 public key is ${ML_KEM_768_PUBLIC_KEY_BYTES} bytes, got ${publicKey.length}`);
  }
  return b64(publicKey);
}

/** Decodes and checks a base64 ML-KEM-768 public key, including FIPS 203's modulus check on its coefficients. */
export function decodeKemPublicKey(s: string): Uint8Array {
  let key: Uint8Array;
  try {
    key = unb64(String(s ?? '').trim());
  } catch {
    throw new Error('the ML-KEM public key is not base64');
  }
  if (key.length !== ML_KEM_768_PUBLIC_KEY_BYTES) {
    throw new Error(`an ML-KEM-768 public key is ${ML_KEM_768_PUBLIC_KEY_BYTES} bytes, got ${key.length}`);
  }
  // encapsulate runs the encapsulation key check (FIPS 203 7.2) and throws on a key that fails it.
  try {
    ml_kem768.encapsulate(key);
  } catch {
    throw new Error('the ML-KEM-768 public key fails the encapsulation key check');
  }
  return key;
}

const info = (holder: VaultHolder) => `settlx:vault-share:${holder}:ml-kem-768:v1`;
const aad = (holder: VaultHolder) => new TextEncoder().encode(`settlx vault share ${holder}`);

/** Whether a stored share carries the ML-KEM layer. A share without it predates this layer. */
export function isKemSealed(stored: string): boolean {
  return typeof stored === 'string' && stored.startsWith(SHARE_KEM_PREFIX);
}

/** Seals one ECIES-wrapped share (base64, as `splitVault` returns it) to the holder's ML-KEM public key. */
export async function sealShare(holder: VaultHolder, eciesShare: string, kemPublicKey: Uint8Array): Promise<string> {
  holderOf(holder);
  if (isKemSealed(eciesShare)) throw new Error(`${holder}'s share is already sealed`);
  if (kemPublicKey.length !== ML_KEM_768_PUBLIC_KEY_BYTES) {
    throw new Error(`${holder}'s ML-KEM public key is ${kemPublicKey.length} bytes, not ${ML_KEM_768_PUBLIC_KEY_BYTES}`);
  }
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(kemPublicKey);
  let keyBytes: Uint8Array | undefined;
  try {
    keyBytes = await hkdf(sharedSecret, cipherText, info(holder), 256);
    const key = await subtle().importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['encrypt']);
    const iv = new Uint8Array(IV_BYTES);
    globalThis.crypto.getRandomValues(iv);
    const sealed = new Uint8Array(await subtle().encrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(holder) as BufferSource },
      key, unb64(eciesShare) as BufferSource,
    ));
    const out = new Uint8Array(cipherText.length + IV_BYTES + sealed.length);
    out.set(cipherText, 0);
    out.set(iv, cipherText.length);
    out.set(sealed, cipherText.length + IV_BYTES);
    return SHARE_KEM_PREFIX + b64(out);
  } finally {
    sharedSecret.fill(0);
    keyBytes?.fill(0);
  }
}

/**
 * Removes the ML-KEM layer from a sealed share, returning the ECIES-wrapped share (base64) that `recoverVault` takes.
 * Throws when the key is not the holder's or the share was sealed for another holder: AES-GCM's tag is the check.
 */
export async function openShare(holder: VaultHolder, stored: string, kemSecretKey: Uint8Array): Promise<string> {
  holderOf(holder);
  if (!isKemSealed(stored)) throw new Error(`${holder}'s share has no ML-KEM layer to open`);
  let raw: Uint8Array;
  try {
    raw = unb64(stored.slice(SHARE_KEM_PREFIX.length));
  } catch {
    throw new Error(`${holder}'s sealed share is not base64`);
  }
  if (raw.length < ML_KEM_768_CIPHERTEXT_BYTES + IV_BYTES + TAG_BYTES + 1) {
    throw new Error(`${holder}'s sealed share is too short (${raw.length} bytes)`);
  }
  const cipherText = raw.subarray(0, ML_KEM_768_CIPHERTEXT_BYTES);
  const iv = raw.subarray(ML_KEM_768_CIPHERTEXT_BYTES, ML_KEM_768_CIPHERTEXT_BYTES + IV_BYTES);
  const sealed = raw.subarray(ML_KEM_768_CIPHERTEXT_BYTES + IV_BYTES);
  // ML-KEM decapsulation never fails: a wrong key yields a pseudorandom secret (implicit rejection), caught by GCM.
  const sharedSecret = ml_kem768.decapsulate(cipherText, kemSecretKey);
  let keyBytes: Uint8Array | undefined;
  try {
    keyBytes = await hkdf(sharedSecret, cipherText, info(holder), 256);
    const key = await subtle().importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['decrypt']);
    const inner = await subtle().decrypt(
      { name: 'AES-GCM', iv: iv as BufferSource, additionalData: aad(holder) as BufferSource },
      key, sealed as BufferSource,
    ).catch(() => {
      throw new Error(
        `could not open ${holder}'s ML-KEM layer with the key supplied: it is not ${holder}'s key, ` +
          `or the share was sealed for another holder`,
      );
    });
    return b64(new Uint8Array(inner));
  } finally {
    sharedSecret.fill(0);
    keyBytes?.fill(0);
  }
}

/** Seals all three of a vault's ECIES-wrapped shares, each to its own holder's ML-KEM public key. */
export async function sealVaultShares(
  shares: Readonly<Record<VaultHolder, string>>,
  kemPublicKeys: Readonly<Record<VaultHolder, Uint8Array>>,
): Promise<Record<VaultHolder, string>> {
  const out = {} as Record<VaultHolder, string>;
  for (const h of VAULT_HOLDERS) {
    if (!shares[h]) throw new Error(`no share for vault holder ${h}`);
    if (!kemPublicKeys[h]) throw new Error(`no ML-KEM public key for vault holder ${h}`);
    out[h] = await sealShare(h, shares[h], kemPublicKeys[h]);
  }
  return out;
}
