import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { and, asc, eq, like, sql } from 'drizzle-orm';
import { API, Session, operatorSession } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { keys, openRow, openRows } from './crypto';
import { db, schema } from './db/client';
import { readCaptured, type OutboundEmail } from './mail/outbox';
import { mailConfig } from './mail/sender';
import { availableRails } from './rails/runtime';
import { devnetReceiver, stellarRail } from './rails/stellar';
import { INVITE_CAP, MAX_RESENDS } from './counterparties/invites';
import { inviteEmailChecks, leaksOf, runSuffix, tokenOfLink, type ExpectedInvite } from './e2e-invites-checks';

/**
 * Invite a counterparty by email, end to end on the devnet (docs/superpowers/specs/2026-11-26-invite-by-email-design.md),
 * through the real routes (counterparties/routes.ts, server.ts) and the running service's mail pass, with the engine
 * in MAIL_TRANSPORT=capture: nothing is posted to Resend, the outbox row is the capture. Every email is read from the
 * outbox itself (outbound_emails, opened with the service's key service, as the engine's readCaptured does), so the
 * email, its reference and its link are what is under test; the replies' devLink is only compared with it.
 *
 *   A  a public buyer types an unknown address in the picker's lookup: invitable. They invite a seller: no email yet,
 *      no link in the reply but devLink. They create a deal naming the invitee: exactly one email is captured
 *      (invite:<id>:0), SENT by the capture pass, to the invitee; it names the buyer, the deal reference and the role,
 *      carries one register link with the token in the fragment, and no amount; the invitation's sealed token is
 *      blanked. A second deal to the same pending seller queues nothing. The invitation is viewed with
 *      POST /v1/counterparties/invite/view, then accepted with a password and rails: the reply is a session (the
 *      cookie and the claims), the seller lands signed in on the latest deal naming them, sees both deals and can sign
 *      in with the password; the used link is dead (accept again and view: the one INVITE_INVALID reply).
 *   B  the lookup of the registered seller's address now returns the contact; the lookup and the invitation of an
 *      operator's address, of a SECURE customer the public buyer cannot see, and of the buyer's own address all get
 *      the one identical COUNTERPARTY_NOT_INVITABLE reply.
 *   C  a buyer who is not a trader cannot invite a BUYER (ONLY_TRADERS_INVITE_BUYERS). A seller SettlX makes a trader
 *      invites an end buyer: emailed at once, without a reference (no deal can name them yet), and the link registers
 *      them as a BUYER, signed in, with no deal to land on.
 *   E  a second buyer cannot take an address the first invited: the lookup and the invitation are the identical
 *      refusal, and the invitation stays the first buyer's.
 *   D  resend: the deal's email, then a resend too soon (INVITE_RESEND_TOO_SOON); the stored last-sent time is moved
 *      back 25 hours (the service's clock cannot be), and the resend voids the old link and emails a new one naming
 *      the deal; too soon again; three resends in all, then INVITE_RESEND_LIMIT; the inviter's deal view shows the
 *      wait; only the last link works, and it registers the seller.
 *   F  the cap: an inviter with 19 invitations made in the last 24 hours (through the repository, so the run spends
 *      none of the route's 20-per-15-minutes budget on them) makes a 20th through the route, and the 21st is
 *      INVITE_RATE_LIMITED, with nothing created.
 *   G  no reply in the run carries a live token outside a devLink field, and no engine log line since the run started
 *      carries a token or an invitee's address (journalctl -u E2E_ENGINE_UNIT, default settlx-deal-engine; SKIP when
 *      the journal cannot be read).
 *
 * What a run leaves on the devnet (disposable): 5 customers made by SettlX (the buyer, a secure customer, the trader,
 * the second buyer, the capped inviter), 24 invitations (A 1, C 1, E 1, D 1, F 20; F's 21st is refused and makes
 * nothing), 3 of them accepted into accounts (A, C, D), 3 public deals (DRAFT, never funded) and 6 captured emails
 * (A 1, C 1, D 4). Names and addresses carry a per-run suffix, on example.test.
 *
 * Rate limits the run lives with: the accept routes allow 5 an hour per IP, and the run accepts 4 times (A twice,
 * C, D). A second run from the same host within the hour finds that budget spent: the scenario whose accept is
 * refused by the limiter is reported as SKIP with that reason, never as a failure.
 *
 * Run ON THE HOST, against the running service started with MAIL_TRANSPORT=capture, with the service's .env (it reads
 * the outbox and the invitation rows, approves KYC, mints operator sessions, as the other e2e scripts do):
 *
 *   npx dotenv -e .env -- npx tsx src/e2e-invites.ts
 *
 * Exits non-zero on any failed check; a run where everything was skipped says NOTHING RUN rather than PASS.
 */

