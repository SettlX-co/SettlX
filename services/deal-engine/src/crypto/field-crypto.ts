import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { DealErasedError, type KeyService, type KeyScope } from './key-service';

/**
 * Field-level encryption for database columns.
 * See docs/Confidentiality-Spec.md §3b, §3c.
 *
 * Stored form is a single self-describing string, so an encrypted column stays
 * a plain `text` column and no schema surgery is needed per field:
 *
 *     v1.<base64url iv>.<base64url ciphertext||authTag>
 *
 * The `v1` prefix exists so the wire format and the key derivation can be
 * rotated later without guessing at what a given row was written with:
 * re-encryption can proceed row by row while both versions remain readable.
 */

const VERSION = 'v1';
const ALGO = 'aes-256-gcm';
const IV_BYTES = 12;

/**
 * Context bound into the AEAD as additional authenticated data.
 *
 * Binding is not optional decoration. Without it, a ciphertext lifted from one
 * row decrypts perfectly in another — so an attacker with write access could
 * swap one deal's `dispute_reason` into another's, or move an inspector's notes
 * between milestones, and every signature and hash would still verify. With the
 * row's identity in the AAD, any such move fails the auth tag.
 */
export interface FieldContext {
  /** Logical scope whose key protects this value. */
  scope: KeyScope;
  table: string;
  column: string;
  /** Primary key of the row the value belongs to. */
  rowId: string;
}

function aad(ctx: FieldContext): Buffer {
  const scopeLabel = ctx.scope.kind === 'global' ? 'global' : `${ctx.scope.kind}:${ctx.scope.id}`;
  return Buffer.from(`${scopeLabel}|${ctx.table}|${ctx.column}|${ctx.rowId}`, 'utf8');
}

export function isEncrypted(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(`${VERSION}.`);
}

export async function encryptField(
  keys: KeyService,
  ctx: FieldContext,
  plaintext: string | null | undefined,
): Promise<string | null> {
  if (plaintext === null || plaintext === undefined) return null;

  let key: Buffer;
  try {
    key = await keys.dataKey(ctx.scope);
  } catch (e) {
    // Nothing is written about an erased deal: there is no key to write it under.
    if (e instanceof DealErasedError) return null;
    throw e;
  }
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(aad(ctx));
  const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const payload = Buffer.concat([body, cipher.getAuthTag()]);
  return `${VERSION}.${iv.toString('base64url')}.${payload.toString('base64url')}`;
}

export async function decryptField(
  keys: KeyService,
  ctx: FieldContext,
  stored: string | null | undefined,
): Promise<string | null> {
  if (stored === null || stored === undefined) return null;

  // Rows written before the migration are still plaintext. Returning them
  // as-is keeps the application readable during a progressive backfill; the
  // acceptance test for the rollout is that no such rows remain, which is
  // checked against the database rather than assumed here.
  if (!isEncrypted(stored)) return stored;

  const [, ivB64, payloadB64] = stored.split('.');
  if (!ivB64 || !payloadB64) throw new Error('malformed encrypted field');

  let key: Buffer;
  try {
    key = await keys.dataKey(ctx.scope);
  } catch (e) {
    // An erased deal's content is gone, not broken: it reads as nothing.
    if (e instanceof DealErasedError) return null;
    throw e;
  }
  const iv = Buffer.from(ivB64, 'base64url');
  const payload = Buffer.from(payloadB64, 'base64url');
  // Exactly 16 bytes is valid: an empty-string plaintext produces a 0-byte
  // ciphertext plus the 16-byte GCM tag, and `encryptField` writes that form
  // for '' (only null/undefined short-circuit to a NULL column). Rejecting it
  // here treated every legitimately-encrypted empty field as corrupt.
  if (payload.length < 16) throw new Error('malformed encrypted field: payload too short');

  const body = payload.subarray(0, payload.length - 16);
  const tag = payload.subarray(payload.length - 16);

  const decipher = createDecipheriv(ALGO, key, iv);
  decipher.setAAD(aad(ctx));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
}

/** JSON convenience for jsonb columns (`photos`, `audit_events.payload`, …). */
export async function encryptJson(
  keys: KeyService,
  ctx: FieldContext,
  value: unknown,
): Promise<string | null> {
  if (value === null || value === undefined) return null;
  return encryptField(keys, ctx, JSON.stringify(value));
}

export async function decryptJson<T = unknown>(
  keys: KeyService,
  ctx: FieldContext,
  stored: unknown,
): Promise<T | null> {
  if (stored === null || stored === undefined) return null;

  // A jsonb column written before the migration comes back from the driver as
  // an already-parsed object or array, not a string. Passing that to
  // JSON.parse would throw, so legacy rows are returned as-is — matching the
  // progressive-backfill behaviour of decryptField.
  if (typeof stored !== 'string') return stored as T;

  const raw = await decryptField(keys, ctx, stored);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new Error(`decrypted value for ${ctx.table}.${ctx.column} is not valid JSON`);
  }
}

/**
 * Encrypt several columns of one row under the same scope.
 * Convenience so repository methods do not repeat the context per field.
 */
export async function encryptRow<T extends Record<string, string | null | undefined>>(
  keys: KeyService,
  base: Omit<FieldContext, 'column'>,
  values: T,
): Promise<Record<keyof T, string | null>> {
  const out = {} as Record<keyof T, string | null>;
  for (const [column, value] of Object.entries(values)) {
    out[column as keyof T] = await encryptField(keys, { ...base, column }, value);
  }
  return out;
}

export async function decryptRow<T extends Record<string, string | null | undefined>>(
  keys: KeyService,
  base: Omit<FieldContext, 'column'>,
  values: T,
): Promise<Record<keyof T, string | null>> {
  const out = {} as Record<keyof T, string | null>;
  for (const [column, value] of Object.entries(values)) {
    out[column as keyof T] = await decryptField(keys, { ...base, column }, value);
  }
  return out;
}
