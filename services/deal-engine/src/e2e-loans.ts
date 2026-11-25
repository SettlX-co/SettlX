import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { and, eq, sql } from 'drizzle-orm';
import { makeProvider } from '@settlx/securex';
import { API, Session, dealWallet, newDeal, operatorSession, registerKey, signStep } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { securex } from './securex.service';
import { amountsOf, chainDealId } from './securex/actions';
import { NONCE } from './securex/nonces';
import { hotWallet } from './accounts/hot-wallet';
import { carveOutRef } from './b2b/carve-out';
import { availableRails, type Network } from './rails/runtime';
import { devnetReceiver, stellarRail } from './rails/stellar';
import { loanStore } from './loans/store';
import { LOAN_NOT_NEEDED } from './loans/disburse';
import type { LoanRepayment } from './loans/types';
import { db, schema } from './db/client';

/**
 * Deal loans end to end on the devnet (docs/superpowers/specs/2026-11-24-deal-loans-design.md §7), through the real
 * routes (loans/routes.ts and the deal, finalise, release, refund and deposit routes of server.ts), with the running
 * service's passes moving repayments to the lender wallet, marking delivery and recording deposits (loans/tick.ts).
 *
 *   A  a secure deal financed at 50% (500.00 of 1000.00): the request refusals (LOAN_TOO_LARGE, LOAN_TERM_INVALID, the
 *      seller, LOAN_FIAT_UNSUPPORTED, LOAN_EXISTS); the deal page splits what SettlX finances from what the buyer
 *      brings; an approval with a funding permit under fifteen minutes is refused (SIGNATURE_INVALID); at funding the
 *      buyer's account pays only its part (600.00) and the lender's principal reaches the buyer's deal address on
 *      chain, the loan DISBURSED and written delivered; a funded deal is no longer financed; a loan not seen delivered
 *      is not repaid by hand or by deposit (LOAN_NOT_DELIVERED); malformed amounts (LOAN_AMOUNT_INVALID) and too much
 *      (LOAN_OVERPAY); one release, then a refund: what comes back to the buyer repays the loan first (LOAN_REPAY), and
 *      each repayment reaches the lender wallet; the rest is repaid from the account until REPAID.
 *   B  the buyer's own money first: a buyer whose deal address already holds the whole funding has the loan they
 *      accepted CANCELLED as not needed, the lender sending nothing; one holding all but 200.00 has the principal
 *      written down to 200.00 (LOAN_PRINCIPAL_REDUCED) and only that sent. Neither account is debited.
 *   C  funding started: with the deal's funding claimed (the first step of a finalisation that met its quorum), a
 *      loan is not asked for, offered, accepted, nor an accepted one withdrawn (LOAN_FUNDING_STARTED).
 *   D  a financed back-to-back sale (secure supplier): the trader cannot accept it without approving the supplier's
 *      carve-out (B2B_RIDER_SIGNATURE_REQUIRED); the release pays the carve-out to SettlX's hot wallet, the supplier is
 *      paid from it (their row PAID under the carve-out's reference) and the trader collected their margin, neither
 *      touching the loan; the refund repays it from the end buyer's money only.
 *   E  a public crypto deal on an EVM rail (100.00, 50.00 financed): the deposit asks only for the buyer's part, the
 *      loan is paid in at funding, the account is closed to a public borrower, and a deposit opened to the lender
 *      wallet (deposit_intents.loan_id) repays the loan: REPAID by DEPOSIT.
 *   F  an overdue loan (its due date moved back in the database): OVERDUE in SettlX's queue, it blocks another loan
 *      (LOAN_OVERDUE_BLOCKS) until written off with a note; then the buyer may ask again.
 *
 * E is kept a tenth of A, as e2e-public-crypto and e2e-b2b keep public deals small: its deposits draw on SettlX's
 * test USDC on that chain. Whatever this deployment cannot drive, or has run out of, is reported as SKIP with its
 * reason, never as a failure: no SecureX, lending off (no SECUREX_LENDER_KEY), not the devnet (no test money for the
 * lender or an account), an operator with a passkey while step-up is enforced, no public EVM rail, a devnet payment
 * the rail refuses or a deposit never credited (the chain's watcher, or its exhausted test money). Polls ride out a
 * few transient read failures (a 5xx, the network, the database); every wait is bounded.
 *
 * Step-up: SettlX's offer and write-off, and the buyer's acceptance and repayment, take a passkey ceremony from
 * whoever holds one. As the other scripts, this one relies on the service's `grace` step-up for subjects without a
 * passkey: the SETTLX operator operatorSession() picks must have none (checked first, with STEP_UP_ENFORCEMENT read
 * from this script's env: the service does not expose its own); the customers made here never have one.
 *
 * Run ON THE HOST, against the running service, with the service's .env (it reads the database, approves KYC, mints
 * operator sessions and devnet test money, as the other e2e scripts do), after migrations 0040 and 0041:
 *
 *   node_modules/.bin/dotenv -e .env -- node_modules/.bin/tsx src/e2e-loans.ts [network]
 *
 * `network` is E's chain (default: the first EVM rail). Fresh users and deals each run. Exits non-zero on any failed
 * check; a run where everything was skipped says NOTHING RUN rather than PASS.
 */

const minutes = (v: string | undefined, d: number) => (v ? Number(v) : d * 60_000);
const ROW_WAIT_MS = minutes(process.env.E2E_ROW_WAIT_MS, 10);
const CREDIT_WAIT_MS = minutes(process.env.E2E_CREDIT_WAIT_MS, 15);
/** For the loans pass (every 15 s) to write a loan delivered or move a repayment to the lender wallet. */
const PASS_WAIT_MS = minutes(process.env.E2E_PASS_WAIT_MS, 5);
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

/** A devnet facility this scenario needs is missing or exhausted here: thrown to end the scenario, reported as SKIP. */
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

/** Refused with `status` and either machine code `code` or, for a refusal without one, the exact `error` the server sends. */
async function refusedWith(what: string, status: number, code: string | { error: string }, p: Promise<Answer>) {
  const r = await p;
  const said = typeof code === 'string' ? r.body?.code === code : r.body?.error === code.error;
  check(what, r.status === status && said, shown(r));
  return r;
}

/** A read that may succeed if tried again: a 5xx from the service, or a failure that is not an HTTP answer at all. */
const transient = (e: unknown) => {
  const m = String((e as Error)?.message ?? e);
  return / -> 5\d\d /.test(m) || !/ -> \d{3} /.test(m);
};
const POLL_RETRIES = 3;

/** Poll `fn` every 5 s until `ok` or `ms` has passed: the last value, and `timedOut`. Transient failures are retried. */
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