const repo = new DealRepository();
const RUN = runSuffix();
const STARTED = Date.now();
const MAIL_WAIT_MS = Number(process.env.E2E_MAIL_WAIT_MS ?? 90_000);
const ENGINE_UNIT = process.env.E2E_ENGINE_UNIT ?? 'settlx-deal-engine';
/** The deal's amount and goods: the email must name none of them. */
const TOTAL = '4321.50';
const GOODS = 'E2E invites cashew, 1 t';
const FORBIDDEN = ['4321', 'cashew', '080131'];

let checks = 0;
let failures = 0;
const skips: string[] = [];
/** Every live token the run met (devLinks, emailed links): no reply or log line may carry one but a devLink. */
const tokens: string[] = [];
/** Every invitee address the run typed: no log line may carry one. */
const invitees: string[] = [];
/** Every reply of the service the run read, parsed: G looks for tokens in them. */
const replies: unknown[] = [];

/** What this script prints: never a live token, even in a failure's detail. */
const redact = (s: string) => tokens.reduce((x, t) => (t.length >= 16 ? x.split(t).join('[token]') : x), s).replace(/token=[A-Za-z0-9_-]{16,}/g, 'token=[token]');
const check = (what: string, ok: boolean, detail = '') => {
  const n = String(++checks).padStart(3);
  if (ok) console.log(`  ${n} ok   ${what}`);
  else { failures++; console.error(`  ${n} FAIL ${what}${detail ? ` -- ${redact(detail)}` : ''}`); }
};
const skip = (what: string) => { skips.push(what); console.log(`  SKIP ${what}`); };
const note = (what: string) => console.log(`  --   ${redact(what)}`);

/** A facility this deployment lacks or a budget a previous run spent: the scenario is reported as SKIP. */
class SkipScenario extends Error {}

type Answer = { status: number; body: any; method: string; path: string; cookie: string | null };
const shown = (r: Answer) => `${r.method} ${r.path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 300)}`;

