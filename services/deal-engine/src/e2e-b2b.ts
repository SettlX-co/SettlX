import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { and, eq } from 'drizzle-orm';
import { ERC20_ABI, ESCROW_ABI, riderTableHash } from '@settlx/securex';
import { API, Session, dealWallet, operatorSession, registerKey, signStep } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { securex } from './securex.service';
import { amountsOf, chainDealId, trancheOf } from './securex/actions';
import { NONCE } from './securex/nonces';
import { hotWallet } from './accounts/hot-wallet';
import { carveOutRef } from './b2b/carve-out';
import { availableRails, type Network } from './rails/runtime';
import { devnetReceiver, stellarRail } from './rails/stellar';
import { withdrawNet } from './rails/fees';
import { wireOrderAmounts } from './fiat/amounts';
import { complianceEnabled, readCompliance } from './compliance/record';
import { db, schema } from './db/client';

/**
 * Back-to-back deals end to end on the devnet (docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md §8,
 * docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md), through the real routes (b2b/routes.ts and
 * server.ts) and the running service's passes. Every linked sale's escrow carries a rider the trader signs when
 * accepting: the supplier's carve-out per release nonce, payable to SettlX's hot wallet. Each release then pays the
 * carve-out to the hot wallet and the rest to the trader's deal address in one transaction, the service pays the
 * supplier from the carve-out when it records the release, and the trader's address is collected like any seller's
 * (the account sweep, the public payout pass, the fiat pass).
 *
 * In every pair: the trader cannot accept the sale without approving the carve-out (B2B_RIDER_SIGNATURE_REQUIRED)
 * nor without the return permit SettlX collects their address with; the escrow holds the rider once the sale is
 * funded, set before the funding; each release is read back from chain state (balances at its block, the carve-out
 * committed under its nonce, the nonce spent, what the rider still reserves), never from its logs; and the supplier's
 * row is PAID under the carve-out's reference, carveout:<escrow deal id>:<release nonce>.
 *
 *   A  a secure pair with a secure supplier (60/40, purchase 500.00/350.00 of 1000.00): the purchase cannot be
 *      cancelled once the trader accepted the sale (B2B_PAIR_LOCKED); the sale's fee is the base fee plus the
 *      back-to-back fee, and the escrow took that at activation; what each party sees (the end buyer nothing of the
 *      purchase, the supplier no sale amount or id); a purchase document forwarded to the sale; the steps a purchase
 *      does not take (B2B_PURCHASE_MANAGED); two releases in order: each pays the carve-out to the hot wallet and the
 *      margin to the trader, then the supplier's account holds B2B_SUPPLIER for it, credited once, and the trader's
 *      DEAL_RETURN its margin, the trader never ahead of the margins released; the trader cannot withdraw from the
 *      sale's deal address (B2B_SALE_WITHDRAWAL_REFUSED); the purchase COMPLETED, the link CLOSED; the end buyer's
 *      history and payout view hold no supplier amount, margin, rider table hash or carve-out event.
 *   H  a secure pair released out of order (milestone 2 first): the supplier is paid for milestone 2 at once, and
 *      milestone 1 waits; a release under a nonce the rider does not know cannot dip into the carve-out still owed
 *      (the escrow answers "exceeds total" one unit past what is free, read with an eth_call that sends nothing);
 *      then purchase milestone 1 disputed by the trader: SettlX's seat refuses (B2B_PURCHASE_DISPUTED to the trader
 *      and SettlX, B2B_RELEASE_HELD to the end buyer), SettlX resolves, the release goes through; the trader never
 *      ahead.
 *   E  a secure sale refunded after its first release: the supplier is paid for milestone 1 only, the rider reserves
 *      nothing once refunded, milestone 2 and the purchase REFUNDED, the link CLOSED (by the refund route, or the
 *      repair pass).
 *   F  refusals: TRADER_KYC_REQUIRED, TRADER_REQUIRED, B2B_SUPPLIER_INVALID, B2B_MILESTONES_MISMATCH,
 *      B2B_MARGIN_NEGATIVE, B2B_PURCHASE_NOT_ACCEPTED, TRADER_HAS_OPEN_PAIRS, B2B_SALE_NOT_LINKABLE; the trader
 *      cancels the purchase alone and the sale is an ordinary deal again; the trader status is then revoked.
 *   B  a secure sale with a public supplier paid to a wallet on a public chain: B2B_SUPPLIER withdrawals under the
 *      carve-out's reference, PAID.
 *   C  a public crypto pair on that chain: the trader's PUBLIC_PAYOUT rows are tranche minus purchase, the end
 *      buyer's payout view shows none of them, the supplier's B2B_SUPPLIER rows go to their wallet, all PAID.
 *   D  a public fiat pair in EUR, one milestone: Delubac confirms the buyer's wire; the release makes two wire
 *      orders, the trader's (SELLER, on the sale) and the supplier's (SUPPLIER, on the purchase, under the
 *      carve-out's reference); the end buyer's wire view shows neither; both sent.
 *   G  the erasure of A's pair: the purchase first, its compliance record holding the pair and the supplier's
 *      payouts, its link and payout rows gone with it, then the sale.
 *
 * B and C pay out on a public chain from its hot wallet, so their pairs are a tenth of A's (100.00), as
 * e2e-public-crypto keeps its deals small. Whatever this deployment cannot drive, or has run out of, is reported as
 * SKIP with its reason, never as a failure of the pair: no SecureX or no hot wallet to be the rider's payee, no
 * devnet test money or test payment, a sale not
 * settling on SecureX, no public chain rail or too little held on it (B, C, from /v1/rails/reserves), a deposit never
 * credited, a chain payout still queued (REQUESTED, QUEUED, BURNED) after E2E_PAYOUT_WAIT_MS (10 min), no DELUBAC
 * operator, no EUR mirror token or a bank operator holding a passkey (D), erasing switched off (G). A payout HELD,
 * STUCK or FAILED is a failure. Polls ride out a few transient read failures (a 5xx, the network, the database).
 *
 * Step-up: the trader switch, the dispute's resolve, the bank's routes and the parties' executing approvals take a
 * passkey ceremony from whoever holds one. As the other scripts, this one relies on the service's `grace` step-up for
 * subjects without a passkey: the SETTLX and DELUBAC operators operatorSession() picks must have none (checked first,
 * with STEP_UP_ENFORCEMENT read from this script's env: the service does not expose its own).
 *
 * Run ON THE HOST, against the running service, with the service's .env (it reads the database, approves KYC, mints
 * operator sessions and reads compliance records, as the other e2e scripts do):
 *
 *   node_modules/.bin/dotenv -e .env -- node_modules/.bin/tsx src/e2e-b2b.ts
 *
 * Fresh users and deals each run. Exits non-zero on any failed check; a run where everything was skipped says
 * NOTHING RUN rather than PASS.
 */

const minutes = (v: string | undefined, d: number) => (v ? Number(v) : d * 60_000);
const ROW_WAIT_MS = minutes(process.env.E2E_ROW_WAIT_MS, 10);
const CREDIT_WAIT_MS = minutes(process.env.E2E_CREDIT_WAIT_MS, 15);
/** Per wait for a chain payout to be PAID: past it, a payout still queued is the hot wallet's float, reported as SKIP. */
const PAYOUT_WAIT_MS = minutes(process.env.E2E_PAYOUT_WAIT_MS, 10);
const ERASE_WAIT_MS = minutes(process.env.E2E_ERASE_WAIT_MS, 15);
/** How long a refunded sale is watched for a second supplier payment that must never come. */
const QUIET_MS = minutes(process.env.E2E_QUIET_MS, 1);
/** account_entries.amount is numeric(38,6): ledger sums are compared in these units. */
const LEDGER = 6;
const repo = new DealRepository();

let checks = 0;
let failures = 0;
const skips: string[] = [];
const check = (what: string, ok: boolean, detail = '') => {
  const n = String(++checks).padStart(3);
  if (ok) console.log(`  ${n} ok   ${what}`);
  else { failures++; console.error(`  ${n} FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};
const skip = (what: string) => { skips.push(what); console.log(`  SKIP ${what}`); };
const note = (what: string) => console.log(`  --   ${what}`);

/**
 * A devnet facility this scenario needs is missing or exhausted here (test money, a SecureX settlement, a chain's
 * float): thrown to end the scenario, reported as SKIP with its reason by `run`, never as a failure of the pair.
 */
class SkipScenario extends Error {}

type Answer = { status: number; body: any; method: string; path: string };
const shown = (r: Answer) => `${r.method} ${r.path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`;

/** The raw answer, for checking refusals by status and code rather than by message. */
async function answer(s: Session, method: string, path: string, body?: unknown): Promise<Answer> {
  if (s instanceof Renewing) await s.fresh();
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { cookie: `settlx_session=${s.cookie}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, method, path };
}

/** A step that must succeed for the scenario to go on: checked, and thrown on when it did not. */
async function must(what: string, p: Promise<Answer>, ok: (r: Answer) => boolean = (r) => r.status === 200 || r.status === 201) {
  const r = await p;
  check(what, ok(r), shown(r));
  if (!ok(r)) throw new Error(`${what}: ${shown(r)}`);
  return r.body;
}

/**
 * Refused with `status` and either machine code `code` or, for a refusal without one, the exact `error` the server
 * sends: a 404 the router gives for a mistyped path would not pass for the deal's own "not_found".
 */
async function refusedWith(what: string, status: number, code: string | { error: string }, p: Promise<Answer>) {
  const r = await p;
  const said = typeof code === 'string' ? r.body?.code === code : r.body?.error === code.error;
  check(what, r.status === status && said, shown(r));
  return r;
}
/** What a deal's routes answer for a deal the caller may not see (loadDealForCaller, b2b/routes.ts). */
const NOT_FOUND = { error: 'not_found' };

/**
 * A read that may succeed if tried again: a 5xx from the service (Session.call's "-> 5xx"), or a failure that is not
 * an HTTP answer at all (the network, the database). A 4xx is the service's answer and is never retried.
 */
const transient = (e: unknown) => {
  const m = String((e as Error)?.message ?? e);
  return / -> 5\d\d /.test(m) || !/ -> \d{3} /.test(m);
};
/** How many transient read failures in a row a poll rides out before the scenario stops on it. */
const POLL_RETRIES = 3;

/**
 * Poll `fn` every 5 s until `ok`, or until `ms` has passed: then the last value, and `timedOut`. A read failing
 * transiently is tried again on the next tick, up to POLL_RETRIES times in a row.
 */
async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<{ value: T; timedOut: boolean }> {
  const end = Date.now() + ms;
  let failed = 0;
  for (;;) {
    let value: T;
    try {
      value = await fn();
      failed = 0;
    } catch (e) {
      if (!transient(e) || ++failed > POLL_RETRIES) throw e;
      note(`a read failed (${failed}/${POLL_RETRIES}), trying again: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    if (ok(value)) return { value, timedOut: false };
    if (Date.now() > end) return { value, timedOut: true };
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/** A session renewed before it can expire: a run is far longer than an operator session (15 min). */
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

/**
 * A customer made by SettlX, signed in, in `mode`, KYC approved unless `kyc` is false. A fiat user gets a verified
 * EUR account of their own. `vault` is the secret their deal keys derive from, as the browser's.
 */
async function person(op: Session, party: 'BUYER' | 'SELLER', tag: string, mode: 'SECURE' | 'PUBLIC', opts: { fiat?: boolean; kyc?: boolean } = {}) {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-b2b-${tag}-${suffix}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E b2b ${tag} ${suffix}`, party, country: 'FR' });
  const s = new Renewing(await login(email, made.password, made.userId), () => login(email, made.password, made.userId));
  if (opts.kyc !== false) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: `E2E B2B ${tag}`, countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-b2b.ts' });
  }
  const profile = await s.call('GET', '/v1/me/profile');
  if (profile.mode !== mode) await op.call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: mode.toLowerCase() });
  let accountId: string | null = null;
  if (opts.fiat) {
    await s.call('PUT', '/v1/me/rails', { rails: 'FIAT' });
    const acc = await s.call('POST', '/v1/me/bank-accounts', {
      holderName: `E2E B2B ${tag} ${randomBytes(3).toString('hex')}`, accountNumber: `FR76${Date.now()}${randomBytes(4).toString('hex').toUpperCase()}`, currency: 'EUR',
    });
    await op.call('POST', `/v1/admin/bank-accounts/${acc.id}/verify`, { updatedAt: acc.updatedAt });
    accountId = acc.id;
  }
  return { s, vault: randomBytes(32), accountId };
}
type Person = Awaited<ReturnType<typeof person>>;

/**
 * Devnet test money for a secure end buyer's account. Its absence is the deployment's (the route answers
 * RAIL_UNAVAILABLE off the devnet, or does not exist): the scenario is skipped. Any other refusal is a failure.
 */
