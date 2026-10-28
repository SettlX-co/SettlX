import { randomBytes } from 'node:crypto';
import { signRequest, verifyRequest, CosignerAuthError, MAX_SKEW_MS } from './cosigner-auth';

const key = randomBytes(32);
const body = JSON.stringify({ a: 1 });

test('a signed request verifies once', () => {
  const seen = new Set<string>();
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, seen, 1_000_500)).not.toThrow();
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, seen, 1_000_600)).toThrow(CosignerAuthError);
});

test('a changed body, path, method or key fails', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body + ' ', h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(key, 'POST', '/v1/y', body, h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(key, 'GET', '/v1/x', body, h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(randomBytes(32), 'POST', '/v1/x', body, h, new Set(), 1_000_000)).toThrow(CosignerAuthError);
});

test('a stale or future request fails', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, new Set(), 1_000_000 + 61_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, new Set(), 1_000_000 - 61_000)).toThrow(CosignerAuthError);
});

test('the skew limit is inclusive at exactly 60 seconds', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, new Set(), 1_000_000 + MAX_SKEW_MS)).not.toThrow();
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, new Set(), 1_000_000 - MAX_SKEW_MS)).not.toThrow();
});

test('missing headers are refused as unsigned', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  for (const k of Object.keys(h) as (keyof typeof h)[]) {
    const partial: Record<string, string> = { ...h };
    delete partial[k];
    expect(() => verifyRequest(key, 'POST', '/v1/x', body, partial, new Set(), 1_000_000)).toThrow('unsigned');
  }
});

test('a tampered timestamp or nonce fails', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, { ...h, 'x-cosigner-ts': '1000001' }, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, { ...h, 'x-cosigner-nonce': randomBytes(16).toString('hex') }, new Set(), 1_000_000)).toThrow(CosignerAuthError);
});

test('a non-numeric timestamp is refused even when signed', () => {
  const nan = signRequest(key, 'POST', '/v1/x', body, Number.NaN);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, nan, new Set(), 1_000_000)).toThrow(CosignerAuthError);
});

test('a malformed signature is refused, including valid hex with trailing junk', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  for (const sig of ['', 'zz', h['x-cosigner-sig'].slice(0, 62), h['x-cosigner-sig'] + 'zz', h['x-cosigner-sig'].toUpperCase() + '00']) {
    expect(() => verifyRequest(key, 'POST', '/v1/x', body, { ...h, 'x-cosigner-sig': sig }, new Set(), 1_000_000)).toThrow(CosignerAuthError);
  }
});

test('header values given as arrays use the first value', () => {
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  const arr = { 'x-cosigner-ts': [h['x-cosigner-ts']], 'x-cosigner-nonce': [h['x-cosigner-nonce']], 'x-cosigner-sig': [h['x-cosigner-sig']] };
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, arr, new Set(), 1_000_000)).not.toThrow();
});

test('the method is case-insensitive', () => {
  const h = signRequest(key, 'post', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, new Set(), 1_000_000)).not.toThrow();
});

test('a failed verification does not burn the nonce', () => {
  const seen = new Set<string>();
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(() => verifyRequest(key, 'POST', '/v1/y', body, h, seen, 1_000_000)).toThrow(CosignerAuthError);
  expect(seen.size).toBe(0);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, seen, 1_000_000)).not.toThrow();
});

test('every request gets a fresh nonce', () => {
  const a = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  const b = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  expect(a['x-cosigner-nonce']).not.toBe(b['x-cosigner-nonce']);
});

test('the seen set forgets requests older than the skew window, so it stays bounded', () => {
  const seen = new Set<string>();
  const t0 = 1_000_000;
  for (let i = 0; i < 100; i++) {
    const now = t0 + i * 10_000; // 1000 s of traffic, one request per 10 s
    verifyRequest(key, 'POST', '/v1/x', body, signRequest(key, 'POST', '/v1/x', body, now), seen, now);
  }
  // only the last ~60 s (and a little slack) can still be replayed, so nothing near 100 is retained
  expect(seen.size).toBeLessThanOrEqual(8);
});

test('a request pruned from the seen set cannot be replayed, because it is then stale', () => {
  const seen = new Set<string>();
  const h = signRequest(key, 'POST', '/v1/x', body, 1_000_000);
  verifyRequest(key, 'POST', '/v1/x', body, h, seen, 1_000_000);
  const later = 1_000_000 + 5 * MAX_SKEW_MS;
  verifyRequest(key, 'POST', '/v1/x', body, signRequest(key, 'POST', '/v1/x', body, later), seen, later);
  expect(() => verifyRequest(key, 'POST', '/v1/x', body, h, seen, later)).toThrow('stale');
});
