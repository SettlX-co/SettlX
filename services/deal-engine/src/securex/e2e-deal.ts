import 'dotenv/config';
import { createHmac, randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { dealKeyFromVault, dealSalt, toHex, toRegisteredKey } from '@settlx/shared';
import { DealRepository } from '../deal.repository';
import { db, schema } from '../db/client';
import { eq } from 'drizzle-orm';
import { securex } from '../securex.service';
import { platformAddress } from './seats';
import { chainDealId } from './actions';

/**
 * One SettlX deal settled on SecureX, end to end, through the real HTTP
 * routes -- and a second one refunded.
 *
 * Run ON THE HOST, against the running service:
 *
 *   tsx src/securex/e2e-deal.ts
 *
 * Two throwaway customers register, have their KYC approved the way
 * `kyc:approve` does it, and act as buyer and seller. Their deal keys are
 * derived exactly as the browser derives them -- HKDF from a vault secret --
 * from secrets this script makes up and forgets. The SettlX seat acts
 * through a session minted with the service's own signing secret, which is
 * why this runs on the host and nowhere else: it needs no one's password.
 *
 * Each money step is ordered so that the approval which EXECUTES it comes
 * from a customer. Customers here have no passkey, so the service's
 * step-up ceremony (passkey holders only, under grace) does not apply to
 * them; an operator's executing approval would need a passkey at the
 * keyboard.
 *
 * Exits non-zero on any failed check.
 */

const API = process.env.E2E_API ?? 'http://127.0.0.1:4000';
let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

class Session {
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

async function register(party: 'BUYER' | 'SELLER'): Promise<Session> {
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
async function dealWallet(vault: Uint8Array, dealId: string): Promise<ethers.Wallet> {
  const priv = await dealKeyFromVault(vault, dealSalt(dealId));
  return new ethers.Wallet(toHex(priv));
}

async function signStep(s: Session, vault: Uint8Array, dealId: string, step: string) {
  const w = await dealWallet(vault, dealId);
  const { payload } = await s.call('GET', `/v1/deals/${dealId}/securex/sign/${step}`);
  const signature = await w.signTypedData(payload.domain, payload.types, payload.value);
  return { signature, deadline: Number(payload.value.deadline) };
}

async function registerKey(s: Session, vault: Uint8Array, dealId: string) {
  const w = await dealWallet(vault, dealId);
  const jwk = toRegisteredKey({ address: w.address, publicKey: w.signingKey.compressedPublicKey, salt: dealSalt(dealId) } as any);
  await s.call('POST', '/v1/signing-keys', { dealId, publicKeyJwk: jwk });
  return w.address;
}

async function operatorSession(): Promise<Session> {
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

async function newDeal(buyer: Session, seller: Session): Promise<string> {
  const deal = await buyer.call('POST', '/v1/deals', {
    sellerId: seller.userId, totalAmount: '1000.00', buyerCountry: 'FR', fundingMethod: 'CRYPTO',
    assetDescription: 'E2E cashew, 2 t',
  });
  await buyer.call('PUT', `/v1/deals/${deal.id}/milestones`, {
    milestones: [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }],
  });
  await buyer.call('POST', `/v1/deals/${deal.id}/submit`);
  return deal.id;
}

async function main() {
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  const repo = new DealRepository();
  const decimals = await cfg.sx.tokenDecimals();
  const units = (v: bigint) => ethers.formatUnits(v, decimals);

  const buyer = await register('BUYER');
  const seller = await register('SELLER');
  for (const s of [buyer, seller]) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Trading', countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-deal.ts' });
  }
  const settlx = await operatorSession();
  const buyerVault = randomBytes(32);
  const sellerVault = randomBytes(32);
  console.log('two customers registered and verified');

  // ---- deal 1: created, accepted, funded, two milestones released ---------
  const id = await newDeal(buyer, seller);
  check('the deal settles on SecureX', (await repo.get(id))!.settlementChain === 'securex');

  const sellerAddr = await registerKey(seller, sellerVault, id);
  const sAct = await signStep(seller, sellerVault, id, 'activate');
  await seller.call('POST', `/v1/deals/${id}/accept`, { signature: sAct.signature });
  check('the seller accepted, signing activation', (await repo.get(id))!.state === 'ACCEPTED');

  await settlx.call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  const bAct = await signStep(buyer, buyerVault, id, 'activate');
  const bPermit = await signStep(buyer, buyerVault, id, 'permit');
  await buyer.call('POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: bAct.signature, permitSignature: bPermit.signature, permitDeadline: bPermit.deadline,
  });
  const chainId = chainDealId(id);
  const onChain = await cfg.sx.readDeal(chainId);
  check('the escrow holds the deal, Active', onChain.state === 'Active', onChain.state);
  check('with the parties\' own deal addresses', onChain.buyer === buyerAddr && onChain.seller === sellerAddr);
  const rpc = new ethers.JsonRpcProvider(process.env.SECUREX_RPC);
  check('neither party sent a transaction',
    (await rpc.getTransactionCount(buyerAddr)) === 0 && (await rpc.getTransactionCount(sellerAddr)) === 0);
  const platformBefore = await cfg.sx.tokenBalance(platformAddress());
  check('SettlX\'s fee was paid out of the fund at activation', onChain.bufferSpent === onChain.fee, `${units(onChain.bufferSpent)} vs ${units(onChain.fee)}`);
  check('the deal is ACTIVE in SettlX', (await repo.get(id))!.state === 'ACTIVE');

  for (const [seq, proposer, executor, vault, who] of [
    [1, settlx, seller, sellerVault, 'seller'],
    [2, settlx, buyer, buyerVault, 'buyer'],
  ] as const) {
    await seller.call('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {});
    await buyer.call('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {});
    await proposer.call('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {});
    const sig = await signStep(executor, vault, id, `release-${seq}`);
    await executor.call('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: sig.signature });
    console.log(`  milestone ${seq} released by SettlX + ${who}`);
  }

  const done = await cfg.sx.readDeal(chainId);
  check('the escrow settled the deal', done.state === 'Settled', done.state);
  check('the seller received the full price', (await cfg.sx.tokenBalance(sellerAddr)) === done.total, units(await cfg.sx.tokenBalance(sellerAddr)));
  check('the buyer got back the fund less the fee', (await cfg.sx.tokenBalance(buyerAddr)) === done.buffer - done.fee, units(await cfg.sx.tokenBalance(buyerAddr)));
  check('SettlX holds its fee', (await cfg.sx.tokenBalance(platformAddress())) >= done.fee && platformBefore >= done.fee);
  check('the deal is COMPLETED in SettlX', ['COMPLETED', 'RELEASED', 'SETTLED'].includes((await repo.get(id))!.state), (await repo.get(id))!.state);

  // ---- deal 2: funded, then refunded by SettlX + buyer -------------------
  const id2 = await newDeal(buyer, seller);
  await registerKey(seller, sellerVault, id2);
  await seller.call('POST', `/v1/deals/${id2}/accept`, { signature: (await signStep(seller, sellerVault, id2, 'activate')).signature });
  await settlx.call('POST', `/v1/deals/${id2}/finalise/propose`, {});
  const buyer2 = await registerKey(buyer, buyerVault, id2);
  const a2 = await signStep(buyer, buyerVault, id2, 'activate');
  const p2 = await signStep(buyer, buyerVault, id2, 'permit');
  await buyer.call('POST', `/v1/deals/${id2}/finalise/cosign`, { activateSignature: a2.signature, permitSignature: p2.signature, permitDeadline: p2.deadline });
  await settlx.call('POST', `/v1/deals/${id2}/refund/propose`, {});
  await buyer.call('POST', `/v1/deals/${id2}/refund/cosign`, { signature: (await signStep(buyer, buyerVault, id2, 'refund')).signature });
  const r2 = await cfg.sx.readDeal(chainDealId(id2));
  check('the second deal was refunded', r2.state === 'Refunded', r2.state);
  check('the buyer got everything back but the fee', (await cfg.sx.tokenBalance(buyer2)) === r2.total + r2.buffer - r2.fee, units(await cfg.sx.tokenBalance(buyer2)));

  // ---- what must be refused --------------------------------------------
  let refused = '';
  try { await buyer.call('POST', `/v1/deals/${id2}/refund/timelock`, {}); } catch (e) { refused = String((e as Error).message); }
  check('the buyer\'s timelock refund is refused on SecureX', /NO_UNILATERAL_REFUND/.test(refused), refused.slice(0, 120));
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