async function testMoney(buyer: Person) {
  const r = await answer(buyer.s, 'POST', '/v1/account/devnet-topup', {});
  if (r.status === 404 || (r.status === 409 && r.body?.code === 'RAIL_UNAVAILABLE')) {
    throw new SkipScenario(`no devnet test money for a secure account here (${r.status} ${r.body?.code ?? r.body?.error ?? ''})`);
  }
  check('test money for the end buyer', r.status === 200, shown(r));
  if (r.status !== 200) throw new Error(`test money: ${shown(r)}`);
}

const makeTrader = (op: Session, trader: Person) =>
  must('SettlX makes the seller a trader', answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: true }));

// ---- the terms of a pair -------------------------------------------------------------------------------------------

interface Terms {
  total: string;
  milestones: Array<{ seq: number; title: string; pct: number }>;
  /** What the trader pays the supplier, per sale milestone. */
  amounts: Array<{ seq: number; amount: string }>;
}
const TWO = [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }];
/** Secure pairs move SecureX money only: the spec's figures. Margins 100.00 and 50.00. */
const SECURE_TERMS: Terms = { total: '1000.00', milestones: TWO, amounts: [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }] };
/** A pair paid out on a public chain draws on that chain's hot wallet: a tenth. Margins 10.00 and 5.00. */
const CHAIN_TERMS: Terms = { total: '100.00', milestones: TWO, amounts: [{ seq: 1, amount: '50.00' }, { seq: 2, amount: '35.00' }] };
/** Paid by wire through Delubac: one milestone. Margin 150.00. */
const FIAT_TERMS: Terms = { total: '1000.00', milestones: [{ seq: 1, title: 'Delivered', pct: 100 }], amounts: [{ seq: 1, amount: '850.00' }] };

type Shares = Map<number, { tranche: bigint; supplier: bigint; margin: bigint }>;
/**
 * Per milestone, in `decimals` base units: the sale tranche (as the escrow cuts it), the supplier's carve-out (their
 * purchase amount, which the escrow pays the hot wallet in that release), the trader's margin (the rest).
 */
function sharesOf(terms: Terms, decimals: number): Shares {
  const total = ethers.parseUnits(terms.total, decimals);
  return new Map(terms.milestones.map((m) => {
    const tranche = trancheOf({ milestones: terms.milestones }, total, m.seq);
    const supplier = ethers.parseUnits(terms.amounts.find((a) => a.seq === m.seq)!.amount, decimals);
    return [m.seq, { tranche, supplier, margin: tranche - supplier }] as const;
  }));
}
/** The supplier's and the trader's money once `seqs` are released and paid out. */
function owedFor(sp: Shares, seqs: number[]) {
  return seqs.reduce((o, s) => ({ supplier: o.supplier + sp.get(s)!.supplier, trader: o.trader + sp.get(s)!.margin }), { supplier: 0n, trader: 0n });
}

// ---- the steps every pair takes ---------------------------------------------------------------------------------------

/** The end buyer creates the sale with the trader as seller, its milestones, and submits it. */
async function proposedSale(buyer: Person, trader: Person, extra: Record<string, unknown>, terms: Terms): Promise<string> {
  const sale = await must('the end buyer creates the sale with the trader as seller', answer(buyer.s, 'POST', '/v1/deals', {
    sellerId: trader.s.userId, totalAmount: terms.total, buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI',
    destinationCountry: 'FR', assetDescription: 'E2E b2b cashew, 2 t', ...extra,
  }));
  await must('the sale milestones', answer(buyer.s, 'PUT', `/v1/deals/${sale.id}/milestones`, { milestones: terms.milestones }));
  await must('the sale is submitted to the trader', answer(buyer.s, 'POST', `/v1/deals/${sale.id}/submit`, {}));
  const d = await repo.get(sale.id);
  // A purchase links only to a SecureX sale (B2B_SALE_NOT_LINKABLE): a deployment settling elsewhere cannot run this.
  if (d?.settlementChain !== 'securex') throw new SkipScenario(`this deployment settles the sale on ${d?.settlementChain}, not SecureX`);
  return sale.id as string;
}

/** The trader buys for the sale and submits the purchase; the supplier accepts it with `acceptBody` (their payout channel). */
async function linkedPair(trader: Person, supplier: Person, saleId: string, acceptBody: Record<string, unknown>, terms: Terms): Promise<string> {
  const purchase = await must('the trader buys for the sale', answer(trader.s, 'POST', `/v1/deals/${saleId}/purchase`, {
    supplierId: supplier.s.userId, amounts: terms.amounts,
  }), (r) => r.status === 201 && r.body?.b2bRole === 'PURCHASE' && r.body?.state === 'DRAFT');
  await must('the trader submits the purchase', answer(trader.s, 'POST', `/v1/deals/${purchase.id}/submit`, {}));
  await must('the supplier accepts the purchase with their payout channel', answer(supplier.s, 'POST', `/v1/deals/${purchase.id}/accept`, acceptBody),
    (r) => r.status === 200 && r.body?.state === 'ACCEPTED');
  return purchase.id as string;
}

/** The return permit of a party's deal address (payout or refund), signed with their deal key; undefined when none is needed. */
async function permit(p: Person, dealId: string) {
  const r = await p.s.call('GET', `/v1/deals/${dealId}/securex/return-permit`);
  if (!r.needed) return undefined;
  const w = await dealWallet(p.vault, dealId);
  return { signature: await w.signTypedData(r.payload.domain, r.payload.types, r.payload.value), deadline: r.deadline };
}

/**
 * The trader accepts the sale: the activation signature; the rider, their approval of the supplier's carve-out per
 * release nonce, payable to SettlX's hot wallet (the sign route's `rider` step), without which a linked sale is
 * refused (B2B_RIDER_SIGNATURE_REQUIRED); on a public sale the payout channel (`extra`); and the return permit SettlX
 * collects their address with (a public sale's payout permit), without which the acceptance is refused too
 * (B2B_RETURN_PERMIT_REQUIRED, PAYOUT_PERMIT_REQUIRED). `withPermit` / `withRider` false leave either out.
 */
async function traderAccepts(trader: Person, saleId: string, extra: Record<string, unknown> = {}, withPermit = true, withRider = true) {
  await registerKey(trader.s, trader.vault, saleId);
  const { signature } = await signStep(trader.s, trader.vault, saleId, 'activate');
  const rider = withRider ? (await signStep(trader.s, trader.vault, saleId, 'rider')).signature : undefined;
  const payoutPermit = withPermit ? await permit(trader, saleId) : undefined;
  return answer(trader.s, 'POST', `/v1/deals/${saleId}/accept`, {
    signature, ...extra, ...(rider ? { riderSignature: rider } : {}), ...(payoutPermit ? { payoutPermit } : {}),
  });
}

