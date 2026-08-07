import bcrypt from 'bcryptjs';
import { pepperPassword, type KeyService } from './key-service';

/**
 * Password hashing with an HSM-held pepper.
 * See docs/Confidentiality-Spec.md §3c.3 (D).
 *
 * Stored form is `bcrypt(HMAC(pepperKey, password))`, tagged so peppered and
 * legacy hashes are distinguishable:
 *
 *     p1$<bcrypt hash>
 *
 * A stolen `password_hash` column cannot be attacked offline at all without the
 * pepper key, which lives in the key service rather than the database. Bcrypt
 * alone leaves a leaked table to be ground down by GPU clusters; this makes the
 * dump useless on its own.
 */

const PEPPER_TAG = 'p1$';
const BCRYPT_ROUNDS = 10;

export async function hashPassword(keys: KeyService, password: string): Promise<string> {
  const peppered = await pepperPassword(keys, password);
  return PEPPER_TAG + (await bcrypt.hash(peppered, BCRYPT_ROUNDS));
}

export interface PasswordCheck {
  ok: boolean;
  /**
   * True when the password verified against a LEGACY un-peppered hash. The
   * caller should re-hash and persist so the account upgrades on next login.
   */
  needsRehash: boolean;
}

/**
 * Verify against either format.
 *
 * Existing rows were hashed before peppering existed, so rejecting them would
 * lock every current user out. Instead they verify on the legacy path and are
 * flagged for transparent upgrade — the account is peppered the first time its
 * owner logs in, with no password reset and no user-visible step.
 */
export async function verifyPassword(
  keys: KeyService,
  password: string,
  stored: string | null | undefined,
): Promise<PasswordCheck> {
  if (!stored) return { ok: false, needsRehash: false };

  if (stored.startsWith(PEPPER_TAG)) {
    const peppered = await pepperPassword(keys, password);
    return { ok: await bcrypt.compare(peppered, stored.slice(PEPPER_TAG.length)), needsRehash: false };
  }

  const ok = await bcrypt.compare(password, stored);
  return { ok, needsRehash: ok };
}

export function isPeppered(stored: string | null | undefined): boolean {
  return typeof stored === 'string' && stored.startsWith(PEPPER_TAG);
}