/** A customer made by SettlX, signed in, in `mode`, KYC approved; `vault` is the secret their deal keys derive from. */
async function person(op: Session, party: 'BUYER' | 'SELLER', tag: string, mode: 'SECURE' | 'PUBLIC') {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-loans-${tag}-${suffix}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E loans ${tag} ${suffix}`, party, country: 'FR' });
  const s = new Renewing(await login(email, made.password, made.userId), () => login(email, made.password, made.userId));
  const k = await repo.upsertKyc({ userId: s.userId!, legalName: `E2E Loans ${tag}`, countryCode: 'FR', documentType: 'passport' });
  await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-loans.ts' });
  const profile = await s.call('GET', '/v1/me/profile');
  if (profile.mode !== mode) await op.call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: mode.toLowerCase() });
  return { s, vault: randomBytes(32) };
}
type Person = Awaited<ReturnType<typeof person>>;

/** Devnet test money for a secure buyer's account; its absence is the deployment's, and the scenario is skipped. */
async function testMoney(buyer: Person) {
  const r = await answer(buyer.s, 'POST', '/v1/account/devnet-topup', {});
  if (r.status === 404 || (r.status === 409 && r.body?.code === 'RAIL_UNAVAILABLE')) {
    throw new SkipScenario(`no devnet test money for a secure account here (${r.status} ${r.body?.code ?? r.body?.error ?? ''})`);
  }
  check('test money for the buyer', r.status === 200, shown(r));
  if (r.status !== 200) throw new Error(`test money: ${shown(r)}`);
}

// ---- what every scenario shares ---------------------------------------------------------------------------------------

interface Ctx {
  op: Renewing;
  decimals: number;
  lender: string;
  provider: ethers.JsonRpcProvider;
  token: string;
}

const base = (c: Ctx, v: string | number) => ethers.parseUnits(String(v), c.decimals);
const units = (c: Ctx, v: bigint) => ethers.formatUnits(v, c.decimals);

const ERC20 = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
/** What transaction `tx` moved in the SecureX token to `to` (from `from`, when given), read from its receipt: 0n if not mined or reverted. */
async function paidIn(c: Ctx, tx: string, to: string, from?: string): Promise<bigint> {
  const rc = await c.provider.getTransactionReceipt(tx);
  if (!rc || rc.status !== 1) return 0n;
  let sum = 0n;
  for (const log of rc.logs) {
    if (log.address.toLowerCase() !== c.token.toLowerCase()) continue;
    const ev = ERC20.parseLog({ topics: [...log.topics], data: log.data });
    if (!ev || ev.name !== 'Transfer') continue;
    if (String(ev.args[1]).toLowerCase() !== to.toLowerCase()) continue;
    if (from && String(ev.args[0]).toLowerCase() !== from.toLowerCase()) continue;
    sum += ev.args[2] as bigint;
  }
  return sum;
}

const entriesOf = (userId: string) => db.select().from(schema.accountEntries).where(eq(schema.accountEntries.userId, userId));
type Entry = Awaited<ReturnType<typeof entriesOf>>[number];
/** The size of a user's `kind` entries on `dealId`, summed in ledger units (a debit stored negative counts as its size). */
const ledgerSum = (rows: Entry[], kind: string, dealId: string) => {
  const s = rows.filter((r) => r.kind === kind && r.dealId === dealId).reduce((t, r) => t + ethers.parseUnits(String(r.amount), LEDGER), 0n);
  return s < 0n ? -s : s;
};
const ledger = (v: bigint) => ethers.formatUnits(v, LEDGER);
/** A positive token amount as one ledger row holds it: formatUnits, then numeric(38,6), which rounds half up. */
const toLedger = (c: Ctx, v: bigint) => {
  if (c.decimals <= LEDGER) return v * 10n ** BigInt(LEDGER - c.decimals);
  const d = 10n ** BigInt(c.decimals - LEDGER);
  return v / d + ((v % d) * 2n >= d ? 1n : 0n);
};
/** Repayment rows (as the loan view shows them) in ledger units, row by row as each was written. */
const rowsInLedger = (c: Ctx, rows: Array<{ amount: string }>) => rows.reduce((s, r) => s + toLedger(c, base(c, r.amount)), 0n);

const loanOf = async (s: Session, dealId: string) => (await s.call('GET', `/v1/deals/${dealId}/loan`)).loan;

/** A secure deal (1000.00 by default, 60/40), PROPOSED, settling on SecureX. */
async function secureDeal(buyer: Person, seller: Person, total = '1000.00'): Promise<string> {
  const id = await newDeal(buyer.s, seller.s, total);
  const d = await repo.get(id);
  if (d?.settlementChain !== 'securex') throw new SkipScenario(`this deployment settles the deal on ${d?.settlementChain}, not SecureX: a loan needs SecureX`);
  return id;
}

/** The return permit of a party's deal address, signed with their deal key; undefined when none is needed. */
async function permit(p: Person, dealId: string) {
  const r = await p.s.call('GET', `/v1/deals/${dealId}/securex/return-permit`);
  if (!r.needed) return undefined;
  const w = await dealWallet(p.vault, dealId);
  return { signature: await w.signTypedData(r.payload.domain, r.payload.types, r.payload.value), deadline: r.deadline };
}
/** A party registers their deal key and gives their return permit (before the funding permit takes the next permit nonce). */
async function keyAndPermit(p: Person, dealId: string): Promise<string> {
  const address = await registerKey(p.s, p.vault, dealId);
  const rp = await permit(p, dealId);
  if (rp) await must("the party gives their deal address's return permit", answer(p.s, 'POST', `/v1/deals/${dealId}/securex/return-permit`, rp));
  return address;
}
/** A secure seller: key, return permit, acceptance with the activation signature. */
async function sellerAccepts(seller: Person, dealId: string) {
  await keyAndPermit(seller, dealId);
  const { signature } = await signStep(seller.s, seller.vault, dealId, 'activate');
  await must('the seller accepts the deal', answer(seller.s, 'POST', `/v1/deals/${dealId}/accept`, { signature }), (r) => r.status === 200 && r.body?.state === 'ACCEPTED');
}
/** The buyer co-signs SettlX's finalisation (activation and the funding permit): the deal is funded and ACTIVE. */
async function buyerFinalises(buyer: Person, dealId: string, label: string, opts: { afterScriptIssue?: boolean } = {}) {
  const act = await signStep(buyer.s, buyer.vault, dealId, 'activate');
  const fp = await signStep(buyer.s, buyer.vault, dealId, 'permit');
  const cosign = () => answer(buyer.s, 'POST', `/v1/deals/${dealId}/finalise/cosign`, {
    activateSignature: act.signature, permitSignature: fp.signature, permitDeadline: fp.deadline,
  });
  return must(`${label}: the buyer co-signs, the deal is funded and ACTIVE`, opts.afterScriptIssue ? onceMoreOnStaleNonce(label, cosign) : cosign(),
    (r) => r.status === 200 && r.body?.status === 'EXECUTED');
}

/**
 * The registrar nonce a script-side `sx.devnetIssue` leaves stale in the service. The issue is sent from the SAME
 * registrar key as the service's escrow transactions, by this process's own NonceManager: the service's cached
 * nonce is then one behind, its next registrar send is refused once ("nonce has already been used", NONCE_EXPIRED,
 * a 500) and its manager resyncs. A script artifact, not the product's: the engine call that follows a script-side
 * issue is tried once more, 2 s later. The retry is safe for a finalisation: addApproval hands back a proposal whose
 * quorum this approver already met, and the funding claim was given back when provisioning failed.
 */
const staleNonce = (r: Answer) => r.status === 500 && /NONCE_EXPIRED|nonce has already been used/i.test(JSON.stringify(r.body ?? ''));
async function onceMoreOnStaleNonce(label: string, send: () => Promise<Answer>): Promise<Answer> {
  const first = await send();
  if (!staleNonce(first)) return first;
  note(`${label}: the service's registrar nonce was stale after this script's own devnet issue; trying once more (${shown(first).slice(0, 200)})`);
  await new Promise((r) => setTimeout(r, 2000));
  return send();
}
const proposeFinalise = (c: Ctx, dealId: string) =>
  must('SettlX proposes finalisation', answer(c.op, 'POST', `/v1/deals/${dealId}/finalise/propose`, {}));

/** Ask, offer, accept: the loan ACCEPTED on a deal not funded yet. Its id. */
async function financed(c: Ctx, label: string, buyer: Person, dealId: string, amount: string, aprBps = 1200, termDays = 30): Promise<string> {
  const asked = await must(`${label}: the buyer asks SettlX to finance ${amount}`,
    answer(buyer.s, 'POST', `/v1/deals/${dealId}/loan`, { amount, termDays }), (r) => r.status === 201 && r.body?.status === 'REQUESTED');
  await offered(c, label, asked.id, amount, aprBps, termDays);
  await accepts(label, buyer, dealId);
  return asked.id as string;
}
const offered = (c: Ctx, label: string, loanId: string, amount: string, aprBps: number, termDays: number) =>
  must(`${label}: SettlX offers ${amount} at ${aprBps / 100}% for ${termDays} days`,
    answer(c.op, 'POST', `/v1/admin/loans/${loanId}/offer`, { principal: amount, aprBps, termDays }), (r) => r.status === 200 && r.body?.status === 'OFFERED');
/** The buyer accepts the terms as they read them. */
async function acceptAnswer(buyer: Person, dealId: string) {
  const loan = await loanOf(buyer.s, dealId);
  return answer(buyer.s, 'POST', `/v1/deals/${dealId}/loan/accept`, { principal: loan?.principal, aprBps: loan?.aprBps, termDays: loan?.termDays });
}
const accepts = (label: string, buyer: Person, dealId: string) =>
  must(`${label}: the buyer accepts the offer`, acceptAnswer(buyer, dealId), (r) => r.status === 200 && r.body?.status === 'ACCEPTED');

/** The seller claims, the buyer accepts, SettlX proposes and the buyer co-signs the release of `seq`. */
async function release(c: Ctx, buyer: Person, seller: Person, dealId: string, seq: number) {
  await must(`the seller claims milestone ${seq}`, answer(seller.s, 'POST', `/v1/deals/${dealId}/milestones/${seq}/claim`, {}));
  await must(`the buyer accepts milestone ${seq}`, answer(buyer.s, 'POST', `/v1/deals/${dealId}/milestones/${seq}/accept`, {}));
  await must(`SettlX proposes releasing milestone ${seq}`, answer(c.op, 'POST', `/v1/deals/${dealId}/milestones/${seq}/release/propose`, {}));
  const sig = await signStep(buyer.s, buyer.vault, dealId, `release-${seq}`);
  await must(`the buyer co-signs: milestone ${seq} released`, answer(buyer.s, 'POST', `/v1/deals/${dealId}/milestones/${seq}/release/cosign`, { signature: sig.signature }),
    (r) => r.status === 200 && r.body?.status === 'EXECUTED');
}
async function refund(c: Ctx, buyer: Person, dealId: string) {
  await must('SettlX proposes a refund', answer(c.op, 'POST', `/v1/deals/${dealId}/refund/propose`, {}));
  const sig = await signStep(buyer.s, buyer.vault, dealId, 'refund');
  await must('the buyer co-signs: the deal is REFUNDED', answer(buyer.s, 'POST', `/v1/deals/${dealId}/refund/cosign`, { signature: sig.signature }),
    (r) => r.status === 200 && r.body?.status === 'EXECUTED');
}

/** The loan written delivered (deal_loans.delivered_at): at its disbursement, or by the loans pass. */
async function delivered(loanId: string) {
  const d = await waitFor(() => loanStore.byId(loanId), (l) => !!l?.deliveredAt, PASS_WAIT_MS);
  check("the loan is written delivered: its transfer was read paying the buyer's deal address", !d.timedOut, `deliveredAt ${d.value?.deliveredAt ?? null}`);
  return d.value;
}

/** Repayments `which` all moved to the lender wallet (transfer DONE), each transfer read paying it exactly the repayment. */
async function reachedLender(c: Ctx, loanId: string, which: (r: LoanRepayment) => boolean, label: string) {
  const moved = await waitFor(() => loanStore.repayments(loanId), (rs) => rs.filter(which).length > 0 && rs.filter(which).every((r) => r.transfer === 'DONE' && !!r.tx), PASS_WAIT_MS);
  const rows = moved.value.filter(which);
  check(`${label}: moved from the hot wallet to the lender wallet (transfer DONE)`, !moved.timedOut,
    rows.map((r) => `${r.source} ${units(c, r.amount)} ${r.transfer}`).join('; ') || 'no rows');
  if (moved.timedOut) return;
  const got = await Promise.all(rows.map(async (r) => ({ r, paid: await paidIn(c, r.tx!, c.lender) })));
  check(`${label}: each transfer pays the lender wallet exactly its repayment`, got.every((g) => g.paid === g.r.amount),
    got.map((g) => `${g.r.tx}: ${units(c, g.paid)} for ${units(c, g.r.amount)}`).join('; '));
}

// ===========================================================================

async function scenarioA(c: Ctx) {
  console.log('\n== A: a secure deal, 50% financed, refunded after one release, repaid by hand ==');
  const buyer = await person(c.op, 'BUYER', 'A-buyer', 'SECURE');
  const seller = await person(c.op, 'SELLER', 'A-seller', 'SECURE');
  await testMoney(buyer);
  const id = await secureDeal(buyer, seller);
  note(`deal ${id}`);

  // ---- the request, and its refusals ---------------------------------------------------------------------------
  const before = await must('the buyer reads the Financing panel', answer(buyer.s, 'GET', `/v1/deals/${id}/loan`));
  check('lending is on and the buyer may ask', before.enabled === true && before.canRequest === true && before.loan === null, JSON.stringify(before).slice(0, 300));
  const over = units(c, base(c, before.maxAmount) + base(c, '0.01'));
  await refusedWith(`more than ${before.maxPct / 100}% of the price (${over}) is refused`, 409, 'LOAN_TOO_LARGE',
    answer(buyer.s, 'POST', `/v1/deals/${id}/loan`, { amount: over, termDays: 30 }));
  await refusedWith('a term of 0 days is refused', 400, 'LOAN_TERM_INVALID', answer(buyer.s, 'POST', `/v1/deals/${id}/loan`, { amount: '500', termDays: 0 }));
  await refusedWith(`a term beyond ${before.maxTermDays} days is refused`, 400, 'LOAN_TERM_INVALID',
    answer(buyer.s, 'POST', `/v1/deals/${id}/loan`, { amount: '500', termDays: before.maxTermDays + 1 }));
  await refusedWith('the seller cannot ask', 403, { error: "only the deal's buyer can ask SettlX to finance it" },
    answer(seller.s, 'POST', `/v1/deals/${id}/loan`, { amount: '500', termDays: 30 }));
  await refusedWith('the seller cannot read the loan', 403, { error: 'a loan is between the buyer and SettlX' }, answer(seller.s, 'GET', `/v1/deals/${id}/loan`));
  const loanId = await financed(c, 'A', buyer, id, '500');
  await refusedWith('a second loan on the deal is refused', 409, 'LOAN_EXISTS', answer(buyer.s, 'POST', `/v1/deals/${id}/loan`, { amount: '100', termDays: 30 }));
  const view = await buyer.s.call('GET', `/v1/deals/${id}`);
  check('the deal page says SettlX finances 500.00 and the buyer brings the rest',
    base(c, view.loanFinanced) === base(c, '500') && base(c, view.dealTotalDue) - base(c, view.buyerTotalDue) === base(c, '500'),
    JSON.stringify({ loanFinanced: view.loanFinanced, dealTotalDue: view.dealTotalDue, buyerTotalDue: view.buyerTotalDue }));
  const sView = await seller.s.call('GET', `/v1/deals/${id}`);
  check('the seller sees no loan on the deal', sView.loanFinanced === undefined && sView.dealTotalDue === undefined, JSON.stringify(Object.keys(sView).filter((k) => /loan|Due/.test(k))));

  // A fiat deal: the rail written FIAT for one check, then put back.
  const fiat = await secureDeal(buyer, seller);
  await db.execute(sql`UPDATE deals SET rail = 'FIAT' WHERE id = ${fiat}`);
  try {
    await refusedWith('a fiat deal is refused', 409, 'LOAN_FIAT_UNSUPPORTED', answer(buyer.s, 'POST', `/v1/deals/${fiat}/loan`, { amount: '100', termDays: 30 }));
  } finally { await db.execute(sql`UPDATE deals SET rail = 'CRYPTO' WHERE id = ${fiat}`); }

  // ---- funding: the buyer's part from the account, the loan paid in last ---------------------------------------
  await sellerAccepts(seller, id);
  const buyerAddr = await keyAndPermit(buyer, id);
  await proposeFinalise(c, id);
  // An approval with a funding permit running under fifteen minutes (the funding's ten-minute floor plus five).
  const { payload } = await buyer.s.call('GET', `/v1/deals/${id}/securex/sign/permit`);
  const short = Math.floor(Date.now() / 1000) + 14 * 60;
  const shortSig = await (await dealWallet(buyer.vault, id)).signTypedData(payload.domain, payload.types, { ...payload.value, deadline: short });
  const act = await signStep(buyer.s, buyer.vault, id, 'activate');
  await refusedWith('an approval whose funding permit runs under 15 minutes is refused', 400, 'SIGNATURE_INVALID',
    answer(buyer.s, 'POST', `/v1/deals/${id}/finalise/cosign`, { activateSignature: act.signature, permitSignature: shortSig, permitDeadline: short }));
  const lenderBefore = await securex()!.sx.tokenBalance(c.lender);
  await buyerFinalises(buyer, id, 'A');
  const deal = (await repo.get(id))!;
  const { toFund } = amountsOf(deal, c.decimals);
  const funded = ledgerSum(await entriesOf(buyer.s.userId!), 'DEAL_FUND', id);
  check(`the buyer's account was debited only for their part (${units(c, toFund - base(c, '500'))})`, funded === toLedger(c, toFund - base(c, '500')), ledger(funded));
  const loan = await loanOf(buyer.s, id);
  const due = loan?.dueAt ? new Date(loan.dueAt).getTime() - new Date(loan.disbursedAt).getTime() : 0;
  // Days added in the database's time zone: an hour either way across a clock change.
  check('the loan is DISBURSED, 500.00, due 30 days after', loan?.status === 'DISBURSED' && !!loan.disburseTx && base(c, loan.principal) === base(c, '500')
    && Math.abs(due - 30 * 86_400_000) <= 3_600_000, JSON.stringify(loan).slice(0, 300));
  check("the lender's transfer of the principal to the buyer's deal address is on chain",
    !!loan?.disburseTx && (await paidIn(c, loan.disburseTx, buyerAddr, c.lender)) === base(c, '500'), String(loan?.disburseTx));
  note(`the lender wallet went from ${units(c, lenderBefore)} to ${units(c, await securex()!.sx.tokenBalance(c.lender))}`);
  const deliveredLoan = await delivered(loanId);
  await refusedWith('a funded deal can no longer be financed', 409, { error: 'a deal can be financed until it is funded' },
    answer(buyer.s, 'POST', `/v1/deals/${id}/loan`, { amount: '100', termDays: 30 }));

  // ---- a loan not seen delivered is not repaid: delivered_at cleared for two calls, then put back -------------------
  const at = deliveredLoan?.deliveredAt ?? new Date();
  await db.update(schema.dealLoans).set({ deliveredAt: null }).where(eq(schema.dealLoans.id, loanId));
  try {
    await refusedWith('repaying from the account a loan not seen delivered is refused', 409, 'LOAN_NOT_DELIVERED',
      answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay`, { amount: '1' }));
    await refusedWith('so is opening a repayment deposit for it', 409, 'LOAN_NOT_DELIVERED', answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay/deposit`, {}));
  } finally {
    // The loans pass may have written it again meanwhile: its own time is kept.
    await db.execute(sql`UPDATE deal_loans SET delivered_at = COALESCE(delivered_at, ${at.toISOString()}::timestamptz) WHERE id = ${loanId}`);
  }
  await refusedWith('a repayment that is not an amount is refused', 400, 'LOAN_AMOUNT_INVALID', answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay`, { amount: 'all' }));
  await refusedWith('a repayment deposit for a negative amount is refused', 400, 'LOAN_AMOUNT_INVALID',
    answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay/deposit`, { amount: '-5' }));
  await refusedWith('a repayment deposit for more than is owed by tomorrow is refused', 409, 'LOAN_OVERPAY',
    answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay/deposit`, { amount: '100000' }));

  // ---- one release, then a refund: what comes back to the buyer repays the loan first ----------------------------
  await release(c, buyer, seller, id, 1);
  await refund(c, buyer, id);
  const back = await waitFor(() => entriesOf(buyer.s.userId!), (rows) => ledgerSum(rows, 'LOAN_REPAY', id) > 0n, ROW_WAIT_MS);
  const returned = ledgerSum(back.value, 'DEAL_RETURN', id);
  const repaid = ledgerSum(back.value, 'LOAN_REPAY', id);
  note(`the refund came back to the account: DEAL_RETURN ${ledger(returned)}, LOAN_REPAY ${ledger(repaid)}`);
  check('the whole return went to the loan, which owes more: LOAN_REPAY of all of it', !back.timedOut && returned > 0n && repaid === returned,
    `DEAL_RETURN ${ledger(returned)}, LOAN_REPAY ${ledger(repaid)}`);
  let l = await loanOf(buyer.s, id);
  const fromReturn = (l?.repayments ?? []).filter((r: any) => r.source === 'DEAL_RETURN');
  check('recorded on the loan as DEAL_RETURN repayments', fromReturn.length > 0 && rowsInLedger(c, fromReturn) === repaid, JSON.stringify(fromReturn));
  await reachedLender(c, loanId, (r) => r.source === 'DEAL_RETURN', 'the return taken for the loan');
  check('the loan still owes the rest, with interest', l?.status === 'DISBURSED' && base(c, l.owed) > 0n && base(c, l.principalUnpaid) > 0n,
    JSON.stringify({ status: l?.status, owed: l?.owed, principalUnpaid: l?.principalUnpaid }));

  // ---- repaid by hand -------------------------------------------------------------------------------------------------
  await refusedWith('repaying more than is owed is refused', 409, 'LOAN_OVERPAY',
    answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay`, { amount: units(c, base(c, l.owed) + base(c, '1')) }));
  // Interest runs by the millisecond: what is owed when read is a little less than when paid, so a second, smaller
  // repayment may be needed to close it.
  for (let i = 0; i < 5 && l?.status !== 'REPAID'; i++) {
    await must(`a repayment of ${l.owed} from the account`, answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay`, { amount: l.owed }));
    l = await loanOf(buyer.s, id);
  }
  check('the loan is REPAID, nothing owed', l?.status === 'REPAID' && base(c, l.owed) === 0n && !!l.closedAt, JSON.stringify(l).slice(0, 300));
  const byHand = (l?.repayments ?? []).filter((r: any) => r.source === 'ACCOUNT');
  const debited = ledgerSum(await entriesOf(buyer.s.userId!), 'LOAN_REPAY', id) - repaid;
  check('the account was debited LOAN_REPAY for each repayment by hand', byHand.length > 0 && rowsInLedger(c, byHand) === debited,
    `${byHand.length} repayment(s), debited ${ledger(debited)}`);
  await reachedLender(c, loanId, (r) => r.source === 'ACCOUNT', 'the repayments by hand');
  await refusedWith('a repaid loan has nothing to repay', 409, { error: 'this loan has nothing to repay' },
    answer(buyer.s, 'POST', `/v1/loans/${loanId}/repay`, { amount: '1' }));
}

async function scenarioB(c: Ctx) {
  console.log("\n== B: the buyer's own money first: a loan not needed, a loan written down ==");
  const buyer = await person(c.op, 'BUYER', 'B-buyer', 'SECURE');
  const seller = await person(c.op, 'SELLER', 'B-seller', 'SECURE');
  const sx = securex()!.sx;

  /** A deal financed 500.00, accepted, the buyer's key and return permit given: all the service sends before funding. */
  const ready = async (label: string) => {
    const id = await secureDeal(buyer, seller);
    const loanId = await financed(c, label, buyer, id, '500');
    await sellerAccepts(seller, id);
    const addr = await keyAndPermit(buyer, id);
    const { toFund } = amountsOf((await repo.get(id))!, c.decimals);
    return { label, id, loanId, addr, toFund };
  };
  const whole = { ...(await ready('B whole')), amount: 0n };
  const part = { ...(await ready('B part')), amount: 0n };
  whole.amount = whole.toFund;
  part.amount = part.toFund - base(c, '200');

  // The money on both deal addresses (SettlX's devnet issue, as a deposit mints), issued in one batch from the
  // registrar key the service shares, after the service's last registrar send of the setup and before its next:
  // only the first finalisation below meets the stale nonce this leaves (onceMoreOnStaleNonce).
  for (const d of [whole, part]) {
    try {
      await sx.devnetIssue(d.addr, d.amount, ethers.id(`e2e-loans:${d.id}`));
    } catch (e) {
      throw new SkipScenario(`no devnet test money for a deal address here: ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
  }
  for (const d of [whole, part]) {
    const there = await waitFor(() => sx.tokenBalance(d.addr), (b) => b >= d.amount, 120_000);
    check(`${d.label}: the buyer's deal address holds ${units(c, d.amount)} of the ${units(c, d.toFund)} to fund`, !there.timedOut, units(c, there.value));
  }
  for (const d of [whole, part]) {
    await proposeFinalise(c, d.id);
    await buyerFinalises(buyer, d.id, d.label, { afterScriptIssue: true });
    const debit = ledgerSum(await entriesOf(buyer.s.userId!), 'DEAL_FUND', d.id);
    check(`${d.label}: the buyer's account was not debited`, debit === 0n, ledger(debit));
  }

  const gone = await loanStore.byId(whole.loanId);
  check('the loan the buyer accepted is CANCELLED as not needed, nothing sent',
    gone?.status === 'CANCELLED' && !gone.disburseTx && gone.note === LOAN_NOT_NEEDED, JSON.stringify({ status: gone?.status, tx: gone?.disburseTx, note: gone?.note }));
  check('LOAN_CANCELLED is on the platform log with that reason',
    await repo.platformAuditHas('LOAN_CANCELLED', { loanId: whole.loanId, reason: LOAN_NOT_NEEDED }));
  const wView = await buyer.s.call('GET', `/v1/deals/${whole.id}`);
  check('the deal page no longer says any of it is financed', wView.loanFinanced === undefined, String(wView.loanFinanced));

  const reduced = await loanStore.byId(part.loanId);
  check('the principal is written down to what was short (200.00) and the loan DISBURSED',
    reduced?.status === 'DISBURSED' && reduced.principal === base(c, '200'), JSON.stringify({ status: reduced?.status, principal: String(reduced?.principal) }));
  check('LOAN_PRINCIPAL_REDUCED is on the platform log, 500.00 to 200.00', await repo.platformAuditHas('LOAN_PRINCIPAL_REDUCED', {
    loanId: part.loanId, from: base(c, '500').toString(), to: base(c, '200').toString(),
  }));
  check("the lender sent 200.00 to the buyer's deal address, no more",
    !!reduced?.disburseTx && (await paidIn(c, reduced.disburseTx, part.addr, c.lender)) === base(c, '200'), String(reduced?.disburseTx));
  const pView = await buyer.s.call('GET', `/v1/deals/${part.id}/loan`);
  check('the buyer reads 200.00 lent', base(c, pView.loan?.principal ?? '0') === base(c, '200'), String(pView.loan?.principal));
  note(`B part leaves its 200.00 loan outstanding on ${part.id}: devnet data`);
}

