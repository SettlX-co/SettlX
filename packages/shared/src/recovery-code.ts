import { SigningKey, sha256 } from 'ethers';
import { accountSalt, isValidScalar, toHex } from './deal-key';

/**
 * The user's recovery code: the secret behind the `user` holder of a vault's 2-of-3 recovery split.
 *
 * ## Why a code
 *
 * The `user` holder's keys used to derive from the vault secret itself (the ECIES key was the account-level deal key,
 * the ML-KEM seed `HKDF(vault, "ml-kem-768:…")`). That is circular: recovery is for when the vault cannot be opened,
 * and the only thing that opened the user share was the vault. A user who lost their passkey and their browser had
 * nothing, and in practice recovery was platform + device only.
 *
 * Now a random code is generated at vault creation, shown to the user once, and kept by them on paper or in a
 * password manager. Both user holder keys derive from it and from nothing else. SettlX never stores it.
 *
 * ## Two keys, two labels
 *
 * HKDF-SHA256 of the code, empty salt, with info strings that differ only in the key they name:
 *  - `settlx:recovery-code:secp256k1:<account salt>` (plus `:<counter>` in the vanishing case the output is not a
 *    valid scalar), the ECIES key the user share is wrapped to;
 *  - `settlx:recovery-code:ml-kem-768:<account salt>`, the ML-KEM-768 seed the wrapped share is sealed to.
 *
 * Neither key derives from the other. A quantum computer that gets the secp256k1 private key (from a public key it
 * should never see, as this one is not published) still has no way to the ML-KEM seed; that is the property
 * `share-kem.ts` needs. The account salt binds the code to one user, so one code never opens two users' shares.
 *
 * ## The form
 *
 * 20 random bytes (160 bits: no stretching needed, it cannot be guessed) as 32 Crockford base32 characters, then 4
 * check characters (the top 20 bits of SHA-256 of the bytes) so a mistyped code is named as mistyped rather than
 * reported as a share that will not open. Grouped by four with hyphens: nine groups to write down. Parsing ignores
 * case, spaces and hyphens, and reads O as 0 and I or L as 1.
 */

export const RECOVERY_CODE_BYTES = 20;
const CHECK_CHARS = 4;
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const BODY_CHARS = (RECOVERY_CODE_BYTES * 8) / 5; // 32

function subtle(): SubtleCrypto {
  const s = globalThis.crypto?.subtle;
  if (!s) throw new Error('crypto.subtle is unavailable: serve this page over HTTPS');
  return s;
}

function base32(bytes: Uint8Array): string {
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(acc << (5 - bits)) & 31];
  return out;
}

/** The 4 check characters: the top 20 bits of SHA-256 of the code bytes. */
function check(bytes: Uint8Array): string {
  const h = sha256(bytes); // 0x + hex
  const top20 = parseInt(h.slice(2, 7), 16); // 5 hex digits = 20 bits
  let out = '';
  for (let i = CHECK_CHARS - 1; i >= 0; i--) out += ALPHABET[(top20 >>> (i * 5)) & 31];
  return out;
}

/** A recovery code's bytes in the form a user writes down: nine groups of four, hyphenated. */
export function formatRecoveryCode(bytes: Uint8Array): string {
  if (bytes.length !== RECOVERY_CODE_BYTES) {
    throw new Error(`a recovery code is ${RECOVERY_CODE_BYTES} bytes, got ${bytes.length}`);
  }
  const all = base32(bytes) + check(bytes);
  return all.match(/.{4}/g)!.join('-');
}

/** A fresh recovery code, formatted. Shown to the user once and stored nowhere. */
export function newRecoveryCode(): string {
  const bytes = new Uint8Array(RECOVERY_CODE_BYTES);
  globalThis.crypto.getRandomValues(bytes);
  try {
    return formatRecoveryCode(bytes);
  } finally {
    bytes.fill(0);
  }
}

/**
 * A written-down recovery code back to its bytes. Forgiving about how it was copied (case, spaces, hyphens, O/0,
 * I/L/1); strict about what it says: a wrong length or a failed check is refused with a message saying so.
 */
export function parseRecoveryCode(text: string): Uint8Array {
  const clean = String(text ?? '')
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (clean.length !== BODY_CHARS + CHECK_CHARS) {
    throw new Error(
      `a recovery code has ${BODY_CHARS + CHECK_CHARS} characters (nine groups of four), got ${clean.length}`,
    );
  }
  const bad = [...clean].find((c) => !ALPHABET.includes(c));
  if (bad) throw new Error(`a recovery code has no letter ${JSON.stringify(bad)}: check how it was copied`);

  const out = new Uint8Array(RECOVERY_CODE_BYTES);
  let acc = 0;
  let bits = 0;
  let i = 0;
  for (const c of clean.slice(0, BODY_CHARS)) {
    acc = (acc << 5) | ALPHABET.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      out[i++] = (acc >>> (bits - 8)) & 0xff;
      bits -= 8;
    }
    acc &= (1 << bits) - 1;
  }
  if (check(out) !== clean.slice(BODY_CHARS)) {
    out.fill(0);
    throw new Error('this recovery code does not check out: a character was mistyped or two were swapped');
  }
  return out;
}

async function hkdf32(ikm: Uint8Array, info: string): Promise<Uint8Array> {
  const base = await subtle().importKey('raw', ikm as BufferSource, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await subtle().deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new Uint8Array(0) as BufferSource,
      info: new TextEncoder().encode(info) as BufferSource,
    },
    base,
    256,
  ));
}

export interface UserHolderKeys {
  /** The secp256k1 private key the user share is ECIES-wrapped to. Zero it when done. */
  readonly eciesPrivateKey: Uint8Array;
  /** Its compressed public key, 0x hex, as `splitVault` takes holder keys. */
  readonly eciesPublicKey: string;
  /** The 32-byte ML-KEM-768 seed the wrapped share is sealed to (`mlKem768FromSeed`). Zero it when done. */
  readonly kemSeed: Uint8Array;
}

/** Both `user` holder keys of one user's vault, from their recovery code (formatted text or its bytes). */
export async function userHolderKeysFromCode(code: string | Uint8Array, userId: string): Promise<UserHolderKeys> {
  if (!userId) throw new Error('the user id is needed: a recovery code opens one user\'s share');
  const bytes = typeof code === 'string' ? parseRecoveryCode(code) : Uint8Array.from(code);
  try {
    if (bytes.length !== RECOVERY_CODE_BYTES) {
      throw new Error(`a recovery code is ${RECOVERY_CODE_BYTES} bytes, got ${bytes.length}`);
    }
    const scope = accountSalt(userId);
    let eciesPrivateKey: Uint8Array | undefined;
    for (let counter = 0; counter < 256 && !eciesPrivateKey; counter++) {
      const info = `settlx:recovery-code:secp256k1:${scope}${counter === 0 ? '' : `:${counter}`}`;
      const candidate = await hkdf32(bytes, info);
      if (isValidScalar(candidate)) eciesPrivateKey = candidate;
      else candidate.fill(0);
    }
    if (!eciesPrivateKey) throw new Error('no valid secp256k1 scalar after 256 HKDF derivations');
    const kemSeed = await hkdf32(bytes, `settlx:recovery-code:ml-kem-768:${scope}`);
    const eciesPublicKey = new SigningKey(toHex(eciesPrivateKey)).compressedPublicKey;
    return { eciesPrivateKey, eciesPublicKey, kemSeed };
  } finally {
    bytes.fill(0);
  }
}
