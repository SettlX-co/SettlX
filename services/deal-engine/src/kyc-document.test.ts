import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalKeyService } from './crypto/key-service';
import { decryptDocument } from './doc-crypto';
import { sealedUnderPlatformKey } from './doc-crypto.fixture';
import { putBlob, getBlob, deleteBlob } from './blob-store';
import {
  sniffIdDocument, sealIdDocument, openIdDocument, storageRefOf, IdDocumentIntegrityError,
} from './kyc-document';

const PDF = Buffer.concat([Buffer.from('%PDF-1.7\n'), randomBytes(64)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(64)]);
const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBPVP8 '), randomBytes(64)]);

const keys = new LocalKeyService(randomBytes(32));
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

let root: string;
const saved = { ...process.env };
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'settlx-kyc-'));
  process.env.DOC_STORAGE = 'local';
  process.env.DOC_STORAGE_PATH = root;
  process.env.DOC_ENCRYPTION_KEY = randomBytes(32).toString('base64');
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  for (const k of ['DOC_STORAGE', 'DOC_STORAGE_PATH', 'DOC_ENCRYPTION_KEY'] as const) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

async function store(userId: string, plaintext: Buffer) {
  const sealed = await sealIdDocument(keys, userId, plaintext);
  const storageRef = await putBlob(sealed.ciphertext);
  return { reference: sealed.reference(storageRef), sha256: sealed.sha256, storageRef };
}

describe('what may be uploaded', () => {
  it('names the four formats a browser shows inline, by their first bytes', () => {
    expect(sniffIdDocument(PDF)?.contentType).toBe('application/pdf');
    expect(sniffIdDocument(JPEG)?.contentType).toBe('image/jpeg');
    expect(sniffIdDocument(PNG)?.contentType).toBe('image/png');
    expect(sniffIdDocument(WEBP)?.contentType).toBe('image/webp');
  });

  // A reviewer's browser would run these. Whatever the client calls the file,
  // the bytes decide.
  it('refuses HTML, SVG and anything else', () => {
    expect(sniffIdDocument(Buffer.from('<!doctype html><script>alert(1)</script>'))).toBeNull();
    expect(sniffIdDocument(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="x()"/>'))).toBeNull();
    expect(sniffIdDocument(Buffer.from('PK\x03\x04 a zip'))).toBeNull();
    expect(sniffIdDocument(Buffer.alloc(0))).toBeNull();
  });
});

describe('a scan sealed under its customer key', () => {
  it('opens for the reviewer, byte for byte', async () => {
    const { reference, sha256 } = await store(ALICE, PDF);
    expect(reference.startsWith('k1|file:')).toBe(true);
    expect(await openIdDocument(keys, ALICE, reference, sha256, getBlob)).toEqual(PDF);
  });

  // The point of the change: the shared key that opens every deal document
  // does not open an identity scan.
  it('is not readable with the platform document key', async () => {
    const { reference } = await store(ALICE, PDF);
    const [, storageRef, iv, tag] = reference.split('|');
    expect(() => decryptDocument(require('node:fs').readFileSync(join(root, storageRef.slice(5))), iv, tag))
      .toThrow();
  });

  // The AAD binds the scan to its owner, so attaching Alice's passport to
  // Bob's submission cannot make it display as Bob's.
  it('will not open as somebody else\'s document', async () => {
    const { reference, sha256 } = await store(ALICE, PDF);
    await expect(openIdDocument(keys, BOB, reference, sha256, getBlob))
      .rejects.toBeInstanceOf(IdDocumentIntegrityError);
  });

  it('refuses to show a file that does not match the fingerprint taken at upload', async () => {
    const { reference } = await store(ALICE, PDF);
    const otherFingerprint = (await sealIdDocument(keys, ALICE, JPEG)).sha256;
    await expect(openIdDocument(keys, ALICE, reference, otherFingerprint, getBlob))
      .rejects.toThrow('fingerprint');
  });

  it('refuses a malformed reference rather than guessing', async () => {
    await expect(openIdDocument(keys, ALICE, 'k1|file:aa/bb/cc', null, getBlob))
      .rejects.toBeInstanceOf(IdDocumentIntegrityError);
  });
});

describe('scans uploaded before the per-customer key', () => {
  it('still open under the platform document key', async () => {
    const blob = sealedUnderPlatformKey(JPEG);
    const storageRef = await putBlob(blob.ciphertext);
    const legacy = `${storageRef}|${blob.iv}|${blob.authTag}`;
    expect(storageRefOf(legacy)).toBe(storageRef);
    expect(await openIdDocument(keys, ALICE, legacy, blob.sha256, getBlob)).toEqual(JPEG);
  });
});

describe('erasing a scan', () => {
  it('removes the stored file, and a second delete is not an error', async () => {
    const { reference, storageRef } = await store(ALICE, PNG);
    expect(storageRefOf(reference)).toBe(storageRef);
    const path = join(root, storageRef.slice('file:'.length));
    expect(existsSync(path)).toBe(true);

    expect(await deleteBlob(storageRef)).toBe(true);
    expect(existsSync(path)).toBe(false);
    expect(await deleteBlob(storageRef)).toBe(true);
    await expect(openIdDocument(keys, ALICE, reference, null, getBlob))
      .rejects.toBeInstanceOf(IdDocumentIntegrityError);
  });

  // A CID on a public network cannot be withdrawn. Reporting it deleted would
  // be the one false statement an erasure must never make.
  it('says so when the file is on IPFS and cannot be deleted', async () => {
    expect(await deleteBlob('bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi')).toBe(false);
  });
});