async function scenarioC(c: Ctx) {
  console.log('\n== C: no loan once the funding has started ==');
  const buyer = await person(c.op, 'BUYER', 'C-buyer', 'SECURE');
  const seller = await person(c.op, 'SELLER', 'C-seller', 'SECURE');
  const id = await secureDeal(buyer, seller);
  const asked = await must('C: the buyer asks SettlX to finance 400', answer(buyer.s, 'POST', `/v1/deals/${id}/loan`, { amount: '400', termDays: 30 }),
    (r) => r.status === 201);
  await offered(c, 'C', asked.id, '400', 1000, 30);
  await sellerAccepts(seller, id);
  // The first step of a finalisation that met its quorum (finalise/cosign claimFundingOr409), taken here directly.
  const claimed = async (f: () => Promise<void>) => {
    await repo.claimFunding(id);
    try { await f(); } finally { await repo.releaseFundingClaim(id); }
  };
  await claimed(async () => {
    const panel = await buyer.s.call('GET', `/v1/deals/${id}/loan`);
    check('the Financing panel offers no request once funding started', panel.canRequest === false, JSON.stringify({ canRequest: panel.canRequest }));
    await refusedWith('a loan request is refused once funding started', 409, 'LOAN_FUNDING_STARTED',
      answer(buyer.s, 'POST', `/v1/deals/${id}/loan`, { amount: '100', termDays: 30 }));
    await refusedWith("SettlX's offer is refused", 409, 'LOAN_FUNDING_STARTED',
      answer(c.op, 'POST', `/v1/admin/loans/${asked.id}/offer`, { principal: '300', aprBps: 1000, termDays: 30 }));
    await refusedWith("the buyer's acceptance is refused", 409, 'LOAN_FUNDING_STARTED', acceptAnswer(buyer, id));
  });
  await accepts('C, the claim given back', buyer, id);
  await claimed(async () => {
    await refusedWith('an accepted loan cannot be withdrawn once funding started', 409, 'LOAN_FUNDING_STARTED',
      answer(buyer.s, 'POST', `/v1/deals/${id}/loan/cancel`, {}));
  });
  await must('with no funding begun, the buyer withdraws it', answer(buyer.s, 'POST', `/v1/deals/${id}/loan/cancel`, {}),
    (r) => r.status === 200 && r.body?.status === 'CANCELLED');
}

