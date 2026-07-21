import { createCipheriv, createDecipheriv, randomBytes, createHash } from 'node:crypto';

const ALGO = 'aes-256-gcm';

function key(): Buffer {
  const b64 = process.env.DOC_ENCRYPTION_KEY;
  if (!b64) throw new Error('DOC_ENCRYPTION_KEY not set');
  const k = Buffer.from(b64, 'base64');
  if (k.length !== 32) throw new Error('DOC_ENCRYPTION_KEY must be 32 bytes (base64)');
  return k;
}

export interface EncryptedBlob {
  ciphertext: Buffer;   // what gets pinned to IPFS
  iv: string;           // base64, 12 bytes
  authTag: string;      // base64, 16 bytes
  sha256: string;       // hex, hash of PLAINTEXT (covered by signature)
}

export function encryptDocument(plaintext: Buffer): EncryptedBlob {
  const iv = randomBytes(12);
  const cipher = createCipheriv(ALGO, key(), iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const sha256 = createHash('sha256').update(plaintext).digest('hex');
  return {
    ciphertext,
    iv: iv.toString('base64'),
    authTag: authTag.toString('base64'),
    sha256,
  };
}

export function decryptDocument(
  ciphertext: Buffer,
  ivB64: string,
  authTagB64: string,
): Buffer {
  const decipher = createDecipheriv(ALGO, key(), Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(authTagB64, 'base64'));
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}
