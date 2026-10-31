import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { and, eq } from 'drizzle-orm';
import { API, Session, dealWallet, operatorSession, registerKey, signStep } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { securex } from './securex.service';
import { amountsOf, chainDealId } from './securex/actions';
import { db, schema } from './db/client';
import { arrivalAmounts, baseToMoney, centUnit, centsText, fiatWireAmount, moneyToBase, wireOrderAmounts } from './fiat/amounts';
import { bankOrigin } from './fiat/banks';
import { SYSTEM_SENT } from './fiat/payouts';

/**
 * Platform modes, part C, end to end: public fiat deals on the devnet, through
 * the real routes, with the running service's fiat pass issuing, collecting,
 * burning and issuing again.
 *
 *   tsx src/e2e-public-fiat.ts
 *
 *   1  the admin list: EUR held by Delubac with its mirror token; CHF listed
 *      without a token is not offered (a CHF deal is refused), then removed.
 *   2  a public EUR deal of 1000.00 (60/40) between two fiat users with
 *      verified EUR accounts: the public fee (1%), stamped with Delubac;
 *      accepted with the payout permit; no deposit, no transfer request.
 *   3  the buyer opens the wire (refund permit): the amount, an SXW-
 *      reference; "I've sent it".
 *   4  SettlX cannot confirm (NOT_THIS_BANK); Delubac confirms it in two
 *      parts, the same bank reference twice refused; the buyer's deal address
 *      holds both arrivals less 0.2% in mEUR.
 *   5  an over-payment arrives; the buyer approves funding: ACTIVE, escrow in mEUR.
 *   6  the over-payment comes back as a REFUND/OVERPAYMENT wire order, sent, burned.
 *   7  milestone 1 paid as a PAYOUT order: sent, returned (issued again,
 *      HELD/RETURNED), refused while held, the seller's account edited and
 *      verified again, QUEUED, sent again, burned.
 *   8  milestone 2 and the unused buffer: sent, burned; COMPLETED; no account entry.
 *   9  a deal cancelled before funding: its arrival refunded (REFUND), sent,
 *      burned; an arrival on it afterwards is refused (WIRE_NOT_EXPECTED).
 *  10  an unmatched wire: recorded, returned, not returned twice.
 *  11  custody: E0 reported at the start (difference 0.00), every bank
 *      movement of this run summed, the final expected balance equal to E0 +
 *      movements and reported (difference 0.00), the tokens in circulation
 *      equal to the Issuer's backing under bank:DELUBAC.
 *
 * Every amount is computed with fiat/amounts.ts, never typed in (the over-
 * payment and the unmatched wire are inputs). Each run uses fresh users and
 * bank references `E2E-<run>-<n>`, so it can be run again.
 *
 * Step-up: the bank's routes (arrival, sent, returned) and the buyer's
 * finalise and cancel take a passkey ceremony from whoever holds one. As in
 * e2e-public-crypto.ts, this script relies on the service's `grace` step-up
 * for subjects without a passkey: the customers here have none, and the
 * DELUBAC operator operatorSession() picks must have none either (checked
 * before anything moves). Funding is therefore proposed by SettlX and
 * executed by the buyer, as in the crypto script.
 *
 * Run ON THE HOST, against the running service, with the service's .env:
 *
 *   node_modules/.bin/dotenv -e .env -- node_modules/.bin/tsx src/e2e-public-fiat.ts
 *
 * Exits non-zero on any failed check.
 */

const TOTAL = '1000.00';
/** What arrives beyond what the wire asks: comes back as OVERPAYMENT. An input, not a computed amount. */
const EXTRA = '2.50';
/** The deal cancelled before funding: what its buyer wired. An input. */
const CANCEL_WIRE = '300.00';
/** A wire matching no deal. An input. */
const UNMATCHED = '42.00';
const minutes = (v: string | undefined, d: number) => (v ? Number(v) : d * 60_000);
const ROW_WAIT_MS = minutes(process.env.E2E_ROW_WAIT_MS, 10);

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

/** The raw answer, for checking refusals by status and code rather than by message. */
async function answer(s: Session | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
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
  return { status: res.status, body: parsed };
}

async function refusedWith(what: string, status: number, code: string | null, p: Promise<{ status: number; body: any }>) {
  const r = await p;
  check(what, r.status === status && (code === null || r.body?.code === code), `${r.status} ${JSON.stringify(r.body)}`);
  return r;
}

/** Poll `fn` every 5 s until `ok`, or until `ms` has passed: then the last value, and `timedOut`. */
async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<{ value: T; timedOut: boolean }> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (ok(value)) return { value, timedOut: false };
    if (Date.now() > end) return { value, timedOut: true };
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/**
 * A session renewed before it can expire: a run is longer than an operator
 * session (15 min). Renewed through the same helper that made it, every RENEW_MS.
 */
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

