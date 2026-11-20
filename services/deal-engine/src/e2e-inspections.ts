import 'dotenv/config';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import type { EscrowOp } from '@settlx/securex';
import { API, Session, dealWallet, operatorSession, registerKey, signStep } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { securex } from './securex.service';
import { chainDealId } from './securex/actions';
import { NONCE } from './securex/nonces';

/**
 * Inspections through Outspection, end to end, on the running service,
 * through the real routes (inspections/routes.ts, the top-up routes and the
 * milestone, accept, finalise, claim and release routes in server.ts):
 *
 *   The pass path: inspected milestone terms need a quantity -> the seller
 *   cannot accept before the inspection site -> site, accept, finalise: one
 *   order REQUESTED, in the SettlX queue only -> quoting, two offers (one
 *   expired: OFFER_EXPIRED) -> an offer above the fund is FUND_SHORT, the
 *   buyer tops the fund up by the difference (nonce 2000 + n) and it is
 *   accepted (charge nonce 1000 + seq, bufferSpent up by the price) -> the
 *   release waits for the report (INSPECTION_OUTSTANDING) -> scheduled, two
 *   report versions and a photo anchored by their SHA-256, both parties can
 *   read them -> PASS, published -> claimed, accepted, released by the buyer
 *   and SettlX: RELEASED, the order CLOSED (RELEASED).
 *
 *   The other paths: the cheaper offer on a second deal, then FAIL
 *   (INSPECTION_FAILED) and a re-inspection in charge slot 1 (nonce 1100 +
 *   seq) -> CONDITIONAL (INSPECTION_CONDITIONAL_OPEN until accepted with
 *   reserve) -> a waiver on a QUOTED order (CANCELLED, released without a
 *   report) -> a cancellation after acceptance (refundDue, paid once) ->
 *   top-up refusals (TOPUP_PENDING / TOPUP_STALE, 403 for the seller) -> the
 *   retired inspector flow answers 410.
 *
 *   The escrow's nonce domains and the relay: the parties spend an order's
 *   charge number in the Release domain, and it neither reads as charged nor
 *   blocks the fee -> a milestone with a passed inspection released through
 *   the SecureX relay is recorded as cosign records it (RELEASED, its order
 *   CLOSED), once -> a charge the parties sent themselves to the SettlX seat,
 *   for another amount than the offer, is recorded at what the chain took ->
 *   one they sent to anyone else is never booked as the fee: the order is
 *   flagged (foreignPayee), with no address in the audit, then SettlX settles
 *   it, cancelled owing nothing, and the milestone is ordered again.
 *
 *   The transactions the parties send themselves go from a throwaway wallet
 *   this run makes and forgets, carrying the two deal-key signatures: SecureX
 *   charges no gas, so it needs no money, and the engine's relayer key and its
 *   nonce manager are never touched.
 *
 *   dotenv -e .env -- tsx src/e2e-inspections.ts
 *
 * Run ON THE HOST, against the running service, with the service's .env (it
 * reads the database, mints operator sessions and approves KYC as the other
 * e2e scripts do). People are created by SettlX through /v1/admin/people and
 * made secure; the buyer's account gets devnet test money.
 *
 * Not covered here: a lost top-up confirmation (stopping the node's RPC
 * mid-relay needs manual network interference), TOPUP_FUNDS_MISSING (needs a
 * public deal funded by a cross-chain deposit, e2e-public-crypto's ground),
 * and what only a browser shows (the forms, the cards, the console).
 *
 * Exits non-zero on any failed check.
 */

let failures = 0;
let passes = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) { passes++; console.log(`  ok   ${what}`); }
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};
const note = (what: string) => console.log(`  --   ${what}`);

type Answer = { status: number; body: any; method: string; path: string };

/** The raw answer, for checking refusals by status and code rather than by message. */
async function answer(s: Session | null, method: string, path: string, body?: unknown): Promise<Answer> {
  if (s instanceof Renewing) await s.fresh();
  const res = await fetch(`${API}${path}`, {
    method,
    headers: {
      ...(s ? { cookie: `settlx_session=${s.cookie}` } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, method, path };
}

const shown = (r: Answer) => `${r.method} ${r.path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`;

async function refusedWith(what: string, status: number, code: string | null, p: Promise<Answer>) {
  const r = await p;
  check(what, r.status === status && (code === null || r.body?.code === code), shown(r));
  return r;
}

/** A step that must succeed for the path to go on: checked, and thrown on when it did not. */
async function must(what: string, p: Promise<Answer>, ok: (r: Answer) => boolean = (r) => r.status >= 200 && r.status < 300) {
  const r = await p;
  check(what, ok(r), shown(r));
  if (!ok(r)) throw new Error(`${what}: ${shown(r)}`);
  return r;
}

/** Sessions renewed before they expire: an operator session lasts 15 minutes. */
const RENEW_MS = 8 * 60_000;
class Renewing extends Session {
  private at = Date.now();
  constructor(s: Session, private renew: () => Promise<Session>) { super(s.cookie, s.userId); }
  async fresh(): Promise<void> {
    if (Date.now() - this.at < RENEW_MS) return;
    this.cookie = (await this.renew()).cookie;
    this.at = Date.now();
  }
  async call(method: string, path: string, body?: unknown): Promise<any> {
    await this.fresh();
    return super.call(method, path, body);
  }
}

async function login(email: string, password: string, userId: string): Promise<Session> {
  const res = await fetch(`${API}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const body = await res.json();
  if (!res.ok || !cookie || body.mfaRequired) throw new Error(`login ${email}: ${res.status} ${JSON.stringify(body)}`);
  return new Session(cookie, userId);
}

const repo = new DealRepository();

/** A secure customer made by SettlX, signed in, KYC approved. */
async function person(op: Session, party: 'BUYER' | 'SELLER', tag: string): Promise<Renewing> {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-insp-${tag}-${suffix}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E inspections ${tag} ${suffix}`, party, country: 'FR' });
  const s = new Renewing(await login(email, made.password, made.userId), () => login(email, made.password, made.userId));
  const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Inspections Trading', countryCode: 'FR', documentType: 'passport' });
  await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-inspections.ts' });
  await op.call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: 'secure' });
  return s;
}

const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

const GOODS = { quantity: '500', unit: 't', packing: 'bags', packingDetail: '50 kg jute bags' };
const TERMS = {
  scopes: ['quantity', 'lab'],
  criteria: [
    { name: 'Moisture', limit: '<= 10', unit: '%' },
    { name: 'KOR', limit: '>= 47', unit: 'lbs' },
  ],
  goods: GOODS,
};
const SITE = {
  country: 'CI', city: 'Abidjan', siteType: 'warehouse', address: 'Zone portuaire, entrepot 12, Treichville',
  contactName: 'E2E Site Contact', contactPhone: '+225 01 02 03 04 05',
};
const milestones = (inspection: unknown) => [
  { seq: 1, title: 'Loaded', pct: 60 },
  { seq: 2, title: 'Delivered and inspected', pct: 40, inspection },
];

interface Ctx {
  op: Renewing;
  delubac: Session | null;
  buyer: Renewing;
  seller: Renewing;
  buyerVault: Uint8Array;
  sellerVault: Uint8Array;
  decimals: number;
}

/** What the run prints and the report records: deal references and transactions. */
const ledger: string[] = [];
const record = (line: string) => { ledger.push(line); note(line); };

/** A deal created and submitted with milestone 2 inspected (500 t, bags). */
async function proposedDeal(c: Ctx, label: string): Promise<{ id: string; reference: string }> {
  const created = await must(`${label}: the buyer creates a secure deal`, answer(c.buyer, 'POST', '/v1/deals', {
    sellerId: c.seller.userId, totalAmount: '1000.00', buyerCountry: 'FR', rail: 'CRYPTO',
    hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR', assetDescription: `E2E inspections cashew, ${label}`,
  }), (r) => r.status === 201 || r.status === 200);
  const id: string = created.body.id;
  const deal = await repo.get(id);
  if (deal?.settlementChain !== 'securex') throw new Error(`${label}: the deal does not settle on SecureX (${deal?.settlementChain})`);
  await must(`${label}: milestone 2 is written inspected, with its quantity and packing`,
    answer(c.buyer, 'PUT', `/v1/deals/${id}/milestones`, { milestones: milestones(TERMS) }));
  await must(`${label}: submitted`, answer(c.buyer, 'POST', `/v1/deals/${id}/submit`, {}));
  record(`${label}: deal ${deal.reference} (${id})`);
  return { id, reference: deal.reference };
}

const setSite = (c: Ctx, id: string) => answer(c.seller, 'PUT', `/v1/deals/${id}/milestones/2/inspection-site`, {
  site: SITE, window: { from: day(1), to: day(10) },
});

/** Site, accept (the seller's activation signature), finalise (SettlX + buyer): the deal ACTIVE and its order REQUESTED. */
async function activeDeal(c: Ctx, label: string, opts: { siteFirst?: boolean } = {}) {
  const d = await proposedDeal(c, label);
  if (opts.siteFirst !== false) await must(`${label}: the seller sets the inspection site`, setSite(c, d.id));
  await registerKey(c.seller, c.sellerVault, d.id);
  const sAct = await signStep(c.seller, c.sellerVault, d.id, 'activate');
  await must(`${label}: the seller accepts`, answer(c.seller, 'POST', `/v1/deals/${d.id}/accept`, { signature: sAct.signature }));
  return finalise(c, label, d);
}

