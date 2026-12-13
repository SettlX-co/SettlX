import { createHash, createHmac } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { secretOrUndefined } from './secrets';

/**
 * Where encrypted document ciphertext is held.
 *
 * Documents were pinned to IPFS. They were encrypted first, so the content was
 * not readable — but IPFS is a public, content-addressed network with no
 * revocation: once a CID is published, anyone who learns it can retrieve that
 * blob forever, from any gateway, and keep it. The confidentiality of every LC
 * presentation then rested entirely on AES-GCM and on `DOC_ENCRYPTION_KEY`
 * never leaking, with no second line of defence and no way to withdraw a
 * document after the fact. Requirement §R6 asks for the ciphertext to be held
 * somewhere access-controlled instead.
 *
 * Two backends, one interface:
 *
 *   local  filesystem on the host. Correct for a single-server deployment and
 *          for development: nobody outside the host holds the ciphertext at
 *          all. Does not survive loss of the host — back the directory up.
 *   s3     any S3-compatible object store (MinIO, R2, Wasabi, Scaleway).
 *          Durable, and still access-controlled: the bucket must be private.
 *
 * References are `<scheme>:<key>`. Anything WITHOUT a recognised scheme is
 * treated as a legacy IPFS CID and read through a gateway, so rows written
 * before this change keep resolving. New writes never go to IPFS.
 */

export type Backend = 'local' | 's3';

function req(k: string): string {
  const v = process.env[k];
  if (!v) throw new Error(`Missing env var ${k}`);
  return v;
}

/**
 * Objects are keyed by the SHA-256 of the CIPHERTEXT, not of the plaintext.
 *
 * The plaintext hash is already stored on the row (it is what the presenter's
 * signature covers), so using it here would cost nothing in the database — but
 * it would mean anyone who could merely LIST the store could confirm a guessed
 * document by hashing a candidate and looking for the key. A ciphertext hash
 * carries a random IV, so it reveals nothing about the content and no two
 * encryptions of the same file collide.
 *
 * Fanned out two levels so a directory listing stays usable at volume.
 */
function keyFor(ciphertext: Buffer): string {
  const digest = createHash('sha256').update(ciphertext).digest('hex');
  return `${digest.slice(0, 2)}/${digest.slice(2, 4)}/${digest}`;
}

function digestOf(key: string): string {
  return key.slice(key.lastIndexOf('/') + 1);
}

/**
 * Verified on every read. The AES-GCM tag would also catch corruption, but only
 * after the key has been applied to attacker-influenced bytes; checking the
 * digest first means a substituted object is rejected before it reaches the
 * cipher, and distinguishes "the store returned the wrong bytes" from "this
 * document was encrypted under a different key".
 */
