import { createHmac, randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import {
  dealKeyFromVault, dealSalt, isEscrowPayload, mlDsa65FromSeed, pqSeedFromVault, signHybrid, signPqProof, toHex, toRegisteredKey,
} from '@settlx/shared';
import { db, schema } from '../db/client';
import { eq } from 'drizzle-orm';
import { secretOrUndefined } from '../secrets';

/**
 * What the end-to-end scripts share: customers registered through the real
 * routes, deal keys derived as the browser derives them, and a SettlX
 * session minted with the service's own secret. Host-only, like the scripts.
 */

export const API = process.env.E2E_API ?? 'http://127.0.0.1:4000';

export class Session {
  constructor(public cookie: string, public userId: string | null = null) {}
  async call(method: string, path: string, body?: unknown): Promise<any> {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: { cookie: `settlx_session=${this.cookie}`, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    const data = text ? JSON.parse(text) : undefined;
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
    return data;
  }
}

/**
 * A customer registered through the real route. Registration opens a public
 * account (platform modes); these scripts exercise secure deals, so by
 * default the account is then made secure, as a SettlX operator would.
 * `{ mode: 'PUBLIC', rails }` keeps it public, on the rails chosen at signup.
 */
export async function register(
  party: 'BUYER' | 'SELLER',
  opts: { mode?: 'PUBLIC' | 'SECURE'; rails?: 'FIAT' | 'CRYPTO' | 'BOTH' } = {},
): Promise<Session> {
  const email = `e2e-${party.toLowerCase()}-${Date.now()}-${randomBytes(3).toString('hex')}@example.test`;
  const res = await fetch(`${API}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email, password: randomBytes(18).toString('base64url'), displayName: `E2E ${party}`, party,
      ...(opts.rails ? { rails: opts.rails } : {}),
    }),
  });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const body = await res.json();
  if (!res.ok || !cookie) throw new Error(`register ${party}: ${res.status} ${JSON.stringify(body)}`);
  if ((opts.mode ?? 'SECURE') === 'SECURE') {
    await db.update(schema.customers).set({ mode: 'SECURE', rails: 'CRYPTO' }).where(eq(schema.customers.userId, body.userId));
  }
  return new Session(cookie, body.userId);
}

/** A deal key, derived the way the browser does: HKDF from the vault secret. */
export async function dealWallet(vault: Uint8Array, dealId: string): Promise<ethers.Wallet> {
  const priv = await dealKeyFromVault(vault, dealSalt(dealId));
  return new ethers.Wallet(toHex(priv));
}

/** A deal's ML-DSA-65 key, derived the way the browser does. */
export async function dealPqKey(vault: Uint8Array, dealId: string) {
  const seed = await pqSeedFromVault(vault, dealSalt(dealId));
  try { return mlDsa65FromSeed(seed); } finally { seed.fill(0); }
}

/** Sign one escrow message the way the browser does: both halves on a hybrid deal (GET .../securex/pq). */
export async function signEscrow(s: Session, vault: Uint8Array, dealId: string, payload: any): Promise<string> {
  const w = await dealWallet(vault, dealId);
  const { scheme } = await s.call('GET', `/v1/deals/${dealId}/securex/pq`);
  if (scheme === 2 && isEscrowPayload(payload)) return signHybrid(w, payload, await dealPqKey(vault, dealId));
  return w.signTypedData(payload.domain, payload.types, payload.value);
}

export async function signStep(s: Session, vault: Uint8Array, dealId: string, step: string) {
  const { payload } = await s.call('GET', `/v1/deals/${dealId}/securex/sign/${step}`);
  return { signature: await signEscrow(s, vault, dealId, payload), deadline: Number(payload.value.deadline) };
}

export async function registerKey(s: Session, vault: Uint8Array, dealId: string) {
  const w = await dealWallet(vault, dealId);
  const pq = await dealPqKey(vault, dealId);
  const jwk = toRegisteredKey({ address: w.address, publicKey: w.signingKey.compressedPublicKey, salt: dealSalt(dealId) } as any, pq.publicKey);
  await s.call('POST', '/v1/signing-keys', { dealId, publicKeyJwk: jwk, pqProof: signPqProof(pq, dealId, w.address) });
  return w.address;
}

export async function operatorSession(institution: 'SETTLX' | 'DELUBAC' = 'SETTLX'): Promise<Session> {
  const [op] = await db.select().from(schema.operators).where(eq(schema.operators.institution, institution)).limit(1);
  if (!op) throw new Error(`no ${institution} operator on this deployment`);
  // HS256, the service's own algorithm, with its own secret.
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: op.id, role: 'OPERATOR', institution, amr: ['pwd', 'webauthn'], iat: now, exp: now + 900,
  })}`;
  // Through the secret provider, as the service reads it: under SECRET_PROVIDER=command it is not in the environment.
  const secret = secretOrUndefined('JWT_SECRET');
  if (!secret) throw new Error('JWT_SECRET is not available: no operator session can be made');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return new Session(`${body}.${sig}`);
}

export async function newDeal(buyer: Session, seller: Session, totalAmount = '1000.00'): Promise<string> {
  const deal = await buyer.call('POST', '/v1/deals', {
    sellerId: seller.userId, totalAmount, buyerCountry: 'FR', rail: 'CRYPTO',
    hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
    assetDescription: 'E2E cashew, 2 t',
  });
  await buyer.call('PUT', `/v1/deals/${deal.id}/milestones`, {
    milestones: [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }],
  });
  await buyer.call('POST', `/v1/deals/${deal.id}/submit`);
  return deal.id;
}