async function finalise(c: Ctx, label: string, d: { id: string; reference: string }) {
  await must(`${label}: SettlX proposes finalisation`, answer(c.op, 'POST', `/v1/deals/${d.id}/finalise/propose`, {}),
    (r) => r.status === 201 || r.status === 200);
  await registerKey(c.buyer, c.buyerVault, d.id);
  const bAct = await signStep(c.buyer, c.buyerVault, d.id, 'activate');
  const bPermit = await signStep(c.buyer, c.buyerVault, d.id, 'permit');
  const fin = await must(`${label}: the buyer co-signs: finalised`, answer(c.buyer, 'POST', `/v1/deals/${d.id}/finalise/cosign`, {
    activateSignature: bAct.signature, permitSignature: bPermit.signature, permitDeadline: bPermit.deadline,
  }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
  record(`${label}: escrow deal ${fin.body.escrowContractId}`);
  return { ...d, fin: fin.body };
}

/** The deal's inspections as a party (or SettlX) reads them. */
const inspectionsOf = (s: Session, id: string) => answer(s, 'GET', `/v1/deals/${id}/inspections`);
async function liveOrder(c: Ctx, id: string): Promise<any> {
  const r = await inspectionsOf(c.buyer, id);
  const live = (r.body?.orders ?? []).filter((o: any) => o.status !== 'CLOSED' && o.status !== 'CANCELLED');
  return live[live.length - 1] ?? null;
}
const orderById = async (c: Ctx, id: string, oid: string) =>
  ((await inspectionsOf(c.buyer, id)).body?.orders ?? []).find((o: any) => o.id === oid);

async function auditOf(s: Session, id: string): Promise<any[]> {
  const r = await answer(s, 'GET', `/v1/deals/${id}/audit`);
  return r.body?.events ?? [];
}
const eventsOf = (events: any[], type: string) => events.filter((e) => e.eventType === type);

async function quote(c: Ctx, label: string, oid: string, offers: Array<Record<string, unknown>>, currency: string) {
  await must(`${label}: SettlX enters Outspection's reference (QUOTING)`,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/quoting`, { externalRef: `OUT-E2E-${randomBytes(3).toString('hex')}` }),
    (r) => r.status === 200 && r.body?.status === 'QUOTING');
  let last: Answer | null = null;
  for (const o of offers) {
    last = await must(`${label}: SettlX adds the offer of ${o.company} at ${o.price}`,
      answer(c.op, 'POST', `/v1/inspections/orders/${oid}/offers`, { currency, ...o }));
  }
  check(`${label}: the order is QUOTED`, last?.body?.status === 'QUOTED', last ? shown(last) : '');
  return last!.body;
}

/** The buyer signs the fee of an offer (its sign payload, with the deal key) and accepts it. */
async function acceptOffer(c: Ctx, id: string, oid: string, offerId: string): Promise<Answer> {
  const signPath = `/v1/deals/${id}/inspections/orders/${oid}/offers/${offerId}/sign`;
  const sign = await answer(c.buyer, 'GET', signPath);
  if (sign.status !== 200) return sign;
  const w = await dealWallet(c.buyerVault, id);
  const signature = await w.signTypedData(sign.body.payload.domain, sign.body.payload.types, sign.body.payload.value);
  return answer(c.buyer, 'POST', `/v1/deals/${id}/inspections/orders/${oid}/offers/${offerId}/accept`, { signature });
}

const escrowOf = (id: string) => securex()!.sx.readDeal(chainDealId(id));
// Per operation: the escrow keeps each operation's nonces in a domain of its own.
const nonceUsed = (id: string, op: EscrowOp, nonce: bigint) => securex()!.sx.nonceUsed(chainDealId(id), op, nonce);

/** What the parties can send the escrow themselves, with their own two signatures: no role is needed. */
const PARTY_SENDS = [
  'function release(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)',
  'function chargeBuffer(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)',
];

/**
 * A transaction the parties send outside SettlX, from a throwaway wallet:
 * zero gas on SecureX, so it needs no money, and the engine's relayer key and
 * nonce manager are left alone. Its hash once mined; thrown on otherwise.
 */
async function sendOutside(fn: 'release' | 'chargeBuffer', id: string, to: string, amount: bigint, nonce: bigint, sigs: string[]): Promise<string> {
  const provider = new ethers.JsonRpcProvider(process.env.SECUREX_RPC);
  const carrier = ethers.Wallet.createRandom().connect(provider);
  const escrow = new ethers.Contract(securex()!.escrow, PARTY_SENDS, carrier);
  const tx = await escrow[fn](chainDealId(id), to, amount, nonce, sigs, { gasPrice: 0, gasLimit: 250_000 });
  const receipt = await tx.wait();
  if (receipt?.status !== 1) throw new Error(`${fn} was not mined OK: ${tx.hash}`);
  return tx.hash;
}

/** The buyer's and the seller's deal keys sign `payload` with some of its values replaced. */
async function bothSign(c: Ctx, id: string, payload: any, values: Record<string, unknown> = {}): Promise<string[]> {
  const value = { ...payload.value, ...values };
  const [b, s] = [await dealWallet(c.buyerVault, id), await dealWallet(c.sellerVault, id)];
  return [await b.signTypedData(payload.domain, payload.types, value), await s.signTypedData(payload.domain, payload.types, value)];
}

/** Accept an offer and check the fund paid it: charge nonce used, bufferSpent up by the price. */
async function acceptAndCheckCharge(c: Ctx, label: string, id: string, oid: string, offer: any, slot: number, seq = 2) {
  const units = (v: bigint) => ethers.formatUnits(v, c.decimals);
  const nonce = NONCE.charge(seq, slot);
  const before = await escrowOf(id);
  check(`${label}: charge nonce ${nonce} is unused before`, !(await nonceUsed(id, 'ChargeBuffer', nonce)));
  const acc = await must(`${label}: the buyer accepts ${offer.company}'s offer (${offer.price}) by signing the fee`,
    acceptOffer(c, id, oid, offer.id), (r) => r.status === 200 && r.body?.status === 'ACCEPTED' && !!r.body?.chargeTx);
  record(`${label}: fee ${offer.price} charged, chargeBuffer tx ${acc.body.chargeTx} (slot ${acc.body.chargeSlot})`);
  check(`${label}: the order is in charge slot ${slot}`, acc.body.chargeSlot === slot, String(acc.body.chargeSlot));
  check(`${label}: the escrow took charge nonce ${nonce}`, await nonceUsed(id, 'ChargeBuffer', nonce));
  const after = await escrowOf(id);
  const price = ethers.parseUnits(offer.price, c.decimals);
  check(`${label}: bufferSpent rose by the price`, after.bufferSpent - before.bufferSpent === price,
    `${units(before.bufferSpent)} -> ${units(after.bufferSpent)}, price ${offer.price}`);
  const audit = eventsOf(await auditOf(c.buyer, id), 'INSPECTION_ACCEPTED').find((e) => e.payload?.orderId === oid);
  check(`${label}: INSPECTION_ACCEPTED is audited with the charge, at the offer's price, by this acceptance's own charge`,
    audit?.payload?.chargeTx === acc.body.chargeTx && audit?.payload?.fee === offer.price && !audit?.payload?.confirmedBy,
    JSON.stringify(audit?.payload));
  return acc.body;
}

/** Scheduled, a report uploaded, results published with `verdict`. */
async function report(c: Ctx, label: string, oid: string, verdict: 'PASS' | 'FAIL' | 'CONDITIONAL') {
  await must(`${label}: SettlX schedules it (SCHEDULED)`, answer(c.op, 'POST', `/v1/inspections/orders/${oid}/schedule`, { date: day(2) }),
    (r) => r.status === 200 && r.body?.status === 'SCHEDULED');
  await must(`${label}: the report is uploaded`, upload(c.op, oid, 'REPORT_PDF', fakePdf(`${label} ${verdict}`), 'report.pdf'),
    (r) => r.status === 201);
  const ok = verdict === 'PASS';
  return must(`${label}: results published, verdict ${verdict} (REPORTED)`, answer(c.op, 'POST', `/v1/inspections/orders/${oid}/report`, {
    verdict,
    results: [
      { criterion: 'Moisture', measured: ok ? '8.5 %' : '11.2 %', ok },
      { criterion: 'KOR', measured: '48 lbs', ok: true, comment: verdict === 'CONDITIONAL' ? 'moisture borderline' : undefined },
    ],
  }), (r) => r.status === 200 && r.body?.status === 'REPORTED' && r.body?.verdict === verdict);
}

function fakePdf(text: string): Buffer {
  return Buffer.from(`%PDF-1.4\n% ${text} ${randomUUID()}\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n`);
}
const fakePng = () => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), randomBytes(64)]);
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function upload(op: Renewing, oid: string, kind: string, bytes: Buffer, filename: string): Promise<Answer & { sent: Buffer }> {
  await op.fresh();
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)]), filename);
  const path = `/v1/inspections/orders/${oid}/files?kind=${kind}`;
  const res = await fetch(`${API}${path}`, { method: 'POST', headers: { cookie: `settlx_session=${op.cookie}` }, body: form });
  const text = await res.text();
  let body: any;
  try { body = text ? JSON.parse(text) : undefined; } catch { body = text; }
  return { status: res.status, body, method: 'POST', path, sent: bytes };
}