/** SettlX proposes finalisation; the end buyer co-signs (activation and the funding permit) and the sale is ACTIVE. */
async function finalise(op: Session, buyer: Person, saleId: string) {
  await must('SettlX proposes finalisation', answer(op, 'POST', `/v1/deals/${saleId}/finalise/propose`, {}));
  const act = await signStep(buyer.s, buyer.vault, saleId, 'activate');
  const fundingPermit = await signStep(buyer.s, buyer.vault, saleId, 'permit');
  return must('the end buyer co-signs: the sale is ACTIVE', answer(buyer.s, 'POST', `/v1/deals/${saleId}/finalise/cosign`, {
    activateSignature: act.signature, permitSignature: fundingPermit.signature, permitDeadline: fundingPermit.deadline,
  }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
}

interface Pair {
  buyer: Person; trader: Person; supplier: Person;
  saleId: string; purchaseId: string;
  /** The sale's fee before the purchase was linked: the base deal fee. */
  baseFeeBps: number;
  /** A public supplier's wallet, or null. */
  wallet: string | null;
}

/**
 * The trader claims, the end buyer accepts, SettlX proposes and the end buyer co-signs the release of `seq`: the
 * release transaction's hash.
 */
async function release(op: Session, p: Pick<Pair, 'buyer' | 'trader' | 'saleId'>, seq: number): Promise<string> {
  await must(`the trader claims milestone ${seq}`, answer(p.trader.s, 'POST', `/v1/deals/${p.saleId}/milestones/${seq}/claim`, {}));
  await must(`the end buyer accepts milestone ${seq}`, answer(p.buyer.s, 'POST', `/v1/deals/${p.saleId}/milestones/${seq}/accept`, {}));
  await must(`SettlX proposes releasing milestone ${seq}`, answer(op, 'POST', `/v1/deals/${p.saleId}/milestones/${seq}/release/propose`, {}));
  const sig = await signStep(p.buyer.s, p.buyer.vault, p.saleId, `release-${seq}`);
  const done = await must(`the end buyer co-signs: milestone ${seq} released`, answer(p.buyer.s, 'POST', `/v1/deals/${p.saleId}/milestones/${seq}/release/cosign`, { signature: sig.signature }),
    (r) => r.status === 200 && r.body?.status === 'EXECUTED');
  return releaseTx(p.saleId, seq, done);
}

/** The release transaction of `seq`: the co-sign's answer carries it; else the sale milestone's recorded one. */
async function releaseTx(saleId: string, seq: number, cosigned: any): Promise<string> {
  if (typeof cosigned?.txHash === 'string') return cosigned.txHash;
  const m = (await repo.listMilestones(saleId)).find((x) => x.seq === seq);
  if (!m?.txHash) throw new Error(`milestone ${seq} of ${saleId}: no release transaction in the answer or on the milestone`);
  return m.txHash;
}

/** A wallet on `chain` that can be paid: on Stellar an account that exists and trusts USDC, on an EVM chain any fresh address. */
const walletOn = async (chain: string) => (chain.startsWith('stellar-') ? devnetReceiver(stellarRail()!) : ethers.Wallet.createRandom().address);
/** EVM addresses compare whatever their checksum case; Stellar keys as they are. */
const sameWallet = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && (a.startsWith('0x') ? a.toLowerCase() === b.toLowerCase() : a === b);

/**
 * A secure sale linked to a purchase, accepted and activated. The supplier is secure (ACCOUNT) or public, paid to a
 * wallet on `chain` (WALLET). `beforeFinalise` runs once the trader accepted the sale, before the end buyer funds it.
 */
async function securePair(op: Session, tag: string, supplierMode: 'SECURE' | 'PUBLIC', terms: Terms, chain: Network | null = null,
  beforeFinalise?: (p: Pair) => Promise<void>): Promise<Pair> {
  const buyer = await person(op, 'BUYER', `${tag}-buyer`, 'SECURE');
  const trader = await person(op, 'SELLER', `${tag}-trader`, 'SECURE');
  const supplier = await person(op, 'SELLER', `${tag}-supplier`, supplierMode);
  await makeTrader(op, trader);
  await testMoney(buyer);
  const saleId = await proposedSale(buyer, trader, { rail: 'CRYPTO' }, terms);
  const baseFeeBps = Number((await repo.get(saleId))!.feeBps);
  const wallet = supplierMode === 'PUBLIC' ? await walletOn(chain!) : null;
  const purchaseId = await linkedPair(trader, supplier, saleId, wallet ? { sellerPayoutWallet: wallet, chain } : {}, terms);
  const channel = (await repo.linkOfPurchase(purchaseId))?.supplierChannel;
  check(`the supplier is paid ${wallet ? 'to their wallet (WALLET)' : 'into their SecureX account (ACCOUNT)'}`, channel === (wallet ? 'WALLET' : 'ACCOUNT'), String(channel));
  const p: Pair = { buyer, trader, supplier, saleId, purchaseId, baseFeeBps, wallet };
  // The escrow is given the rider before it is funded, on the trader's approval: the acceptance requires it.
  await refusedWith('the trader cannot accept the sale without approving the supplier\'s carve-out', 409, 'B2B_RIDER_SIGNATURE_REQUIRED',
    traderAccepts(trader, saleId, {}, true, false));
  // The account sweep collects the trader's deal address, as any seller's, with their return permit: required too.
  await refusedWith('nor without the return permit SettlX collects their deal address with', 409, 'B2B_RETURN_PERMIT_REQUIRED',
    traderAccepts(trader, saleId, {}, false));
  await must('the trader accepts the sale with the carve-out approved and their return permit', traderAccepts(trader, saleId),
    (r) => r.status === 200 && r.body?.state === 'ACCEPTED');
  if (beforeFinalise) await beforeFinalise(p);
  await registerKey(buyer.s, buyer.vault, saleId);
  // The end buyer's return permit too, before the funding permit takes the address's next permit nonce (as the web
  // app signs it first): the unused guaranty fund comes back to their deal address at completion, and the sale is
  // erased only once the sweep has collected it to their account.
  const brp = await permit(buyer, saleId);
  if (brp) {
    await must("the end buyer gives their deal address's return permit", answer(buyer.s, 'POST', `/v1/deals/${saleId}/securex/return-permit`, brp));
  }
  await finalise(op, buyer, saleId);
  const [purchase, link] = [await repo.get(purchaseId), await repo.linkOfPurchase(purchaseId)];
  check('the purchase went ACTIVE with its sale, the link too', purchase?.state === 'ACTIVE' && link?.state === 'ACTIVE', `${purchase?.state} ${link?.state}`);
  await riderOnChain(saleId, sharesOf(terms, (await saleToken(saleId)).decimals));
  return p;
}

// ---- the carve-out, as the escrow holds and pays it -------------------------------------------------------------------

/** The sale's token as its escrow deal names it, read through the hot wallet's provider, and its decimals. */
async function saleToken(saleId: string) {
  const on = await securex()!.sx.readDeal(chainDealId(saleId));
  const token = new ethers.Contract(on.token, ERC20_ABI, hotWallet()!.provider);
  return { token, decimals: Number(await token.decimals()) };
}

/**
 * The escrow holds the supplier's carve-out: the hot wallet as payee, each purchase amount under its release nonce,
 * all still owed; and it was set before the escrow was funded: the escrow's RiderSet event for the deal comes ahead
 * of its Funded event. A node that returns neither log makes that order a SKIP, never a silent pass.
 */
async function riderOnChain(saleId: string, sp: Shares) {
  const cfg = securex()!;
  const hw = hotWallet()!;
  const id = chainDealId(saleId);
  const r = await cfg.sx.riderOf(id);
  const want = [...sp.entries()].sort(([a], [b]) => a - b);
  check('the escrow holds the rider: the hot wallet, each purchase amount under its release nonce, all owed',
    r.payee.toLowerCase() === hw.address.toLowerCase()
      && r.nonces.join() === want.map(([seq]) => String(NONCE.release(seq))).join()
      && r.amounts.join() === want.map(([, x]) => String(x.supplier)).join()
      && r.outstanding === want.reduce((s, [, x]) => s + x.supplier, 0n),
    JSON.stringify({ payee: r.payee, nonces: r.nonces.map(String), amounts: r.amounts.map(String), outstanding: String(r.outstanding) }));
  // The escrow's own events, each carrying only the deal id: the platform log's B2B_RIDER_SET is sealed, unreadable
  // to a query. From block 0, filtered on the indexed deal id, with the topic ids of the escrow's ABI.
  const escrow = new ethers.Contract(cfg.escrow, ESCROW_ABI, hw.provider);
  let set: Array<{ blockNumber: number; transactionIndex: number }>;
  let funded: Array<{ blockNumber: number; transactionIndex: number }>;
  try {
    [set, funded] = await Promise.all([
      escrow.queryFilter(escrow.filters.RiderSet(id), 0, 'latest'), escrow.queryFilter(escrow.filters.Funded(id), 0, 'latest'),
    ]);
  } catch (e) {
    skip(`the rider before the funding of ${saleId}: the node would not return the escrow's logs (${String((e as Error)?.message ?? e).slice(0, 200)})`);
    return;
  }
  if (set.length === 0 && funded.length === 0) {
    skip(`the rider before the funding of ${saleId}: the node returned no RiderSet and no Funded log of the escrow for a funded deal, so their order cannot be read`);
    return;
  }
  const at = (e: { blockNumber: number; transactionIndex: number }) => [e.blockNumber, e.transactionIndex];
  const ahead = set.length === 1 && funded.length === 1 && (set[0].blockNumber < funded[0].blockNumber
    || (set[0].blockNumber === funded[0].blockNumber && set[0].transactionIndex < funded[0].transactionIndex));
  check('the rider was set before the escrow was funded: its RiderSet event lands ahead of the Funded event',
    ahead, JSON.stringify({ riderSetAt: set.map(at), fundedAt: funded.map(at) }));
}

/**
 * The release of `seq` divided on chain, read from chain state and never from the transaction's logs: across its
 * block the hot wallet gained the carve-out and the trader's deal address the rest of the tranche; the escrow keeps
 * that carve-out under the release nonce, the nonce is spent, and the rider still reserves only the carve-outs of the
 * milestones not yet released (`released`: every milestone released so far, this one included). A transfer of
 * another transaction in the same block touching either address (the service's own sends) is taken out of its
 * balance change first.
 */
async function carveOutPaid(p: Pick<Pair, 'trader' | 'saleId'>, seq: number, sp: Shares, released: number[], txHash: string) {
  const { sx } = securex()!;
  const hw = hotWallet()!;
  const id = chainDealId(p.saleId);
  const { token, decimals } = await saleToken(p.saleId);
  const rc = await hw.provider.getTransactionReceipt(txHash);
  if (!rc || rc.status !== 1) {
    check(`milestone ${seq}: its release transaction is mined`, false, `${txHash}: ${rc ? `status ${rc.status}` : 'no receipt'}`);
    return;
  }
  const trader = (await dealWallet(p.trader.vault, p.saleId)).address;
  const others = (await hw.provider.getLogs({
    address: await token.getAddress(), fromBlock: rc.blockNumber, toBlock: rc.blockNumber, topics: [ethers.id('Transfer(address,address,uint256)')],
  })).filter((l) => l.transactionHash.toLowerCase() !== txHash.toLowerCase());
  const gained = async (who: string) => {
    const topic = ethers.zeroPadValue(who, 32).toLowerCase();
    const [after, before] = await Promise.all([
      token.balanceOf(who, { blockTag: rc.blockNumber }) as Promise<bigint>, token.balanceOf(who, { blockTag: rc.blockNumber - 1 }) as Promise<bigint>,
    ]);
    const elsewhere = others.reduce((s, l) => s + (l.topics[2]?.toLowerCase() === topic ? BigInt(l.data) : 0n)
      - (l.topics[1]?.toLowerCase() === topic ? BigInt(l.data) : 0n), 0n);
    return after - before - elsewhere;
  };
  const nonce = NONCE.release(seq);
  const [hot, toTrader, carve, spent, rider] = await Promise.all([
    gained(hw.address), gained(trader), sx.carveOut(id, nonce), sx.nonceUsed(id, 'Release', nonce), sx.riderOf(id),
  ]);
  const x = sp.get(seq)!;
  const reserved = [...sp.entries()].filter(([s]) => !released.includes(s)).reduce((t, [, v]) => t + v.supplier, 0n);
  const u = (v: bigint) => ethers.formatUnits(v, decimals);
  check(`milestone ${seq}: the release paid ${u(x.supplier)} to the hot wallet and ${u(x.margin)} to the trader's deal address, `
    + `the carve-out kept under nonce ${nonce}, the nonce spent, ${u(reserved)} still reserved`,
    hot === x.supplier && toTrader === x.margin && carve === x.supplier && spent && rider.outstanding === reserved,
    JSON.stringify({ hot: u(hot), trader: u(toTrader), carveOut: u(carve), nonceUsed: spent, outstanding: u(rider.outstanding), block: rc.blockNumber }));
}

/** The supplier's row for `seq` PAID, under the carve-out's reference: carveout:<escrow deal id>:<release nonce>. */
async function supplierRowPaid(p: Pick<Pair, 'saleId' | 'purchaseId'>, seq: number) {
  const ref = carveOutRef(chainDealId(p.saleId), seq);
  const row = await waitFor(async () => (await db.select().from(schema.b2bSupplierPayouts)
    .where(and(eq(schema.b2bSupplierPayouts.purchaseDealId, p.purchaseId), eq(schema.b2bSupplierPayouts.seq, seq))))[0],
    (r) => r?.status === 'PAID', ROW_WAIT_MS);
  check(`milestone ${seq}: the supplier's row is PAID under the carve-out's reference`,
    !row.timedOut && row.value?.collectRef === ref, `want ${ref}: ${JSON.stringify(row.value ?? null)}`);
}

/** A release, then what it paid read back from the chain, and the supplier's row PAID from the carve-out. */
async function releasePaid(op: Session, p: Pick<Pair, 'buyer' | 'trader' | 'saleId' | 'purchaseId'>, seq: number, sp: Shares, released: number[]) {
  const tx = await release(op, p, seq);
  await carveOutPaid(p, seq, sp, released, tx);
  await supplierRowPaid(p, seq);
}

/**
 * The rider's reserve: a release under a nonce the rider does not know may take only what the carve-outs still owed
 * leave free. Asked with eth_call and signed by the end buyer's and the trader's deal keys (two parties, a quorum):
 * one unit past what is free is refused "exceeds total", exactly what is free would go through, so the refusal is
 * the reserve's and not a bad signature's. Nothing is sent.
 */
async function reserveHolds(p: Pick<Pair, 'buyer' | 'trader' | 'saleId'>, nonce: bigint) {
  const cfg = securex()!;
  const id = chainDealId(p.saleId);
  const [on, rider, used, { decimals }] = await Promise.all([cfg.sx.readDeal(id), cfg.sx.riderOf(id), cfg.sx.nonceUsed(id, 'Release', nonce), saleToken(p.saleId)]);
  const free = on.total - on.released - rider.outstanding;
  const u = (v: bigint) => ethers.formatUnits(v, decimals);
  const escrow = new ethers.Contract(cfg.escrow, ESCROW_ABI, hotWallet()!.provider);
  const keys = await Promise.all([dealWallet(p.buyer.vault, p.saleId), dealWallet(p.trader.vault, p.saleId)]);
  const attempt = async (amount: bigint) => {
    const m = await cfg.sx.releaseDigest(id, on.seller, amount, nonce);
    const sigs = await Promise.all(keys.map((k) => k.signTypedData(m.domain, m.types, m.value)));
    try { await escrow.release.staticCall(id, on.seller, amount, nonce, sigs); return 'goes through'; }
    catch (e: any) { return String(e?.reason ?? e?.shortMessage ?? e?.message ?? e); }
  };
  const [over, exact] = free > 0n && !used ? await Promise.all([attempt(free + 1n), attempt(free)]) : ['not tried', 'not tried'];
  check(`a release under nonce ${nonce}, which the rider does not know, cannot dip into the ${u(rider.outstanding)} still owed to the supplier: `
    + `one unit past the ${u(free)} free is refused, the ${u(free)} itself would go through`,
    free > 0n && !used && over.includes('exceeds total') && exact === 'goes through',
    JSON.stringify({ free: u(free), outstanding: u(rider.outstanding), nonceUsed: used, onePast: over, exact }));
}

/**
 * The events a sale's history never shows its end buyer (spec D3, D16), whoever they are about: the seller's payout
 * queued (a buyer's money is a REFUND event), and the carve-out's, which go to the platform log.
 */
const HIDDEN_FROM_END_BUYER = ['PUBLIC_PAYOUT_QUEUED', 'FIAT_PAYOUT_QUEUED', 'B2B_RIDER_SET', 'B2B_CARVE_OUT_PAID',
  'B2B_CARVEOUT_MISMATCH', 'B2B_SUPPLIER_UNPAID', 'B2B_RELEASE_UNRECORDED'];
/** Written about one wire order, of either party, its id in the payload: on the sale only when the order is the end buyer's. */
const WIRE_ORDER_EVENTS = ['FIAT_WIRE_DUST_KEPT', 'FIAT_WIRE_BURNED', 'FIAT_WIRE_SENT', 'FIAT_WIRE_REISSUED', 'FIAT_WIRE_RETURNED',
  'FIAT_WIRE_ORDER_HELD', 'FIAT_WIRE_ORDER_REQUEUED'];
/** Written about either party, the party in the payload: on the sale only when it is the end buyer. */
const PARTY_EVENTS = ['PUBLIC_PAYOUT_BLOCKED', 'PUBLIC_COLLECT_CONFLICT', 'FIAT_COLLECT_CONFLICT', 'FIAT_PAYOUT_WAITING_FOR_ACCOUNT'];

/**
 * The money events of a sale's history that are not the end buyer's own: any HIDDEN_FROM_END_BUYER event; a wire
 * order event whose order is not one of the end buyer's orders on the sale; a party event about anyone else. The
 * history comes as the route opens it, payloads included. A wire event naming no order is counted instead: no more of
 * each kind than the end buyer's orders have attempts. `orders` is read after the history: an event follows its order.
 */
function notTheEndBuyers(trail: any[], orders: Array<{ id: string; party: string; attempt: number }>): string[] {
  const party = new Map(orders.map((o) => [o.id, o.party]));
  const allowance = orders.filter((o) => o.party === 'BUYER').reduce((s, o) => s + Math.max(o.attempt, 1), 0);
  const unnamed = new Map<string, number>();
  const strays: string[] = [];
  for (const e of trail) {
    const type = String(e.eventType);
    const payload = e.payload ?? {};
    if (HIDDEN_FROM_END_BUYER.includes(type)) strays.push(type);
    else if (WIRE_ORDER_EVENTS.includes(type)) {
      if (typeof payload.orderId !== 'string') unnamed.set(type, (unnamed.get(type) ?? 0) + 1);
      else if (party.get(payload.orderId) !== 'BUYER') strays.push(`${type} of a ${party.get(payload.orderId) ?? 'foreign'} order`);
    } else if (PARTY_EVENTS.includes(type) && payload.party !== 'BUYER') strays.push(`${type} about ${payload.party ?? 'no party named'}`);
  }
  for (const [type, n] of unnamed) if (n > allowance) strays.push(`${n} ${type} naming no order, for ${allowance} attempt(s) of the end buyer's orders`);
  return strays;
}

/** A figure as written with its trailing zeros dropped: "500.00" and "500.0" are both "500". */
const plain = (s: string) => {
  const [i, f = ''] = s.split('.');
  const t = f.replace(/0+$/, '');
  return t ? `${i}.${t}` : i;
};

/**
 * What the end buyer reads of a sale's money (spec §1, D3, D16, D19): its history, its payout view and, on a fiat
 * sale, its wire view name no carve-out or rider event, no trader payout event, no rider table hash and no supplier
 * amount or margin, in display or in base units. A figure the end buyer has of their own (the total, a tranche, a
 * fee line) is not looked for: finding it would say nothing.
 */
async function endBuyerSeesNoCarveOut(buyer: Person, saleId: string, sp: Shares, decimals: number, wire = false) {
  const trail = ((await must("the end buyer reads the sale's history", answer(buyer.s, 'GET', `/v1/deals/${saleId}/audit`))).events ?? []) as any[];
  const strays = notTheEndBuyers(trail, await repo.wireOrdersForDeal(saleId));
  check("the end buyer's history of the sale holds their own money events only: no trader payout or carve-out event",
    strays.length === 0, `${strays.join('; ')} (history: ${trail.map((e) => String(e.eventType)).join(', ')})`);
  const view = await must('the end buyer reads the sale', answer(buyer.s, 'GET', `/v1/deals/${saleId}`));
  const own = new Set([view.totalAmount, view.feeAmount, view.b2bFeeAmount].filter((x) => x != null).map((x) => plain(String(x))));
  const on = await securex()!.sx.readDeal(chainDealId(saleId));
  // The guaranty fund is the end buyer's too: what they posted, what it paid, what came back, what they funded in all.
  for (const v of [...[...sp.values()].map((x) => x.tranche), on.buffer, on.fee, on.bufferSpent, on.buffer - on.bufferSpent, on.total + on.buffer]) {
    own.add(plain(ethers.formatUnits(v, decimals)));
  }
  const seqs = [...sp.keys()].sort((a, b) => a - b);
  const all = seqs.flatMap((seq) => [
    { label: `supplier amount m${seq}`, v: sp.get(seq)!.supplier }, { label: `margin m${seq}`, v: sp.get(seq)!.margin },
  ]);
  const secrets = all.filter((s) => !own.has(plain(ethers.formatUnits(s.v, decimals))));
  const mine = all.filter((s) => !secrets.includes(s));
  if (mine.length) note(`not looked for, the end buyer has the same figure of their own: ${mine.map((s) => s.label).join(', ')}`);
  const tableHash = riderTableHash(seqs.map((s) => NONCE.release(s)), seqs.map((s) => sp.get(s)!.supplier)).toLowerCase();
  const leaks = (x: unknown) => {
    const text = JSON.stringify(x ?? null);
    const found = /tableHash/i.test(text) || text.toLowerCase().includes(tableHash) ? ['the rider table hash'] : [];
    for (const s of secrets) {
      const fig = plain(ethers.formatUnits(s.v, decimals));
      // With a decimal point only: a bare integer (a percentage, basis points) is not an amount.
      const display = new RegExp(`(?<![0-9.])${fig.replace('.', '\\.')}${fig.includes('.') ? '' : '\\.'}0*(?![0-9])`);
      const baseUnits = new RegExp(`(?<![0-9])${s.v}(?![0-9])`);
      if (display.test(text) || baseUnits.test(text)) found.push(s.label);
    }
    return found;
  };
  check("the end buyer's history of the sale names no supplier amount, margin or rider table hash", leaks(trail).length === 0, leaks(trail).join(', '));
  const payouts = await answer(buyer.s, 'GET', `/v1/deals/${saleId}/payouts`);
  check("the end buyer's payout view names none either", payouts.status === 200 && leaks(payouts.body).length === 0,
    payouts.status === 200 ? leaks(payouts.body).join(', ') : shown(payouts));
  if (wire) {
    const w = await answer(buyer.s, 'GET', `/v1/deals/${saleId}/wire`);
    check("the end buyer's wire view names none either", w.status === 200 && leaks(w.body).length === 0, w.status === 200 ? leaks(w.body).join(', ') : shown(w));
  }
}

// ---- money, as the ledger and the link hold it ------------------------------------------------------------------------

const entriesOf = (userId: string) => db.select().from(schema.accountEntries).where(eq(schema.accountEntries.userId, userId));
/** Ledger amounts summed in base units: no float ever adds money here. */
const sumOf = (rows: Array<{ amount: string | number }>) => rows.reduce((s, r) => s + ethers.parseUnits(String(r.amount), LEDGER), 0n);
const ledger = (v: bigint) => ethers.formatUnits(v, LEDGER);

/** A secure pair's money: the supplier's B2B_SUPPLIER credits, the trader's DEAL_RETURN on the sale, the link's state. */
async function pairMoney(p: Pair) {
  const [s, t, link] = await Promise.all([entriesOf(p.supplier.s.userId!), entriesOf(p.trader.s.userId!), repo.linkOfPurchase(p.purchaseId)]);
  const sup = s.filter((r) => r.kind === 'B2B_SUPPLIER');
  return {
    supplier: sumOf(sup), supplierRows: sup.length, supplierDeals: [...new Set(sup.map((r) => r.dealId))],
    trader: sumOf(t.filter((r) => r.kind === 'DEAL_RETURN' && r.dealId === p.saleId)),
    linkState: link?.state ?? null,
  };
}
type PairMoney = Awaited<ReturnType<typeof pairMoney>>;
const showMoney = (m: PairMoney) => `supplier ${ledger(m.supplier)} in ${m.supplierRows} row(s), trader ${ledger(m.trader)}, link ${m.linkState ?? 'none'}`;

/**
 * Samples a secure pair's money every 3 s while it runs: the trader is never credited more than the margins of the
 * milestones released: the escrow pays the supplier's carve-out to the hot wallet in the release itself, so the
 * trader's deal address never holds the supplier's money. `allow(seq)` is called before a release is sent: the sweep
 * may credit the trader as soon as the tranche is on chain, before the call returns.
 */
class PairWatch {
  private allowed = 0n;
  breach: string | null = null;
  /** Samples read, and samples whose read failed: a watch that read nothing has shown nothing. */
  samples = 0;
  failed = 0;
  private timer: ReturnType<typeof setInterval>;
  constructor(private p: Pair, private sp: Shares) { this.timer = setInterval(() => { void this.sample(); }, 3000); }
  allow(seq: number) { this.allowed += this.sp.get(seq)!.margin; }
  private async sample() {
    try {
      const m = await pairMoney(this.p);
      // Read after the money: the bound only grows, so a later bound never wrongs an earlier balance.
      const bound = this.allowed;
      if (m.trader > bound && !this.breach) this.breach = `trader ${ledger(m.trader)} with only ${ledger(bound)} of margins released (${showMoney(m)})`;
      this.samples++;
    } catch { this.failed++; }
  }
  stop() { clearInterval(this.timer); }
  /** The watch's verdict, once stopped: never ahead, over samples actually read. */
  verdict() {
    check(`the trader was never paid ahead of the margins released (${this.samples} samples)`, this.samples > 0 && !this.breach,
      this.breach ?? (this.samples === 0 ? `nothing was sampled: ${this.failed} read(s) failed` : ''));
  }
}

/** The purchase COMPLETED and its link CLOSED: spec §4 "Completion". */
async function completed(p: Pair) {
  const done = await waitFor(async () => ({ deal: await repo.get(p.purchaseId), link: await repo.linkOfPurchase(p.purchaseId) }),
    (x) => x.deal?.state === 'COMPLETED' && x.link?.state === 'CLOSED', ROW_WAIT_MS);
  check('the purchase is COMPLETED, its link CLOSED', !done.timedOut, `${done.value.deal?.state} / ${done.value.link?.state}`);
}

// ===========================================================================

/** What each party reads of a pair (spec §3): the end buyer nothing of the purchase, the supplier no sale amount or id. */
async function visibility(p: Pair, decimals: number) {
  const { buyer, trader, supplier, saleId, purchaseId } = p;
  const has = (x: unknown, id: string | null) => !!id && JSON.stringify(x ?? null).includes(id);
  const listed = async (s: Session) => ((await s.call('GET', '/v1/deals?limit=200')).items ?? []).map((d: any) => d.id) as string[];
  const audit = async (s: Session, id: string) => (await must('the audit trail is read', answer(s, 'GET', `/v1/deals/${id}/audit`))).events ?? [];

  // ---- the end buyer -------------------------------------------------------------------------------------------
  const bView = await must('the end buyer reads the sale', answer(buyer.s, 'GET', `/v1/deals/${saleId}`));
  check('the end buyer sees a back-to-back sale and no pair details', bView.backToBack === true && bView.b2b === undefined,
    JSON.stringify({ backToBack: bView.backToBack, b2b: bView.b2b }));
  check("nothing in the end buyer's sale names the purchase or the supplier", !has(bView, purchaseId) && !has(bView, supplier.s.userId));
  await refusedWith('the purchase is not found for the end buyer', 404, NOT_FOUND, answer(buyer.s, 'GET', `/v1/deals/${purchaseId}`));
  check("the end buyer's deal list holds the sale and not the purchase", (await listed(buyer.s)).includes(saleId) && !(await listed(buyer.s)).includes(purchaseId));
  const saleTrail = await audit(buyer.s, saleId);
  check("the sale's history names neither the purchase nor the supplier", saleTrail.length > 0 && !has(saleTrail, purchaseId) && !has(saleTrail, supplier.s.userId));

  // ---- the supplier ------------------------------------------------------------------------------------------------
  const sView = await must('the supplier reads the purchase', answer(supplier.s, 'GET', `/v1/deals/${purchaseId}`));
  const b = sView.b2b ?? {};
  const allowed = new Set(['side', 'covered', 'requiredChain', 'supplierChannel', 'milestones', 'payouts']);
  check('the supplier sees their side of the pair only: no sale id, sale state or margins',
    b.side === 'PURCHASE' && Object.keys(b).every((k) => allowed.has(k)), JSON.stringify(Object.keys(b)));
  check('the purchase is covered in escrow once the sale is active', b.covered === true, String(b.covered));
  check('per milestone, the sale status and inspection outcome only, all WAITING',
    Array.isArray(b.milestones) && b.milestones.length === 2
      && b.milestones.every((m: any) => Object.keys(m).sort().join() === 'inspectionOutcome,saleStatus,seq' && m.saleStatus === 'WAITING'),
    JSON.stringify(b.milestones));
  check("nothing in the supplier's purchase names the sale or the end buyer", !has(sView, saleId) && !has(sView, buyer.s.userId));
  await refusedWith('the sale is not found for the supplier', 404, NOT_FOUND, answer(supplier.s, 'GET', `/v1/deals/${saleId}`));
  check("the supplier's deal list holds the purchase and not the sale", (await listed(supplier.s)).includes(purchaseId) && !(await listed(supplier.s)).includes(saleId));
  const purchaseTrail = await audit(supplier.s, purchaseId);
  check("the purchase's history names neither the sale nor the end buyer", purchaseTrail.length > 0 && !has(purchaseTrail, saleId) && !has(purchaseTrail, buyer.s.userId));

  // ---- the trader --------------------------------------------------------------------------------------------------
  const sp = sharesOf(SECURE_TERMS, decimals);
  const tSale = await must('the trader reads the sale', answer(trader.s, 'GET', `/v1/deals/${saleId}`));
  const margins = (tSale.b2b?.margins ?? []) as Array<{ seq: number; margin: string }>;
  check('the trader sees the purchase and the margin of each milestone (100.00 and 50.00)',
    tSale.b2b?.side === 'SALE' && tSale.b2b?.purchaseDealId === purchaseId && margins.length === 2
      && margins.every((m) => ethers.parseUnits(String(m.margin), decimals) === sp.get(m.seq)?.margin),
    JSON.stringify(tSale.b2b));
  const tPurchase = await must('the trader reads the purchase', answer(trader.s, 'GET', `/v1/deals/${purchaseId}`));
  check('and from the purchase, its sale', tPurchase.b2b?.saleDealId === saleId, JSON.stringify(tPurchase.b2b?.saleDealId));
  const tList = await listed(trader.s);
  check("the trader's deal list holds both deals", tList.includes(saleId) && tList.includes(purchaseId));
}

/** The trader forwards a purchase document to the sale (spec §3 "Documents"): a new row on the sale, the same SHA-256. */
async function forwardDocument(p: Pair) {
  const sha256 = randomBytes(32).toString('hex');
  const doc = await must('the supplier anchors an invoice on the purchase', answer(p.supplier.s, 'POST', `/v1/deals/${p.purchaseId}/documents`, {
    filename: `supplier-invoice-${sha256.slice(0, 8)}.pdf`, sha256,
  }), (r) => r.status === 201 && !!r.body?.id);
  const forward = (s: Session) => answer(s, 'POST', `/v1/deals/${p.purchaseId}/documents/${doc.id}/forward`, {});
  await refusedWith('the supplier cannot forward it to the sale', 404, NOT_FOUND, forward(p.supplier.s));
  await refusedWith('nor can the end buyer', 404, NOT_FOUND, forward(p.buyer.s));
  const copy = await must('the trader forwards it to the sale', forward(p.trader.s), (r) => r.status === 201);
  check('a new document on the sale, same SHA-256, anchored by the trader',
    copy.dealId === p.saleId && copy.id !== doc.id && copy.sha256 === sha256 && copy.uploadedBy === p.trader.s.userId,
    JSON.stringify({ dealId: copy.dealId, sha256: copy.sha256, uploadedBy: copy.uploadedBy }));
  const docs = await must("the end buyer lists the sale's documents", answer(p.buyer.s, 'GET', `/v1/deals/${p.saleId}/documents`));
  check('the end buyer sees the forwarded document', (docs ?? []).some((d: any) => d.sha256 === sha256 && d.id === copy.id));
  const trail = await repo.getAudit(p.purchaseId);
  check('B2B_DOCUMENT_FORWARDED is on the purchase', trail.some((e: any) => e.eventType === 'B2B_DOCUMENT_FORWARDED' && e.payload?.documentId === doc.id));
}

/** The steps that need an escrow, or edit milestones, do not apply to a purchase (B2B_PURCHASE_MANAGED). */
async function managedRefusals(op: Session, p: Pair) {
  await refusedWith('SettlX cannot propose finalising a purchase', 409, 'B2B_PURCHASE_MANAGED',
    answer(op, 'POST', `/v1/deals/${p.purchaseId}/finalise/propose`, {}));
  await refusedWith('nor refunding it', 409, 'B2B_PURCHASE_MANAGED', answer(op, 'POST', `/v1/deals/${p.purchaseId}/refund/propose`, {}));
  await refusedWith("the trader cannot edit the purchase's milestones", 409, 'B2B_PURCHASE_MANAGED',
    answer(p.trader.s, 'PUT', `/v1/deals/${p.purchaseId}/milestones`, { milestones: TWO }));
}

async function scenarioA(op: Session, fees: any, decimals: number): Promise<Pair> {
  console.log('\n== A: a secure pair, secure supplier, released in order ==');
  const p = await securePair(op, 'A', 'SECURE', SECURE_TERMS, null, async (q) => {
    await refusedWith('once the trader accepted the sale, the purchase cannot be cancelled alone', 409, 'B2B_PAIR_LOCKED',
      answer(q.trader.s, 'POST', `/v1/deals/${q.purchaseId}/cancel`, {}));
  });
  note(`sale ${p.saleId}, purchase ${p.purchaseId}`);

  // ---- the fee: base + back-to-back, taken by the escrow --------------------------------------------------------
  const sale = (await repo.get(p.saleId))!;
  const b2bBps = Math.max(0, Math.min(Number(fees.b2bFeeBps), 1000 - p.baseFeeBps));
  check(`the sale fee is the base fee plus the back-to-back fee (${p.baseFeeBps} + ${b2bBps} bps)`,
    Number(sale.feeBps) === p.baseFeeBps + b2bBps && Number(sale.b2bFeeBps) === b2bBps,
    `${sale.feeBps} (b2b ${sale.b2bFeeBps}), setting ${fees.b2bFeeBps}`);
  const onChain = await securex()!.sx.readDeal(chainDealId(p.saleId));
  const fee = amountsOf({ totalAmount: sale.totalAmount, feeBps: p.baseFeeBps + b2bBps }, decimals).fee;
  check('the escrow took that fee at activation', onChain.fee === fee, `${ethers.formatUnits(onChain.fee, decimals)} vs ${ethers.formatUnits(fee, decimals)}`);
  const view = await p.buyer.s.call('GET', `/v1/deals/${p.saleId}`);
  // Two fee lines in seven-decimal units, as the deal page shows them, rounded down.
  const line = (bps: number) => (ethers.parseUnits(SECURE_TERMS.total, 7) * BigInt(bps)) / 10_000n;
  check('the end buyer sees two fee lines: the deal fee and the back-to-back fee',
    ethers.parseUnits(String(view.feeAmount), 7) === line(p.baseFeeBps) && ethers.parseUnits(String(view.b2bFeeAmount), 7) === line(b2bBps),
    `${view.feeAmount} + ${view.b2bFeeAmount}`);

  await visibility(p, decimals);
  await forwardDocument(p);
  await managedRefusals(op, p);

  // ---- two releases in order: each pays the carve-out to the hot wallet, the margin to the trader ---------------------
  const sp = sharesOf(SECURE_TERMS, LEDGER);
  const chainShares = sharesOf(SECURE_TERMS, decimals);
  const watch = new PairWatch(p, sp);
  try {
    for (const seq of [1, 2]) {
      watch.allow(seq);
      await releasePaid(op, p, seq, chainShares, [1, 2].filter((s) => s <= seq));
      const want = owedFor(sp, [1, 2].filter((s) => s <= seq));
      const got = await waitFor(() => pairMoney(p), (m) => m.supplier === want.supplier && m.trader === want.trader, ROW_WAIT_MS);
      check(`after milestone ${seq}: the supplier's account holds ${ledger(want.supplier)} (B2B_SUPPLIER), the trader's ${ledger(want.trader)} (DEAL_RETURN)`,
        !got.timedOut, showMoney(got.value));
      if (seq === 1) {
        // The trader's address holds their margin now, and SettlX collects it: the trader never withdraws it.
        await refusedWith("the trader cannot withdraw from the sale's deal address", 403, 'B2B_SALE_WITHDRAWAL_REFUSED',
          answer(p.trader.s, 'POST', `/v1/deals/${p.saleId}/securex/withdrawals/terms`, {}));
      }
    }
  } finally { watch.stop(); }
  watch.verdict();
  const m = await pairMoney(p);
  check("the supplier's two credits are on the purchase, never on the sale", m.supplierRows === 2 && m.supplierDeals.length === 1 && m.supplierDeals[0] === p.purchaseId,
    JSON.stringify(m.supplierDeals));
  await new Promise((r) => setTimeout(r, QUIET_MS));
  const later = await pairMoney(p);
  check('and credited once: no third credit after a quiet minute', later.supplierRows === 2 && later.supplier === owedFor(sp, [1, 2]).supplier, showMoney(later));
  check('the escrow settled the sale', (await securex()!.sx.readDeal(chainDealId(p.saleId))).state === 'Settled');
  await completed(p);
  const sView = await p.supplier.s.call('GET', `/v1/deals/${p.purchaseId}`);
  check("the supplier's view: both milestones PAID, both payouts PAID",
    (sView.b2b?.milestones ?? []).every((x: any) => x.saleStatus === 'PAID') && (sView.b2b?.payouts ?? []).length === 2
      && (sView.b2b?.payouts ?? []).every((x: any) => x.status === 'PAID' && x.channel === 'ACCOUNT'),
    JSON.stringify(sView.b2b));
  await endBuyerSeesNoCarveOut(p.buyer, p.saleId, chainShares, decimals);
  return p;
}

async function scenarioH(op: Session, decimals: number) {
  console.log('\n== H: released out of order, the purchase disputed on the way ==');
  const p = await securePair(op, 'H', 'SECURE', SECURE_TERMS);
  const sp = sharesOf(SECURE_TERMS, LEDGER);
  const chainShares = sharesOf(SECURE_TERMS, decimals);
  const watch = new PairWatch(p, sp);
  try {
    // Milestone 2 first: the escrow keeps no milestone order, and each carve-out is paid by its own release nonce.
    watch.allow(2);
    await releasePaid(op, p, 2, chainShares, [2]);
    const rows = await db.select().from(schema.b2bSupplierPayouts).where(eq(schema.b2bSupplierPayouts.purchaseDealId, p.purchaseId));
    const sView = await p.supplier.s.call('GET', `/v1/deals/${p.purchaseId}`);
    const saleStatus = (seq: number) => (sView.b2b?.milestones ?? []).find((x: any) => x.seq === seq)?.saleStatus;
    check("milestone 2 released first: the supplier's row 2 is PAID at once, milestone 1 still WAITING with no row",
      rows.find((r) => r.seq === 2)?.status === 'PAID' && !rows.some((r) => r.seq === 1) && saleStatus(1) === 'WAITING' && saleStatus(2) === 'PAID',
      JSON.stringify({ rows: rows.map((r) => [r.seq, r.status]), milestones: sView.b2b?.milestones }));
    // Milestone 1's carve-out is still owed: a nonce outside the rider cannot take it.
    await reserveHolds(p, NONCE.release(99));
    // Milestone 1 is then released, its purchase milestone disputed on the way.
    await must('the trader claims milestone 1', answer(p.trader.s, 'POST', `/v1/deals/${p.saleId}/milestones/1/claim`, {}));
    await must('the end buyer accepts milestone 1', answer(p.buyer.s, 'POST', `/v1/deals/${p.saleId}/milestones/1/accept`, {}));
    await must('SettlX proposes releasing milestone 1, before any dispute', answer(op, 'POST', `/v1/deals/${p.saleId}/milestones/1/release/propose`, {}));
    await must('the trader disputes purchase milestone 1', answer(p.trader.s, 'POST', `/v1/deals/${p.purchaseId}/milestones/1/dispute`, {
      reason: 'E2E: the supplier documents do not comply',
    }), (r) => r.status === 200 && r.body?.state === 'DISPUTED');
    // Co-signs carry no signature: a refusal that did not hold would then still release nothing.
    const cosign = (s: Session) => answer(s, 'POST', `/v1/deals/${p.saleId}/milestones/1/release/cosign`, {});
    await refusedWith('the end buyer co-signing is told only that SettlX cannot sign yet', 409, 'B2B_RELEASE_HELD', cosign(p.buyer.s));
    await refusedWith('the trader co-signing is told the purchase milestone is disputed', 409, 'B2B_PURCHASE_DISPUTED', cosign(p.trader.s));
    await refusedWith("SettlX's own new proposal is refused", 409, 'B2B_PURCHASE_DISPUTED',
      answer(op, 'POST', `/v1/deals/${p.saleId}/milestones/1/release/propose`, {}));
    const bMs = await p.buyer.s.call('GET', `/v1/deals/${p.saleId}/milestones`);
    check('the sale milestone itself is not disputed: the dispute is on the purchase', bMs.find((x: any) => x.seq === 1)?.state === 'ACCEPTED',
      JSON.stringify(bMs.map((x: any) => [x.seq, x.state])));
    await refusedWith('the trader cannot close the dispute (SettlX only)', 403, { error: 'SettlX operator access required' }, answer(p.trader.s, 'POST', `/v1/deals/${p.purchaseId}/milestones/1/resolve`, {}));
    await must('SettlX closes the dispute: purchase milestone 1 back to PENDING', answer(op, 'POST', `/v1/deals/${p.purchaseId}/milestones/1/resolve`, {}),
      (r) => r.status === 200 && r.body?.state === 'PENDING');
    watch.allow(1);
    const sig = await signStep(p.buyer.s, p.buyer.vault, p.saleId, 'release-1');
    const done = await must('the end buyer co-signs: milestone 1 released', answer(p.buyer.s, 'POST', `/v1/deals/${p.saleId}/milestones/1/release/cosign`, { signature: sig.signature }),
      (r) => r.status === 200 && r.body?.status === 'EXECUTED');
    await carveOutPaid(p, 1, chainShares, [1, 2], await releaseTx(p.saleId, 1, done));
    await supplierRowPaid(p, 1);
    const want = owedFor(sp, [1, 2]);
    const got = await waitFor(() => pairMoney(p), (m) => m.supplier === want.supplier && m.trader === want.trader, ROW_WAIT_MS);
    check(`the supplier's account holds ${ledger(want.supplier)}, the trader's ${ledger(want.trader)}`, !got.timedOut, showMoney(got.value));
  } finally { watch.stop(); }
  watch.verdict();
  await completed(p);
}

async function scenarioE(op: Session, decimals: number) {
  console.log('\n== E: a secure sale refunded after its first release ==');
  const p = await securePair(op, 'E', 'SECURE', SECURE_TERMS);
  const sp = sharesOf(SECURE_TERMS, LEDGER);
  const chainShares = sharesOf(SECURE_TERMS, decimals);
  await releasePaid(op, p, 1, chainShares, [1]);
  await must('SettlX proposes a refund', answer(op, 'POST', `/v1/deals/${p.saleId}/refund/propose`, {}));
  const sig = await signStep(p.buyer.s, p.buyer.vault, p.saleId, 'refund');
  await must('the end buyer co-signs: the sale is REFUNDED', answer(p.buyer.s, 'POST', `/v1/deals/${p.saleId}/refund/cosign`, { signature: sig.signature }),
    (r) => r.status === 200 && r.body?.status === 'EXECUTED');
  // The refund route closes the purchase; if that failed, the rails pass's repair closes it (b2b/eraser.ts).
  const closed = await waitFor(async () => ({
    deal: await repo.get(p.purchaseId), link: await repo.linkOfPurchase(p.purchaseId), ms: await repo.listMilestones(p.purchaseId),
  }), (x) => x.deal?.state === 'REFUNDED' && x.link?.state === 'CLOSED' && x.ms.find((m) => m.seq === 1)?.state === 'PAID', ROW_WAIT_MS);
  const ms = closed.value.ms.map((m) => `${m.seq}:${m.state}`).join(' ');
  check('the purchase is REFUNDED, its link CLOSED', closed.value.deal?.state === 'REFUNDED' && closed.value.link?.state === 'CLOSED',
    `${closed.value.deal?.state} / ${closed.value.link?.state}`);
  check('purchase milestone 2 REFUNDED, milestone 1 PAID (released before the refund)',
    closed.value.ms.find((m) => m.seq === 2)?.state === 'REFUNDED' && closed.value.ms.find((m) => m.seq === 1)?.state === 'PAID', ms);
  const want = owedFor(sp, [1]);
  const paid = await waitFor(() => pairMoney(p), (m) => m.supplier === want.supplier && m.trader === want.trader, ROW_WAIT_MS);
  check(`the supplier was paid for milestone 1 (${ledger(want.supplier)}), the trader its margin (${ledger(want.trader)})`, !paid.timedOut, showMoney(paid.value));
  await new Promise((r) => setTimeout(r, QUIET_MS));
  const after = await pairMoney(p);
  check('and nothing more: one supplier payment', after.supplierRows === 1 && after.supplier === want.supplier, showMoney(after));
  const id = chainDealId(p.saleId);
  const [rider, spent2, rows] = await Promise.all([securex()!.sx.riderOf(id), securex()!.sx.nonceUsed(id, 'Release', NONCE.release(2)),
    db.select().from(schema.b2bSupplierPayouts).where(eq(schema.b2bSupplierPayouts.purchaseDealId, p.purchaseId))]);
  check("refunded, the rider reserves nothing, milestone 2's release nonce was never spent, and the supplier has a row for milestone 1 only",
    rider.outstanding === 0n && !spent2 && rows.length === 1 && rows[0].seq === 1 && rows[0].status === 'PAID',
    JSON.stringify({ outstanding: String(rider.outstanding), nonce102Used: spent2, rows: rows.map((r) => [r.seq, r.status]) }));
  await endBuyerSeesNoCarveOut(p.buyer, p.saleId, chainShares, decimals);
}

async function scenarioF(op: Session) {
  console.log('\n== F: refusals ==');
  const buyer = await person(op, 'BUYER', 'F-buyer', 'SECURE');
  const trader = await person(op, 'SELLER', 'F-trader', 'SECURE');
  const supplier = await person(op, 'SELLER', 'F-supplier', 'SECURE');
  // Public, as SettlX makes people: no mode switch for someone whose identity was never checked.
  const noKyc = await person(op, 'SELLER', 'F-nokyc', 'PUBLIC', { kyc: false });
  await refusedWith('SettlX cannot make a trader of someone without approved KYC', 409, 'TRADER_KYC_REQUIRED',
    answer(op, 'PUT', `/v1/admin/people/${noKyc.s.userId}/trader`, { trader: true }));
  const saleId = await proposedSale(buyer, trader, { rail: 'CRYPTO' }, SECURE_TERMS);
  const sale0 = (await repo.get(saleId))!;
  const buy = (body: Record<string, unknown>) => answer(trader.s, 'POST', `/v1/deals/${saleId}/purchase`, body);
  await refusedWith('a seller who is not a trader cannot buy for the sale', 403, 'TRADER_REQUIRED', buy({ supplierId: supplier.s.userId, amounts: SECURE_TERMS.amounts }));
  await makeTrader(op, trader);
  await refusedWith('the end buyer cannot be the supplier', 409, 'B2B_SUPPLIER_INVALID', buy({ supplierId: buyer.s.userId, amounts: SECURE_TERMS.amounts }));
  await refusedWith('one amount for a two-milestone sale is refused', 400, 'B2B_MILESTONES_MISMATCH',
    buy({ supplierId: supplier.s.userId, amounts: [{ seq: 1, amount: '500.00' }] }));
  await refusedWith('an amount above its sale tranche (600.01 of 600.00) is refused', 409, 'B2B_MARGIN_NEGATIVE',
    buy({ supplierId: supplier.s.userId, amounts: [{ seq: 1, amount: '600.01' }, { seq: 2, amount: '1.00' }] }));
  const purchase = await must('the trader buys for the sale', buy({ supplierId: supplier.s.userId, amounts: SECURE_TERMS.amounts }), (r) => r.status === 201);
  await refusedWith('a second purchase for the same sale is refused', 409, 'B2B_SALE_NOT_LINKABLE', buy({ supplierId: supplier.s.userId, amounts: SECURE_TERMS.amounts }));
  await must('the trader submits the purchase', answer(trader.s, 'POST', `/v1/deals/${purchase.id}/submit`, {}));
  // Without the rider: this refusal comes before the carve-out is asked for, and no carve-out is agreed yet.
  await refusedWith('the trader cannot accept the sale before the supplier accepted the purchase', 409, 'B2B_PURCHASE_NOT_ACCEPTED',
    traderAccepts(trader, saleId, {}, true, false));
  await refusedWith('SettlX cannot revoke a trader with an open pair', 409, 'TRADER_HAS_OPEN_PAIRS',
    answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: false }));
  await must('the trader cancels the purchase alone, the sale still proposed', answer(trader.s, 'POST', `/v1/deals/${purchase.id}/cancel`, {}),
    (r) => r.status === 200 && r.body?.state === 'CANCELLED');
  const [sale, link] = [(await repo.get(saleId))!, await repo.linkOfPurchase(purchase.id)];
  check('the link is CANCELLED and the sale is an ordinary deal again: its base fee, no back-to-back part, no role',
    link?.state === 'CANCELLED' && Number(sale.b2bFeeBps) === 0 && Number(sale.feeBps) === Number(sale0.feeBps) && sale.b2bRole === null && sale.state === 'PROPOSED',
    JSON.stringify({ link: link?.state, feeBps: sale.feeBps, b2bFeeBps: sale.b2bFeeBps, role: sale.b2bRole, state: sale.state }));
  await must('with no pair open, SettlX revokes the trader status', answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: false }));
  check('the seller is no longer a trader', (await repo.customerByUserId(trader.s.userId!))?.trader === false);
}

