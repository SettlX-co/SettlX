import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { KeyService } from './crypto/key-service';
import { decryptDocument } from './doc-crypto';

/**
 * The identity document behind a KYC submission: what may be uploaded, how it
 * is sealed, and how a reviewer gets it back.
 *
 * ## Each customer's scan is sealed under that customer's own key
 *
 * Deal documents share one platform key, `DOC_ENCRYPTION_KEY`. Identity scans
 * used it too, so one leaked key opened every passport on file. A scan is now
 * sealed under the customer's `user:<userId>` key -- the same scope that
 * already protects their name and document number -- so the blast radius of a
 * key is one customer, and the scan sits in the unit an erasure request is
 * about.
 *
 * The AAD names the purpose and the customer. A scan moved onto someone
 * else's submission fails its tag instead of being shown as theirs.
 *
 * ## The stored reference says which scheme sealed it
 *
 *   k1|<storageRef>|<iv>|<tag>    per-customer key (everything written now)
 *   <storageRef>|<iv>|<tag>       platform document key (scans uploaded before)
 *
 * Old scans keep opening; nothing has to be re-encrypted for this to ship.
 *
 * ## Only formats a browser shows inline, checked by content
 *
 * The upload carries no trustworthy type: the filename and the declared MIME
 * type are whatever the client says. The first bytes are not. Anything that is
 * not a PDF, JPEG, PNG or WebP is refused at upload, so the viewer never has
 * to serve a file it cannot name -- and never serves HTML or SVG, which a
 * browser would run.
 */

export type IdDocumentType = { contentType: string; ext: string };

export function sniffIdDocument(buf: Buffer): IdDocumentType | null {
  if (buf.length >= 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-') {
    return { contentType: 'application/pdf', ext: 'pdf' };
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { contentType: 'image/jpeg', ext: 'jpg' };
  }
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return { contentType: 'image/png', ext: 'png' };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('latin1') === 'RIFF'
      && buf.subarray(8, 12).toString('latin1') === 'WEBP') {
    return { contentType: 'image/webp', ext: 'webp' };
  }
  return null;
}

const ALGO = 'aes-256-gcm';
const SCHEME = 'k1';

function aad(userId: string): Buffer {
  return Buffer.from(`kyc-document|user:${userId}`, 'utf8');
}

export interface SealedIdDocument {
  ciphertext: Buffer;
  /** Hex SHA-256 of the plaintext, checked again on every read. */
  sha256: string;
  /** Completes the stored reference once the ciphertext has a storage ref. */
  reference: (storageRef: string) => string;
}

export async function sealIdDocument(keys: KeyService, userId: string, plaintext: Buffer): Promise<SealedIdDocument> {
  const key = await keys.dataKey({ kind: 'user', id: userId });
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key, iv);
  cipher.setAAD(aad(userId));
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    ciphertext,
    sha256: createHash('sha256').update(plaintext).digest('hex'),
    reference: (storageRef) => [SCHEME, storageRef, iv.toString('base64'), tag.toString('base64')].join('|'),
  };
}

/** The storage reference inside a stored document reference, whichever scheme wrote it. */
export function storageRefOf(reference: string): string {
  const parts = reference.split('|');
  return parts[0] === SCHEME ? parts[1] : parts[0];
}

export class IdDocumentIntegrityError extends Error {}

/**
 * Fetches, decrypts and checks a scan. Throws `IdDocumentIntegrityError` when
 * the bytes do not decrypt or do not match the fingerprint recorded at upload
 * -- a reviewer must never be shown a document other than the one submitted.
 */
export async function openIdDocument(
  keys: KeyService,
  userId: string,
  reference: string,
  expectedSha256: string | null,
  fetchBlob: (ref: string) => Promise<Buffer>,
): Promise<Buffer> {
  const parts = reference.split('|');
  let plaintext: Buffer;
  try {
    if (parts[0] === SCHEME) {
      if (parts.length !== 4) throw new Error('malformed reference');
      const [, storageRef, iv, tag] = parts;
      const key = await keys.dataKey({ kind: 'user', id: userId });
      const decipher = createDecipheriv(ALGO, key, Buffer.from(iv, 'base64'));
      decipher.setAAD(aad(userId));
      decipher.setAuthTag(Buffer.from(tag, 'base64'));
      const ciphertext = await fetchBlob(storageRef);
      plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } else {
      if (parts.length !== 3) throw new Error('malformed reference');
      const [storageRef, iv, tag] = parts;
      plaintext = decryptDocument(await fetchBlob(storageRef), iv, tag);
    }
  } catch (e: any) {
    throw new IdDocumentIntegrityError(`could not open the document: ${e?.message ?? e}`);
  }
  const actual = createHash('sha256').update(plaintext).digest('hex');
  if (expectedSha256 && actual !== expectedSha256) {
    throw new IdDocumentIntegrityError('the stored document does not match the fingerprint recorded at upload');
  }
  return plaintext;
}
