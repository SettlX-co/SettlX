import { createHmac, randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { dealKeyFromVault, dealSalt, toHex, toRegisteredKey } from '@settlx/shared';
import { db, schema } from '../db/client';
import { eq } from 'drizzle-orm';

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

export async function register(party: 'BUYER' | 'SELLER'): Promise<Session> {
  const email = `e2e-${party.toLowerCase()}-${Date.now()}-${randomBytes(3).toString('hex')}@example.test`;
  const res = await fetch(`${API}/v1/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: randomBytes(18).toString('base64url'), displayName: `E2E ${party}`, party }),
  });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const body = await res.json();
  if (!res.ok || !cookie) throw new Error(`register ${party}: ${res.status} ${JSON.stringify(body)}`);
  return new Session(cookie, body.userId);
}

/** A deal key, derived the way the browser does: HKDF from the vault secret. */
export async function dealWallet(vault: Uint8Array, dealId: string): Promise<ethers.Wallet> {
  const priv = await dealKeyFromVault(vault, dealSalt(dealId));
  return new ethers.Wallet(toHex(priv));
}

export async function signStep(s: Session, vault: Uint8Array, dealId: string, step: string) {
  const w = await dealWallet(vault, dealId);
  const { payload } = await s.call('GET', `/v1/deals/${dealId}/securex/sign/${step}`);
  const signature = await w.signTypedData(payload.domain, payload.types, payload.value);
  return { signature, deadline: Number(payload.value.deadline) };
}

export async function registerKey(s: Session, vault: Uint8Array, dealId: string) {
  const w = await dealWallet(vault, dealId);
  const jwk = toRegisteredKey({ address: w.address, publicKey: w.signingKey.compressedPublicKey, salt: dealSalt(dealId) } as any);
  await s.call('POST', '/v1/signing-keys', { dealId, publicKeyJwk: jwk });
  return w.address;
}

export async function operatorSession(): Promise<Session> {
  const [op] = await db.select().from(schema.operators).where(eq(schema.operators.institution, 'SETTLX')).limit(1);
  if (!op) throw new Error('no SETTLX operator on this deployment');
  // HS256, the service's own algorithm, with its own secret.
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({
    sub: op.id, role: 'OPERATOR', institution: 'SETTLX', amr: ['pwd', 'webauthn'], iat: now, exp: now + 900,
  })}`;
  const sig = createHmac('sha256', process.env.JWT_SECRET!).update(body).digest('base64url');
  return new Session(`${body}.${sig}`);
}

export async function newDeal(buyer: Session, seller: Session, totalAmount = '1000.00'): Promise<string> {
  const deal = await buyer.call('POST', '/v1/deals', {
    sellerId: seller.userId, totalAmount, buyerCountry: 'FR', fundingMethod: 'CRYPTO',
    hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
    assetDescription: 'E2E cashew, 2 t',
  });
  await buyer.call('PUT', `/v1/deals/${deal.id}/milestones`, {
    milestones: [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }],
  });
  await buyer.call('POST', `/v1/deals/${deal.id}/submit`);
  return deal.id;
}