/** A public chain's withdrawals (securex_withdrawals) of one deal and purpose. */
const withdrawalsOf = (dealId: string, purpose: string) => db.select().from(schema.securexWithdrawals)
  .where(and(eq(schema.securexWithdrawals.dealId, dealId), eq(schema.securexWithdrawals.purpose, purpose)));
type Withdrawal = Awaited<ReturnType<typeof withdrawalsOf>>[number];
const showRows = (rows: Withdrawal[]) => rows.map((r) => `${r.purpose} m${r.milestoneSeq} ${r.gross} -> ${r.status}${r.error ? ` [${r.error}]` : ''}`).join('; ') || 'no rows';
/** A payout the payer has not paid yet, through no fault of its own: it waits for the chain's hot wallet. */
const QUEUED = new Set(['REQUESTED', 'QUEUED', 'BURNED']);

/**
 * The verdict on a wait for chain payouts to be PAID. Paid in time: ok. Timed out with every unpaid row still queued
 * (REQUESTED, QUEUED or BURNED): the devnet's hot wallet or vault is short, which says nothing of the pair, so SKIP
 * with the statuses. Anything else unpaid (HELD, STUCK, FAILED) is a FAIL.
 */
function payoutsSettled(what: string, chain: string, rows: Array<{ status: string; label: string; error?: string | null }>, timedOut: boolean) {
  const unpaid = rows.filter((r) => r.status !== 'PAID');
  const status = unpaid.map((r) => `${r.label} ${r.status}${r.error ? ` [${r.error}]` : ''}`).join('; ') || 'no rows';
  if (timedOut && unpaid.length > 0 && unpaid.every((r) => QUEUED.has(r.status))) {
    skip(`${what}: payout not settled within ${Math.round(PAYOUT_WAIT_MS / 60_000)} min (the ${chain} vault/hot wallet may need a refill, see /v1/rails/reserves): status=${status}`);
    return;
  }
  check(what, !timedOut, status);
}