/** The raw answer of the service, signed in as `s` or not at all; recorded for G. */
async function answer(s: Session | null, method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(s ? { cookie: `settlx_session=${s.cookie}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  replies.push(parsed);
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1] ?? null;
  return { status: res.status, body: parsed, method, path, cookie };
}

async function must(what: string, p: Promise<Answer>, ok: (r: Answer) => boolean = (r) => r.status === 200 || r.status === 201) {
  const r = await p;
  check(what, ok(r), shown(r));
  if (!ok(r)) throw new Error(`${what}: ${redact(shown(r))}`);
  return r.body;
}

/** Refused with `status` and machine code `code`. */
async function refusedWith(what: string, status: number, code: string, p: Promise<Answer>) {
  const r = await p;
  check(what, r.status === status && r.body?.code === code, shown(r));
  return r;
}

/** An accept the limiter refused (5 an hour per IP) is the previous run's budget, not this run's failure. */
function acceptBudget(r: Answer, scenario: string) {
  if (r.status === 429) {
    throw new SkipScenario(`${scenario}: the accept route's limit (5 an hour per IP) is spent, by an earlier run from this host: run again in an hour`);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function login(email: string, password: string, userId: string): Promise<Session> {
  const r = await answer(null, 'POST', '/v1/auth/login', { email, password });
  if (r.status !== 200 || !r.cookie || r.body?.mfaRequired) throw new Error(`login: ${shown(r)}`);
  return new Session(r.cookie, userId);
}

interface Person { s: Session; userId: string; email: string; name: string }

/** Unique per run: contact names and the email blind index are unique, and the script reruns. */
const tagged = (tag: string) => {
  const suffix = `${RUN}-${randomBytes(2).toString('hex')}`;
  return { email: `e2e-inv-${tag}-${suffix}@example.test`, name: `E2E inv ${tag} ${suffix}` };
};

/** A customer made by SettlX (public, crypto), signed in; KYC approved when asked; made SECURE in the database when asked. */
async function person(tag: string, party: 'BUYER' | 'SELLER', opts: { kyc?: boolean; secure?: boolean } = {}): Promise<Person> {
  const { email, name } = tagged(tag);
  const made = await (await operatorSession()).call('POST', '/v1/admin/people', { email, name, party, country: 'FR' });
  if (opts.kyc) {
    const k = await repo.upsertKyc({ userId: made.userId, legalName: name, countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-invites.ts' });
  }
  if (opts.secure) {
    await db.update(schema.customers).set({ mode: 'SECURE', rails: 'CRYPTO' }).where(eq(schema.customers.userId, made.userId));
  }
  return { s: await login(email, made.password, made.userId), userId: made.userId, email, name };
}

/** The chain and a refund wallet for a public crypto deal: an EVM chain when one runs here, else Stellar. */
function publicChain(): { chain: string; wallet: () => Promise<string> } | null {
  const rails = availableRails();
  const evm = rails.find((n) => !n.startsWith('stellar-'));
  if (evm) return { chain: evm, wallet: async () => ethers.Wallet.createRandom().address };
  const rail = stellarRail();
  if (rails.includes('stellar-testnet' as any) && rail) return { chain: 'stellar-testnet', wallet: () => devnetReceiver(rail) };
  return null;
}

async function createDeal(buyer: Person, sellerId: string) {
  const c = publicChain();
  if (!c) throw new SkipScenario('this deployment runs no chain for a public crypto deal');
  return answer(buyer.s, 'POST', '/v1/deals', {
    sellerId, totalAmount: TOTAL, buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
    assetDescription: GOODS, rail: 'CRYPTO', chain: c.chain, buyerRefundWallet: await c.wallet(),
  });
}

const lookup = (p: Person, email: string, role: 'SELLER' | 'BUYER' = 'SELLER') =>
  answer(p.s, 'POST', '/v1/counterparties/lookup', { email, role });
const invite = (p: Person, email: string, name: string, role: 'SELLER' | 'BUYER') =>
  answer(p.s, 'POST', '/v1/counterparties/invite', { email, name, role });
const view = (token: string) => answer(null, 'POST', '/v1/counterparties/invite/view', { token });
const resend = (p: Person, invitee: string) => answer(p.s, 'POST', `/v1/counterparties/invite/${invitee}/resend`, {});

/** The invitation row of `userId` (the invitee), as the database holds it. */
async function inviteRow(userId: string) {
  const [row] = await db.select().from(schema.sellerInvites).where(eq(schema.sellerInvites.userId, userId)).limit(1);
  if (!row) throw new Error(`no invitation row for ${userId}`);
  return row;
}

/** The invitation's emails in the outbox, opened with the service's key service, oldest first. */
async function mailsOf(inviteId: string): Promise<OutboundEmail[]> {
  const rows = await db.select().from(schema.outboundEmails)
    .where(like(schema.outboundEmails.dedupeKey, `invite:${inviteId}:%`)).orderBy(asc(schema.outboundEmails.createdAt));
  return (await openRows(keys(), 'outbound_emails', rows)) as unknown as OutboundEmail[];
}

/** Waits for the invitation to have `n` emails, all SENT by the capture pass (every 15 s); the emails either way. */
async function capturedMails(inviteId: string, n: number): Promise<OutboundEmail[]> {
  const end = Date.now() + MAIL_WAIT_MS;
  for (;;) {
    const mails = await mailsOf(inviteId);
    if ((mails.length >= n && mails.every((m) => m.status === 'SENT')) || Date.now() > end) return mails;
    await sleep(3000);
  }
}

/** The email's checks (e2e-invites-checks.ts), each a check of this run; its token joins the run's tokens. */
function emailChecks(label: string, m: OutboundEmail, e: ExpectedInvite): string | null {
  const r = inviteEmailChecks({ subject: m.subject, text: m.textBody, html: m.htmlBody }, e);
  if (r.token) tokens.push(r.token);
  for (const [what, ok, detail] of r.checks) check(`${label}: ${what}`, ok, detail);
  return r.token;
}

/** The token a devLink carries, checked to be in the fragment; joins the run's tokens. */
function devLinkToken(label: string, body: any): string {
  if (typeof body?.devLink !== 'string') {
    throw new Error(`${label}: the reply has no devLink: run the engine with MAIL_TRANSPORT=capture`);
  }
  const t = tokenOfLink(body.devLink);
  if (t.token) tokens.push(t.token);
  check(`${label}: under capture the reply carries the link as devLink, its token in the fragment`, !!t.token && t.inFragment && !t.inQuery);
  check(`${label}: and never as link`, !('link' in body));
  return t.token!;
}

/** Moves the invitation's last send 25 hours back, so the next resend is allowed (the service's clock cannot move). */
async function backdate(inviteId: string) {
  await db.update(schema.sellerInvites).set({ lastSentAt: new Date(Date.now() - 25 * 3_600_000) }).where(eq(schema.sellerInvites.id, inviteId));
}

const VIEW_KEYS = ['cryptoOnly', 'dealRef', 'email', 'inviterName', 'name', 'role'];
const INVALID = { error: 'invalid or expired invite', code: 'INVITE_INVALID' };

// ---- A ---------------------------------------------------------------------------------------------------------------

async function scenarioA(buyer: Person) {
  console.log('\n== A: a buyer invites a seller, the deal mails them, the link signs them in ==');
  const { email, name } = tagged('seller');
  invitees.push(email);
  await must('A: the buyer looks up an address nobody holds: invitable', lookup(buyer, email.toUpperCase()),
    (r) => r.status === 200 && r.body?.kind === 'invitable');
  const inv = await must('A: the buyer invites it as a seller', invite(buyer, email, name, 'SELLER'));
  check('A: the reply is the invitee (user id, name, address), emailed with the first deal (emailQueued false)',
    !!inv.userId && inv.name === name && inv.email === email && inv.emailQueued === false, JSON.stringify(inv));
  const devToken = devLinkToken('A', inv);
  const row = await inviteRow(inv.userId);
  check('A: the invitation is PENDING, role SELLER, the buyer\'s, nothing queued, its token kept sealed for the deal',
    row.status === 'PENDING' && row.role === 'SELLER' && row.invitedBy === buyer.userId && !row.emailQueuedAt && !!row.mailToken && row.resendCount === 0,
    JSON.stringify({ status: row.status, role: row.role, queued: row.emailQueuedAt, sealedToken: !!row.mailToken }));
  check('A: no email is queued before a deal names the invitee', (await mailsOf(row.id)).length === 0);
  await must('A: the buyer\'s lookup of their own invitee is the contact, not registered', lookup(buyer, email),
    (r) => r.status === 200 && r.body?.kind === 'contact' && r.body?.contact?.userId === inv.userId && r.body?.contact?.registered === false);

  const d1 = await must('A: the buyer creates a deal naming the invitee', createDeal(buyer, inv.userId));
  const mails = await capturedMails(row.id, 1);
  check(`A: exactly one email is captured for the invitation, invite:${row.id}:0`, mails.length === 1 && mails[0].dedupeKey === `invite:${row.id}:0`,
    `${mails.length} email(s)`);
  const m = mails[0];
  if (!m) throw new Error('A: no email captured');
  check('A: it is addressed to the invitee and the capture pass marked it SENT', m.toEmail === email && m.status === 'SENT' && m.kind === 'invite',
    `${m.status} ${m.kind}`);
  const viaReader = (await readCaptured(repo, 'invite')).find((x) => x.id === m.id);
  check('A: the engine\'s readCaptured gives the same email', !!viaReader && viaReader.textBody === m.textBody && viaReader.subject === m.subject);
  const token = emailChecks('A: the email', m, { inviterName: buyer.name, dealRef: d1.reference, role: 'SELLER', forbidden: FORBIDDEN });
  check('A: the emailed link is the one devLink gave', !!token && token === devToken);
  const marked = await inviteRow(inv.userId);
  check('A: the invitation is marked queued and its sealed token blanked', !!marked.emailQueuedAt && marked.mailToken === null);

  const d2 = await must('A: a second deal to the same pending seller', createDeal(buyer, inv.userId));
  await sleep(20_000); // a mail pass (every 15 s) has run since
  check('A: the second deal queues no further email', (await mailsOf(row.id)).length === 1);
  if (!token) throw new Error('A: no token in the email');

  const v = await must('A: the invitee views the invitation by POST invite/view', view(token));
  check('A: the view names the invitee, the inviter, the role and the first deal\'s reference, and nothing more',
    v.email === email && v.name === name && v.inviterName === buyer.name && v.role === 'SELLER' && v.dealRef === d1.reference
      && v.cryptoOnly === false && same(Object.keys(v).sort(), VIEW_KEYS), JSON.stringify(Object.keys(v)));

  const password = randomBytes(18).toString('base64url');
  const acc = await answer(null, 'POST', '/v1/counterparties/accept', { token, password, rails: 'CRYPTO' });
  acceptBudget(acc, 'A');
  check('A: accepting answers a session: the cookie, and the seller\'s claims',
    acc.status === 200 && !!acc.cookie && acc.body?.userId === inv.userId && acc.body?.party === 'SELLER' && acc.body?.role === 'CUSTOMER'
      && acc.body?.email === email && acc.body?.mfaRequired === false, shown(acc));
  check('A: it lands the seller on the latest deal naming them', acc.body?.dealId === d2.id, `${acc.body?.dealId}`);
  if (!acc.cookie) throw new Error('A: no session from the accept');
  const seller: Person = { s: new Session(acc.cookie, inv.userId), userId: inv.userId, email, name };
  await must('A: the seller is signed in, public', answer(seller.s, 'GET', '/v1/me/profile'),
    (r) => r.status === 200 && r.body?.mode === 'PUBLIC');
  for (const [n, d] of [[1, d1], [2, d2]] as const) {
    await must(`A: the seller sees deal ${n}, named its seller`, answer(seller.s, 'GET', `/v1/deals/${d.id}`),
      (r) => r.status === 200 && r.body?.sellerId === inv.userId);
  }
  await login(email, password, inv.userId).then(() => check('A: the seller signs in with the password they set', true))
    .catch((e) => check('A: the seller signs in with the password they set', false, String(e?.message ?? e)));
  const again = await answer(null, 'POST', '/v1/counterparties/accept', { token, password: randomBytes(18).toString('base64url') });
  acceptBudget(again, 'A');
  check('A: the used link is dead: accepting again is the one invalid-invite reply', again.status === 400 && same(again.body, INVALID), shown(again));
  const dead = await view(token);
  check('A: and viewing it is the same reply, as a 404', dead.status === 404 && same(dead.body, INVALID), shown(dead));
  const done = await inviteRow(inv.userId);
  check('A: the invitation is ACCEPTED', done.status === 'ACCEPTED' && done.mailToken === null);
  return { seller };
}

// ---- B ---------------------------------------------------------------------------------------------------------------

async function scenarioB(buyer: Person, seller: Person | null) {
  console.log('\n== B: what the lookup answers ==');
  if (seller) {
    await must('B: the registered seller\'s address is now a contact the buyer sees', lookup(buyer, seller.email),
      (r) => r.status === 200 && r.body?.kind === 'contact' && r.body?.contact?.userId === seller.userId && r.body?.contact?.registered !== false);
  } else skip('B: the registered seller\'s lookup (A registered nobody)');
  const [opRow] = await db.select().from(schema.operators).limit(1);
  const opEmail = opRow ? String(((await openRow(keys(), 'operators', opRow)) as any)?.email ?? '') : '';
  const secure = await person('secure', 'SELLER', { secure: true });
  const refusals: Array<[string, Answer]> = [];
  const refuse = async (what: string, p: Promise<Answer>) => refusals.push([what, await refusedWith(what, 409, 'COUNTERPARTY_NOT_INVITABLE', p)]);
  if (opEmail) {
    await refuse('B: the lookup of an operator\'s address is not invitable', lookup(buyer, opEmail));
    await refuse('B: nor is its invitation', invite(buyer, opEmail, tagged('op').name, 'SELLER'));
  } else skip('B: an operator\'s address (no operator here)');
  await refuse('B: the lookup of a SECURE customer the public buyer cannot see is not invitable', lookup(buyer, secure.email));
  await refuse('B: nor is its invitation', invite(buyer, secure.email, tagged('sec').name, 'SELLER'));
  await refuse('B: the lookup of the buyer\'s own address is not invitable', lookup(buyer, buyer.email));
  const first = refusals[0]?.[1].body;
  check('B: every refusal is the one identical reply, which names no account, role or mode',
    refusals.length > 0 && refusals.every(([, r]) => same(r.body, first)) && same(first, { error: 'this address cannot be invited', code: 'COUNTERPARTY_NOT_INVITABLE' }),
    JSON.stringify(refusals.map(([, r]) => r.body)));
  return first;
}

// ---- C ---------------------------------------------------------------------------------------------------------------

async function scenarioC(buyer: Person) {
  console.log('\n== C: only a trader invites a buyer; the end buyer is emailed at once ==');
  const nb = tagged('nobuyer');
  await refusedWith('C: a buyer who is not a trader cannot invite a buyer', 403, 'ONLY_TRADERS_INVITE_BUYERS', invite(buyer, nb.email, nb.name, 'BUYER'));
  const op = await operatorSession();
  const stepUp = await stepUpWithoutKey(op);
  if (!stepUp.ok) throw new SkipScenario(`C: making a trader takes a passkey ceremony here (${stepUp.why})`);
  const trader = await person('trader', 'SELLER', { kyc: true });
  await must('C: SettlX makes a seller a trader', answer(op, 'PUT', `/v1/admin/people/${trader.userId}/trader`, { trader: true }));

  const { email, name } = tagged('endbuyer');
  invitees.push(email);
  const inv = await must('C: the trader invites an end buyer', invite(trader, email, name, 'BUYER'));
  check('C: emailed at once (no deal can name an end buyer before they register)', inv.emailQueued === true, JSON.stringify(inv.emailQueued));
  const devToken = devLinkToken('C', inv);
  const row = await inviteRow(inv.userId);
  check('C: the invitation is role BUYER, queued, its sealed token blanked, no reference',
    row.role === 'BUYER' && !!row.emailQueuedAt && row.mailToken === null && row.dealRef === null);
  const mails = await capturedMails(row.id, 1);
  check(`C: exactly one email is captured, invite:${row.id}:0, SENT`, mails.length === 1 && mails[0].dedupeKey === `invite:${row.id}:0` && mails[0].status === 'SENT',
    `${mails.length} email(s) ${mails.map((x) => x.status).join(',')}`);
  if (!mails[0]) throw new Error('C: no email captured');
  check('C: addressed to the end buyer', mails[0].toEmail === email);
  const token = emailChecks('C: the email', mails[0], { inviterName: trader.name, dealRef: null, role: 'BUYER', forbidden: FORBIDDEN });
  check('C: the emailed link is the one devLink gave', !!token && token === devToken);
  if (!token) throw new Error('C: no token in the email');
  const v = await must('C: the end buyer views the invitation', view(token));
  check('C: the view names the role BUYER and no deal reference', v.role === 'BUYER' && !('dealRef' in v) && v.inviterName === trader.name);
  const acc = await answer(null, 'POST', '/v1/counterparties/accept', { token, password: randomBytes(18).toString('base64url') });
  acceptBudget(acc, 'C');
  check('C: the link registers them as a BUYER, signed in, with no deal to land on',
    acc.status === 200 && !!acc.cookie && acc.body?.party === 'BUYER' && acc.body?.userId === inv.userId && !('dealId' in (acc.body ?? {})), shown(acc));
  if (acc.cookie) {
    await must('C: the end buyer\'s session works', answer(new Session(acc.cookie, inv.userId), 'GET', '/v1/me/profile'),
      (r) => r.status === 200 && r.body?.mode === 'PUBLIC');
  }
}

/** Whether SettlX's step-up routes run without a passkey here (the service's grace), as e2e-b2b.ts checks it. */
async function stepUpWithoutKey(s: Session): Promise<{ ok: boolean; why: string }> {
  const enforcement = process.env.STEP_UP_ENFORCEMENT ?? 'grace';
  const sub = JSON.parse(Buffer.from(s.cookie.split('.')[1], 'base64url').toString()).sub as string;
  const [passkey] = await db.select({ id: schema.authenticators.id }).from(schema.authenticators)
    .where(and(eq(schema.authenticators.subjectId, sub), eq(schema.authenticators.kind, 'WEBAUTHN'))).limit(1);
  return {
    ok: enforcement === 'off' || (enforcement !== 'on' && !passkey),
    why: `STEP_UP_ENFORCEMENT=${enforcement} as read from this script's env, operator ${sub} ${passkey ? 'holds a passkey' : 'has no passkey'}`,
  };
}

// ---- E ---------------------------------------------------------------------------------------------------------------

async function scenarioE(buyer: Person, notInvitable: unknown) {
  console.log('\n== E: a second inviter cannot take an invited address ==');
  const { email, name } = tagged('taken');
  invitees.push(email);
  const inv = await must('E: the buyer invites an address', invite(buyer, email, name, 'SELLER'));
  const second = await person('buyer2', 'BUYER');
  const l = await refusedWith('E: a second buyer\'s lookup of it is not invitable', 409, 'COUNTERPARTY_NOT_INVITABLE', lookup(second, email));
  const i = await refusedWith('E: nor can they invite it', 409, 'COUNTERPARTY_NOT_INVITABLE', invite(second, email, tagged('taken2').name, 'SELLER'));
  check('E: the same reply as any address that cannot be invited',
    same(l.body, i.body) && (notInvitable === undefined || same(l.body, notInvitable)), JSON.stringify([l.body, i.body]));
  const row = await inviteRow(inv.userId);
  check('E: the invitation is still the first buyer\'s, unchanged', row.invitedBy === buyer.userId && row.resendCount === 0 && row.status === 'PENDING');
}

// ---- D ---------------------------------------------------------------------------------------------------------------

async function scenarioD(buyer: Person) {
  console.log('\n== D: resend ==');
  const { email, name } = tagged('resent');
  invitees.push(email);
  const inv = await must('D: the buyer invites a seller', invite(buyer, email, name, 'SELLER'));
  devLinkToken('D: the invitation', inv);
  const deal = await must('D: and creates a deal naming them', createDeal(buyer, inv.userId));
  const row = await inviteRow(inv.userId);
  const first = await capturedMails(row.id, 1);
  check('D: the deal\'s email is captured', first.length === 1, `${first.length}`);
  if (!first[0]) throw new Error('D: no email captured');
  const linkTokens: string[] = [];
  const t0 = emailChecks('D: the deal\'s email', first[0], { inviterName: buyer.name, dealRef: deal.reference, role: 'SELLER', forbidden: FORBIDDEN });
  if (t0) linkTokens.push(t0);

  const waiting = await must('D: the buyer reads the deal', answer(buyer.s, 'GET', `/v1/deals/${deal.id}`));
  const ci = waiting.counterpartyInvite;
  check('D: the inviter\'s deal view shows the invitation waiting, 3 resends left, the next one tomorrow',
    ci?.status === 'PENDING' && ci?.resendsLeft === MAX_RESENDS && !!ci?.resendAvailableAt && Date.parse(ci.resendAvailableAt) > Date.now(), JSON.stringify(ci));

  await refusedWith('D: a resend right after the email is too soon', 429, 'INVITE_RESEND_TOO_SOON', resend(buyer, inv.userId));
  for (let n = 1; n <= MAX_RESENDS; n++) {
    await backdate(row.id);
    const r = await must(`D: resend ${n}, once the last send is 25 hours back`, resend(buyer, inv.userId));
    check(`D: resend ${n} is emailed at once, ${MAX_RESENDS - n} left, the expiry 7 days out`,
      r.emailQueued === true && r.resendsLeft === MAX_RESENDS - n && Math.abs(Date.parse(r.expiresAt) - Date.now() - 7 * 86_400_000) < 3_600_000, JSON.stringify(r));
    const dev = devLinkToken(`D: resend ${n}`, r);
    const mails = await capturedMails(row.id, n + 1);
    const m = mails.find((x) => x.dedupeKey === `invite:${row.id}:${n}`);
    check(`D: resend ${n}'s email is captured, invite:${row.id}:${n}, SENT`, !!m && m.status === 'SENT' && mails.length === n + 1, `${mails.length} email(s)`);
    if (!m) throw new Error(`D: resend ${n} captured nothing`);
    const t = emailChecks(`D: resend ${n}'s email`, m, { inviterName: buyer.name, dealRef: deal.reference, role: 'SELLER', forbidden: FORBIDDEN });
    check(`D: resend ${n}'s email carries the new link, the one devLink gave`, !!t && t === dev && !linkTokens.includes(t));
    const old = linkTokens[linkTokens.length - 1];
    const dead = await view(old);
    check(`D: resend ${n} voided the previous link`, dead.status === 404 && same(dead.body, INVALID), shown(dead));
    await must(`D: the new link works`, view(t!), (x) => x.status === 200 && x.body?.email === email);
    linkTokens.push(t!);
    if (n < MAX_RESENDS) await refusedWith(`D: another resend at once is too soon`, 429, 'INVITE_RESEND_TOO_SOON', resend(buyer, inv.userId));
  }
  await backdate(row.id);
  await refusedWith(`D: a ${MAX_RESENDS + 1}th resend, even a day later, is over the limit`, 409, 'INVITE_RESEND_LIMIT', resend(buyer, inv.userId));
  const after = (await must('D: the buyer reads the deal again', answer(buyer.s, 'GET', `/v1/deals/${deal.id}`))).counterpartyInvite;
  check('D: the view says no resend is left', after?.status === 'PENDING' && after?.resendsLeft === 0 && !after?.resendAvailableAt, JSON.stringify(after));
  check(`D: ${MAX_RESENDS + 1} emails in all for the invitation`, (await mailsOf(row.id)).length === MAX_RESENDS + 1);

  const last = linkTokens[linkTokens.length - 1];
  const acc = await answer(null, 'POST', '/v1/counterparties/accept', { token: last, password: randomBytes(18).toString('base64url') });
  acceptBudget(acc, 'D');
  check('D: the last link registers the seller, landing on the deal', acc.status === 200 && !!acc.cookie && acc.body?.dealId === deal.id, shown(acc));
  if (acc.cookie) {
    await must('D: the seller sees the deal', answer(new Session(acc.cookie, inv.userId), 'GET', `/v1/deals/${deal.id}`), (r) => r.status === 200);
  }
  for (const [i, t] of linkTokens.entries()) {
    const r = await view(t);
    check(`D: link ${i} is dead now`, r.status === 404 && same(r.body, INVALID), shown(r));
  }
}

// ---- F ---------------------------------------------------------------------------------------------------------------

async function scenarioF(other: Person) {
  console.log(`\n== F: at most ${INVITE_CAP} invitations per inviter in 24 hours ==`);
  const capped = await person('capped', 'BUYER');
  // The repository's own invitation, as the route calls it: public plain sellers, so no email is queued.
  for (let n = 1; n < INVITE_CAP; n++) {
    const { email, name } = tagged(`cap${n}`);
    await repo.inviteCounterparty({ email, name, role: 'SELLER', invitedBy: capped.userId, forMode: 'PUBLIC' });
  }
  const count = async () => Number((await db.select({ n: sql<number>`count(*)::int` }).from(schema.sellerInvites)
    .where(eq(schema.sellerInvites.invitedBy, capped.userId)))[0]?.n ?? 0);
  check(`F: the inviter has ${INVITE_CAP - 1} invitations`, (await count()) === INVITE_CAP - 1);
  const twentieth = tagged('cap20');
  await must(`F: the ${INVITE_CAP}th, through the route, is made`, invite(capped, twentieth.email, twentieth.name, 'SELLER'));
  const over = tagged('cap21');
  invitees.push(over.email);
  const r = await refusedWith(`F: the ${INVITE_CAP + 1}st is INVITE_RATE_LIMITED`, 429, 'INVITE_RATE_LIMITED', invite(capped, over.email, over.name, 'SELLER'));
  check('F: the refusal is the cap\'s sentence, not the route limiter\'s', /24 hours/.test(String(r.body?.error)), shown(r));
  check(`F: nothing was made: still ${INVITE_CAP}`, (await count()) === INVITE_CAP);
  await must('F: the refused address is still invitable by someone else', lookup(other, over.email),
    (x) => x.status === 200 && x.body?.kind === 'invitable');
}

// ---- G ---------------------------------------------------------------------------------------------------------------

async function scenarioG() {
  console.log('\n== G: no live token outside devLink, no token or address in the engine\'s log ==');
  check(`G: the run met live tokens to look for (${new Set(tokens).size})`, tokens.length > 0);
  const leaks = leaksOf(replies, tokens);
  check(`G: none of the ${replies.length} replies carries a live token outside a devLink field`, leaks.length === 0, `replies ${leaks.join(',')}`);
  let journal: string;
  try {
    await sleep(2000);
    journal = execFileSync('journalctl', ['-u', ENGINE_UNIT, '--since', `@${Math.floor(STARTED / 1000)}`, '--no-pager', '-o', 'cat'],
      { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    throw new SkipScenario(`G: the engine's log (journalctl -u ${ENGINE_UNIT}) cannot be read here: ${String((e as Error)?.message ?? e).split('\n')[0]}`);
  }
  const lines = journal.split('\n').filter((l) => l.trim() && !/^-- (No entries|Journal begins|Logs begin)/.test(l));
  if (!lines.length) throw new SkipScenario(`G: the journal of ${ENGINE_UNIT} holds nothing since the run started (another unit name? E2E_ENGINE_UNIT)`);
  note(`${lines.length} log line(s) of ${ENGINE_UNIT} since the run started`);
  const tokenLines = leaksOf(lines, tokens);
  check('G: no engine log line carries an invitation token', tokenLines.length === 0, `${tokenLines.length} line(s)`);
  const addressLines = leaksOf(lines, invitees);
  check('G: no engine log line carries an invitee\'s address', addressLines.length === 0, `${addressLines.length} line(s)`);
  check('G: no engine log line carries a register link', !lines.some((l) => /register#token=|register\?token=/.test(l)));
  if (lines.some((l) => l.includes('/v1/counterparties/invite/'))) {
    check('G: the request log names the invitee in an /invite/ path as [redacted]',
      lines.filter((l) => l.includes('/v1/counterparties/invite/') && !l.includes('/invite/view')).every((l) => l.includes('/invite/[redacted]')));
  }
}

// ---- the run -----------------------------------------------------------------------------------------------------------

async function main() {
  console.log(`Invite by email, end to end (${API}, run ${RUN})`);
  const transport = mailConfig(process.env).transport;
  if (transport !== 'capture') {
    note(`this script's env reads the mail transport as ${transport}: the engine's own is what its replies show (devLink only under capture)`);
  }
  const run = async <T>(name: string, f: () => Promise<T>): Promise<T | null> => {
    try { return await f(); } catch (e) {
      if (e instanceof SkipScenario) skip(e.message);
      else check(`${name}: went to the end`, false, String((e as Error).message ?? e));
      return null;
    }
  };
  const buyer = await person('buyer', 'BUYER', { kyc: true });
  const a = await run('A', () => scenarioA(buyer));
  const notInvitable = await run('B', () => scenarioB(buyer, a?.seller ?? null));
  await run('C', () => scenarioC(buyer));
  await run('E', () => scenarioE(buyer, notInvitable ?? undefined));
  await run('D', () => scenarioD(buyer));
  await run('F', () => scenarioF(buyer));
  await run('G', () => scenarioG());

  console.log('\n== not driven here ==');
  console.log('  a real send through Resend (RESEND_API_KEY, MAIL_FROM), its retries, backoff and DEAD after 8 attempts (the outbox tests)');
  console.log('  an invitation that expires after 7 days on its own, and its resend from EXPIRED (the repository tests)');
  console.log('  a secure inviter\'s seller, emailed at invite time (e2e-modes.ts drives that invitation through the old alias)');
  console.log('  the screens: the picker\'s email entry, the invite modal, the register page, Resend on the deal page and the waiting list');
}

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
  .catch((e) => { console.error('\nERROR', redact(String((e as Error)?.stack ?? e))); summary(); process.exit(1); });