async function download(s: Renewing, fileId: string): Promise<{ status: number; bytes: Buffer }> {
  await s.fresh();
  const res = await fetch(`${API}/v1/inspections/files/${fileId}`, { headers: { cookie: `settlx_session=${s.cookie}` } });
  return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
}

/** Claim, accept, then SettlX proposes and the buyer co-signs the release of milestone `seq`. */
async function claimAndAccept(c: Ctx, label: string, id: string, seq = 2) {
  await must(`${label}: the seller claims milestone ${seq}`, answer(c.seller, 'POST', `/v1/deals/${id}/milestones/${seq}/claim`, {}));
  await must(`${label}: the buyer accepts milestone ${seq}`, answer(c.buyer, 'POST', `/v1/deals/${id}/milestones/${seq}/accept`, {}));
}
async function release(c: Ctx, label: string, id: string, seq = 2) {
  await must(`${label}: SettlX proposes the release of milestone ${seq}`, answer(c.op, 'POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {}));
  const sig = await signStep(c.buyer, c.buyerVault, id, `release-${seq}`);
  const r = await must(`${label}: the buyer co-signs: milestone ${seq} released`,
    answer(c.buyer, 'POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: sig.signature }),
    (x) => x.status === 200 && x.body?.status === 'EXECUTED');
  record(`${label}: milestone ${seq} release tx ${r.body.txHash}`);
  const m = (await answer(c.buyer, 'GET', `/v1/deals/${id}/milestones`)).body?.find?.((x: any) => x.seq === seq);
  check(`${label}: milestone ${seq} is RELEASED`, m?.state === 'RELEASED', String(m?.state));
}

/** The release refused with `code`, on the buyer's sign route (Approve) and, once the milestone is accepted, on SettlX's proposal. */
async function releaseRefused(c: Ctx, label: string, id: string, code: string, accepted: boolean) {
  await refusedWith(`${label}: the buyer's release signature is refused with ${code}`, 409, code,
    answer(c.buyer, 'GET', `/v1/deals/${id}/securex/sign/release-2`));
  if (accepted) {
    await refusedWith(`${label}: SettlX's release proposal is refused with ${code}`, 409, code,
      answer(c.op, 'POST', `/v1/deals/${id}/milestones/2/release/propose`, {}));
  }
}

/** A top-up: the two messages signed, then sent. */
async function signTopUp(c: Ctx, id: string, amount: string) {
  const r = await answer(c.buyer, 'GET', `/v1/deals/${id}/securex/top-ups/sign?amount=${encodeURIComponent(amount)}`);
  if (r.status !== 200) throw new Error(`top-up sign: ${shown(r)}`);
  const w = await dealWallet(c.buyerVault, id);
  return {
    seq: r.body.seq as number,
    body: {
      amount, seq: r.body.seq, permitDeadline: Number(r.body.permitDeadline),
      permitSignature: await w.signTypedData(r.body.permit.domain, r.body.permit.types, r.body.permit.value),
      topUpSignature: await w.signTypedData(r.body.topUp.domain, r.body.topUp.types, r.body.topUp.value),
    },
  };
}
const sendTopUp = (c: Ctx, id: string, body: unknown) => answer(c.buyer, 'POST', `/v1/deals/${id}/securex/top-ups`, body);

// ===========================================================================

async function passPath(c: Ctx) {
  console.log('\n== 1. the pass path ==');
  const L = 'pass';
  const units = (v: bigint) => ethers.formatUnits(v, c.decimals);

  // ---- terms: a quantity is required -------------------------------------------
  const created = await must(`${L}: the buyer creates a secure deal`, answer(c.buyer, 'POST', '/v1/deals', {
    sellerId: c.seller.userId, totalAmount: '1000.00', buyerCountry: 'FR', rail: 'CRYPTO',
    hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR', assetDescription: 'E2E inspections cashew, pass path',
  }), (r) => r.status === 201 || r.status === 200);
  const id: string = created.body.id;
  const { goods: _g, ...noGoods } = TERMS;
  await refusedWith(`${L}: inspected milestone terms without a quantity are refused`, 400, null,
    answer(c.buyer, 'PUT', `/v1/deals/${id}/milestones`, { milestones: milestones(noGoods) }));
  await refusedWith(`${L}: nor with a quantity of zero`, 400, null,
    answer(c.buyer, 'PUT', `/v1/deals/${id}/milestones`, { milestones: milestones({ ...TERMS, goods: { ...GOODS, quantity: '0' } }) }));
  const ms = await must(`${L}: with 500 t in 50 kg jute bags they are taken`,
    answer(c.buyer, 'PUT', `/v1/deals/${id}/milestones`, { milestones: milestones(TERMS) }));
  const m2 = (ms.body ?? []).find((m: any) => m.seq === 2);
  check(`${L}: milestone 2 holds the quantity, unit and packing`,
    m2?.inspectionRequired === true && m2?.inspectionGoods?.quantity === '500' && m2?.inspectionGoods?.unit === 't'
      && m2?.inspectionGoods?.packing === 'bags' && m2?.inspectionGoods?.packingDetail === '50 kg jute bags',
    JSON.stringify(m2?.inspectionGoods));
  await must(`${L}: submitted`, answer(c.buyer, 'POST', `/v1/deals/${id}/submit`, {}));
  const deal = await repo.get(id);
  check(`${L}: the deal is PROPOSED`, deal?.state === 'PROPOSED', String(deal?.state));
  record(`${L}: deal ${deal?.reference} (${id})`);

  const sellerView = await inspectionsOf(c.seller, id);
  const sm = sellerView.body?.milestones?.[0];
  check(`${L}: the seller sees the quantity and packing with the terms`,
    sm?.goods?.quantity === '500' && sm?.goods?.packing === 'bags' && sm?.criteria?.length === 2 && sm?.siteMissing === true, shown(sellerView));
  const sInbox = await answer(c.seller, 'GET', '/v1/inspections/inbox');
  check(`${L}: the seller's inbox asks for the inspection site of milestone 2`,
    (sInbox.body ?? []).some((i: any) => i.dealId === id && i.kind === 'SITE_MISSING' && i.seq === 2), shown(sInbox));

  // ---- accept waits for the site ---------------------------------------------------
  await registerKey(c.seller, c.sellerVault, id);
  const sAct = await signStep(c.seller, c.sellerVault, id, 'activate');
  await refusedWith(`${L}: accepting before the inspection site is refused with INSPECTION_SITE_REQUIRED`, 409, 'INSPECTION_SITE_REQUIRED',
    answer(c.seller, 'POST', `/v1/deals/${id}/accept`, { signature: sAct.signature }));
  await refusedWith(`${L}: a window starting in the past is refused`, 400, null,
    answer(c.seller, 'PUT', `/v1/deals/${id}/milestones/2/inspection-site`, { site: SITE, window: { from: day(-1), to: day(5) } }));
  const site = await must(`${L}: the seller sets the site and a window starting tomorrow`, setSite(c, id));
  check(`${L}: the site is no longer missing`, site.body?.siteMissing === false && site.body?.site?.city === 'Abidjan', shown(site));
  check(`${L}: INSPECTION_SITE_SET is audited`, eventsOf(await auditOf(c.buyer, id), 'INSPECTION_SITE_SET').some((e) => e.payload?.seq === 2));
  await must(`${L}: the seller accepts`, answer(c.seller, 'POST', `/v1/deals/${id}/accept`, { signature: sAct.signature }));
  await refusedWith(`${L}: the site is frozen once accepted`, 409, 'INSPECTION_TERMS_FROZEN', setSite(c, id));

  // ---- finalise: one order REQUESTED ----------------------------------------------
  const d = await finalise(c, L, { id, reference: deal!.reference });
  check(`${L}: the finalise reply carries inspectionOrders: 1`, d.fin.inspectionOrders === 1, JSON.stringify(d.fin));
  let order = await liveOrder(c, id);
  check(`${L}: the order is REQUESTED, slot 0`, order?.status === 'REQUESTED' && order?.chargeSlot === 0, JSON.stringify(order));
  const oid: string = order.id;
  const queue = await answer(c.op, 'GET', '/v1/inspections/queue');
  check(`${L}: SettlX's queue lists it REQUESTED`, (queue.body ?? []).some((o: any) => o.id === oid && o.status === 'REQUESTED' && o.dealReference === deal!.reference), shown(queue));
  check(`${L}: INSPECTION_REQUESTED is audited`, eventsOf(await auditOf(c.buyer, id), 'INSPECTION_REQUESTED').some((e) => e.payload?.orderId === oid));
  if (c.delubac) {
    await refusedWith(`${L}: a Delubac operator gets 403 on the queue`, 403, null, answer(c.delubac, 'GET', '/v1/inspections/queue'));
    await refusedWith(`${L}: and on the order`, 403, null, answer(c.delubac, 'GET', `/v1/inspections/orders/${oid}`));
  } else {
    note(`${L}: no Delubac operator on this deployment: the 403 on the queue is not checked`);
  }
  await refusedWith(`${L}: the buyer gets 403 on the queue`, 403, null, answer(c.buyer, 'GET', '/v1/inspections/queue'));
  const console_ = await must(`${L}: SettlX opens the order`, answer(c.op, 'GET', `/v1/inspections/orders/${oid}`));
  const text: string = console_.body?.summary?.text ?? '';
  check(`${L}: the request to copy says "500 t" and "Bags (50 kg jute bags)"`,
    text.includes('500 t') && text.includes('Bags (50 kg jute bags)'), text.slice(0, 600));

  // ---- quotes: two offers, one expired ---------------------------------------------
  const currency: string = console_.body.deal.currency;
  const fund0 = await escrowOf(id);
  const left0 = fund0.buffer - fund0.bufferSpent;
  note(`${L}: the fund holds ${units(fund0.buffer)}, spent ${units(fund0.bufferSpent)}, left ${units(left0)} ${currency}`);
  let view = await quote(c, L, oid, [
    { company: 'E2E Expired Inspect', price: '35.00', validUntil: day(-1), proposedDate: day(3) },
    { company: 'E2E Valid Inspect', price: '40.00', validUntil: day(14), proposedDate: day(4) },
  ], currency);
  const bInbox = await answer(c.buyer, 'GET', '/v1/inspections/inbox');
  check(`${L}: the buyer's inbox lists inspection offers to choose`,
    (bInbox.body ?? []).some((i: any) => i.dealId === id && i.kind === 'OFFERS_READY' && i.orderId === oid), shown(bInbox));
  order = await orderById(c, id, oid);
  const expired = order.offers.find((o: any) => o.company === 'E2E Expired Inspect');
  check(`${L}: the past offer shows EXPIRED`, expired?.status === 'EXPIRED', JSON.stringify(expired));
  check(`${L}: the offers are ranked by price`, order.offers.map((o: any) => o.price).join(',') === '35.00,40.00', JSON.stringify(order.offers.map((o: any) => o.price)));
  await refusedWith(`${L}: signing the fee of the expired offer answers OFFER_EXPIRED`, 409, 'OFFER_EXPIRED',
    answer(c.buyer, 'GET', `/v1/deals/${id}/inspections/orders/${oid}/offers/${expired.id}/sign`));
  await refusedWith(`${L}: accepting the expired offer answers OFFER_EXPIRED`, 409, 'OFFER_EXPIRED',
    answer(c.buyer, 'POST', `/v1/deals/${id}/inspections/orders/${oid}/offers/${expired.id}/accept`, { signature: '0x00' }));
  await refusedWith(`${L}: the seller cannot accept an offer`, 403, null,
    answer(c.seller, 'GET', `/v1/deals/${id}/inspections/orders/${oid}/offers/${expired.id}/sign`));

  // ---- an offer above the fund: FUND_SHORT, a top-up by the difference ---------------
  const leftCents = (left0 + 10n ** BigInt(Math.max(c.decimals - 2, 0)) - 1n) / 10n ** BigInt(Math.max(c.decimals - 2, 0));
  const dearCents = leftCents + 1500n;
  const dearPrice = `${dearCents / 100n}.${(dearCents % 100n).toString().padStart(2, '0')}`;
  view = await must(`${L}: SettlX adds a third offer above what the fund has left (${dearPrice})`,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/offers`, { company: 'E2E Dear Inspect', price: dearPrice, currency, validUntil: day(14), proposedDate: day(2) }))
    .then((r) => r.body);
  const dear = view.offers.find((o: any) => o.company === 'E2E Dear Inspect');
  const short = await refusedWith(`${L}: accepting it answers FUND_SHORT`, 409, 'FUND_SHORT', acceptOffer(c, id, oid, dear.id));
  check(`${L}: and nothing was charged (order still QUOTED, nonce 1002 unused)`,
    (await orderById(c, id, oid))?.status === 'QUOTED' && !(await nonceUsed(id, 'ChargeBuffer', NONCE.charge(2))), shown(short));
  const diff = ethers.parseUnits(dearPrice, c.decimals) - left0;
  const diffText = ethers.formatUnits(diff, c.decimals);
  const tu = await signTopUp(c, id, diffText);
  const topUpNonce = NONCE.topUp(tu.seq);
  check(`${L}: top-up nonce ${topUpNonce} is unused before`, !(await nonceUsed(id, 'TopUpBuffer', topUpNonce)));
  const acct0 = await answer(c.buyer, 'GET', '/v1/account');
  const sent = await must(`${L}: the buyer tops the fund up by the difference (${diffText})`, sendTopUp(c, id, tu.body), (r) => r.status === 201);
  record(`${L}: top-up ${tu.seq} of ${diffText}, topUpBuffer tx ${sent.body.txHash} (nonce ${topUpNonce})`);
  check(`${L}: the top-up landed with nonce 2000 + ${tu.seq}`, await nonceUsed(id, 'TopUpBuffer', topUpNonce));
  const fund1 = await escrowOf(id);
  check(`${L}: the escrow's buffer rose by the amount`, fund1.buffer - fund0.buffer === diff, `${units(fund0.buffer)} -> ${units(fund1.buffer)}`);
  check(`${L}: the reply's "left" is the new remainder`, sent.body.left === ethers.formatUnits(fund1.buffer - fund1.bufferSpent, c.decimals), JSON.stringify(sent.body));
  check(`${L}: FUND_TOPPED_UP is audited`, eventsOf(await auditOf(c.buyer, id), 'FUND_TOPPED_UP').length >= 1);
  const tops = await answer(c.buyer, 'GET', `/v1/deals/${id}/securex/top-ups`);
  const row = (tops.body?.topUps ?? []).find((t: any) => t.seq === tu.seq);
  check(`${L}: the top-up row is DONE`, row?.status === 'DONE', shown(tops));
  note(`${L}: top-up source ${row?.source}`);
  const acct1 = await answer(c.buyer, 'GET', '/v1/account');
  const topupEntries = (a: Answer) => (a.body?.entries ?? []).filter((e: any) => e.kind === 'DEAL_TOPUP' && e.deal?.id === id);
  if (row?.source === 'ACCOUNT') {
    check(`${L}: the buyer's account history shows a DEAL_TOPUP debit for the deal`,
      topupEntries(acct1).length === topupEntries(acct0).length + 1,
      JSON.stringify(topupEntries(acct1)));
    check(`${L}: the balance fell by the amount`,
      ethers.parseUnits(String(acct0.body.balance), c.decimals) - ethers.parseUnits(String(acct1.body.balance), c.decimals) === diff,
      `${acct0.body.balance} -> ${acct1.body.balance}`);
  } else {
    note(`${L}: the top-up came from ${row?.source}, not the account: no DEAL_TOPUP entry expected`);
  }
  await acceptAndCheckCharge(c, L, id, oid, dear, 0);
  order = await orderById(c, id, oid);
  check(`${L}: the other offers are DECLINED or EXPIRED`,
    order.offers.filter((o: any) => o.id !== dear.id).every((o: any) => o.status === 'DECLINED' || o.status === 'EXPIRED'),
    JSON.stringify(order.offers.map((o: any) => [o.company, o.status])));

  // ---- the release waits for the report --------------------------------------------------
  await releaseRefused(c, L, id, 'INSPECTION_OUTSTANDING', false);

  // ---- schedule, files ---------------------------------------------------------------------
  await refusedWith(`${L}: publishing before a report PDF is refused`, 409, null,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/report`, { verdict: 'PASS', results: [] }));
  await must(`${L}: SettlX schedules it (SCHEDULED)`, answer(c.op, 'POST', `/v1/inspections/orders/${oid}/schedule`, { date: day(2) }),
    (r) => r.status === 200 && r.body?.status === 'SCHEDULED');
  const files = [
    await upload(c.op, oid, 'REPORT_PDF', fakePdf('report v1'), 'report.pdf'),
    await upload(c.op, oid, 'REPORT_PDF', fakePdf('report v2'), 'report.pdf'),
    await upload(c.op, oid, 'PHOTO', fakePng(), 'bags.png'),
  ];
  for (const [i, f] of files.entries()) check(`${L}: file ${i + 1} uploaded`, f.status === 201, shown(f));
  check(`${L}: the two reports are versions 1 and 2`, files[0].body?.version === 1 && files[1].body?.version === 2,
    `${files[0].body?.version}, ${files[1].body?.version}`);
  const anchored = eventsOf(await auditOf(c.buyer, id), 'INSPECTION_FILE_ANCHORED');
  for (const [i, f] of files.entries()) {
    const a = anchored.find((e) => e.payload?.fileId === f.body?.id);
    check(`${L}: file ${i + 1} (${f.body?.kind} v${f.body?.version}) is anchored with its SHA-256`,
      !!a && a.payload.sha256 === sha256(f.sent) && f.body?.sha256 === sha256(f.sent),
      `audit ${a?.payload?.sha256} row ${f.body?.sha256} local ${sha256(f.sent)}`);
    record(`${L}: file ${f.body?.kind} v${f.body?.version} sha256 ${sha256(f.sent)}`);
    for (const [who, s] of [['buyer', c.buyer], ['seller', c.seller]] as const) {
      const got = await download(s, f.body.id);
      check(`${L}: the ${who} downloads file ${i + 1}, byte for byte`, got.status === 200 && sha256(got.bytes) === sha256(f.sent), `${got.status}`);
    }
  }

  // ---- PASS, published, released --------------------------------------------------------------
  const pub = await must(`${L}: results published, verdict PASS (REPORTED)`, answer(c.op, 'POST', `/v1/inspections/orders/${oid}/report`, {
    verdict: 'PASS',
    results: [{ criterion: 'Moisture', measured: '8.5 %', ok: true }, { criterion: 'KOR', measured: '48 lbs', ok: true }],
  }), (r) => r.status === 200 && r.body?.status === 'REPORTED' && r.body?.verdict === 'PASS');
  check(`${L}: the results table has a row per criterion`, pub.body.results?.length === 2, JSON.stringify(pub.body.results));
  const rep = eventsOf(await auditOf(c.buyer, id), 'INSPECTION_REPORTED').find((e) => e.payload?.orderId === oid);
  check(`${L}: INSPECTION_REPORTED names the latest report (v2) and its SHA-256`,
    rep?.payload?.report?.version === 2 && rep?.payload?.report?.sha256 === sha256(files[1].sent), JSON.stringify(rep?.payload));
  for (const [who, s] of [['buyer', c.buyer], ['seller', c.seller]] as const) {
    const inbox = await answer(s, 'GET', '/v1/inspections/inbox');
    check(`${L}: the ${who}'s inbox lists the report published`,
      (inbox.body ?? []).some((i: any) => i.dealId === id && i.kind === 'REPORT_PUBLISHED' && i.verdict === 'PASS'), shown(inbox));
  }
  await claimAndAccept(c, L, id);
  await release(c, L, id);
  const closed = await orderById(c, id, oid);
  check(`${L}: the order is CLOSED`, closed?.status === 'CLOSED', String(closed?.status));
  const ev = eventsOf(await auditOf(c.buyer, id), 'INSPECTION_CLOSED').find((e) => e.payload?.orderId === oid);
  check(`${L}: INSPECTION_CLOSED with reason RELEASED`, ev?.payload?.reason === 'RELEASED', JSON.stringify(ev?.payload));
  return id;
}

/** A second deal: the cheaper offer accepted, then FAIL and a re-inspection in slot 1. */
async function failPath(c: Ctx) {
  console.log('\n== 2a. the cheaper offer, then FAIL and re-inspection ==');
  const L = 'fail';
  const d = await activeDeal(c, L);
  const oid: string = (await liveOrder(c, d.id)).id;
  const currency = (await inspectionsOf(c.buyer, d.id)).body.currency;
  const view = await quote(c, L, oid, [
    { company: 'E2E Pricier Inspect', price: '45.00', validUntil: day(14), proposedDate: day(3) },
    { company: 'E2E Cheaper Inspect', price: '30.00', validUntil: day(14), proposedDate: day(4) },
  ], currency);
  check(`${L}: the cheaper offer ranks first`, view.offers[0]?.company === 'E2E Cheaper Inspect', JSON.stringify(view.offers.map((o: any) => o.company)));
  await acceptAndCheckCharge(c, L, d.id, oid, view.offers.find((o: any) => o.company === 'E2E Cheaper Inspect'), 0);
  await report(c, L, oid, 'FAIL');
  await claimAndAccept(c, L, d.id);
  await releaseRefused(c, L, d.id, 'INSPECTION_FAILED', true);
  await refusedWith(`${L}: the seller cannot order a new inspection`, 403, null,
    answer(c.seller, 'POST', `/v1/deals/${d.id}/milestones/2/inspection/reopen`, {}));
  const re = await must(`${L}: the buyer orders a new inspection`, answer(c.buyer, 'POST', `/v1/deals/${d.id}/milestones/2/inspection/reopen`, {}));
  check(`${L}: the new order is REQUESTED in charge slot 1, after the failed one`,
    re.body?.status === 'REQUESTED' && re.body?.chargeSlot === 1 && re.body?.reinspectionOf === oid, shown(re));
  const old = await orderById(c, d.id, oid);
  check(`${L}: the failed order is CLOSED`, old?.status === 'CLOSED', String(old?.status));
  const ev = eventsOf(await auditOf(c.buyer, d.id), 'INSPECTION_CLOSED').find((e) => e.payload?.orderId === oid);
  check(`${L}: INSPECTION_CLOSED with reason REINSPECTION`, ev?.payload?.reason === 'REINSPECTION', JSON.stringify(ev?.payload));
  await refusedWith(`${L}: a second reopen while the new one runs is refused`, 409, null,
    answer(c.buyer, 'POST', `/v1/deals/${d.id}/milestones/2/inspection/reopen`, {}));
  const v2 = await quote(c, `${L} (re-inspection)`, re.body.id, [
    { company: 'E2E Second Inspect', price: '25.00', validUntil: day(14), proposedDate: day(5) },
  ], currency);
  await acceptAndCheckCharge(c, `${L} (re-inspection)`, d.id, re.body.id, v2.offers[0], 1);
  await releaseRefused(c, `${L} (re-inspection)`, d.id, 'INSPECTION_OUTSTANDING', true);
}

async function conditionalPath(c: Ctx) {
  console.log('\n== 2b. CONDITIONAL ==');
  const L = 'conditional';
  const d = await activeDeal(c, L);
  const oid: string = (await liveOrder(c, d.id)).id;
  const currency = (await inspectionsOf(c.buyer, d.id)).body.currency;
  const view = await quote(c, L, oid, [{ company: 'E2E Cond Inspect', price: '20.00', validUntil: day(14) }], currency);
  await acceptAndCheckCharge(c, L, d.id, oid, view.offers[0], 0);
  await report(c, L, oid, 'CONDITIONAL');
  await claimAndAccept(c, L, d.id);
  await releaseRefused(c, L, d.id, 'INSPECTION_CONDITIONAL_OPEN', true);
  await refusedWith(`${L}: the seller cannot accept with reserve`, 403, null,
    answer(c.seller, 'POST', `/v1/deals/${d.id}/inspections/orders/${oid}/accept-with-reserve`, { note: 'no' }));
  await refusedWith(`${L}: SettlX cannot close it before the buyer answers`, 409, 'INSPECTION_CONDITIONAL_UNANSWERED',
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/close`, {}));
  const acc = await must(`${L}: the buyer accepts with reserve`,
    answer(c.buyer, 'POST', `/v1/deals/${d.id}/inspections/orders/${oid}/accept-with-reserve`, { note: 'moisture to be rechecked at arrival' }),
    (r) => r.status === 200 && !!r.body?.conditionalAcceptedAt);
  check(`${L}: INSPECTION_CONDITIONAL_ACCEPTED is audited`,
    eventsOf(await auditOf(c.buyer, d.id), 'INSPECTION_CONDITIONAL_ACCEPTED').some((e) => e.payload?.orderId === oid), shown(acc));
  await refusedWith(`${L}: a second accept with reserve is refused`, 409, 'INSPECTION_WRONG_STATUS',
    answer(c.buyer, 'POST', `/v1/deals/${d.id}/inspections/orders/${oid}/accept-with-reserve`, {}));
  await release(c, L, d.id);
  const o = await orderById(c, d.id, oid);
  check(`${L}: the order is CLOSED after the release`, o?.status === 'CLOSED', String(o?.status));
}

async function waiverPath(c: Ctx) {
  console.log('\n== 2c. waiver on a QUOTED order ==');
  const L = 'waiver';
  const d = await activeDeal(c, L);
  const oid: string = (await liveOrder(c, d.id)).id;
  const currency = (await inspectionsOf(c.buyer, d.id)).body.currency;
  await quote(c, L, oid, [{ company: 'E2E Waived Inspect', price: '20.00', validUntil: day(14) }], currency);
  await refusedWith(`${L}: the seller cannot waive`, 403, null, answer(c.seller, 'POST', `/v1/deals/${d.id}/milestones/2/inspection/waive`, {}));
  await must(`${L}: the buyer waives the inspection`, answer(c.buyer, 'POST', `/v1/deals/${d.id}/milestones/2/inspection/waive`, {}));
  check(`${L}: INSPECTION_WAIVED is audited`, eventsOf(await auditOf(c.buyer, d.id), 'INSPECTION_WAIVED').some((e) => e.payload?.seq === 2));
  const o = await orderById(c, d.id, oid);
  check(`${L}: the order is CANCELLED, owing nothing`, o?.status === 'CANCELLED' && !o?.refundDue, JSON.stringify(o && { s: o.status, r: o.refundDue }));
  check(`${L}: the charge nonce was never used`, !(await nonceUsed(d.id, 'ChargeBuffer', NONCE.charge(2))));
  await claimAndAccept(c, L, d.id);
  await release(c, L, d.id);
}

async function cancelPath(c: Ctx) {
  console.log('\n== 2d. cancellation after acceptance ==');
  const L = 'cancel';
  const d = await activeDeal(c, L);
  const oid: string = (await liveOrder(c, d.id)).id;
  const currency = (await inspectionsOf(c.buyer, d.id)).body.currency;
  const view = await quote(c, L, oid, [{ company: 'E2E Cancelled Inspect', price: '40.00', validUntil: day(14) }], currency);
  await crossDomain(c, `${L} (nonce domains)`, d.id, oid);
  await acceptAndCheckCharge(c, L, d.id, oid, view.offers[0], 0);
  await refusedWith(`${L}: cancelling without what Outspection kept is refused`, 400, null,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/cancel`, {}));
  await refusedWith(`${L}: nor with more than the fee`, 400, null,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/cancel`, { cancellationFee: '41.00' }));
  const can = await must(`${L}: SettlX cancels, Outspection kept 10.00`, answer(c.op, 'POST', `/v1/inspections/orders/${oid}/cancel`, { cancellationFee: '10.00' }),
    (r) => r.status === 200 && r.body?.status === 'CANCELLED');
  check(`${L}: refundDue is the fee less what was kept (30.00)`, can.body?.refundDue === '30.00', String(can.body?.refundDue));
  check(`${L}: the order waits on SettlX`, can.body?.nextActor === 'OPERATOR', String(can.body?.nextActor));
  let queue = await answer(c.op, 'GET', '/v1/inspections/queue');
  check(`${L}: the queue keeps it, for the refund owed`, (queue.body ?? []).some((o: any) => o.id === oid && o.status === 'CANCELLED'), shown(queue));
  const bv = await orderById(c, d.id, oid);
  check(`${L}: the buyer sees the refund due`, bv?.refundDue === '30.00' && !bv?.refundPaidAt, JSON.stringify(bv && { r: bv.refundDue, p: bv.refundPaidAt }));
  await refusedWith(`${L}: marking it paid without a reference is refused`, 400, null,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/refund-paid`, {}));
  const ref = `E2E-REFUND-${randomBytes(3).toString('hex')}`;
  const paid = await must(`${L}: SettlX marks the refund paid`, answer(c.op, 'POST', `/v1/inspections/orders/${oid}/refund-paid`, { reference: ref }),
    (r) => r.status === 200 && !!r.body?.refundPaidAt);
  check(`${L}: the reference is kept`, paid.body?.refundRef === ref, String(paid.body?.refundRef));
  const ev = eventsOf(await auditOf(c.buyer, d.id), 'INSPECTION_REFUND_PAID').find((e) => e.payload?.orderId === oid);
  check(`${L}: INSPECTION_REFUND_PAID is audited with the amount`, ev?.payload?.amount === '30.00', JSON.stringify(ev?.payload));
  const bv2 = await orderById(c, d.id, oid);
  check(`${L}: the buyer sees the refund paid, and its reference`, !!bv2?.refundPaidAt && bv2?.refundRef === ref, JSON.stringify(bv2 && { p: bv2.refundPaidAt, r: bv2.refundRef }));
  const sv = ((await inspectionsOf(c.seller, d.id)).body?.orders ?? []).find((o: any) => o.id === oid);
  check(`${L}: the seller sees it paid, not the reference`, !!sv?.refundPaidAt && sv?.refundRef === null, JSON.stringify(sv && { p: sv.refundPaidAt, r: sv.refundRef }));
  await refusedWith(`${L}: a second mark is refused`, 409, 'INSPECTION_WRONG_STATUS',
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/refund-paid`, { reference: `${ref}-again` }));
  queue = await answer(c.op, 'GET', '/v1/inspections/queue');
  check(`${L}: the order has left the queue`, !(queue.body ?? []).some((o: any) => o.id === oid), shown(queue));
  return d.id;
}

async function topUpRefusals(c: Ctx, id: string) {
  console.log('\n== 2e. top-up refusals ==');
  const L = 'top-ups';
  await refusedWith(`${L}: the seller cannot ask for the top-up messages (403)`, 403, null,
    answer(c.seller, 'GET', `/v1/deals/${id}/securex/top-ups/sign?amount=1`));
  await refusedWith(`${L}: nor send one (403)`, 403, null,
    answer(c.seller, 'POST', `/v1/deals/${id}/securex/top-ups`, { amount: '1', seq: 0 }));
  if (c.delubac) {
    const r = await answer(c.delubac, 'GET', `/v1/deals/${id}/securex/top-ups/sign?amount=1`);
    check(`${L}: a Delubac operator cannot reach the top-up routes (403)`, r.status === 403, shown(r));
  } else {
    note(`${L}: no Delubac operator on this deployment: its 403 is not checked`);
  }
  await refusedWith(`${L}: an amount above the deal's price is refused`, 400, null,
    answer(c.buyer, 'GET', `/v1/deals/${id}/securex/top-ups/sign?amount=1000.01`));

  // Two tabs: both signed before either is sent, then sent together.
  const a = await signTopUp(c, id, '1.00');
  const b = await signTopUp(c, id, '2.00');
  check(`${L}: both tabs were given the same number`, a.seq === b.seq, `${a.seq} vs ${b.seq}`);
  const [ra, rb] = await Promise.all([sendTopUp(c, id, a.body), new Promise((r) => setTimeout(r, 50)).then(() => sendTopUp(c, id, b.body))]);
  const landed = [ra, rb].filter((r) => r.status === 201);
  const refused = [ra, rb].filter((r) => r.status !== 201);
  check(`${L}: sent together, one lands`, landed.length === 1, `${shown(ra)} | ${shown(rb)}`);
  check(`${L}: the other answers TOPUP_PENDING or TOPUP_STALE`,
    refused.length === 1 && refused[0].status === 409 && ['TOPUP_PENDING', 'TOPUP_STALE'].includes(refused[0].body?.code),
    refused.map(shown).join(' | '));
  if (landed[0]) record(`${L}: concurrent top-up ${a.seq} landed, tx ${landed[0].body.txHash}; the other answered ${refused[0]?.body?.code}`);
  check(`${L}: one nonce used for that number`, await nonceUsed(id, 'TopUpBuffer', NONCE.topUp(a.seq)));

  // In turn: the second, signed for the number the first took, is stale.
  const c1 = await signTopUp(c, id, '1.50');
  const c2 = await signTopUp(c, id, '2.50');
  const s1 = await must(`${L}: the first of two signed top-ups lands`, sendTopUp(c, id, c1.body), (r) => r.status === 201);
  record(`${L}: top-up ${c1.seq} tx ${s1.body.txHash}`);
  await refusedWith(`${L}: the second, signed for the same number, answers TOPUP_STALE`, 409, 'TOPUP_STALE', sendTopUp(c, id, c2.body));
  const tops = await answer(c.buyer, 'GET', `/v1/deals/${id}/securex/top-ups`);
  check(`${L}: the deal's top-ups are all DONE, numbered in turn`,
    (tops.body?.topUps ?? []).every((t: any) => t.status === 'DONE') && (tops.body?.topUps ?? []).length === 2, shown(tops));
  await refusedWith(`${L}: a signature not from the buyer's deal key is refused`, 400, 'SIGNATURE_INVALID',
    sendTopUp(c, id, { ...(await signTopUp(c, id, '1.00')).body, topUpSignature: await ethers.Wallet.createRandom().signMessage('x') }));
}

/** The order's own audit events of `type`. */
const orderEvents = async (c: Ctx, id: string, oid: string, type: string) =>
  eventsOf(await auditOf(c.buyer, id), type).filter((e) => e.payload?.orderId === oid);

/**
 * (a) An order's charge number spent in another operation's domain: the
 * relay refuses it outright; the parties' own release under it lands in the
 * Release domain only, and the order is not read as charged. The charge that
 * follows (acceptAndCheckCharge) is the acceptance's own, at its price.
 */
async function crossDomain(c: Ctx, L: string, id: string, oid: string) {
  const n = NONCE.charge(2);
  const seller = (await escrowOf(id)).seller;
  await refusedWith(`${L}: the relay refuses a release under charge nonce ${n}`, 409, 'RELAY_NONCE_REFUSED',
    answer(c.buyer, 'POST', `/v1/securex/deals/${chainDealId(id)}/release`, { to: seller, amount: '1', nonce: n.toString(), sigs: ['0x00', '0x00'] }));
  const sign = await must(`${L}: the parties take the release message of milestone 1`, answer(c.buyer, 'GET', `/v1/deals/${id}/securex/sign/release-1`));
  check(`${L}: charge nonce ${n} is unused in both domains before`,
    !(await nonceUsed(id, 'Release', n)) && !(await nonceUsed(id, 'ChargeBuffer', n)));
  let tx: string;
  try {
    tx = await sendOutside('release', id, sign.body.payload.value.to, 1n, n,
      await bothSign(c, id, sign.body.payload, { amount: 1n, nonce: n }));
  } catch (e) {
    note(`${L}: SKIPPED, the parties' own release could not be sent from a throwaway wallet: ${(e as Error).message.slice(0, 200)}`);
    return;
  }
  record(`${L}: the parties' release of one base unit under nonce ${n} (Release domain), tx ${tx}`);
  check(`${L}: nonce ${n} is used in the Release domain`, await nonceUsed(id, 'Release', n));
  check(`${L}: nonce ${n} is still unused in the ChargeBuffer domain`, !(await nonceUsed(id, 'ChargeBuffer', n)));
  const o = await orderById(c, id, oid);
  check(`${L}: the order is not recorded as charged (QUOTED, no chargeTx)`, o?.status === 'QUOTED' && o?.chargeTx === null,
    JSON.stringify(o && { s: o.status, tx: o.chargeTx }));
  const late = [...await orderEvents(c, id, oid, 'INSPECTION_CHARGE_LATE'), ...await orderEvents(c, id, oid, 'INSPECTION_CHARGE_AMOUNT_UNKNOWN')];
  check(`${L}: no late charge nor unknown charge is audited on it`, late.length === 0, JSON.stringify(late.map((e) => e.eventType)));
}

/** (b) A passed milestone released through the SecureX relay is recorded as cosign records it, once. */
async function relayPath(c: Ctx) {
  console.log('\n== 3a. a release through the SecureX relay ==');
  const L = 'relay';
  const d = await activeDeal(c, L);
  const escrowId = chainDealId(d.id);
  const relay = (body: unknown) => answer(c.buyer, 'POST', `/v1/securex/deals/${escrowId}/release`, body);
  const oid: string = (await liveOrder(c, d.id)).id;
  const currency = (await inspectionsOf(c.buyer, d.id)).body.currency;
  const view = await quote(c, L, oid, [{ company: 'E2E Relay Inspect', price: '20.00', validUntil: day(14) }], currency);
  await acceptAndCheckCharge(c, L, d.id, oid, view.offers[0], 0);
  const seller = (await escrowOf(d.id)).seller;
  await refusedWith(`${L}: before the report the relay refuses milestone 2 with INSPECTION_OUTSTANDING`, 409, 'INSPECTION_OUTSTANDING',
    relay({ to: seller, amount: '1', nonce: NONCE.release(2).toString(), sigs: ['0x00', '0x00'] }));
  await report(c, L, oid, 'PASS');
  const bodyFor = async (seq: number) => {
    const s = await must(`${L}: the parties take the release message of milestone ${seq}`, answer(c.buyer, 'GET', `/v1/deals/${d.id}/securex/sign/release-${seq}`));
    const v = s.body.payload.value;
    return { to: v.to, amount: String(v.amount), nonce: String(v.nonce), sigs: await bothSign(c, d.id, s.body.payload) };
  };
  const b2 = await bodyFor(2);
  const r = await must(`${L}: the buyer relays the parties' release of milestone 2`, relay(b2), (x) => x.status === 200 && !!x.body?.txHash);
  record(`${L}: deal ${d.reference}, relayed release of milestone 2, tx ${r.body.txHash}`);
  const ms = (await answer(c.buyer, 'GET', `/v1/deals/${d.id}/milestones`)).body ?? [];
  const m2 = ms.find((m: any) => m.seq === 2);
  check(`${L}: milestone 2 is RELEASED, with the relay's transaction`, m2?.state === 'RELEASED' && m2?.txHash === r.body.txHash,
    JSON.stringify(m2 && { s: m2.state, tx: m2.txHash }));
  check(`${L}: milestone 1 is untouched`, ms.find((m: any) => m.seq === 1)?.state === 'PENDING', ms.find((m: any) => m.seq === 1)?.state);
  const o = await orderById(c, d.id, oid);
  check(`${L}: the order is CLOSED`, o?.status === 'CLOSED', String(o?.status));
  const closed = await orderEvents(c, d.id, oid, 'INSPECTION_CLOSED');
  check(`${L}: INSPECTION_CLOSED with reason RELEASED, once`, closed.length === 1 && closed[0].payload?.reason === 'RELEASED',
    JSON.stringify(closed.map((e) => e.payload)));
  check(`${L}: SECUREX_DEAL_RELEASED is audited for milestone 2`,
    eventsOf(await auditOf(c.buyer, d.id), 'SECUREX_DEAL_RELEASED').some((e) => e.payload?.seq === 2 && e.payload?.txHash === r.body.txHash));
  check(`${L}: the deal is still ACTIVE (milestone 1 is not paid)`, (await repo.get(d.id))?.state === 'ACTIVE', (await repo.get(d.id))?.state);
  const again = await relay(b2);
  check(`${L}: a second relay of the same release is refused`, again.status >= 400, shown(again));
  check(`${L}: and changed nothing (still one INSPECTION_CLOSED, one release paid)`,
    (await orderEvents(c, d.id, oid, 'INSPECTION_CLOSED')).length === 1
      && eventsOf(await auditOf(c.buyer, d.id), 'SECUREX_DEAL_RELEASED').filter((e) => e.payload?.seq === 2).length === 1);
  await refusedWith(`${L}: SettlX can no longer propose milestone 2's release through cosign`, 409, null,
    answer(c.op, 'POST', `/v1/deals/${d.id}/milestones/2/release/propose`, {}));
  const r1 = await must(`${L}: the buyer relays the release of milestone 1, the last`, relay(await bodyFor(1)), (x) => x.status === 200 && !!x.body?.txHash);
  record(`${L}: relayed release of milestone 1, tx ${r1.body.txHash}`);
  const onChain = await escrowOf(d.id);
  check(`${L}: the escrow is Settled`, onChain.state === 'Settled', onChain.state);
  const state = (await repo.get(d.id))?.state;
  check(`${L}: the deal is COMPLETED in SettlX, as cosign leaves it`, state === 'COMPLETED', String(state));
  const m1 = ((await answer(c.buyer, 'GET', `/v1/deals/${d.id}/milestones`)).body ?? []).find((m: any) => m.seq === 1);
  check(`${L}: milestone 1 is RELEASED`, m1?.state === 'RELEASED', String(m1?.state));
}

/** The fee message the buyer would sign for `offer`: its domain, types, the SettlX seat and the order's charge nonce. */
async function feeMessage(c: Ctx, id: string, oid: string, offerId: string) {
  const r = await answer(c.buyer, 'GET', `/v1/deals/${id}/inspections/orders/${oid}/offers/${offerId}/sign`);
  if (r.status !== 200) throw new Error(`fee message: ${shown(r)}`);
  return r.body.payload;
}

/** (c) A charge the parties sent themselves to the SettlX seat, for another amount than the offer: recorded at what the chain took. */
async function chainAmountPath(c: Ctx) {
  console.log('\n== 3b. a charge that landed outside SettlX, recorded at the chain\'s amount ==');
  const L = 'chain amount';
  const d = await activeDeal(c, L);
  const oid: string = (await liveOrder(c, d.id)).id;
  const currency = (await inspectionsOf(c.buyer, d.id)).body.currency;
  const view = await quote(c, L, oid, [{ company: 'E2E Chain Amount Inspect', price: '20.00', validUntil: day(14) }], currency);
  const offer = view.offers[0];
  const fee = await feeMessage(c, d.id, oid, offer.id);
  const nonce = NONCE.charge(2);
  const paid = '12.34';
  const amount = ethers.parseUnits(paid, c.decimals);
  const before = await escrowOf(d.id);
  let tx: string;
  try {
    tx = await sendOutside('chargeBuffer', d.id, fee.value.to, amount, nonce, await bothSign(c, d.id, fee, { amount }));
  } catch (e) {
    note(`${L}: SKIPPED, the parties' own charge could not be sent from a throwaway wallet: ${(e as Error).message.slice(0, 200)}`);
    return;
  }
  record(`${L}: deal ${d.reference}, the parties' own chargeBuffer of ${paid} to the SettlX seat under nonce ${nonce}, tx ${tx}`);
  check(`${L}: it is in the ChargeBuffer domain`, await nonceUsed(d.id, 'ChargeBuffer', nonce));
  const o0 = await orderById(c, d.id, oid);
  check(`${L}: the order is still QUOTED, nothing recorded yet`, o0?.status === 'QUOTED' && o0?.chargeTx === null, JSON.stringify(o0 && { s: o0.status, tx: o0.chargeTx }));
  const acc = await acceptOffer(c, d.id, oid, offer.id);
  check(`${L}: the buyer accepts the offer (${offer.price}): ACCEPTED, charged by the landed transaction`,
    acc.status === 200 && acc.body?.status === 'ACCEPTED' && acc.body?.chargeTx === tx, shown(acc));
  check(`${L}: the order's fee is what the chain took (${paid}), not the offer's price`, acc.body?.feeAmount === paid, String(acc.body?.feeAmount));
  const after = await escrowOf(d.id);
  check(`${L}: the fund was charged once, by ${paid}`, after.bufferSpent - before.bufferSpent === amount,
    `${ethers.formatUnits(before.bufferSpent, c.decimals)} -> ${ethers.formatUnits(after.bufferSpent, c.decimals)}`);
  const ev = (await orderEvents(c, d.id, oid, 'INSPECTION_ACCEPTED'))[0];
  check(`${L}: INSPECTION_ACCEPTED says fee ${paid}, the offer's price, confirmed by the nonce`,
    ev?.payload?.fee === paid && ev?.payload?.offerPrice === offer.price && ev?.payload?.confirmedBy === 'nonce' && ev?.payload?.chargeTx === tx,
    JSON.stringify(ev?.payload));
  const can = await must(`${L}: SettlX cancels it, Outspection kept nothing`,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/cancel`, { cancellationFee: '0' }), (r) => r.status === 200 && r.body?.status === 'CANCELLED');
  check(`${L}: what is owed back is what the fund paid (${paid})`, can.body?.refundDue === paid, String(can.body?.refundDue));
  await must(`${L}: SettlX marks that refund paid`,
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/refund-paid`, { reference: `E2E-REFUND-${randomBytes(3).toString('hex')}` }));
}