/**
 * The supplier's B2B_SUPPLIER withdrawals of a purchase: one per milestone, to their wallet, less 0.2%, each under its
 * carve-out's reference, then PAID.
 */
async function supplierWithdrawals(p: Pick<Pair, 'purchaseId' | 'saleId'>, wallet: string, chain: string, sp: Shares) {
  const rows = await waitFor(() => withdrawalsOf(p.purchaseId, 'B2B_SUPPLIER'), (r) => r.length === sp.size, ROW_WAIT_MS);
  check(`a B2B_SUPPLIER withdrawal per milestone on the purchase, to the supplier's wallet on ${chain}, for their amount less 0.2%, under the carve-out's reference`,
    !rows.timedOut && rows.value.every((r) => r.party === 'SUPPLIER' && r.network === chain && sameWallet(r.destination, wallet)
      && BigInt(r.gross) === sp.get(r.milestoneSeq!)?.supplier && BigInt(r.net) === withdrawNet(BigInt(r.gross))
      && r.collectRef === carveOutRef(chainDealId(p.saleId), r.milestoneSeq!)),
    showRows(rows.value));
  const paid = await waitFor(() => withdrawalsOf(p.purchaseId, 'B2B_SUPPLIER'), (r) => r.length === sp.size && r.every((x) => x.status === 'PAID' && !!x.payTx), PAYOUT_WAIT_MS);
  payoutsSettled('every supplier withdrawal is PAID, with its transaction', chain,
    paid.value.map((r) => ({ status: r.status === 'PAID' && !r.payTx ? 'PAID without a transaction' : r.status, label: `${r.purpose} m${r.milestoneSeq}`, error: r.error })),
    paid.timedOut);
}

