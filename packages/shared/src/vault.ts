import { accountSalt, derivePrivateKey, isValidScalar, toHex, webcryptoPbkdf2, type Pbkdf2 } from './deal-key';

/**
 * The vault: one random secret per user, from which every deal key derives.
 *
 * ## Why this exists at all
 *
 * The first version derived each deal key straight from the passphrase:
 * `PBKDF2(passphrase, "settlx:deal:<id>")`. Simple, and it makes two things
 * impossible that the product needs.
 *
 * **Recovery.** Lose the passphrase and every deal key is gone with it. The
 * only way back would be to recover the passphrase itself — so a 2-of-3
 * recovery scheme would have to protect the passphrase, and whoever
 * reconstructed it would hold every key the user will ever derive, including
 * for deals that do not exist yet.
 *
 * **Rotation.** Changing the passphrase would change every deal key, orphaning
 * every deal already on chain. A user who suspects their passphrase is
 * compromised currently has no move that does not abandon their deals.
 *
 * One indirection fixes both. A random 32-byte **vault secret** is generated
 * once; deal keys derive from *it*. The passphrase only ever encrypts the
 * vault secret at rest. So the passphrase can change freely, and recovery
 * restores the vault secret rather than the passphrase.
 *
 * ## What recovery costs, stated plainly
 *
 * The vault secret is split 2-of-3 so two holders can restore it. **Whoever
 * holds two shares holds every deal key of that user, for every deal, past
 * and future, in perpetuity and silently.** If both platform admins hold a
 * share, then two colluding admins have exactly that.
 *
 * That is strictly worse than having no recovery at all, where the platform
 * holds nothing. It is the price of a user not losing their trade history to
 * a forgotten password, and it is a product decision rather than a technical
 * one. The mitigation, if it is wanted, is not cryptographic: give the third
 * share to someone who is not the platform — the counterparty, or an external
 * escrow agent — so no single organisation can assemble two. That is a change
 * to which public keys are passed to `splitAndWrap`, not to any of this.
 *
 * The wrapped vault blob is safe to store server-side. It is AES-GCM under a
 * key the server never sees, and the salt is per-user so two users with the
 * same passphrase produce different ciphertext.
 */

const PBKDF2_ITERS = 210_000;
const VAULT_BYTES = 32;
const SALT_BYTES = 16;
const IV_BYTES = 12;

export interface WrappedVault {
  /** Version tag, so the wrapping can change without guessing at old blobs. */
  readonly v: 1;
  /** base64, per-user, non-secret. */
  readonly salt: string;
  /** base64. */
  readonly iv: string;
  /** base64 of ciphertext || tag, as WebCrypto returns it. */
  readonly sealed: string;
}

/**
 * A vault wrapped under a key-encryption key from a passkey's PRF output.
 *
 * `salt` is the PRF *evaluation input*, not a KDF salt. The client must present
 * exactly these bytes to the authenticator to get the same output back, so it
 * is stored beside the ciphertext and is not secret. The PRF output itself
 * never leaves the browser: the server sends the salt out in the WebAuthn
 * options and never sees what comes back, which is what makes this vault one
 * the platform cannot open.
 *
 * No PBKDF2 here, and that is not an oversight. The iteration count on the v1
 * blob exists to make guessing a *passphrase* expensive. A PRF output is 32
 * bytes from a hardware key and cannot be guessed, so stretching it buys
 * nothing.
 */
export interface PrfWrappedVault {
  readonly v: 2;
  readonly salt: string;
  readonly iv: string;
  readonly sealed: string;
}

export type AnyWrappedVault = WrappedVault | PrfWrappedVault;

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

/** A fresh vault secret. Generated once per user and never regenerated. */
export function newVaultSecret(): Uint8Array {
  const out = new Uint8Array(VAULT_BYTES);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * Encrypt a vault secret under a passphrase.
 *
 * The salt is generated here and travels with the blob rather than being
 * derived from the user id: a per-user salt that is *predictable* lets an
 * attacker precompute against a known target, and there is nothing to gain by
 * making it derivable when it can simply be stored beside the ciphertext.
 */
export async function wrapVault(
  vault: Uint8Array,
  passphrase: string,
  pbkdf2: Pbkdf2 = webcryptoPbkdf2,
): Promise<WrappedVault> {
  if (vault.length !== VAULT_BYTES) {
    throw new Error(`vault secret must be ${VAULT_BYTES} bytes, got ${vault.length}`);
  }
  const salt = new Uint8Array(SALT_BYTES);
  globalThis.crypto.getRandomValues(salt);
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(iv);

  const keyBytes = await pbkdf2(passphrase, `settlx:vault:${b64(salt)}`, PBKDF2_ITERS, 256);
  const key = await subtle().importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['encrypt']);
  const sealed = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, vault as BufferSource),
  );
  return { v: 1, salt: b64(salt), iv: b64(iv), sealed: b64(sealed) };
}

