import { mkdtempSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import {
  putBlob, getBlob, isLegacyPublicRef, configuredBackend, describeStorage, signedRequest,
  type S3Config,
} from './blob-store';

let root: string;
const saved = { ...process.env };

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'settlx-blobs-'));
  process.env.DOC_STORAGE = 'local';
  process.env.DOC_STORAGE_PATH = root;
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  process.env.DOC_STORAGE = saved.DOC_STORAGE;
  process.env.DOC_STORAGE_PATH = saved.DOC_STORAGE_PATH;
  if (saved.DOC_STORAGE === undefined) delete process.env.DOC_STORAGE;
  if (saved.DOC_STORAGE_PATH === undefined) delete process.env.DOC_STORAGE_PATH;
});

describe('the local store', () => {
  it('round-trips ciphertext through a scheme-tagged reference', async () => {
    const data = Buffer.from('encrypted bill of lading');
    const ref = await putBlob(data);

    expect(ref.startsWith('file:')).toBe(true);
    expect(await getBlob(ref)).toEqual(data);
  });

  // The plaintext hash is already on the row (the presenter's signature covers
  // it), so keying by it would cost nothing in the database — but anyone who
  // could merely LIST the store could then confirm a guessed document by
  // hashing a candidate. A ciphertext hash carries a random IV.
  it('keys objects by the ciphertext hash, not the plaintext hash', async () => {
    const plaintext = Buffer.from('commercial invoice');
    const ciphertext = Buffer.from('ciphertext-of-that-invoice');
    const ref = await putBlob(ciphertext);

    expect(ref).toContain(createHash('sha256').update(ciphertext).digest('hex'));
    expect(ref).not.toContain(createHash('sha256').update(plaintext).digest('hex'));
  });

  it('gives two encryptions of the same file different keys', async () => {
    // Random IVs mean the ciphertexts differ, so the store never reveals that
    // two deals presented the same document.
    const a = await putBlob(Buffer.from('iv1|same-document'));
    const b = await putBlob(Buffer.from('iv2|same-document'));
    expect(a).not.toBe(b);
  });

  it('rejects a substituted object before it reaches the cipher', async () => {
    const ref = await putBlob(Buffer.from('the real document'));
    const key = ref.slice('file:'.length);

    // Someone with write access to the store swaps the bytes. The AES-GCM tag
    // would also catch this, but only after applying the key to attacker-chosen
    // input — and the error would be indistinguishable from "encrypted under a
    // different key".
    await mkdir(join(root, key, '..'), { recursive: true });
    await writeFile(join(root, key), Buffer.from('a forged document'));

    await expect(getBlob(ref)).rejects.toThrow(/integrity check failed/i);
  });

  it('fans keys out so a directory listing stays usable', async () => {
    await putBlob(Buffer.from('one'));
    const top = readdirSync(root);
    expect(top).toHaveLength(1);
    expect(top[0]).toMatch(/^[0-9a-f]{2}$/);
  });

  // A fallback like ./data would put confidential ciphertext inside the
  // deployment directory, where a clean checkout wipes it and no database
  // backup includes it — with no error at any point.
  it('refuses to guess where documents go', async () => {
    delete process.env.DOC_STORAGE_PATH;
    await expect(putBlob(Buffer.from('x'))).rejects.toThrow(/DOC_STORAGE_PATH/);
    expect(describeStorage().ready).toBe(false);
  });

  it('rejects an unrecognised backend rather than silently picking one', () => {
    process.env.DOC_STORAGE = 'ipfs';
    expect(() => configuredBackend()).toThrow(/must be 'local' or 's3'/);
    expect(describeStorage().backend).toBe('INVALID');
  });
});

describe('legacy IPFS references', () => {
  // A CID cannot be unpublished, so rows written before the move must keep
  // resolving — but they are the ones still on a public network, and reporting
  // that is what lets an operator find them.
  it('recognises a bare CID as still public, and a scheme-tagged ref as not', () => {
    expect(isLegacyPublicRef('QmYwAPJzv5CZsnA625s3Xf2nemtYgPpHdWEz79ojWnPbdG')).toBe(true);
    expect(isLegacyPublicRef('bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi')).toBe(true);
    expect(isLegacyPublicRef('file:ab/cd/abcd')).toBe(false);
    expect(isLegacyPublicRef('s3:ab/cd/abcd')).toBe(false);
  });
});

describe('S3 request signing', () => {
  const cfg: S3Config = {
    endpoint: 'https://s3.example.com',
    region: 'eu-west-1',
    bucket: 'settlx-docs',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'secret',
    pathStyle: true,
  };
  const at = new Date('2026-08-10T12:00:00.000Z');

  it('signs with the credential scope, signed headers and payload hash', () => {
    const { headers } = signedRequest(cfg, 'PUT', 'ab/cd/abcd', Buffer.from('body'), at);

    expect(headers.Authorization).toContain('AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE/20260810/eu-west-1/s3/aws4_request');
    expect(headers.Authorization).toContain('SignedHeaders=content-length;host;x-amz-content-sha256;x-amz-date');
    expect(headers['x-amz-date']).toBe('20260810T120000Z');
    expect(headers['x-amz-content-sha256']).toBe(createHash('sha256').update('body').digest('hex'));
  });

  // The payload hash is part of the canonical request, so a body swapped in
  // transit invalidates the signature rather than being accepted.
  it('produces a different signature for a different body', () => {
    const a = signedRequest(cfg, 'PUT', 'ab/cd/abcd', Buffer.from('one'), at).headers.Authorization;
    const b = signedRequest(cfg, 'PUT', 'ab/cd/abcd', Buffer.from('two'), at).headers.Authorization;
    expect(a).not.toBe(b);
  });

  it('is deterministic for the same request and instant', () => {
    const a = signedRequest(cfg, 'GET', 'ab/cd/abcd', undefined, at);
    const b = signedRequest(cfg, 'GET', 'ab/cd/abcd', undefined, at);
    expect(a.headers.Authorization).toBe(b.headers.Authorization);
  });

  it('addresses the bucket by path or by virtual host as configured', () => {
    expect(signedRequest(cfg, 'GET', 'ab/cd/abcd', undefined, at).url)
      .toBe('https://s3.example.com/settlx-docs/docs/ab/cd/abcd');
    expect(signedRequest({ ...cfg, pathStyle: false }, 'GET', 'ab/cd/abcd', undefined, at).url)
      .toBe('https://settlx-docs.s3.example.com/docs/ab/cd/abcd');
  });

  it('signs the host it will actually send to', () => {
    // The host header is part of the canonical request, so a URL built for one
    // addressing style and signed for the other is rejected by the server with
    // a signature mismatch that reads like bad credentials.
    const virtual = signedRequest({ ...cfg, pathStyle: false }, 'GET', 'ab/cd/abcd', undefined, at);
    expect(virtual.headers.host).toBe('settlx-docs.s3.example.com');
  });
});