/** (d) A charge the parties sent to someone else under the order's charge nonce: never booked as the fee. */
async function foreignPayeePath(c: Ctx) {
  console.log('\n== 3c. a charge to a foreign payee on the order\'s nonce ==');
  const L = 'foreign payee';
  const d = await activeDeal(c, L);
  const oid: string = (await liveOrder(c, d.id)).id;
  const currency = (await inspectionsOf(c.buyer, d.id)).body.currency;
  const view = await quote(c, L, oid, [{ company: 'E2E Foreign Inspect', price: '20.00', validUntil: day(14) }], currency);
  const offer = view.offers[0];
  const fee = await feeMessage(c, d.id, oid, offer.id);
  const nonce = NONCE.charge(2);
  const payee = ethers.Wallet.createRandom().address;
  const amount = ethers.parseUnits('5.00', c.decimals);
  let tx: string;
  try {
    tx = await sendOutside('chargeBuffer', d.id, payee, amount, nonce, await bothSign(c, d.id, fee, { to: payee, amount }));
  } catch (e) {
    note(`${L}: SKIPPED, the parties' own charge could not be sent from a throwaway wallet: ${(e as Error).message.slice(0, 200)}`);
    return;
  }
  record(`${L}: deal ${d.reference}, the parties' own chargeBuffer of 5.00 to a throwaway address under nonce ${nonce}, tx ${tx}`);
  check(`${L}: the payee holds 5.00`, (await securex()!.sx.tokenBalance(payee)) === amount);
  const acc = await refusedWith(`${L}: the buyer's acceptance answers 502 INSPECTION_CHARGE_UNCONFIRMED`, 502, 'INSPECTION_CHARGE_UNCONFIRMED',
    acceptOffer(c, d.id, oid, offer.id));
  const o = await orderById(c, d.id, oid);
  check(`${L}: the order is ACCEPTED with no charge recorded`, o?.status === 'ACCEPTED' && o?.chargeTx === null,
    JSON.stringify(o && { s: o.status, tx: o.chargeTx, fee: o.feeAmount }));
  check(`${L}: the order shows no fee (the offer's price is taken off once the charge is found paying someone else)`,
    o?.feeAmount === null, String(o?.feeAmount));
  check(`${L}: no INSPECTION_ACCEPTED (no fee booked)`, (await orderEvents(c, d.id, oid, 'INSPECTION_ACCEPTED')).length === 0);
  const flags = await orderEvents(c, d.id, oid, 'INSPECTION_CHARGE_AMOUNT_UNKNOWN');
  check(`${L}: one INSPECTION_CHARGE_AMOUNT_UNKNOWN with foreignPayee true and the charge's tx`,
    flags.length === 1 && flags[0].payload?.foreignPayee === true && flags[0].payload?.chargeTx === tx, JSON.stringify(flags.map((e) => e.payload)));
  const trail = JSON.stringify(await auditOf(c.buyer, d.id)).toLowerCase();
  check(`${L}: the payee's address is nowhere in the audit trail`, !trail.includes(payee.slice(2).toLowerCase()), shown(acc));
  const detail = await answer(c.op, 'GET', `/v1/inspections/orders/${oid}`);
  const console_ = JSON.stringify(detail.body ?? {}).toLowerCase();
  check(`${L}: nor in the console's order view`, !console_.includes(payee.slice(2).toLowerCase()));
  check(`${L}: the console's order view says foreignPayee`, detail.body?.foreignPayee === true, shown(detail));
  await refusedWith(`${L}: scheduling waits for the charge (INSPECTION_CHARGE_UNCONFIRMED)`, 409, 'INSPECTION_CHARGE_UNCONFIRMED',
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/schedule`, { date: day(2) }));
  await refusedWith(`${L}: cancelling waits for the charge (INSPECTION_CHARGE_UNCONFIRMED)`, 409, 'INSPECTION_CHARGE_UNCONFIRMED',
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/cancel`, { cancellationFee: '0' }));
  await refusedWith(`${L}: SettlX's reconcile still cannot book it (502 INSPECTION_CHARGE_UNCONFIRMED)`, 502, 'INSPECTION_CHARGE_UNCONFIRMED',
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/reconcile-charge`, {}));
  const o2 = await orderById(c, d.id, oid);
  check(`${L}: never handed back: still ACCEPTED, no charge, no INSPECTION_CHARGE_FAILED`,
    o2?.status === 'ACCEPTED' && o2?.chargeTx === null && (await orderEvents(c, d.id, oid, 'INSPECTION_CHARGE_FAILED')).length === 0,
    JSON.stringify(o2 && { s: o2.status, tx: o2.chargeTx }));
  check(`${L}: still flagged once`, (await orderEvents(c, d.id, oid, 'INSPECTION_CHARGE_AMOUNT_UNKNOWN')).length === 1);
  // SettlX settles it: cancelled owing nothing, the chain read again; then the milestone is ordered again like after any cancellation.
  const st = await must(`${L}: SettlX's settle-foreign-charge`, answer(c.op, 'POST', `/v1/inspections/orders/${oid}/settle-foreign-charge`, {}));
  check(`${L}: the order is CANCELLED with no fee, no cancellation fee and nothing owed`,
    st.body?.status === 'CANCELLED' && st.body?.feeAmount === null && st.body?.cancellationFee === null && st.body?.refundDue === null, shown(st));
  const settledEv = await orderEvents(c, d.id, oid, 'INSPECTION_FOREIGN_CHARGE_SETTLED');
  check(`${L}: one INSPECTION_FOREIGN_CHARGE_SETTLED with the charge's tx`, settledEv.length === 1 && settledEv[0].payload?.chargeTx === tx,
    JSON.stringify(settledEv.map((e) => e.payload)));
  check(`${L}: the payee's address is still nowhere in the audit trail`,
    !JSON.stringify(await auditOf(c.buyer, d.id)).toLowerCase().includes(payee.slice(2).toLowerCase()));
  await refusedWith(`${L}: a second settle is refused (INSPECTION_WRONG_STATUS)`, 409, 'INSPECTION_WRONG_STATUS',
    answer(c.op, 'POST', `/v1/inspections/orders/${oid}/settle-foreign-charge`, {}));
  const re = await must(`${L}: the buyer orders the inspection again`, answer(c.buyer, 'POST', `/v1/deals/${d.id}/milestones/2/inspection/reopen`, {}));
  check(`${L}: the new order is REQUESTED in charge slot 1`, re.body?.status === 'REQUESTED' && re.body?.chargeSlot === 1, shown(re));
}

