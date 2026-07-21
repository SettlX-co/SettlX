import { webcrypto as crypto } from 'node:crypto';

export function canonical(payload: unknown): string {
  return JSON.stringify(sortKeys(payload));
}
function sortKeys(v: any): any {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.keys(v).sort().reduce((acc: any, k) => {
      acc[k] = sortKeys(v[k]); return acc;
    }, {});
  }
  return v;
}

export async function verifySignature(
  publicKeyJwk: JsonWebKey,
  payload: unknown,
  signatureB64: string,
): Promise<boolean> {
  const key = await crypto.subtle.importKey(
    'jwk', publicKeyJwk, { name: 'Ed25519' }, false, ['verify'],
  );
  const sig = Uint8Array.from(Buffer.from(signatureB64, 'base64'));
  const data = new TextEncoder().encode(canonical(payload));
  return crypto.subtle.verify({ name: 'Ed25519' }, key, sig, data);
}
