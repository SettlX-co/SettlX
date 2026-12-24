import { createCipheriv, createHash, randomBytes } from 'node:crypto';

/** A file as it was stored before documents had keys of their own: under DOC_ENCRYPTION_KEY, nothing bound to it. */
export function sealedUnderPlatformKey(plaintext: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(process.env.DOC_ENCRYPTION_KEY!, 'base64'), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    ciphertext, iv: iv.toString('base64'), authTag: cipher.getAuthTag().toString('base64'),
    sha256: createHash('sha256').update(plaintext).digest('hex'),
  };
}