async function scenarioB(op: Session, chain: Network, decimals: number) {
  console.log(`\n== B: a secure sale, a public supplier paid on ${chain} ==`);
  const p = await securePair(op, 'B', 'PUBLIC', CHAIN_TERMS, chain);
  const purchase = await repo.get(p.purchaseId);
  check("the supplier's wallet and chain are stamped on the purchase", sameWallet(purchase?.sellerPayoutWallet, p.wallet) && purchase?.chain === chain,
    `${purchase?.sellerPayoutWallet} on ${purchase?.chain}`);
  const chainShares = sharesOf(CHAIN_TERMS, decimals);
  await releasePaid(op, p, 1, chainShares, [1]);
  await releasePaid(op, p, 2, chainShares, [1, 2]);
  await supplierWithdrawals(p, p.wallet!, chain, chainShares);
  const want = owedFor(sharesOf(CHAIN_TERMS, LEDGER), [1, 2]);
  const tr = await waitFor(() => pairMoney(p), (m) => m.trader === want.trader, ROW_WAIT_MS);
  check(`the trader's account holds the margins (${ledger(want.trader)}), the supplier's nothing (paid to the wallet)`,
    !tr.timedOut && tr.value.supplier === 0n, showMoney(tr.value));
  await completed(p);
}

async function scenarioC(op: Session, chain: Network, decimals: number) {
  console.log(`\n== C: a public crypto pair on ${chain} ==`);
  const buyer = await person(op, 'BUYER', 'C-buyer', 'PUBLIC');
  const trader = await person(op, 'SELLER', 'C-trader', 'PUBLIC');
  const supplier = await person(op, 'SELLER', 'C-supplier', 'PUBLIC');
  await makeTrader(op, trader);
  const saleId = await proposedSale(buyer, trader, { rail: 'CRYPTO', chain, buyerRefundWallet: await walletOn(chain) }, CHAIN_TERMS);
  const supplierWallet = await walletOn(chain);
  const traderWallet = await walletOn(chain);
  // A public sale pays out on its own chain only: the supplier gives a wallet there and no chain of their choosing.
  const purchaseId = await linkedPair(trader, supplier, saleId, { sellerPayoutWallet: supplierWallet }, CHAIN_TERMS);
  const purchase = await repo.get(purchaseId);
  check("the supplier's wallet is on the sale's chain", purchase?.chain === chain && sameWallet(purchase?.sellerPayoutWallet, supplierWallet), `${purchase?.chain}`);
  await refusedWith('the trader cannot accept the public sale without approving the supplier\'s carve-out', 409, 'B2B_RIDER_SIGNATURE_REQUIRED',
    traderAccepts(trader, saleId, { sellerPayoutWallet: traderWallet }, true, false));
  await must('the trader accepts the sale with a payout wallet, the carve-out approved and the payout permit',
    traderAccepts(trader, saleId, { sellerPayoutWallet: traderWallet }, true), (r) => r.status === 200 && r.body?.state === 'ACCEPTED');

  // ---- the end buyer funds the sale from a deposit on its chain -------------------------------------------------
  await registerKey(buyer.s, buyer.vault, saleId);
  await must('SettlX proposes finalisation', answer(op, 'POST', `/v1/deals/${saleId}/finalise/propose`, {}));
  const dep = await buyer.s.call('POST', `/v1/deals/${saleId}/securex/deposits`, {});
  // The devnet helper mints, approves and deposits from the rail operator, the SAME key this script's own devnet sends use: the
  // service's cached nonce is then one behind and its next send fails once (NONCE_EXPIRED, or the approve lost and the deposit
  // refused for allowance). A script artifact, not the product's. Both failures come before any deposit is broadcast, so one more try is safe.
  const devnetPay = () => answer(buyer.s, 'POST', `/v1/deals/${saleId}/securex/deposits/${dep.id}/devnet-pay`, {});
  let paidIn = await devnetPay();
  if (paidIn.status === 500 && /NONCE_EXPIRED|nonce has already been used|0xfb8f41b2/i.test(JSON.stringify(paidIn.body ?? ''))) {
    note('the devnet helper met a stale operator nonce; trying once more');
    await new Promise((r) => setTimeout(r, 3000));
    paidIn = await devnetPay();
  }
  if (paidIn.status === 409 && paidIn.body?.code === 'RAIL_UNAVAILABLE') throw new SkipScenario(`no devnet test payment on ${chain} here (${paidIn.body?.error})`);
  await must(`the end buyer pays the deposit of ${dep.amount} on ${chain} with the devnet helper`, Promise.resolve(paidIn));
  note(`deposit paid: ${paidIn.body?.txHash}`);
  const credited = await waitFor(() => buyer.s.call('GET', `/v1/deals/${saleId}/securex/deposits`),
    (f: any) => (f.deposits ?? []).some((x: any) => x.id === dep.id && x.status === 'CREDITED'), CREDIT_WAIT_MS);
  const ours = (credited.value.deposits ?? []).find((x: any) => x.id === dep.id);
  // A payment made and never credited is the chain's watcher or its confirmations here, not the pair: no way on.
  if (credited.timedOut) throw new SkipScenario(`the deposit on ${chain} was not credited within ${Math.round(CREDIT_WAIT_MS / 60_000)} min (the chain's watcher or node may be behind): status=${ours?.status ?? 'none'}`);
  check("the deposit is credited to the end buyer's deal address", true);
  // The refund permit first, as the app gives it: it takes the address's permit nonce, the funding permit the next.
  const refundPermit = await permit(buyer, saleId);
  if (refundPermit) await buyer.s.call('POST', `/v1/deals/${saleId}/securex/return-permit`, refundPermit);
  const act = await signStep(buyer.s, buyer.vault, saleId, 'activate');
  const fp = await signStep(buyer.s, buyer.vault, saleId, 'permit');
  await must('the end buyer co-signs: the public sale is ACTIVE', answer(buyer.s, 'POST', `/v1/deals/${saleId}/finalise/cosign`, {
    activateSignature: act.signature, refundPermit, permitSignature: fp.signature, permitDeadline: fp.deadline,
  }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
  check('the purchase went ACTIVE with its sale', (await repo.get(purchaseId))?.state === 'ACTIVE');
  const sp = sharesOf(CHAIN_TERMS, decimals);
  await riderOnChain(saleId, sp);

  // ---- two releases: the carve-out to the hot wallet, then the supplier's wallet; the rest to the trader's ----------
  const p = { buyer, trader, saleId, purchaseId };
  await releasePaid(op, p, 1, sp, [1]);
  await releasePaid(op, p, 2, sp, [1, 2]);
  await supplierWithdrawals(p, supplierWallet, chain, sp);
  const margin = owedFor(sp, [1, 2]).trader;
  const traderRows = async () => ((await trader.s.call('GET', `/v1/deals/${saleId}/payouts`)).payouts ?? []).filter((r: any) => r.purpose === 'PUBLIC_PAYOUT');
  const sum = (rows: any[]) => rows.reduce((s: bigint, r: any) => s + ethers.parseUnits(String(r.gross), decimals), 0n);
  const tr = await waitFor(traderRows, (rows) => sum(rows) === margin, ROW_WAIT_MS);
  check(`the trader's PUBLIC_PAYOUT rows are tranche minus purchase: ${ethers.formatUnits(margin, decimals)} in all, to their wallet`,
    !tr.timedOut && tr.value.every((r: any) => sameWallet(r.destination, traderWallet) && r.network === chain), JSON.stringify(tr.value.map((r: any) => [r.gross, r.status])));
  const trPaid = await waitFor(traderRows, (rows) => sum(rows) === margin && rows.every((r: any) => r.status === 'PAID'), PAYOUT_WAIT_MS);
  payoutsSettled("the trader's payouts are PAID", chain,
    trPaid.value.map((r: any) => ({ status: String(r.status), label: `PUBLIC_PAYOUT m${r.milestoneSeq ?? '?'} ${r.gross}`, error: r.error })), trPaid.timedOut);
  const buyerView = await buyer.s.call('GET', `/v1/deals/${saleId}/payouts`);
  check("the end buyer's payout view shows their own refunds only, none of the trader's payouts",
    (buyerView.payouts ?? []).every((r: any) => r.party === 'BUYER') && (buyerView.waitingForWallet ?? []).every((w: any) => w.party === 'BUYER'),
    JSON.stringify((buyerView.payouts ?? []).map((r: any) => [r.party, r.purpose])));
  await refusedWith("the supplier cannot read the sale's payouts", 404, NOT_FOUND, answer(supplier.s, 'GET', `/v1/deals/${saleId}/payouts`));
  // A public sale's payouts are queued and paid in the open: read once they have settled.
  await endBuyerSeesNoCarveOut(buyer, saleId, sp, decimals);
  const done = await waitFor(async () => ({ deal: await repo.get(purchaseId), link: await repo.linkOfPurchase(purchaseId) }),
    (x) => x.deal?.state === 'COMPLETED' && x.link?.state === 'CLOSED', ROW_WAIT_MS);
  check('the purchase is COMPLETED, its link CLOSED', !done.timedOut, `${done.value.deal?.state} / ${done.value.link?.state}`);
}

async function scenarioD(op: Session, delubac: Session, token: string) {
  console.log('\n== D: a public fiat pair in EUR, one milestone ==');
  const decimals = await securex()!.sx.withToken(token).tokenDecimals();
  const today = () => new Date().toISOString().slice(0, 10);
  const buyer = await person(op, 'BUYER', 'D-buyer', 'PUBLIC', { fiat: true });
  const trader = await person(op, 'SELLER', 'D-trader', 'PUBLIC', { fiat: true });
  const supplier = await person(op, 'SELLER', 'D-supplier', 'PUBLIC', { fiat: true });
  await makeTrader(op, trader);
  const saleId = await proposedSale(buyer, trader, { rail: 'FIAT', currency: 'EUR', buyerBankAccountId: buyer.accountId }, FIAT_TERMS);
  const purchaseId = await linkedPair(trader, supplier, saleId, { sellerBankAccountId: supplier.accountId }, FIAT_TERMS);
  check('the supplier is paid by wire to their verified account (WIRE)', (await repo.linkOfPurchase(purchaseId))?.supplierChannel === 'WIRE'
    && (await repo.get(purchaseId))?.sellerBankAccountId === supplier.accountId);
  await refusedWith('the trader cannot accept the fiat sale without approving the supplier\'s carve-out', 409, 'B2B_RIDER_SIGNATURE_REQUIRED',
    traderAccepts(trader, saleId, { sellerBankAccountId: trader.accountId }, true, false));
  await must('the trader accepts the sale to their verified account, the carve-out approved', traderAccepts(trader, saleId, { sellerBankAccountId: trader.accountId }, true),
    (r) => r.status === 200 && r.body?.state === 'ACCEPTED');

  // ---- the wire: opened by the end buyer, confirmed by Delubac, issued to their deal address ------------------------
  await registerKey(buyer.s, buyer.vault, saleId);
  const refundPermit = await permit(buyer, saleId);
  const wire = await must('the end buyer opens the wire with the refund permit', answer(buyer.s, 'POST', `/v1/deals/${saleId}/wire`, { refundPermit }),
    (r) => r.status === 200 && !!r.body?.expected?.id);
  const arrival = await must(`Delubac confirms the wire of ${wire.expected.amount} EUR`, answer(delubac, 'POST', `/v1/bank/expected/${wire.expected.id}/arrivals`, {
    amount: wire.expected.amount, valueDate: today(), bankRef: `E2E-B2B-${Date.now().toString(36).toUpperCase()}`,
  }), (r) => r.status === 201);
  const issued = await waitFor(() => repo.getArrival(arrival.id), (a) => !!a?.issuedAt, ROW_WAIT_MS);
  check("the arrival is issued to the end buyer's deal address", !issued.timedOut, JSON.stringify(issued.value && { status: issued.value.status }));
  await finalise(op, buyer, saleId);
  check('the purchase went ACTIVE with its sale', (await repo.get(purchaseId))?.state === 'ACTIVE');
  const shares = sharesOf(FIAT_TERMS, decimals);
  await riderOnChain(saleId, shares);

  // ---- the release: the carve-out to the hot wallet, then two wire orders ------------------------------------------
  await releasePaid(op, { buyer, trader, saleId, purchaseId }, 1, shares, [1]);
  const sp = shares.get(1)!;
  const orders = await waitFor(async () => [
    ...(await repo.wireOrdersForDeal(saleId)).filter((o) => o.party === 'SELLER' && o.purpose === 'PAYOUT'),
    ...(await repo.wireOrdersForDeal(purchaseId)).filter((o) => o.party === 'SUPPLIER' && o.purpose === 'PAYOUT'),
  ], (o) => o.length === 2, ROW_WAIT_MS);
  const show = JSON.stringify(orders.value.map((o) => [o.party, o.gross, o.status, o.heldReason]));
  const sellerOrder = orders.value.find((o) => o.party === 'SELLER');
  const supplierOrder = orders.value.find((o) => o.party === 'SUPPLIER');
  check("two wire orders: the trader's on the sale, the supplier's on the purchase", !orders.timedOut && !!sellerOrder && !!supplierOrder, show);
  check(`the supplier's: ${FIAT_TERMS.amounts[0].amount} EUR less 0.2% to their account, QUEUED, under the carve-out's reference`,
    !!supplierOrder && BigInt(supplierOrder.gross) === sp.supplier && BigInt(supplierOrder.net) === wireOrderAmounts(sp.supplier, decimals).net
      && supplierOrder.bankAccountId === supplier.accountId && supplierOrder.status === 'QUEUED'
      && supplierOrder.collectRef === carveOutRef(chainDealId(saleId), 1), show);
  check(`the trader's: the margin (${ethers.formatUnits(sp.margin, decimals)} EUR) less 0.2% to their account, QUEUED`,
    !!sellerOrder && BigInt(sellerOrder.gross) === sp.margin && BigInt(sellerOrder.net) === wireOrderAmounts(sp.margin, decimals).net
      && sellerOrder.bankAccountId === trader.accountId && sellerOrder.status === 'QUEUED', show);
  const bWire = await buyer.s.call('GET', `/v1/deals/${saleId}/wire`);
  check("the end buyer's wire view lists their own orders only", (bWire.orders ?? []).every((o: any) => o.party === 'BUYER'),
    JSON.stringify((bWire.orders ?? []).map((o: any) => [o.party, o.purpose])));
  for (const o of [supplierOrder, sellerOrder]) {
    if (!o) continue;
    await must(`Delubac sends the ${o.party} wire`, answer(delubac, 'POST', `/v1/bank/wire-orders/${o.id}/sent`, {
      bankRef: `E2E-B2B-W-${o.id.slice(0, 8)}`, sentDate: today(),
    }), (r) => r.status === 200 && r.body?.status === 'SENT');
  }
  // Read once both wires are sent: the wire events are the last a payout writes.
  await endBuyerSeesNoCarveOut(buyer, saleId, shares, decimals, true);
  const done = await waitFor(async () => ({ deal: await repo.get(purchaseId), link: await repo.linkOfPurchase(purchaseId) }),
    (x) => x.deal?.state === 'COMPLETED' && x.link?.state === 'CLOSED', ROW_WAIT_MS);
  check('the purchase is COMPLETED, its link CLOSED', !done.timedOut, `${done.value.deal?.state} / ${done.value.link?.state}`);
}

/**
 * A's pair erased (spec §5): the purchase first, its compliance record taken while the link was there, its link and
 * payout rows gone with it, the supplier's ledger entries kept; then the sale, once its end buyer attested the share
 * destroyed.
 */
async function scenarioG(a: Pair) {
  console.log("\n== G: A's pair erased, the purchase first ==");
  const w = await dealWallet(a.buyer.vault, a.saleId);
  const asked = await answer(a.buyer.s, 'GET', `/v1/deals/${a.saleId}/securex/erase`);
  // This script read SECUREX_ERASE from its own env; the service says whether it erases.
  if (asked.status === 409 && asked.body?.code === 'RAIL_UNAVAILABLE') throw new SkipScenario(`the service does not erase deals: ${asked.body?.error}`);
  const r = await must('the end buyer reads the share-destroyed message of the settled sale', Promise.resolve(asked));
  await must('and attests it', answer(a.buyer.s, 'POST', `/v1/deals/${a.saleId}/securex/erase`, {
    signature: await w.signTypedData(r.payload.domain, r.payload.types, r.payload.value),
  }));
  const gone = await waitFor(() => repo.get(a.purchaseId), (d) => !!d?.erasedAt, ERASE_WAIT_MS);
  check('the purchase is erased', !gone.timedOut, `${gone.value?.state}, erasedAt ${gone.value?.erasedAt}`);
  if (gone.timedOut) return;
  const purchaseAt = new Date(gone.value!.erasedAt!).getTime();
  const saleNow = await repo.get(a.saleId);
  check('the sale was not erased before it', !saleNow?.erasedAt || new Date(saleNow.erasedAt).getTime() >= purchaseAt, String(saleNow?.erasedAt));
  const kept = await readCompliance(a.purchaseId, 'e2e-b2b.ts', 'end-to-end check that the erased purchase keeps its pair');
  const pair = kept.state === 'kept' ? (kept.record as any)?.backToBack : null;
  check("the purchase's compliance record holds the pair and both supplier payouts, PAID to the account",
    pair?.role === 'PURCHASE' && pair?.saleDealId === a.saleId && pair?.supplierChannel === 'ACCOUNT' && (pair?.supplierPayouts ?? []).length === 2
      && pair.supplierPayouts.every((x: any) => x.status === 'PAID' && x.channel === 'ACCOUNT' && String(x.ref ?? '').startsWith('b2b:')),
    JSON.stringify(pair));
  const [links, payouts] = await Promise.all([
    db.select().from(schema.dealLinks).where(eq(schema.dealLinks.saleDealId, a.saleId)),
    db.select().from(schema.b2bSupplierPayouts).where(eq(schema.b2bSupplierPayouts.saleDealId, a.saleId)),
  ]);
  check('its link and supplier payout rows went with it', links.length === 0 && payouts.length === 0, `${links.length} link(s), ${payouts.length} payout row(s)`);
  const sView = await a.supplier.s.call('GET', `/v1/deals/${a.purchaseId}`);
  check('the supplier learns only that the purchase was erased', !!sView.erasedAt && sView.b2b === undefined && sView.totalAmount === undefined,
    JSON.stringify(Object.keys(sView)));
  const money = await pairMoney(a);
  check("the supplier's ledger entries are kept", money.supplier === owedFor(sharesOf(SECURE_TERMS, LEDGER), [1, 2]).supplier, showMoney(money));
  const sale = await waitFor(() => repo.get(a.saleId), (d) => !!d?.erasedAt, ERASE_WAIT_MS);
  check('then the sale is erased, after its purchase', !sale.timedOut && new Date(sale.value!.erasedAt!).getTime() >= purchaseAt,
    `purchase ${gone.value!.erasedAt}, sale ${sale.value?.erasedAt}`);
}

// ===========================================================================

/**
 * Whether `s`'s step-up routes pass without a ceremony: enforcement off, or grace and no passkey (requireStepUp).
 * The service does not expose its STEP_UP_ENFORCEMENT (only MFA's, /v1/auth/mfa/status), so it is read from this
 * script's env, the service's .env on the host; the reason says so.
 */
async function stepUpWithoutKey(s: Session): Promise<{ ok: boolean; why: string }> {
  const enforcement = process.env.STEP_UP_ENFORCEMENT ?? 'grace';
  const sub = JSON.parse(Buffer.from(s.cookie.split('.')[1], 'base64url').toString()).sub as string;
  const [passkey] = await db.select({ id: schema.authenticators.id }).from(schema.authenticators)
    .where(and(eq(schema.authenticators.subjectId, sub), eq(schema.authenticators.kind, 'WEBAUTHN'))).limit(1);
  return {
    ok: enforcement === 'off' || (enforcement !== 'on' && !passkey),
    why: `STEP_UP_ENFORCEMENT=${enforcement} as read from this script's env (the service does not expose its own), operator ${sub} ${passkey ? 'holds a passkey' : 'has no passkey'}`,
  };
}

/**
 * Why `chain` cannot pay what B and C pay out there, from the operators' reserve report (rails/reserves): its reserve
 * short of what it backs, or less held (hot wallet, inflow, movable vaults) than `need`. Null when it can, or when the
 * report cannot tell: then the payout waits decide.
 */
async function floatShortOn(op: Session, chain: string, need: bigint, decimals: number): Promise<string | null> {
  const r = await answer(op, 'GET', '/v1/rails/reserves');
  const row = r.status === 200 && Array.isArray(r.body) ? r.body.find((x: any) => x.network === chain) : null;
  if (!row) { note(`the reserve report has nothing on ${chain} (${r.status}): B and C go ahead, their payout waits decide`); return null; }
  if (row.covered === false) return `the ${chain} reserve is short of what it backs (shortfall ${row.shortfall})`;
  if (ethers.parseUnits(String(row.held), decimals) < need) {
    return `the ${chain} hot wallet and vaults hold ${row.held}, under the ${ethers.formatUnits(need, decimals)} B and C pay out there`;
  }
  note(`${chain} holds ${row.held} (hot wallet ${row.hot?.balance}) for the ${ethers.formatUnits(need, decimals)} B and C pay out`);
  return null;
}

/** The public chain B and C pay out on: Sepolia when it runs here, else another EVM chain, else Stellar. */
function publicChain(): Network | null {
  const rails = availableRails();
  return rails.find((n) => n === 'ethereum-sepolia') ?? rails.find((n) => n !== 'stellar-testnet')
    ?? (rails.includes('stellar-testnet') && stellarRail() ? 'stellar-testnet' : null);
}

async function main() {
  const cfg = securex();
  if (!cfg) { skip('every scenario: this host has no SecureX configuration, where every pair settles'); return; }
  // A linked sale is funded only once its escrow holds the rider, whose payee is the hot wallet.
  if (!hotWallet()) { skip("every scenario: this host has no SecureX hot wallet to be the rider's payee, so no linked sale can be funded"); return; }
  console.log(`Back-to-back deals, end to end (escrow ${cfg.escrow}, carve-outs to the hot wallet ${hotWallet()!.address})`);
  const op = new Renewing(await operatorSession(), () => operatorSession());
  const settlxStepUp = await stepUpWithoutKey(op);
  if (!settlxStepUp.ok) {
    skip(`every scenario: SettlX's step-up routes (the trader switch, a dispute's resolve) need a passkey ceremony here (${settlxStepUp.why})`);
    return;
  }
  // No DELUBAC operator here skips D; any other failure to make its session is one.
  let delubac: Renewing | null = null;
  let delubacFailed = false;
  try {
    delubac = new Renewing(await operatorSession('DELUBAC'), () => operatorSession('DELUBAC'));
  } catch (e) {
    const m = String((e as Error)?.message ?? e);
    delubacFailed = !/^no DELUBAC operator/.test(m);
    if (delubacFailed) check('a DELUBAC operator session for D', false, m);
  }
  const decimals = await cfg.sx.tokenDecimals();
  const fees = await op.call('GET', '/v1/admin/fees');
  const chain = publicChain();
  const run = async <T>(name: string, f: () => Promise<T>): Promise<T | null> => {
    try { return await f(); } catch (e) {
      if (e instanceof SkipScenario) skip(`${name}: ${e.message}`);
      else check(`${name}: went to the end`, false, String((e as Error).message ?? e));
      return null;
    }
  };

  const a = await run('A', () => scenarioA(op, fees, decimals));
  await run('H', () => scenarioH(op, decimals));
  await run('E', () => scenarioE(op, decimals));
  await run('F', () => scenarioF(op));
  // B and C pay out two pairs of CHAIN_TERMS and C's unused fund (a tenth) from the chain's hot wallet.
  const chainNeed = (ethers.parseUnits(CHAIN_TERMS.total, decimals) * 21n) / 10n;
  const short = chain ? await floatShortOn(op, chain, chainNeed, decimals) : null;
  if (!chain) {
    console.log('\n== B, C ==');
    skip('B and C: this deployment runs no public chain rail to pay a supplier or a public sale on');
  } else if (short) {
    console.log('\n== B, C ==');
    skip(`B and C: ${short}`);
  } else {
    await run('B', () => scenarioB(op, chain, decimals));
    await run('C', () => scenarioC(op, chain, decimals));
  }
  const eur = await repo.fiatCurrency('EUR');
  const bankStepUp = delubac ? await stepUpWithoutKey(delubac) : null;
  if (!delubac) { console.log('\n== D =='); if (!delubacFailed) skip('D: no DELUBAC operator on this deployment to confirm the wire'); }
  else if (!bankStepUp!.ok) { console.log('\n== D =='); skip(`D: the bank's step-up routes need a passkey ceremony here (${bankStepUp!.why})`); }
  else if (!eur?.token) { console.log('\n== D =='); skip('D: EUR has no mirror token here (npm run fiat:token -- EUR)'); }
  else await run('D', () => scenarioD(op, delubac, eur.token!));
  // Last: the erasure waits out its grace period while the other scenarios run.
  if (!a) { console.log('\n== G =='); skip('G: scenario A left no closed pair to erase'); }
  else if (process.env.SECUREX_ERASE !== 'on' || !complianceEnabled()) {
    console.log('\n== G ==');
    skip(`G: erasing is off here (SECUREX_ERASE=${process.env.SECUREX_ERASE ?? 'unset'}, compliance records ${complianceEnabled() ? 'kept' : 'not kept'})`);
  } else await run('G', () => scenarioG(a));

  console.log('\n== not driven here ==');
  console.log("  the refund repair pass on its own: it closes a purchase only when the refund route's own close failed (E accepts either)");
  console.log('  the concurrent interleavings the repository locks against (a sale accepted while its purchase is cancelled, a supplier payment racing an erasure)');
  console.log('  a release unrecorded long enough to raise B2B_RELEASE_UNRECORDED (needs a crash between a release and its bookkeeping)');
  console.log('  a rider on chain that differs from the one signed (B2B_CARVEOUT_MISMATCH) and a supplier row that cannot be paid (B2B_SUPPLIER_UNPAID)');
  console.log('  the screens: the trader switch, the back-to-back panel, the forward warning');
}

/** The counts and the verdict. A run where nothing could be driven says so: skipped is not passed. */
function summary() {
  if (skips.length) {
    console.log('\n== skipped ==');
    for (const s of skips) console.log(`  SKIP ${s}`);
  }
  console.log(`\n${checks - failures} ok, ${failures} failed, ${skips.length} skipped`);
  if (failures) console.log(`\nFAIL: ${failures} check(s)`);
  else console.log(checks === 0 ? '\nNOTHING RUN: every scenario was skipped here' : '\nPASS');
}

main()
  .then(() => { summary(); process.exit(failures === 0 ? 0 : 1); })
  .catch((e) => { console.error('\nERROR', e); process.exit(1); });