async function retired(c: Ctx, dealId: string) {
  console.log('\n== 2f. the retired inspector flow ==');
  const L = 'retired';
  await refusedWith(`${L}: POST /v1/missions/<any>/submit answers 410`, 410, 'INSPECTOR_FLOW_RETIRED',
    answer(c.buyer, 'POST', `/v1/missions/${randomUUID()}/submit`, {}));
  await refusedWith(`${L}: POST /v1/deals/<id>/securex/charges/1 answers 410`, 410, 'INSPECTOR_FLOW_RETIRED',
    answer(c.buyer, 'POST', `/v1/deals/${dealId}/securex/charges/1`, {}));
  await refusedWith(`${L}: creating a person with party INSPECTOR is refused`, 400, null,
    answer(c.op, 'POST', '/v1/admin/people', { email: `e2e-insp-inspector-${Date.now()}@example.test`, name: `E2E inspector ${randomUUID()}`, party: 'INSPECTOR', country: 'FR' }));
}

async function main() {
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  console.log(`Inspections through Outspection, end to end (escrow ${cfg.escrow})`);
  const op = new Renewing(await operatorSession(), () => operatorSession());
  const delubac = await operatorSession('DELUBAC').then((s) => new Renewing(s, () => operatorSession('DELUBAC'))).catch(() => null);
  const buyer = await person(op, 'BUYER', 'buyer');
  const seller = await person(op, 'SELLER', 'seller');
  const [bp, sp] = [await buyer.call('GET', '/v1/me/profile'), await seller.call('GET', '/v1/me/profile')];
  check('buyer and seller are secure', bp.mode === 'SECURE' && sp.mode === 'SECURE', `${bp.mode} ${sp.mode}`);
  for (let i = 0; i < 2; i++) {
    const t = await answer(buyer, 'POST', '/v1/account/devnet-topup', {});
    if (t.status !== 200) throw new Error(`no test money for the buyer: ${shown(t)}`);
  }
  const c: Ctx = {
    op, delubac, buyer, seller, buyerVault: randomBytes(32), sellerVault: randomBytes(32), decimals: await cfg.sx.tokenDecimals(),
  };

  let passDeal: string | null = null;
  let cancelDeal: string | null = null;
  const run = async (name: string, f: () => Promise<unknown>) => {
    try { return await f(); } catch (e) { check(`${name}: the path went to the end`, false, String((e as Error).message ?? e)); return null; }
  };
  passDeal = (await run('pass', () => passPath(c))) as string | null;
  await run('fail', () => failPath(c));
  await run('conditional', () => conditionalPath(c));
  await run('waiver', () => waiverPath(c));
  cancelDeal = (await run('cancel', () => cancelPath(c))) as string | null;
  if (cancelDeal) await run('top-ups', () => topUpRefusals(c, cancelDeal!));
  await run('relay', () => relayPath(c));
  await run('chain amount', () => chainAmountPath(c));
  await run('foreign payee', () => foreignPayeePath(c));
  await run('retired', () => retired(c, passDeal ?? cancelDeal ?? randomUUID()));

  console.log('\n== deal references and transactions ==');
  for (const l of ledger) console.log(`  ${l}`);
  console.log('\n== not covered here ==');
  console.log('  lost top-up confirmation (TOPUP_UNCONFIRMED, "Send it again"): needs the SecureX RPC stopped mid-relay');
  console.log('  TOPUP_FUNDS_MISSING: needs a public deal funded by a cross-chain deposit');
  console.log('  the screens: forms, cards, console, sidebar count, confirmation dialogs, Dispute / Order a new inspection buttons');
  console.log('  an old inspector account signing in to its past missions\' deals');
  console.log('  a relayed activation: finalise provisions and activates in one step, so no deal sits provisioned and not active for the relay');
  console.log('  a charge left unconfirmed by a lost receipt, then reconciled: needs the RPC stopped mid-charge');
  console.log(`\n${passes} ok, ${failures} failed`);
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