/**
 * Decrypt a vault secret. Throws on a wrong passphrase — AES-GCM's tag is the
 * check, so there is no separate "is this the right password" question to get
 * wrong, and no oracle that answers it more cheaply than a decryption.
 */
export async function unwrapVault(
  blob: WrappedVault,
  passphrase: string,
  pbkdf2: Pbkdf2 = webcryptoPbkdf2,
): Promise<Uint8Array> {
  if (blob?.v !== 1) throw new Error(`unknown wrapped-vault version ${JSON.stringify(blob?.v)}`);
  const keyBytes = await pbkdf2(passphrase, `settlx:vault:${blob.salt}`, PBKDF2_ITERS, 256);
  const key = await subtle().importKey('raw', keyBytes as BufferSource, 'AES-GCM', false, ['decrypt']);
  const out = new Uint8Array(
    await subtle().decrypt(
      { name: 'AES-GCM', iv: unb64(blob.iv) as BufferSource },
      key,
      unb64(blob.sealed) as BufferSource,
    ),
  );
  if (out.length !== VAULT_BYTES) {
    throw new Error(`decrypted vault is ${out.length} bytes, not ${VAULT_BYTES}`);
  }
  return out;
}

/** A fresh PRF evaluation input. Stored with the blob; never secret. */
export function newPrfSalt(): Uint8Array {
  const out = new Uint8Array(SALT_BYTES * 2);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * HKDF the PRF output into an AES key rather than using it as one.
 *
 * The info string is domain separation. A passkey's PRF can be evaluated for
 * more than one purpose, and two purposes that happened to share an evaluation
 * salt would otherwise share a key — the failure would be invisible until one
 * of them was compromised and took the other with it.
 */
async function kekFromPrf(prfOutput: Uint8Array, usage: KeyUsage[]): Promise<CryptoKey> {
  if (prfOutput.length < 32) {
    throw new Error(`PRF output must be at least 32 bytes, got ${prfOutput.length}`);
  }
  const base = await subtle().importKey('raw', prfOutput as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0) as BufferSource,
      info: new TextEncoder().encode('settlx:vault:prf:v2') as BufferSource,
    },
    base,
    256,
  );
  return subtle().importKey('raw', bits, 'AES-GCM', false, usage);
}

/** Encrypt a vault secret under a passkey's PRF output. */
export async function wrapVaultWithPrf(
  vault: Uint8Array,
  prfOutput: Uint8Array,
  salt: Uint8Array,
): Promise<PrfWrappedVault> {
  if (vault.length !== VAULT_BYTES) {
    throw new Error(`vault secret must be ${VAULT_BYTES} bytes, got ${vault.length}`);
  }
  const iv = new Uint8Array(IV_BYTES);
  globalThis.crypto.getRandomValues(iv);
  const key = await kekFromPrf(prfOutput, ['encrypt']);
  const sealed = new Uint8Array(
    await subtle().encrypt({ name: 'AES-GCM', iv: iv as BufferSource }, key, vault as BufferSource),
  );
  return { v: 2, salt: b64(salt), iv: b64(iv), sealed: b64(sealed) };
}

/**
 * Decrypt a vault secret from a passkey's PRF output.
 *
 * Rejects a v1 blob rather than attempting a key for it. The two wrappings use
 * different key derivations, and silently deriving the wrong one would report
 * a corrupt vault to a user whose vault is fine.
 */
export async function unwrapVaultWithPrf(
  blob: PrfWrappedVault,
  prfOutput: Uint8Array,
): Promise<Uint8Array> {
  if (blob?.v !== 2) throw new Error(`unknown wrapped-vault version ${JSON.stringify(blob?.v)}`);
  const key = await kekFromPrf(prfOutput, ['decrypt']);
  const out = new Uint8Array(
    await subtle().decrypt(
      { name: 'AES-GCM', iv: unb64(blob.iv) as BufferSource },
      key,
      unb64(blob.sealed) as BufferSource,
    ),
  );
  if (out.length !== VAULT_BYTES) {
    throw new Error(`decrypted vault is ${out.length} bytes, not ${VAULT_BYTES}`);
  }
  return out;
}

/**
 * Change the passphrase without touching a single deal key.
 *
 * This is the whole point of the indirection: the vault secret is unchanged,
 * so every address the user has ever registered still derives, and every deal
 * already on chain is still theirs.
 */