async function scenarioD(c: Ctx) {
  console.log('\n== D: a financed back-to-back sale ==');
  const buyer = await person(c.op, 'BUYER', 'D-buyer', 'SECURE');
  const trader = await person(c.op, 'SELLER', 'D-trader', 'SECURE');
  const supplier = await person(c.op, 'SELLER', 'D-supplier', 'SECURE');
  await must('SettlX makes the seller a trader', answer(c.op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: true }));
  await testMoney(buyer);
  const sale = await secureDeal(buyer, trader);
  const loanId = await financed(c, 'D', buyer, sale, '500');
  // The trader pays the supplier 500.00 of milestone 1's 600.00 and 350.00 of milestone 2's 400.00.
  const purchase = await must('the trader buys for the sale', answer(trader.s, 'POST', `/v1/deals/${sale}/purchase`, {
    supplierId: supplier.s.userId, amounts: [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }],
  }), (r) => r.status === 201 && r.body?.b2bRole === 'PURCHASE');
  // The trader is the purchase's buyer: the refusal is the purchase's, not the caller's.
  await refusedWith('the trader cannot finance the purchase', 409, 'LOAN_NOT_FOR_PURCHASE',
    answer(trader.s, 'POST', `/v1/deals/${purchase.id}/loan`, { amount: '100', termDays: 30 }));
  await must('the trader submits the purchase', answer(trader.s, 'POST', `/v1/deals/${purchase.id}/submit`, {}));
  await must('the supplier accepts the purchase', answer(supplier.s, 'POST', `/v1/deals/${purchase.id}/accept`, {}),
    (r) => r.status === 200 && r.body?.state === 'ACCEPTED');
  await registerKey(trader.s, trader.vault, sale);
  const tAct = await signStep(trader.s, trader.vault, sale, 'activate');
  const tPermit = await permit(trader, sale);
  await refusedWith("the trader cannot accept the sale without approving the supplier's carve-out", 409, 'B2B_RIDER_SIGNATURE_REQUIRED',
    answer(trader.s, 'POST', `/v1/deals/${sale}/accept`, { signature: tAct.signature, ...(tPermit ? { payoutPermit: tPermit } : {}) }));
  // The carve-out per release nonce, payable to SettlX's hot wallet: the escrow is given it before it is funded.
  const tRider = await signStep(trader.s, trader.vault, sale, 'rider');
  await must('the trader accepts the sale with their return permit and the carve-out', answer(trader.s, 'POST', `/v1/deals/${sale}/accept`, {
    signature: tAct.signature, riderSignature: tRider.signature, ...(tPermit ? { payoutPermit: tPermit } : {}),
  }), (r) => r.status === 200 && r.body?.state === 'ACCEPTED');
  await keyAndPermit(buyer, sale);
  await proposeFinalise(c, sale);
  await buyerFinalises(buyer, sale, 'D');
  check('the sale loan is DISBURSED', (await loanOf(buyer.s, sale))?.status === 'DISBURSED');
  await delivered(loanId);

  const money = async () => {
    const [b, t, s] = await Promise.all([entriesOf(buyer.s.userId!), entriesOf(trader.s.userId!), entriesOf(supplier.s.userId!)]);
    return {
      supplier: ledgerSum(s, 'B2B_SUPPLIER', purchase.id), trader: ledgerSum(t, 'DEAL_RETURN', sale),
      loanRepayNotBuyer: [...t, ...s].filter((e) => e.kind === 'LOAN_REPAY').length,
      buyerReturn: ledgerSum(b, 'DEAL_RETURN', sale), buyerRepay: ledgerSum(b, 'LOAN_REPAY', sale),
    };
  };
  const show = (m: Awaited<ReturnType<typeof money>>) =>
    `supplier ${ledger(m.supplier)}, trader ${ledger(m.trader)}, LOAN_REPAY outside the buyer ${m.loanRepayNotBuyer}, buyer return ${ledger(m.buyerReturn)} repaid ${ledger(m.buyerRepay)}`;
  const { sx } = securex()!;
  const escrowId = chainDealId(sale);
  const rider = await sx.riderOf(escrowId);
  const hot = hotWallet();
  check("the sale's escrow holds the rider: the hot wallet, 500.00 and 350.00 under release nonces 101 and 102",
    !!hot && rider.payee.toLowerCase() === hot.address.toLowerCase()
      && rider.nonces.join() === [NONCE.release(1), NONCE.release(2)].join() && rider.amounts.join() === [base(c, '500'), base(c, '350')].join()
      && rider.outstanding === base(c, '850'),
    JSON.stringify({ payee: rider.payee, nonces: rider.nonces.map(String), amounts: rider.amounts.map((a) => units(c, a)), outstanding: units(c, rider.outstanding) }));
  await release(c, buyer, trader, sale, 1);
  const paid = await waitFor(money, (m) => m.supplier === ethers.parseUnits('500', LEDGER) && m.trader === ethers.parseUnits('100', LEDGER), ROW_WAIT_MS);
  check("milestone 1 pays the supplier from the carve-out and the trader their margin: the supplier's 500.00 (B2B_SUPPLIER), the trader's 100.00 (DEAL_RETURN)",
    !paid.timedOut, show(paid.value));
  const [row] = await db.select().from(schema.b2bSupplierPayouts)
    .where(and(eq(schema.b2bSupplierPayouts.purchaseDealId, purchase.id), eq(schema.b2bSupplierPayouts.seq, 1)));
  const [carve, spent] = await Promise.all([sx.carveOut(escrowId, NONCE.release(1)), sx.nonceUsed(escrowId, 'Release', NONCE.release(1))]);
  check("the supplier's row is PAID under the carve-out's reference, the escrow's carve-out under release nonce 101 spent",
    row?.status === 'PAID' && row.collectRef === carveOutRef(escrowId, 1) && carve === base(c, '500') && spent,
    JSON.stringify({ row: row ? [row.status, row.collectRef] : null, carveOut: units(c, carve), nonceUsed: spent }));
  const untouched = await loanOf(buyer.s, sale);
  check("the carve-out and the trader's collection never touched the loan: no repayment, nothing repaid by the trader or the supplier",
    (untouched?.repayments ?? []).length === 0 && paid.value.loanRepayNotBuyer === 0, JSON.stringify(untouched?.repayments));
  await refund(c, buyer, sale);
  const back = await waitFor(money, (m) => m.buyerRepay > 0n, ROW_WAIT_MS);
  check("the refund repays the loan from the end buyer's money: LOAN_REPAY of all of it", !back.timedOut && back.value.buyerReturn > 0n
    && back.value.buyerRepay === back.value.buyerReturn, show(back.value));
  check("and nothing of the trader's or the supplier's: their money as paid at the release, no LOAN_REPAY",
    back.value.supplier === ethers.parseUnits('500', LEDGER) && back.value.trader === ethers.parseUnits('100', LEDGER) && back.value.loanRepayNotBuyer === 0, show(back.value));
  const l = await loanOf(buyer.s, sale);
  check('the loan was repaid only from the deal return', (l?.repayments ?? []).length > 0 && l.repayments.every((r: any) => r.source === 'DEAL_RETURN'),
    JSON.stringify(l?.repayments));
  await reachedLender(c, loanId, (r) => r.source === 'DEAL_RETURN', "the end buyer's return taken for the loan");
}

