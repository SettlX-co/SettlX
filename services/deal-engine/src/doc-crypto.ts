import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { KeyService } from './crypto/key-service';
import { secretOrUndefined } from './secrets';

/**
 * A deal's stored files: LC presentations and inspection files
 * (docs/Confidentiality-Spec.md R1, R5).
 *
 * ## Each file has a random key of its own, wrapped under its deal's key
 *
 * The file is sealed under a fresh key. That key is stored on the file's row,
 * itself sealed under the `deal:<dealId>` key (crypto/key-service.ts). So a
 * deal's key opens that deal's files and no other's, and erasing the deal's
 * secret leaves them unreadable wherever a copy of the file or its row survives.
 *
 * Both seals carry the deal's id and the document's as associated data: a file
 * or a wrapped key moved to another row fails its tag. The document's id is
 * therefore chosen before it is sealed, and the row takes it.
 *
 * ## The row says which scheme sealed it
 *
 *   wrapped_key = d1.<iv>.<wrapped key and tag>   a key of its own (everything written now)
 *   wrapped_key IS NULL                           the platform key, DOC_ENCRYPTION_KEY (files stored before)
 */

const ALGO = 'aes-256-gcm';
const SCHEME = 'd1';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

export interface DocumentIdentity {
  /** The row's id, chosen before the file is sealed. */
  id: string;
  dealId: string;
}

export interface SealedDealDocument {
  ciphertext: Buffer;   // what goes to the blob store
  iv: string;           // base64, 12 bytes
  authTag: string;      // base64, 16 bytes
  wrappedKey: string;
  sha256: string;       // hex, hash of PLAINTEXT (covered by signature)
}

function aad(what: 'file' | 'key', doc: DocumentIdentity): Buffer {
  return Buffer.from(`deal-document|${SCHEME}|${what}|deal:${doc.dealId}|document:${doc.id}`, 'utf8');
}

function seal(key: Buffer, data: Buffer, context: Buffer) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(context);
  const body = Buffer.concat([cipher.update(data), cipher.final()]);
  return { body, iv, tag: cipher.getAuthTag() };
}

function open(key: Buffer, body: Buffer, iv: Buffer, tag: Buffer, context?: Buffer): Buffer {
  const decipher = createDecipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
  if (context) decipher.setAAD(context);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

/** Throws `DealErasedError` for an erased deal: there is no key left to seal under. */
export async function sealDealDocument(keys: KeyService, doc: DocumentIdentity, plaintext: Buffer): Promise<SealedDealDocument> {
  const dealKey = await keys.dataKey({ kind: 'deal', id: doc.dealId });
  const fileKey = randomBytes(KEY_BYTES);
  const file = seal(fileKey, plaintext, aad('file', doc));
  const wrapped = seal(dealKey, fileKey, aad('key', doc));
  return {
    ciphertext: file.body,
    iv: file.iv.toString('base64'),
    authTag: file.tag.toString('base64'),
    wrappedKey: [SCHEME, wrapped.iv.toString('base64url'), Buffer.concat([wrapped.body, wrapped.tag]).toString('base64url')].join('.'),
    sha256: createHash('sha256').update(plaintext).digest('hex'),
  };
}

/** Opens a stored file from its row. Throws when it is not that row's file, was altered, or its deal is erased. */
export async function openDealDocument(
  keys: KeyService,
  row: DocumentIdentity & { iv: string; authTag: string; wrappedKey: string | null },
  ciphertext: Buffer,
): Promise<Buffer> {
  if (row.wrappedKey === null) return decryptDocument(ciphertext, row.iv, row.authTag);
  const [scheme, iv, payload] = row.wrappedKey.split('.');
  if (scheme !== SCHEME) throw new Error('unknown document key scheme');
  const wrapped = Buffer.from(payload ?? '', 'base64url');
  if (wrapped.length !== KEY_BYTES + TAG_BYTES) throw new Error('malformed wrapped document key');
  const dealKey = await keys.dataKey({ kind: 'deal', id: row.dealId });
  const fileKey = open(dealKey, wrapped.subarray(0, KEY_BYTES), Buffer.from(iv, 'base64url'), wrapped.subarray(KEY_BYTES), aad('key', row));
  return open(fileKey, ciphertext, Buffer.from(row.iv, 'base64'), Buffer.from(row.authTag, 'base64'), aad('file', row));
}

/**
 * Reads what was stored under the one platform key: deal files from before they
 * had keys of their own, and ID scans from before the per-customer key
 * (kyc-document.ts). Nothing is written under it any more.
 */
export function decryptDocument(
  ciphertext: Buffer,
  ivB64: string,
  authTagB64: string,
): Buffer {
  return open(platformKey(), ciphertext, Buffer.from(ivB64, 'base64'), Buffer.from(authTagB64, 'base64'));
}

function platformKey(): Buffer {
  // Through the secret provider, not the environment directly — see
  // secrets.ts. This key opens every file stored under it, so it is worth
  // getting out of `/proc/<pid>/environ` and core dumps.
  const b64 = secretOrUndefined('DOC_ENCRYPTION_KEY');
  if (!b64) throw new Error('DOC_ENCRYPTION_KEY not set');
  const k = Buffer.from(b64, 'base64');
  if (k.length !== KEY_BYTES) throw new Error('DOC_ENCRYPTION_KEY must be 32 bytes (base64)');
  return k;
}