export async function rewrapVault(
  blob: WrappedVault,
  oldPassphrase: string,
  newPassphrase: string,
  pbkdf2: Pbkdf2 = webcryptoPbkdf2,
): Promise<WrappedVault> {
  const vault = await unwrapVault(blob, oldPassphrase, pbkdf2);
  try {
    return await wrapVault(vault, newPassphrase, pbkdf2);
  } finally {
    vault.fill(0);
  }
}

/**
 * The one HKDF-SHA256 derivation every vault-derived key goes through: empty salt, 32 bytes out, `info` the only
 * thing that differs between a deal's ECDSA, Stellar and ML-DSA keys. One copy, so the three cannot drift apart.
 */
async function hkdf32(vault: Uint8Array, info: string): Promise<Uint8Array> {
  if (vault.length !== VAULT_BYTES) {
    throw new Error(`vault secret must be ${VAULT_BYTES} bytes, got ${vault.length}`);
  }
  const base = await subtle().importKey('raw', vault as BufferSource, 'HKDF', false, ['deriveBits']);
  const bits = await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0) as BufferSource,
      info: new TextEncoder().encode(info) as BufferSource,
    },
    base,
    256,
  );
  return new Uint8Array(bits);
}

/**
 * A deal's private key, from the vault secret.
 *
 * HKDF rather than PBKDF2 here, and that is not an oversight. PBKDF2's cost is
 * there to make *guessing a passphrase* expensive; the vault secret is 32
 * random bytes and cannot be guessed, so iterating over it buys nothing and
 * costs a few hundred milliseconds per deal. HKDF is the right primitive for
 * spreading one high-entropy secret into many.
 *
 * The scalar validity loop is the same one `derivePrivateKey` runs, and for
 * the same reason: a derivation that is a pure function almost always and
 * throws the rest of the time leaves one user permanently unable to open one
 * deal, with nothing to reproduce.
 */
export async function dealKeyFromVault(vault: Uint8Array, salt: string): Promise<Uint8Array> {
  for (let counter = 0; counter < 256; counter++) {
    const candidate = await hkdf32(vault, counter === 0 ? salt : `${salt}:${counter}`);
    if (isValidScalar(candidate)) return candidate;
  }
  throw new Error('no valid secp256k1 scalar after 256 HKDF derivations');
}

/**
 * A Stellar Ed25519 seed, from the vault secret.
 *
 * No scalar-validity loop, unlike `dealKeyFromVault`, and that is a property of
 * the curve rather than an omission: every 32-byte string is a valid Ed25519
 * seed, because the scalar is produced by hashing and clamping the seed inside
 * the signature scheme instead of being the seed itself. secp256k1 has no such
 * guarantee, which is why the other derivation has to retry.
 *
 * The `stellar:` info prefix is load-bearing. Deriving both curves from the
 * same HKDF output at the same salt would mean a key leaked on one chain is the
 * key on the other — the opposite of what per-deal derivation exists for.
 */
export async function stellarSeedFromVault(vault: Uint8Array, salt: string): Promise<Uint8Array> {
  return hkdf32(vault, `stellar:${salt}`);
}

/**
 * A deal's ML-DSA-65 seed, from the vault secret: HKDF-SHA256, empty salt, info `ml-dsa-65:<salt>`.
 *
 * Its own info prefix for the reason `stellar:` has one: the same HKDF output at the same salt would make the
 * post-quantum key and the ECDSA key one secret, and a leak of either the other. Every 32-byte string is a valid
 * ML-DSA seed (keygen expands it), so there is no validity loop.
 */
export async function pqSeedFromVault(vault: Uint8Array, salt: string): Promise<Uint8Array> {
  return hkdf32(vault, `ml-dsa-65:${salt}`);
}

/**
 * The seed of the user's ML-KEM-768 recovery holder key (`share-kem.ts`): HKDF-SHA256 of the vault secret, empty
 * salt, info `ml-kem-768:<account salt>`.
 *
 * The user's recovery share is sealed to the ML-KEM key from this seed as well as ECIES-wrapped to their account key.
 * It derives from the vault secret, never from the account private key: a quantum computer gets that private key from
 * its public key and would get this seed with it. Its own info prefix, for the reason `stellar:` and `ml-dsa-65:`
 * have one.
 */
export async function recoveryKemSeedFromVault(vault: Uint8Array, userId: string): Promise<Uint8Array> {
  return hkdf32(vault, `ml-kem-768:${accountSalt(userId)}`);
}

/**
 * The passphrase-only derivation, kept for one job: bootstrapping.
 *
 * A user with no vault yet — because they have never had one, or because
 * recovery is mid-flight — still needs a deterministic key to prove who they
 * are. Everything else should go through the vault.
 */
export { derivePrivateKey as derivePrivateKeyFromPassphrase, toHex };