/** A wallet on `chain` that can be paid: on Stellar an account that exists and trusts USDC, on an EVM chain any fresh address. */
const walletOn = async (chain: string) => (chain.startsWith('stellar-') ? devnetReceiver(stellarRail()!) : ethers.Wallet.createRandom().address);

async function scenarioE(c: Ctx, chain: Network) {
  console.log(`\n== E: a public deal on ${chain}, financed, repaid by deposit ==`);
  const pb = await person(c.op, 'BUYER', 'E-buyer', 'PUBLIC');
  const ps = await person(c.op, 'SELLER', 'E-seller', 'PUBLIC');
  const created = await must('a public crypto deal of 100.00', answer(pb.s, 'POST', '/v1/deals', {
    sellerId: ps.s.userId, totalAmount: '100.00', buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
    assetDescription: 'E2E loans public cashew', rail: 'CRYPTO', chain, buyerRefundWallet: await walletOn(chain),
  }), (r) => r.status === 201);
  const pid: string = created.id;
  if ((await repo.get(pid))?.settlementChain !== 'securex') throw new SkipScenario('this deployment does not settle the public deal on SecureX');
  await must('its milestones', answer(pb.s, 'PUT', `/v1/deals/${pid}/milestones`, { milestones: [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }] }));
  await must('submitted', answer(pb.s, 'POST', `/v1/deals/${pid}/submit`, {}));
  const loanId = await financed(c, 'E', pb, pid, '50');

  await registerKey(ps.s, ps.vault, pid);
  const sAct = await signStep(ps.s, ps.vault, pid, 'activate');
  const payoutPermit = await permit(ps, pid);
  await must('the seller accepts with a payout wallet', answer(ps.s, 'POST', `/v1/deals/${pid}/accept`, {
    signature: sAct.signature, sellerPayoutWallet: await walletOn(chain), ...(payoutPermit ? { payoutPermit } : {}),
  }), (r) => r.status === 200 && r.body?.state === 'ACCEPTED');
  const buyerAddr = await registerKey(pb.s, pb.vault, pid);
  await proposeFinalise(c, pid);
  const { toFund } = amountsOf((await repo.get(pid))!, c.decimals);
  const dep = await must('the buyer opens a deposit', answer(pb.s, 'POST', `/v1/deals/${pid}/securex/deposits`, {}), (r) => r.status === 201);
  const part = toFund - base(c, '50');
  check(`the deposit asks only for what the buyer brings (${units(c, part)}, before the 0.2% fee)`,
    base(c, dep.net) >= part && base(c, dep.net) - part < base(c, '0.01'), `${dep.amount} -> ${dep.net}`);
  const paidIn1 = await answer(pb.s, 'POST', `/v1/deals/${pid}/securex/deposits/${dep.id}/devnet-pay`, {});
  if (paidIn1.status === 409 && paidIn1.body?.code === 'RAIL_UNAVAILABLE') throw new SkipScenario(`no devnet test payment on ${chain} here (${paidIn1.body?.error})`);
  await must(`the buyer pays it on ${chain} with the devnet helper`, Promise.resolve(paidIn1));
  const credited = await waitFor(() => pb.s.call('GET', `/v1/deals/${pid}/securex/deposits`),
    (f: any) => (f.deposits ?? []).some((x: any) => x.id === dep.id && x.status === 'CREDITED'), CREDIT_WAIT_MS);
  if (credited.timedOut) {
    const ours = (credited.value.deposits ?? []).find((x: any) => x.id === dep.id);
    throw new SkipScenario(`the deposit on ${chain} was not credited within ${Math.round(CREDIT_WAIT_MS / 60_000)} min (the chain's watcher, or its test money): status=${ours?.status ?? 'none'}`);
  }
  check("the deposit is credited to the buyer's deal address", true);
  const refundPermit = await permit(pb, pid);
  if (refundPermit) await must("the buyer gives their deal address's refund permit", answer(pb.s, 'POST', `/v1/deals/${pid}/securex/return-permit`, refundPermit));
  const have = await securex()!.sx.tokenBalance(buyerAddr);
  const bAct = await signStep(pb.s, pb.vault, pid, 'activate');
  const bPermit = await signStep(pb.s, pb.vault, pid, 'permit');
  await must('the public deal is finalised with the loan paid in', answer(pb.s, 'POST', `/v1/deals/${pid}/finalise/cosign`, {
    activateSignature: bAct.signature, refundPermit, permitSignature: bPermit.signature, permitDeadline: bPermit.deadline,
  }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
  // The loan pays in what is still short once the deposit is in: the deposit's rounding may have brought a little more.
  const short = toFund > have ? toFund - have : 0n;
  const want = short < base(c, '50') ? short : base(c, '50');
  const loan = await loanStore.byId(loanId);
  check(`the public loan is DISBURSED for what was short (${units(c, want)})`, loan?.status === 'DISBURSED' && loan.principal === want,
    JSON.stringify({ status: loan?.status, principal: String(loan?.principal) }));
  if (want < base(c, '50')) {
    check('its principal written down is on the platform log (LOAN_PRINCIPAL_REDUCED)', await repo.platformAuditHas('LOAN_PRINCIPAL_REDUCED', { loanId }));
  }
  check("the lender's transfer reached the buyer's deal address", !!loan?.disburseTx && (await paidIn(c, loan.disburseTx, buyerAddr, c.lender)) === want);
  await delivered(loanId);
  await refusedWith('a public borrower has no account to repay from', 403, 'ACCOUNT_SECURE_ONLY',
    answer(pb.s, 'POST', `/v1/loans/${loanId}/repay`, { amount: '1' }));

  const repayDep = await must('a deposit to the lender wallet is opened for what is owed', answer(pb.s, 'POST', `/v1/loans/${loanId}/repay/deposit`, { network: chain }),
    (r) => r.status === 201);
  const [intent] = await db.select().from(schema.depositIntents).where(eq(schema.depositIntents.id, repayDep.id)).limit(1);
  check('it names the loan and no deal, and mints to the lender wallet',
    intent?.loanId === loanId && intent.dealId === null && String(intent.recipient).toLowerCase() === c.lender.toLowerCase(),
    JSON.stringify({ loanId: intent?.loanId, dealId: intent?.dealId, recipient: intent?.recipient }));
  const paidIn2 = await answer(pb.s, 'POST', `/v1/loans/${loanId}/repay/deposit/${repayDep.id}/devnet-pay`, {});
  if (paidIn2.status === 409 && paidIn2.body?.code === 'RAIL_UNAVAILABLE') throw new SkipScenario(`no devnet test payment on ${chain} here (${paidIn2.body?.error})`);
  await must(`the buyer pays it on ${chain} with the devnet helper`, Promise.resolve(paidIn2));
  const paid = await waitFor(() => loanOf(pb.s, pid), (x: any) => x?.status === 'REPAID', CREDIT_WAIT_MS);
  if (paid.timedOut) {
    const [row] = await db.select().from(schema.depositIntents).where(eq(schema.depositIntents.id, repayDep.id)).limit(1);
    if (row?.status !== 'CREDITED') throw new SkipScenario(`the repayment deposit on ${chain} was not credited within ${Math.round(CREDIT_WAIT_MS / 60_000)} min: status=${row?.status}`);
  }
  const byDeposit = (paid.value?.repayments ?? []).filter((r: any) => r.source === 'DEPOSIT');
  check('the public loan is REPAID by DEPOSIT, minted straight to the lender (transfer NONE)', !paid.timedOut && byDeposit.length > 0
    && byDeposit.every((r: any) => r.transfer === 'NONE'), JSON.stringify({ status: paid.value?.status, repayments: paid.value?.repayments }));
  const excess = byDeposit.reduce((s: bigint, r: any) => s + base(c, r.excess), 0n);
  if (excess > 0n) {
    note(`the deposit brought ${units(c, excess)} beyond what was owed: an operator returns it`);
    check('LOAN_DEPOSIT_EXCESS is on the platform log', await repo.platformAuditHas('LOAN_DEPOSIT_EXCESS', { loanId }));
  }
}

async function scenarioF(c: Ctx) {
  console.log('\n== F: an overdue loan ==');
  const buyer = await person(c.op, 'BUYER', 'F-buyer', 'SECURE');
  const seller = await person(c.op, 'SELLER', 'F-seller', 'SECURE');
  await testMoney(buyer);
  const id = await secureDeal(buyer, seller);
  const loanId = await financed(c, 'F', buyer, id, '300', 1500, 10);
  await sellerAccepts(seller, id);
  await keyAndPermit(buyer, id);
  await proposeFinalise(c, id);
  await buyerFinalises(buyer, id, 'F');
  await db.execute(sql`UPDATE deal_loans SET due_at = now() - interval '1 day' WHERE id = ${loanId}`);
  const queue = await must("SettlX reads the OVERDUE queue", answer(c.op, 'GET', '/v1/admin/loans?status=OVERDUE'));
  check("past its due date, the loan is OVERDUE in SettlX's queue", (queue.loans ?? []).some((x: any) => x.id === loanId),
    JSON.stringify((queue.loans ?? []).map((x: any) => x.id)));
  check('the buyer reads it OVERDUE', (await loanOf(buyer.s, id))?.status === 'OVERDUE');
  const next = await secureDeal(buyer, seller);
  await refusedWith('a buyer with an overdue loan cannot ask for another', 409, 'LOAN_OVERDUE_BLOCKS',
    answer(buyer.s, 'POST', `/v1/deals/${next}/loan`, { amount: '100', termDays: 30 }));
  await refusedWith('a write-off needs a note', 400, { error: 'a write-off needs a note, in at most 1000 characters' },
    answer(c.op, 'POST', `/v1/admin/loans/${loanId}/write-off`, {}));
  await must('SettlX writes the overdue loan off, with a note', answer(c.op, 'POST', `/v1/admin/loans/${loanId}/write-off`, { note: 'e2e: written off' }),
    (r) => r.status === 200 && r.body?.status === 'WRITTEN_OFF');
  check('LOAN_WRITTEN_OFF is on the platform log', await repo.platformAuditHas('LOAN_WRITTEN_OFF', { loanId }));
  await must('then the buyer may ask again', answer(buyer.s, 'POST', `/v1/deals/${next}/loan`, { amount: '100', termDays: 30 }), (r) => r.status === 201);
  await must('and withdraw the request', answer(buyer.s, 'POST', `/v1/deals/${next}/loan/cancel`, {}), (r) => r.status === 200 && r.body?.status === 'CANCELLED');
}

// ===========================================================================

/** Whether migrations 0040 (deal loans) and 0041 (the DEAL_FUND transfer's nonce) are applied: the build reads both. */
async function migrated(): Promise<string | null> {
  const rows = (await db.execute(sql`
    SELECT
      (SELECT to_regclass('public.deal_loans') IS NOT NULL) AS loans,
      (SELECT to_regclass('public.loan_repayments') IS NOT NULL) AS repayments,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'deposit_intents' AND column_name = 'loan_id') AS intent,
      EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'account_entries' AND column_name = 'tx_nonce') AS nonce`)) as unknown as Array<Record<string, boolean>>;
  const r = rows[0] ?? {};
  const missing = [
    !r.loans || !r.repayments || !r.intent ? '0040_deal_loans' : null,
    !r.nonce ? '0041_deal_fund_transfer' : null,
  ].filter(Boolean);
  return missing.length ? missing.join(', ') : null;
}

/** Whether `s`'s step-up routes pass without a ceremony: enforcement off, or grace and no passkey (server.ts requireStepUp). */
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

/** E's chain: the one asked for on the command line, else the first EVM rail here. */
function publicChain(): { chain: Network | null; why: string } {
  const rails = availableRails();
  const asked = process.argv[2] as Network | undefined;
  if (asked) return rails.includes(asked) ? { chain: asked, why: '' } : { chain: null, why: `${asked} is not a rail on this deployment (${rails.join(', ') || 'none'})` };
  const evm = rails.find((n) => n !== 'stellar-testnet') ?? null;
  return { chain: evm, why: evm ? '' : 'this deployment runs no public EVM rail' };
}

async function main() {
  const cfg = securex();
  if (!cfg) { skip('every scenario: this host has no SecureX configuration, where loans are paid in'); return; }
  console.log(`Deal loans, end to end (escrow ${cfg.escrow})`);
  const missing = await migrated();
  check('migrations 0040 and 0041 are applied', !missing, `missing: ${missing}`);
  if (missing) return;
  const op = new Renewing(await operatorSession(), () => operatorSession());
  const stepUp = await stepUpWithoutKey(op);
  if (!stepUp.ok) { skip(`every scenario: SettlX's offer and write-off need a passkey ceremony here (${stepUp.why})`); return; }

  // ---- the lender wallet ------------------------------------------------------------------------------------------
  const lending = await must('SettlX reads the lender wallet', answer(op, 'GET', '/v1/admin/lending'));
  if (!lending.enabled || !lending.lenderAddress) { skip('every scenario: lending is off on the service (no SECUREX_LENDER_KEY, or it is the hot wallet\'s)'); return; }
  const decimals = await cfg.sx.tokenDecimals();
  const lender: string = lending.lenderAddress;
  const before = await cfg.sx.tokenBalance(lender);
  const funded = await answer(op, 'POST', '/v1/admin/lending/devnet-fund', { amount: '100000' });
  if (funded.status === 409 && funded.body?.code === 'RAIL_UNAVAILABLE') { skip(`every scenario: no devnet test money for the lender wallet here (${funded.body?.error})`); return; }
  await must('the lender wallet is funded with 100000 of devnet test money', Promise.resolve(funded));
  const after = await waitFor(() => cfg.sx.tokenBalance(lender), (b) => b - before >= ethers.parseUnits('100000', decimals), 120_000);
  check('the lender wallet holds it', !after.timedOut, `${ethers.formatUnits(before, decimals)} -> ${ethers.formatUnits(after.value, decimals)}`);
  note(`lender ${lender}, ${ethers.formatUnits(after.value, decimals)} held`);

  const c: Ctx = { op, decimals, lender, provider: makeProvider(process.env.SECUREX_RPC!, cfg.chainId), token: cfg.token };
  const run = async (name: string, f: () => Promise<void>) => {
    try { await f(); } catch (e) {
      if (e instanceof SkipScenario) skip(`${name}: ${e.message}`);
      else check(`${name}: went to the end`, false, String((e as Error).message ?? e));
    }
  };
  await run('A', () => scenarioA(c));
  await run('B', () => scenarioB(c));
  await run('C', () => scenarioC(c));
  await run('D', () => scenarioD(c));
  const { chain, why } = publicChain();
  if (!chain) { console.log('\n== E =='); skip(`E: ${why}`); }
  else await run('E', () => scenarioE(c, chain));
  await run('F', () => scenarioF(c));

  console.log('\n== not driven here ==');
  console.log('  the funding refusing a permit with under 10 minutes left at funding time: it would wait out the approval\'s 15-minute floor');
  console.log('  LOAN_LENDER_SHORT and LENDING_DISABLED at funding: they need the lender wallet drained or the service restarted without its key');
  console.log('  an undelivered loan cancelled by the loans pass, or flagged LOAN_UNDELIVERED_WITH_REPAYMENTS: they need a lender transfer that fails on chain');
  console.log('  a public deal refunded with its loan open (PUBLIC_RETURN): the refund pays out of the chain\'s hot wallet');
  console.log('  acceptance and withdrawal racing a funding claim under the deal row lock: C checks each side of it, not the race');
  console.log('  the screens: the Financing panel, the Lending page');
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
  .catch((e) => { console.error('\nERROR', e); summary(); process.exit(1); });