/** A customer made by SettlX (no signup limit), signed in, KYC approved, public. */
async function person(op: Session, party: 'BUYER' | 'SELLER', tag: string): Promise<Session> {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-fiat-${tag}-${suffix}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E fiat ${tag} ${suffix}`, party, country: 'FR' });
  const s = new Renewing(await login(email, made.password, made.userId), () => login(email, made.password, made.userId));
  const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Fiat Trading', countryCode: 'FR', documentType: 'passport' });
  await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-public-fiat.ts' });
  const profile = await s.call('GET', '/v1/me/profile');
  if (profile.mode !== 'PUBLIC') await op.call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: 'public' });
  return s;
}

interface Account { id: string; holderName: string; accountNumber: string; updatedAt: string }

/** A public fiat user with a verified EUR account of their own, as e2e-modes' fiat section makes them. */
async function fiatPerson(op: Session, party: 'BUYER' | 'SELLER', tag: string): Promise<{ s: Session; account: Account }> {
  const s = await person(op, party, tag);
  await s.call('PUT', '/v1/me/rails', { rails: 'FIAT' });
  const holderName = `E2E Fiat ${tag} ${randomBytes(3).toString('hex')}`;
  const accountNumber = `FR76${Date.now()}${randomBytes(4).toString('hex').toUpperCase()}`;
  const made = await s.call('POST', '/v1/me/bank-accounts', { holderName, accountNumber, currency: 'EUR' });
  const verified = await op.call('POST', `/v1/admin/bank-accounts/${made.id}/verify`, { updatedAt: made.updatedAt });
  return { s, account: { id: made.id, holderName, accountNumber, updatedAt: verified.updatedAt ?? made.updatedAt } };
}

const DEAL = {
  totalAmount: TOTAL, buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
  assetDescription: 'E2E public fiat cashew, 1 t',
};
const createDeal = (buyer: Session, sellerId: string, extra: Record<string, unknown>) =>
  answer(buyer, 'POST', '/v1/deals', { ...DEAL, sellerId, ...extra });

async function submit(buyer: Session, dealId: string, milestones = [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }]) {
  await buyer.call('PUT', `/v1/deals/${dealId}/milestones`, { milestones });
  await buyer.call('POST', `/v1/deals/${dealId}/submit`);
}

/** The return permit's payload signed with the party's deal key: the seller's payout permit, the buyer's refund permit. */
async function permitOf(s: Session, vault: Uint8Array, dealId: string, kind: 'PAYOUT' | 'REFUND') {
  const p = await s.call('GET', `/v1/deals/${dealId}/securex/return-permit`);
  check(`the ${kind === 'PAYOUT' ? 'seller' : 'buyer'} is asked for a ${kind.toLowerCase()} permit`, p.needed === true && p.kind === kind,
    JSON.stringify({ needed: p.needed, kind: p.kind }));
  const w = await dealWallet(vault, dealId);
  return { signature: await w.signTypedData(p.payload.domain, p.payload.types, p.payload.value), deadline: p.deadline };
}

/** The seller accepts to their verified account, with the activation signature and the payout permit. */
async function acceptFiat(seller: Session, dealId: string, accountId: string) {
  const vault = randomBytes(32);
  await registerKey(seller, vault, dealId);
  const { signature } = await signStep(seller, vault, dealId, 'activate');
  const payoutPermit = await permitOf(seller, vault, dealId, 'PAYOUT');
  const acc = await answer(seller, 'POST', `/v1/deals/${dealId}/accept`, { sellerBankAccountId: accountId, signature, payoutPermit });
  const after = await repo.get(dealId);
  check('the seller accepts to their verified EUR account, with the payout permit',
    acc.status === 200 && after?.state === 'ACCEPTED' && after?.sellerBankAccountId === accountId, `${acc.status} ${JSON.stringify(acc.body).slice(0, 300)}`);
  if (after?.state !== 'ACCEPTED') throw new Error('not accepted');
  return { vault, address: (await dealWallet(vault, dealId)).address };
}

/** The buyer registers their deal key and opens the deal's wire, giving the refund permit. */
async function openWire(buyer: Session, dealId: string) {
  const vault = randomBytes(32);
  const address = await registerKey(buyer, vault, dealId);
  const refundPermit = await permitOf(buyer, vault, dealId, 'REFUND');
  const w = await answer(buyer, 'POST', `/v1/deals/${dealId}/wire`, { refundPermit });
  check('the buyer opens the deal\'s wire with the refund permit', w.status === 200 && !!w.body?.expected?.id, `${w.status} ${JSON.stringify(w.body).slice(0, 300)}`);
  if (!w.body?.expected?.id) throw new Error('no expected wire');
  return { vault, address, wire: w.body };
}

type Order = Awaited<ReturnType<DealRepository['wireOrdersForDeal']>>[number];
const showOrders = (rows: Order[]) => rows.map((o) => `${o.purpose}${o.milestoneSeq ? ` m${o.milestoneSeq}` : ''}${o.reason ? ` ${o.reason}` : ''}`
  + ` ${o.gross} -> ${o.status}${o.heldReason ? `/${o.heldReason}` : ''}${o.sentBy === SYSTEM_SENT ? ' (dust)' : ''}${o.burnedAt ? ' burned' : ''}`).join('; ') || 'no orders';

/** Cents of a two-decimal figure, either sign ("-1.25" -> -125n). */
function signedCents(s: string): bigint {
  const t = String(s).trim();
  return t.startsWith('-') ? -moneyToBase(t.slice(1), 2) : moneyToBase(t, 2);
}
const signedText = (c: bigint) => (c < 0n ? `-${centsText(-c)}` : centsText(c));

async function main() {
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  const op = new Renewing(await operatorSession(), () => operatorSession());
  const dlb = new Renewing(await operatorSession('DELUBAC'), () => operatorSession('DELUBAC'));
  const run = `${Date.now().toString(36)}${randomBytes(2).toString('hex')}`.toUpperCase();
  let refN = 0;
  const nextRef = () => `E2E-${run}-${++refN}`;
  const today = () => new Date().toISOString().slice(0, 10);
  console.log(`Platform modes, part C: public fiat deals, end to end (run ${run}, deal ${TOTAL} EUR)`);

  // ---- before anything moves: step-up, the bank, the token ------------------
  // The DELUBAC operator's bank actions are step-up routes. Like the other
  // e2e scripts, this one has no passkey at the keyboard: it relies on the
  // service's grace mode for a subject with no passkey.
  const enforcement = process.env.STEP_UP_ENFORCEMENT ?? 'grace';
  const dlbSub = JSON.parse(Buffer.from(dlb.cookie.split('.')[1], 'base64url').toString()).sub as string;
  const [passkey] = await db.select({ id: schema.authenticators.id }).from(schema.authenticators)
    .where(and(eq(schema.authenticators.subjectId, dlbSub), eq(schema.authenticators.kind, 'WEBAUTHN'))).limit(1);
  const stepUpOk = enforcement === 'off' || (enforcement !== 'on' && !passkey);
  check('the bank\'s step-up routes can run without a passkey at the keyboard (grace, the DELUBAC operator has none)', stepUpOk,
    `STEP_UP_ENFORCEMENT=${enforcement}, DELUBAC operator ${dlbSub} ${passkey ? 'holds a passkey' : 'has no passkey'}`);
  if (!stepUpOk) return;
  const bank = await repo.bankPartnerByCode('DELUBAC');
  if (!bank) throw new Error('no DELUBAC bank partner on this deployment');
  const token = (await repo.fiatCurrency('EUR'))?.token;
  if (!token) throw new Error('EUR has no mirror token recorded (npm run fiat:token -- EUR)');
  const sxe = cfg.sx.withToken(token);
  const decimals = await sxe.tokenDecimals();
  const money = (units: bigint) => baseToMoney(units, decimals);
  const units = (v: bigint) => ethers.formatUnits(v, decimals);
  const netCents = (net: bigint) => net / centUnit(decimals);
  console.log(`  --   mEUR ${token}, ${decimals} decimals; Delubac ${bank.id}`);

  // ---- 11 (start): what the custody account should hold, reported -----------
  // Every bank movement this run makes, in cents: + each arrival, + the
  // unmatched wire, - its return, - net per wire sent, + net per wire returned.
  let moved = 0n;
  let e0: bigint | null = null;
  const eurRow = async () => ((await dlb.call('GET', '/v1/bank/desk')).backing ?? []).find((r: any) => r.currency === 'EUR');
  try {
    console.log('\n== custody at the start ==');
    const row = await eurRow();
    check('Delubac\'s backing check shows EUR with what the account should hold now', !!row && row.expectedNow !== null && !row.unavailable,
      JSON.stringify(row));
    if (row?.expectedNow != null) {
      e0 = signedCents(row.expectedNow);
      console.log(`  --   E0 = ${row.expectedNow} EUR (tokens in circulation ${row.tokensInCirculation})`);
      if (e0 < 0n) {
        check('E0 can be reported as a balance (not negative)', false, row.expectedNow);
        e0 = null;
      } else {
        const r = await answer(dlb, 'POST', '/v1/bank/custody', { currency: 'EUR', balance: centsText(e0), asOf: today() });
        const reported = (r.body?.backing ?? []).find((x: any) => x.currency === 'EUR');
        check('Delubac reports E0 as the custody balance: difference 0.00', r.status === 200 && reported?.difference === '0.00',
          `${r.status} ${JSON.stringify(reported ?? r.body)}`);
      }
    }
  } catch (e) {
    check('custody at the start: the checks went to the end', false, String((e as Error).message ?? e));
  }

  /** Delubac confirms an arrival on an expected wire; counted as a movement once recorded. */
  const confirm = async (wireId: string, amount: string, bankRef: string) => {
    const r = await answer(dlb, 'POST', `/v1/bank/expected/${wireId}/arrivals`, { amount, valueDate: today(), bankRef });
    if (r.status === 201) moved += moneyToBase(amount, 2);
    return r;
  };
  const waitIssued = async (arrivalId: string) => {
    const got = await waitFor(() => repo.getArrival(arrivalId), (a) => !!a?.issuedAt, ROW_WAIT_MS);
    check(`the arrival ${got.value?.bankRef ?? arrivalId} is issued to the buyer's deal address`, !got.timedOut,
      `timed out: ${JSON.stringify(got.value && { status: got.value.status, issuedAt: got.value.issuedAt })}`);
    return got.value;
  };
  /** The order on Delubac's desk, with its net (null when SecureX could not be read: a failure here). */
  const onDesk = async (o: Order) => {
    const desk = await dlb.call('GET', '/v1/bank/desk');
    const row = (desk.orders ?? []).find((x: any) => x.id === o.id);
    check(`the ${o.purpose}${o.reason ? ` ${o.reason}` : ''}${o.milestoneSeq ? ` m${o.milestoneSeq}` : ''} order is on Delubac's desk, net ${money(BigInt(o.net))}`,
      !!row && row.net !== null && row.net === money(BigInt(o.net)) && row.status === 'QUEUED',
      row ? JSON.stringify({ net: row.net, status: row.status }) : 'not on the desk');
  };
  /** Delubac marks the order sent; its net counted as leaving once recorded. */
  const markSent = async (orderId: string) => {
    const before = await repo.getWireOrder(orderId);
    const r = await answer(dlb, 'POST', `/v1/bank/wire-orders/${orderId}/sent`, { bankRef: nextRef(), sentDate: today() });
    if (r.status === 200 && before) moved -= netCents(BigInt(before.net));
    return r;
  };
  const markReturned = async (orderId: string) => {
    const before = await repo.getWireOrder(orderId);
    const r = await answer(dlb, 'POST', `/v1/bank/wire-orders/${orderId}/returned`, {});
    if (r.status === 200 && before) moved += netCents(BigInt(before.net));
    return r;
  };
  const waitBurned = async (orderId: string, what: string) => {
    const attempt = (await repo.getWireOrder(orderId))?.attempt ?? 0;
    const got = await waitFor(() => repo.getWireOrder(orderId), (o) => !!o?.burnedAt && o.attempt === attempt, ROW_WAIT_MS);
    check(`${what}: burned (attempt ${attempt})`, !got.timedOut, `timed out: ${got.value ? showOrders([got.value]) : 'no order'}`);
  };
  /** Send an order (it must be on the desk first) and wait for its burn. */
  const sendAndBurn = async (o: Order, what: string) => {
    await onDesk(o);
    const r = await markSent(o.id);
    check(`Delubac marks ${what} sent`, r.status === 200 && r.body?.status === 'SENT', `${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
    if (r.status === 200) await waitBurned(o.id, what);
  };
  const noAccountEntries = async (dealId: string, what: string) => {
    const rows = await db.select({ id: schema.accountEntries.id }).from(schema.accountEntries).where(eq(schema.accountEntries.dealId, dealId));
    check(`${what} wrote no account entry`, rows.length === 0, `${rows.length} row(s)`);
  };

  // ---- 1: the admin list --------------------------------------------------------
  try {
    console.log('\n== the bank\'s currencies ==');
    const list: any[] = await op.call('GET', '/v1/admin/fiat-currencies');
    const eur = list.find((c) => c.code === 'EUR');
    check('EUR is held by Delubac, with its mirror token, and offered',
      !!eur && eur.bankCode === 'DELUBAC' && eur.bankId === bank.id && !!eur.token && ethers.getAddress(eur.token) === ethers.getAddress(token) && eur.offered === true,
      JSON.stringify(eur));
    const chf = list.find((c) => c.code === 'CHF');
    if (chf?.token) {
      console.log(`  --   CHF has a mirror token here (${chf.token}): it stays listed, its "token missing" checks are skipped`);
    } else {
      if (chf) await op.call('DELETE', '/v1/admin/fiat-currencies/CHF');
      const added: any[] = await op.call('POST', '/v1/admin/fiat-currencies', { code: 'CHF', bankId: bank.id });
      const row = added.find((c) => c.code === 'CHF');
      check('CHF added without a token: listed with Delubac, token missing, not offered',
        !!row && row.bankCode === 'DELUBAC' && row.token === null && row.offered === false, JSON.stringify(row));
      try {
        const b = await fiatPerson(op, 'BUYER', 'chf-buyer');
        const s = await fiatPerson(op, 'SELLER', 'chf-seller');
        await refusedWith('a public CHF deal is refused: CHF is not offered', 409, 'CURRENCY_NOT_OFFERED',
          createDeal(b.s, s.s.userId!, { rail: 'FIAT', currency: 'CHF', buyerBankAccountId: b.account.id }));
      } finally {
        const after: any[] = await op.call('DELETE', '/v1/admin/fiat-currencies/CHF');
        check('and CHF is removed', !after.some((c) => c.code === 'CHF'), JSON.stringify(after.map((c) => c.code)));
      }
    }
  } catch (e) {
    check('the bank\'s currencies: the checks went to the end', false, String((e as Error).message ?? e));
  }

  // ---- 2-8: a public EUR deal, wired, funded, paid out ----------------------------
  try {
    console.log('\n== a public fiat deal, EUR, Delubac ==');
    const buyer = await fiatPerson(op, 'BUYER', 'buyer');
    const seller = await fiatPerson(op, 'SELLER', 'seller');
    const [bp, sp] = [await buyer.s.call('GET', '/v1/me/profile'), await seller.s.call('GET', '/v1/me/profile')];
    check('buyer and seller are public, on fiat rails', bp.mode === 'PUBLIC' && sp.mode === 'PUBLIC' && bp.rails === 'FIAT' && sp.rails === 'FIAT',
      `${bp.mode}/${bp.rails} ${sp.mode}/${sp.rails}`);
    const fees = await op.call('GET', '/v1/admin/fees');
    const c = await createDeal(buyer.s, seller.s.userId!, { rail: 'FIAT', currency: 'EUR', buyerBankAccountId: buyer.account.id });
    check('a public EUR deal is created', c.status === 201, `${c.status} ${JSON.stringify(c.body)}`);
    const id: string | undefined = c.body?.id;
    if (!id) throw new Error('no deal to go on with');
    let deal = await repo.get(id);
    check('stamped public, fiat, EUR, the buyer\'s refund account, Delubac',
      deal?.privacy === 'PUBLIC' && deal?.rail === 'FIAT' && deal?.currency === 'EUR' && deal?.buyerBankAccountId === buyer.account.id
        && (deal as any)?.bankId === bank.id,
      JSON.stringify(deal && { p: deal.privacy, r: deal.rail, c: deal.currency, a: deal.buyerBankAccountId, b: (deal as any).bankId }));
    check('it carries the public deal fee, 1% (the setting)', deal?.feeBps === 100 && fees.dealFeePublicBps === 100,
      `deal ${deal?.feeBps}, setting ${fees.dealFeePublicBps}`);
    await submit(buyer.s, id);
    deal = await repo.get(id);
    if (deal?.settlementChain !== 'securex') {
      check('the deal settles on SecureX (public fiat runs there only)', false, String(deal?.settlementChain));
      return;
    }
    const seller1 = await acceptFiat(seller.s, id, seller.account.id);
    await refusedWith('a deposit into the fiat deal is refused', 409, 'DEPOSIT_WRONG_CHAIN',
      answer(buyer.s, 'POST', `/v1/deals/${id}/securex/deposits`, {}));
    await refusedWith('a bank transfer request naming the deal is refused', 400, null,
      answer(buyer.s, 'POST', '/v1/transfers/bank/request', { amount: '1100', currency: 'EURC', dealId: id }));

    // ---- 3: the wire ------------------------------------------------------------
    const { total, buffer, fee, toFund } = amountsOf({ totalAmount: deal.totalAmount, feeBps: Number(deal.feeBps) }, decimals);
    const asked = fiatWireAmount(toFund, decimals);
    const opened = await openWire(buyer.s, id);
    const buyerAddr = opened.address;
    console.log(`  --   funding ${units(toFund)} (price ${units(total)} + buffer ${units(buffer)}): wire ${asked}`);
    check(`the wire asks ${asked} EUR (the funding grossed up for 0.2%, to the cent)`, opened.wire.expected.amount === asked,
      `${opened.wire.expected.amount} vs ${asked}`);
    check('with an SXW- reference', /^SXW-[0-9A-F]{8}$/.test(String(opened.wire.expected.reference)), String(opened.wire.expected.reference));
    check('to Delubac\'s account', opened.wire.bank?.name === bank.name && opened.wire.bank?.accountNumber === bank.accountNumber,
      JSON.stringify(opened.wire.bank));
    const sent = await answer(buyer.s, 'POST', `/v1/deals/${id}/wire/sent`, {});
    check('the buyer says "I\'ve sent it"', sent.status === 200 && !!sent.body?.expected?.buyerSentAt, `${sent.status} ${JSON.stringify(sent.body?.expected)}`);
    const wireId: string = opened.wire.expected.id;

    // ---- 4: two arrivals --------------------------------------------------------
    await refusedWith('a SettlX operator cannot confirm an arrival', 403, 'NOT_THIS_BANK',
      answer(op, 'POST', `/v1/bank/expected/${wireId}/arrivals`, { amount: '500.00', valueDate: today(), bankRef: `E2E-${run}-SETTLX` }));
    const first = '500.00';
    const ref1 = nextRef();
    const a1 = await confirm(wireId, first, ref1);
    check(`Delubac confirms ${first} (${ref1})`, a1.status === 201 && a1.body?.status === 'CONFIRMED', `${a1.status} ${JSON.stringify(a1.body).slice(0, 300)}`);
    if (a1.status !== 201) throw new Error('the first arrival was not recorded');
    await waitIssued(a1.body.id);
    const issued1 = arrivalAmounts(first, decimals).issued;
    const second = fiatWireAmount(toFund - issued1, decimals);
    let view = await buyer.s.call('GET', `/v1/deals/${id}/wire`);
    check(`the wire panel says ${second} is missing`, view.missingWire === second, `${view.missingWire} (missing ${view.missing}) vs ${second}`);
    // Typed in lower case: the same transaction, in its canonical form (canonicalBankRef).
    await refusedWith(`the same bank reference again is refused (${ref1.toLowerCase()})`, 409, 'ARRIVAL_ALREADY_CONFIRMED',
      answer(dlb, 'POST', `/v1/bank/expected/${wireId}/arrivals`, { amount: first, valueDate: today(), bankRef: ref1.toLowerCase() }));
    const ref2 = nextRef();
    const a2 = await confirm(wireId, second, ref2);
    check(`Delubac confirms ${second} (${ref2})`, a2.status === 201, `${a2.status} ${JSON.stringify(a2.body).slice(0, 300)}`);
    if (a2.status !== 201) throw new Error('the second arrival was not recorded');
    await waitIssued(a2.body.id);
    view = await buyer.s.call('GET', `/v1/deals/${id}/wire`);
    check('nothing is missing any more', ethers.parseUnits(String(view.missing), decimals) === 0n && view.missingWire === '0.00',
      `missing ${view.missing}, missingWire ${view.missingWire}`);
    const issued2 = arrivalAmounts(second, decimals).issued;
    const held = await sxe.tokenBalance(buyerAddr);
    console.log(`  --   issued ${issued1} + ${issued2} base units of mEUR`);
    check(`the buyer's deal address holds ${issued1} + ${issued2} base units of mEUR`, held === issued1 + issued2, `${held}`);

    // ---- 5: the over-payment, then funding -----------------------------------------
    const ref3 = nextRef();
    const a3 = await confirm(wireId, EXTRA, ref3);
    check(`Delubac confirms ${EXTRA} more (${ref3}), the over-payment`, a3.status === 201, `${a3.status} ${JSON.stringify(a3.body).slice(0, 300)}`);
    if (a3.status !== 201) throw new Error('the over-payment was not recorded');
    await waitIssued(a3.body.id);
    const issued3 = arrivalAmounts(EXTRA, decimals).issued;
    // SettlX proposes, the buyer's approval executes it (as e2e-public-crypto):
    // the executing approval is the one that takes the step-up, and the buyer has no passkey.
    await op.call('POST', `/v1/deals/${id}/finalise/propose`, {});
    const bAct = await signStep(buyer.s, opened.vault, id, 'activate');
    const bPermit = await signStep(buyer.s, opened.vault, id, 'permit');
    const fin = await answer(buyer.s, 'POST', `/v1/deals/${id}/finalise/cosign`, {
      activateSignature: bAct.signature, permitSignature: bPermit.signature, permitDeadline: bPermit.deadline,
    });
    check('the buyer approves funding (activation + permit; the refund permit given with the wire): executed',
      fin.status === 200 && fin.body?.status === 'EXECUTED', `${fin.status} ${JSON.stringify(fin.body).slice(0, 300)}`);
    const onChain = await sxe.readDeal(chainDealId(id));
    check('the deal is ACTIVE in SettlX', (await repo.get(id))?.state === 'ACTIVE', (await repo.get(id))?.state);
    check('the escrow is Active', onChain.state === 'Active', onChain.state);
    check('the escrow is in mEUR', ethers.getAddress(onChain.token) === ethers.getAddress(token), `${onChain.token} vs ${token}`);
    if (onChain.state !== 'Active') throw new Error('not activated');

    // ---- 6: the over-payment comes back ----------------------------------------------
    const leftover = issued1 + issued2 + issued3 - toFund;
    console.log(`  --   left on the buyer's address after funding: ${leftover} base units (${units(leftover)})`);
    const overOrders = (rows: Order[]) => rows.filter((o) => o.purpose === 'REFUND' && o.reason === 'OVERPAYMENT');
    const over = await waitFor(() => repo.wireOrdersForDeal(id),
      (rows) => overOrders(rows).reduce((s, o) => s + BigInt(o.gross), 0n) === leftover, ROW_WAIT_MS);
    const overRows = overOrders(over.value);
    check('what was left after funding is collected as REFUND/OVERPAYMENT wire orders to the buyer\'s account, all of it',
      !over.timedOut && overRows.every((o) => o.party === 'BUYER' && o.bankAccountId === buyer.account.id),
      over.timedOut ? `timed out: ${showOrders(over.value)}` : showOrders(overRows));
    const panel = await buyer.s.call('GET', `/v1/deals/${id}/wire`);
    for (const o of overRows) {
      const a = wireOrderAmounts(BigInt(o.gross), decimals);
      check(`OVERPAYMENT of ${o.gross} base units: net ${money(a.net)} (wireOrderAmounts)`, BigInt(o.net) === a.net && BigInt(o.fee) === a.fee,
        `${o.net}/${o.fee} vs ${a.net}/${a.fee}`);
      if (o.sentBy === SYSTEM_SENT) {
        const shown = (panel.orders ?? []).find((x: any) => x.id === o.id);
        check('dust under a cent is kept as fee: SENT by the system, keptAsFee on the deal', o.status === 'SENT' && a.net === 0n && shown?.keptAsFee === true,
          JSON.stringify({ status: o.status, net: o.net, shown }));
        const desk = await dlb.call('GET', '/v1/bank/desk');
        check('and never on the bank desk', !(desk.orders ?? []).some((x: any) => x.id === o.id));
        await waitBurned(o.id, 'the dust');
      } else {
        await sendAndBurn(o, 'the over-payment');
      }
    }
    if (!overRows.some((o) => o.sentBy === SYSTEM_SENT)) {
      console.log('  --   no dust order: the over-payment arrived before funding, so the rounding rest went with it');
    }

    // ---- 7: milestone 1, sent, returned, sent again ----------------------------------
    const tranches = new Map<number, bigint>();
    const release = async (seq: number, executor: Session, vault: Uint8Array) => {
      await seller.s.call('POST', `/v1/deals/${id}/milestones/${seq}/claim`, {});
      await buyer.s.call('POST', `/v1/deals/${id}/milestones/${seq}/accept`, {});
      await op.call('POST', `/v1/deals/${id}/milestones/${seq}/release/propose`, {});
      await executor.call('POST', `/v1/deals/${id}/milestones/${seq}/release/cosign`, { signature: (await signStep(executor, vault, id, `release-${seq}`)).signature });
      const after = await sxe.readDeal(chainDealId(id));
      const released = seq === 1 ? after.released : after.released - (tranches.get(1) ?? 0n);
      tranches.set(seq, released);
      console.log(`  milestone ${seq} released: ${units(released)}`);
      return released;
    };
    const payoutOf = (rows: Order[], seq: number) => rows.find((o) => o.purpose === 'PAYOUT' && o.milestoneSeq === seq);
    const r1 = await release(1, seller.s, seller1.vault);
    const p1w = await waitFor(() => repo.wireOrdersForDeal(id), (rows) => !!payoutOf(rows, 1), ROW_WAIT_MS);
    const p1 = payoutOf(p1w.value, 1);
    const n1 = wireOrderAmounts(r1, decimals).net;
    check(`milestone 1 is a PAYOUT order (seq 1) to the seller's account, net ${money(n1)}`,
      !!p1 && p1.party === 'SELLER' && p1.bankAccountId === seller.account.id && BigInt(p1.gross) === r1 && BigInt(p1.net) === n1 && p1.status === 'QUEUED',
      p1 ? showOrders([p1]) : `timed out: ${showOrders(p1w.value)}`);
    if (!p1) throw new Error('no payout order for milestone 1');
    await sendAndBurn(p1, 'the milestone 1 payout');
    const back = await markReturned(p1.id);
    check('Delubac marks it returned', back.status === 200, `${back.status} ${JSON.stringify(back.body).slice(0, 300)}`);
    const reissued = await waitFor(() => repo.getWireOrder(p1.id), (o) => o?.status === 'HELD' && o.heldReason === 'RETURNED' && !!o.reissuedAt, ROW_WAIT_MS);
    check('its tokens are issued again and it is held: HELD/RETURNED', !reissued.timedOut,
      `timed out: ${reissued.value ? showOrders([reissued.value]) : 'no order'}`);
    const whileHeld = await refusedWith('marking it sent while held is refused', 409, 'WIRE_ORDER_NOT_QUEUED', markSent(p1.id));
    if (whileHeld.status === 200) console.error('       (it was sent while held: the custody sum counts it)');
    // The seller fixes the account: any change clears the verification; SettlX verifies it again.
    const edited = await seller.s.call('POST', '/v1/me/bank-accounts', {
      id: seller.account.id, holderName: seller.account.holderName, accountNumber: seller.account.accountNumber, currency: 'EUR', label: `E2E ${run} relabelled`,
    });
    check('the seller edits the account\'s label: its verification is cleared', !edited.verifiedAt, JSON.stringify({ verifiedAt: edited.verifiedAt }));
    const again = await op.call('POST', `/v1/admin/bank-accounts/${seller.account.id}/verify`, { updatedAt: edited.updatedAt });
    check('SettlX verifies it again', !!again.verifiedAt, JSON.stringify({ verifiedAt: again.verifiedAt }));
    const requeued = await waitFor(() => repo.getWireOrder(p1.id), (o) => o?.status === 'QUEUED', ROW_WAIT_MS);
    check('the order is QUEUED again', !requeued.timedOut, `timed out: ${requeued.value ? showOrders([requeued.value]) : 'no order'}`);
    if (requeued.value) await sendAndBurn(requeued.value, 'the milestone 1 payout, again');

    // ---- 8: milestone 2 and the unused buffer ----------------------------------------
    const r2 = await release(2, buyer.s, opened.vault);
    const bufferBack = buffer - fee;
    const bufferOf = (rows: Order[]) => rows.find((o) => o.purpose === 'REFUND' && o.reason === 'BUFFER');
    const last = await waitFor(() => repo.wireOrdersForDeal(id), (rows) => !!payoutOf(rows, 2) && !!bufferOf(rows), ROW_WAIT_MS);
    const p2 = payoutOf(last.value, 2);
    const n2 = wireOrderAmounts(r2, decimals).net;
    check(`milestone 2 is a PAYOUT order (seq 2), net ${money(n2)}`,
      !!p2 && p2.bankAccountId === seller.account.id && BigInt(p2.gross) === r2 && BigInt(p2.net) === n2,
      p2 ? showOrders([p2]) : `timed out: ${showOrders(last.value)}`);
    const bf = bufferOf(last.value);
    const nb = wireOrderAmounts(bufferBack, decimals).net;
    check(`the unused buffer is a REFUND/BUFFER order to the buyer's account, net ${money(nb)}`,
      !!bf && bf.bankAccountId === buyer.account.id && BigInt(bf.gross) === bufferBack && BigInt(bf.net) === nb,
      bf ? showOrders([bf]) : `timed out: ${showOrders(last.value)}`);
    check('the seller was released the whole price', (tranches.get(1)! + tranches.get(2)!) === total,
      `${units(tranches.get(1)! + tranches.get(2)!)} vs ${units(total)}`);
    if (p2) await sendAndBurn(p2, 'the milestone 2 payout');
    if (bf) await sendAndBurn(bf, 'the buffer refund');
    const settled = await sxe.readDeal(chainDealId(id));
    check('the escrow settled the deal', settled.state === 'Settled', settled.state);
    check('the deal is COMPLETED', (await repo.get(id))?.state === 'COMPLETED', (await repo.get(id))?.state);
    const rows = await repo.wireOrdersForDeal(id);
    check('every order of the deal is SENT and burned', rows.length > 0 && rows.every((o) => o.status === 'SENT' && !!o.burnedAt), showOrders(rows));
    check('nothing is left on the deal addresses',
      (await sxe.tokenBalance(buyerAddr)) === 0n && (await sxe.tokenBalance(seller1.address)) === 0n,
      `${units(await sxe.tokenBalance(buyerAddr))} / ${units(await sxe.tokenBalance(seller1.address))}`);
    await noAccountEntries(id, 'the deal');
  } catch (e) {
    check('the public fiat deal: the checks went to the end', false, String((e as Error).message ?? e));
  }

  // ---- 9: a deal cancelled before funding -----------------------------------------
  try {
    console.log('\n== a public fiat deal cancelled before funding ==');
    const buyer = await fiatPerson(op, 'BUYER', 'cancel-buyer');
    const seller = await fiatPerson(op, 'SELLER', 'cancel-seller');
    const c = await createDeal(buyer.s, seller.s.userId!, { rail: 'FIAT', currency: 'EUR', buyerBankAccountId: buyer.account.id });
    const id: string | undefined = c.body?.id;
    if (!id) throw new Error(`no deal to cancel: ${c.status} ${JSON.stringify(c.body)}`);
    await submit(buyer.s, id);
    if ((await repo.get(id))?.settlementChain !== 'securex') throw new Error('the deal does not settle on SecureX');
    await acceptFiat(seller.s, id, seller.account.id);
    const opened = await openWire(buyer.s, id);
    const ref = nextRef();
    const a = await confirm(opened.wire.expected.id, CANCEL_WIRE, ref);
    check(`Delubac confirms ${CANCEL_WIRE} (${ref})`, a.status === 201, `${a.status} ${JSON.stringify(a.body).slice(0, 300)}`);
    if (a.status !== 201) throw new Error('the arrival was not recorded');
    await waitIssued(a.body.id);
    const cancelled = await answer(buyer.s, 'POST', `/v1/deals/${id}/cancel`, {});
    check('the buyer cancels the deal (the refund permit given with the wire)', cancelled.status === 200 && cancelled.body?.state === 'CANCELLED',
      `${cancelled.status} ${JSON.stringify(cancelled.body).slice(0, 300)}`);
    const issued = arrivalAmounts(CANCEL_WIRE, decimals).issued;
    const n = wireOrderAmounts(issued, decimals).net;
    const got = await waitFor(() => repo.wireOrdersForDeal(id), (rows) => rows.some((o) => o.reason === 'REFUND'), ROW_WAIT_MS);
    const o = got.value.find((x) => x.reason === 'REFUND');
    check(`the arrival is refunded: a REFUND/REFUND order to the buyer's account, net ${money(n)}`,
      !!o && o.purpose === 'REFUND' && o.bankAccountId === buyer.account.id && BigInt(o.gross) === issued && BigInt(o.net) === n,
      o ? showOrders([o]) : `timed out: ${showOrders(got.value)}`);
    if (o) await sendAndBurn(o, 'the cancel refund');
    await refusedWith('an arrival on the cancelled deal is refused', 409, 'WIRE_NOT_EXPECTED',
      answer(dlb, 'POST', `/v1/bank/expected/${opened.wire.expected.id}/arrivals`, { amount: CANCEL_WIRE, valueDate: today(), bankRef: nextRef() }));
    check('nothing is left on the buyer\'s deal address', (await sxe.tokenBalance(opened.address)) === 0n, units(await sxe.tokenBalance(opened.address)));
    await noAccountEntries(id, 'the cancelled deal');
  } catch (e) {
    check('the cancelled deal: the checks went to the end', false, String((e as Error).message ?? e));
  }

  // ---- 10: an unmatched wire -----------------------------------------------------
  try {
    console.log('\n== an unmatched wire ==');
    const u = await answer(dlb, 'POST', '/v1/bank/arrivals/unmatched', { currency: 'EUR', amount: UNMATCHED, valueDate: today(), bankRef: nextRef() });
    check(`Delubac records an unmatched wire of ${UNMATCHED}`, u.status === 201 && u.body?.status === 'UNMATCHED', `${u.status} ${JSON.stringify(u.body).slice(0, 300)}`);
    if (u.status === 201) {
      moved += moneyToBase(UNMATCHED, 2);
      const r = await answer(dlb, 'POST', `/v1/bank/arrivals/${u.body.id}/returned`, {});
      check('and marks it returned', r.status === 200 && r.body?.status === 'RETURNED', `${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
      if (r.status === 200) moved -= moneyToBase(UNMATCHED, 2);
      await refusedWith('marking it returned again is refused', 409, 'ARRIVAL_NOT_UNMATCHED',
        answer(dlb, 'POST', `/v1/bank/arrivals/${u.body.id}/returned`, {}));
    }
  } catch (e) {
    check('the unmatched wire: the checks went to the end', false, String((e as Error).message ?? e));
  }

  // ---- 11 (end): custody balances the tokens ---------------------------------------
  try {
    console.log('\n== custody at the end ==');
    const row = await eurRow();
    check('Delubac\'s backing check still reads EUR', !!row && row.expectedNow !== null && !row.unavailable, JSON.stringify(row));
    if (row?.expectedNow != null) {
      const now = signedCents(row.expectedNow);
      console.log(`  --   this run moved ${signedText(moved)} EUR at the bank; expected now ${row.expectedNow}`);
      if (e0 !== null) {
        check(`E0 + this run's movements = what the account should hold now (${signedText(e0 + moved)})`, e0 + moved === now,
          `${signedText(e0)} + ${signedText(moved)} = ${signedText(e0 + moved)} vs ${row.expectedNow}`);
      } else {
        check('E0 was read at the start', false, 'the sum cannot be checked');
      }
      if (now >= 0n) {
        const r = await answer(dlb, 'POST', '/v1/bank/custody', { currency: 'EUR', balance: centsText(now), asOf: today() });
        const reported = (r.body?.backing ?? []).find((x: any) => x.currency === 'EUR');
        check(`Delubac reports ${centsText(now)}: difference 0.00`, r.status === 200 && reported?.difference === '0.00',
          `${r.status} ${JSON.stringify(reported ?? r.body)}`);
      } else {
        check('the expected balance can be reported (not negative)', false, row.expectedNow);
      }
      const issuer = await sxe.backing(bankOrigin(bank.code));
      check('the tokens in circulation are the Issuer\'s backing of mEUR under bank:DELUBAC',
        row.tokensInCirculation !== null && ethers.parseUnits(String(row.tokensInCirculation), decimals) === issuer,
        `${row.tokensInCirculation} vs ${units(issuer)}`);
    }
  } catch (e) {
    check('custody at the end: the checks went to the end', false, String((e as Error).message ?? e));
  }
}

main()
  .then(() => { console.log(failures === 0 ? '\nPASS' : `\nFAIL: ${failures} check(s)`); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
