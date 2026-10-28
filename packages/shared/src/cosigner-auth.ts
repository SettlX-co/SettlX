import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * How the deal-engine proves a request to the co-signer came from it, and
 * that nobody replayed or edited it on the way. The co-signer's own policy
 * is what limits the damage of a stolen key; this only stops strangers.
 *
 * The MAC covers timestamp, nonce, method, path and a SHA-256 of the body.
 * A request is accepted once, inside MAX_SKEW_MS of the verifier's clock.
 */
export const MAX_SKEW_MS = 60_000;

export class CosignerAuthError extends Error {}

export interface SignedHeaders { 'x-cosigner-ts': string; 'x-cosigner-nonce': string; 'x-cosigner-sig': string }

function mac(key: Buffer, ts: string, nonce: string, method: string, path: string, body: string): string {
  const digest = createHash('sha256').update(body).digest('hex');
  return createHmac('sha256', key).update(`${ts}.${nonce}.${method.toUpperCase()}.${path}.${digest}`).digest('hex');
}

export function signRequest(key: Buffer, method: string, path: string, body: string, now = Date.now()): SignedHeaders {
  const ts = String(now);
  const nonce = randomBytes(16).toString('hex');
  return { 'x-cosigner-ts': ts, 'x-cosigner-nonce': nonce, 'x-cosigner-sig': mac(key, ts, nonce, method, path, body) };
}

/**
 * `seen` remembers accepted requests so a replay inside the skew window is
 * refused. Each entry is `<ts>.<nonce>`, and entries older than the skew
 * window are dropped on every call: a request that old fails the skew check
 * anyway, so forgetting it cannot reopen a replay, and the set holds only
 * about two skew windows of authenticated traffic. Callers keep one set per
 * key and must not add to it themselves.
 */
function forgetExpired(seen: Set<string>, now: number): void {
  for (const entry of seen) { // a Set iterates in insertion order, oldest first
    if (Number(entry.slice(0, entry.indexOf('.'))) >= now - MAX_SKEW_MS) break;
    seen.delete(entry);
  }
}

export function verifyRequest(
  key: Buffer, method: string, path: string, body: string,
  headers: Record<string, string | string[] | undefined>, seen: Set<string>, now = Date.now(),
): void {
  const one = (k: string) => { const v = headers[k]; return Array.isArray(v) ? v[0] : v; };
  const ts = one('x-cosigner-ts'); const nonce = one('x-cosigner-nonce'); const sig = one('x-cosigner-sig');
  if (!ts || !nonce || !sig) throw new CosignerAuthError('unsigned');
  if (!/^\d{1,16}$/.test(ts)) throw new CosignerAuthError('stale');
  if (Math.abs(now - Number(ts)) > MAX_SKEW_MS) throw new CosignerAuthError('stale');
  if (!/^[0-9a-f]{64}$/.test(sig)) throw new CosignerAuthError('bad signature');
  const want = Buffer.from(mac(key, ts, nonce, method, path, body), 'hex');
  const got = Buffer.from(sig, 'hex');
  if (got.length !== want.length || !timingSafeEqual(got, want)) throw new CosignerAuthError('bad signature');
  forgetExpired(seen, now);
  const entry = `${ts}.${nonce}`;
  if (seen.has(entry)) throw new CosignerAuthError('replayed');
  seen.add(entry);
}
