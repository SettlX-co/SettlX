import { createHash } from 'node:crypto';

/**
 * BIP-340 Schnorr verification, written out from the BIP with bigints and
 * node's SHA-256, for the sweep tests: independent of the signing library, so
 * a sweep signed under the wrong key or the wrong Taproot tweak fails here as
 * it would on a real chain. Slow and not constant-time: a test fixture only.
 */

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const G: Point = [
  0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
  0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n,
];
type Point = [bigint, bigint] | null;

const mod = (a: bigint, m = P) => ((a % m) + m) % m;
function pow(b: bigint, e: bigint, m = P): bigint {
  let r = 1n; b = mod(b, m);
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
const inv = (a: bigint) => pow(a, P - 2n);

function add(a: Point, b: Point): Point {
  if (!a) return b;
  if (!b) return a;
  if (a[0] === b[0] && mod(a[1] + b[1]) === 0n) return null;
  const l = a[0] === b[0] && a[1] === b[1]
    ? mod(3n * a[0] * a[0] * inv(2n * a[1]))
    : mod((b[1] - a[1]) * inv(b[0] - a[0]));
  const x = mod(l * l - a[0] - b[0]);
  return [x, mod(l * (a[0] - x) - a[1])];
}

function mul(p: Point, k: bigint): Point {
  let r: Point = null;
  for (let q = p; k > 0n; k >>= 1n, q = add(q, q)) if (k & 1n) r = add(r, q);
  return r;
}

const num = (b: Uint8Array) => BigInt(`0x${Buffer.from(b).toString('hex') || '0'}`);
const bytes32 = (n: bigint) => Buffer.from(n.toString(16).padStart(64, '0'), 'hex');

function liftX(x: bigint): Point {
  if (x >= P) return null;
  const c = mod(x ** 3n + 7n);
  const y = pow(c, (P + 1n) / 4n);
  if (mod(y * y) !== c) return null;
  return [x, y % 2n === 0n ? y : P - y];
}

function taggedHash(tag: string, ...data: Uint8Array[]): Buffer {
  const t = createHash('sha256').update(tag).digest();
  const h = createHash('sha256').update(t).update(t);
  for (const d of data) h.update(d);
  return h.digest();
}

/** BIP-340 Verify(pk, m, sig) for a 32-byte x-only key and a 64-byte signature. */
export function schnorrVerify(sig: Uint8Array, msg: Uint8Array, pubkey: Uint8Array): boolean {
  if (sig.length !== 64 || pubkey.length !== 32) return false;
  const p = liftX(num(pubkey));
  const r = num(sig.subarray(0, 32));
  const s = num(sig.subarray(32));
  if (!p || r >= P || s >= N) return false;
  const e = mod(num(taggedHash('BIP0340/challenge', sig.subarray(0, 32), bytes32(p[0]), msg)), N);
  const R = add(mul(G, s), mul(p, N - e));
  return !!R && R[1] % 2n === 0n && R[0] === r;
}