function assertIntegrity(key: string, data: Buffer): Buffer {
  const expected = digestOf(key);
  const actual = createHash('sha256').update(data).digest('hex');
  if (actual !== expected) {
    throw new Error(`blob integrity check failed for ${key}: stored bytes hash to ${actual}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// local filesystem
// ---------------------------------------------------------------------------

/**
 * No default path. A fallback like `./data` would put confidential ciphertext
 * inside the deployment directory, where it is wiped by the next clean checkout
 * and quietly excluded from whatever backs up the database — with no error at
 * any point. The operator must say where it goes.
 */
function localRoot(): string {
  return resolve(req('DOC_STORAGE_PATH'));
}

async function localPut(ciphertext: Buffer): Promise<string> {
  const key = keyFor(ciphertext);
  const path = join(localRoot(), key);
  await mkdir(dirname(path), { recursive: true });
  // Content-addressed, so an existing file with this key holds exactly these
  // bytes; rewriting is harmless and keeps a retry after a partial write from
  // needing separate handling.
  await writeFile(path, ciphertext);
  return `file:${key}`;
}

async function localGet(key: string): Promise<Buffer> {
  return assertIntegrity(key, await readFile(join(localRoot(), key)));
}

/** Already gone counts as deleted: erasure is retried, and the goal is absence. */
async function localDelete(key: string): Promise<void> {
  await unlink(join(localRoot(), key)).catch((e: any) => {
    if (e?.code !== 'ENOENT') throw e;
  });
}

// ---------------------------------------------------------------------------
// S3-compatible object store
// ---------------------------------------------------------------------------

export interface S3Config {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  pathStyle: boolean;
}

function s3Config(): S3Config {
  return {
    endpoint: req('S3_ENDPOINT').replace(/\/$/, ''),
    region: process.env.S3_REGION ?? 'us-east-1',
    bucket: req('S3_BUCKET'),
    accessKeyId: req('S3_ACCESS_KEY_ID'),
    // A platform secret: through the secret provider, so it can live in the key manager rather than the environment.
    secretAccessKey: (() => {
      const v = secretOrUndefined('S3_SECRET_ACCESS_KEY');
      if (!v) throw new Error('Missing secret S3_SECRET_ACCESS_KEY');
      return v;
    })(),
    // Path style by default: MinIO and most self-hosted gateways do not serve
    // virtual-host style, and a wrong guess here fails as a confusing 404
    // rather than a configuration error.
    pathStyle: (process.env.S3_FORCE_PATH_STYLE ?? 'true') !== 'false',
  };
}

const hmac = (key: Buffer | string, data: string) => createHmac('sha256', key).update(data, 'utf8').digest();
const sha256hex = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');

/** Each path segment is encoded; the separators are not. */
function encodePath(path: string): string {
  return path.split('/').map((s) => encodeURIComponent(s)).join('/');
}

/**
 * AWS Signature Version 4, the subset needed for a single unsigned-chunk
 * GET or PUT. Written out rather than pulled in as a dependency: this is the
 * whole of what the service asks of an object store, and @aws-sdk/client-s3
 * brings a large transitive tree for it.
 */
export function signedRequest(
  cfg: S3Config,
  method: 'GET' | 'PUT' | 'DELETE',
  key: string,
  body: Buffer | undefined,
  now: Date,
): { url: string; headers: Record<string, string> } {
  const objectPath = encodePath(`docs/${key}`);
  const url = cfg.pathStyle
    ? `${cfg.endpoint}/${cfg.bucket}/${objectPath}`
    : `${cfg.endpoint.replace('://', `://${cfg.bucket}.`)}/${objectPath}`;

  const host = new URL(url).host;
  const canonicalUri = new URL(url).pathname;
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, ''); // YYYYMMDDTHHMMSSZ
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256hex(body ?? Buffer.alloc(0));

  const headers: Record<string, string> = {
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  if (body) headers['content-length'] = String(body.length);

  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((h) => `${h}:${headers[h].trim()}\n`).join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalRequest = [
    method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash,
  ].join('\n');

  const scope = `${dateStamp}/${cfg.region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest),
  ].join('\n');

  const signingKey = hmac(hmac(hmac(hmac(`AWS4${cfg.secretAccessKey}`, dateStamp), cfg.region), 's3'), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex');

  headers.Authorization =
    `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { url, headers };
}

async function s3Put(ciphertext: Buffer): Promise<string> {
  const cfg = s3Config();
  const key = keyFor(ciphertext);
  const { url, headers } = signedRequest(cfg, 'PUT', key, ciphertext, new Date());
  const res = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(ciphertext) });
  if (!res.ok) {
    throw new Error(`object store PUT failed: ${res.status} ${await res.text().catch(() => '')}`);
  }
  return `s3:${key}`;
}

async function s3Delete(key: string): Promise<void> {
  const cfg = s3Config();
  const { url, headers } = signedRequest(cfg, 'DELETE', key, undefined, new Date());
  const res = await fetch(url, { method: 'DELETE', headers });
  // S3 answers 204 whether or not the object existed, and some gateways 404.
  if (!res.ok && res.status !== 404) {
    throw new Error(`object store DELETE failed: ${res.status} for ${key}`);
  }
}

async function s3Get(key: string): Promise<Buffer> {
  const cfg = s3Config();
  const { url, headers } = signedRequest(cfg, 'GET', key, undefined, new Date());
  const res = await fetch(url, { method: 'GET', headers });
  if (!res.ok) {
    throw new Error(`object store GET failed: ${res.status} for ${key}`);
  }
  return assertIntegrity(key, Buffer.from(await res.arrayBuffer()));
}

// ---------------------------------------------------------------------------
// legacy IPFS reads
// ---------------------------------------------------------------------------

/**
 * Read-only, and there is no matching write. Rows pinned before the move still
 * point at a CID and must keep resolving, but nothing new is published to a
 * public network — a CID cannot be unpublished, so every additional pin is a
 * permanent commitment.
 */
async function ipfsGet(cid: string): Promise<Buffer> {
  const gw = (process.env.IPFS_GATEWAY ?? 'https://gateway.pinata.cloud/ipfs').replace(/\/$/, '');
  const res = await fetch(`${gw}/${cid}`);
  if (!res.ok) throw new Error(`legacy IPFS fetch failed: ${res.status} for ${cid}`);
  // No digest check: verifying a CID means decoding a multihash, and the AES-GCM
  // tag already rejects tampered bytes before any plaintext is produced.
  return Buffer.from(await res.arrayBuffer());
}

// ---------------------------------------------------------------------------
// public interface
// ---------------------------------------------------------------------------

export function configuredBackend(): Backend {
  const b = (process.env.DOC_STORAGE ?? 'local').toLowerCase();
  if (b !== 'local' && b !== 's3') {
    throw new Error(`DOC_STORAGE must be 'local' or 's3', got ${JSON.stringify(b)}`);
  }
  return b;
}

/** Stores ciphertext and returns the reference to persist on the row. */
export async function putBlob(ciphertext: Buffer): Promise<string> {
  return configuredBackend() === 's3' ? s3Put(ciphertext) : localPut(ciphertext);
}

/** Resolves any reference this service has ever written. */
export async function getBlob(ref: string): Promise<Buffer> {
  if (ref.startsWith('file:')) return localGet(ref.slice(5));
  if (ref.startsWith('s3:')) return s3Get(ref.slice(3));
  // No scheme — a CID from before the move.
  return ipfsGet(ref);
}

/**
 * Removes a stored object. Returns false for a legacy IPFS reference, which
 * cannot be deleted by anyone -- the caller has to say so rather than report
 * an erasure that did not happen.
 */
export async function deleteBlob(ref: string): Promise<boolean> {
  if (ref.startsWith('file:')) { await localDelete(ref.slice(5)); return true; }
  if (ref.startsWith('s3:')) { await s3Delete(ref.slice(3)); return true; }
  return false;
}

/** True for references that still live on the public network. */
export function isLegacyPublicRef(ref: string): boolean {
  return !ref.startsWith('file:') && !ref.startsWith('s3:');
}

/** Reports configuration problems without touching the network. See doctor.ts. */
export function describeStorage(): { backend: Backend | 'INVALID'; ready: boolean; detail: string } {
  let backend: Backend;
  try {
    backend = configuredBackend();
  } catch (e: any) {
    return { backend: 'INVALID', ready: false, detail: e.message };
  }
  try {
    if (backend === 's3') {
      const cfg = s3Config();
      return { backend, ready: true, detail: `${cfg.endpoint}/${cfg.bucket} (${cfg.region})` };
    }
    return { backend, ready: true, detail: localRoot() };
  } catch (e: any) {
    return { backend, ready: false, detail: e.message };
  }
}
