import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { Keypair } from '@stellar/stellar-sdk';
import { desc, eq, inArray } from 'drizzle-orm';
import { API, Session, operatorSession, register, registerKey, signStep, dealWallet } from './securex/e2e-helpers';
import { DealRepository, DEPOSIT_WATCH_DAYS } from './deal.repository';
import { availableRails } from './rails/runtime';
import { stellarRail, devnetReceiver } from './rails/stellar';
import { db, schema } from './db/client';
import { keys, openRows } from './crypto';

/**
 * Platform modes, part A, end to end, on the running service, through the
 * real routes (modes.ts, modes-guards.ts, server.ts):
 *
 *   signup with rails -> profile, rails, bank accounts (sealed at rest) ->
 *   SettlX only: modes, verification, currencies (audited) -> every refusal
 *   on create and accept -> public fiat and public crypto deals created and
 *   accepted -> a secure deal unchanged -> a secure buyer's invitee waits for
 *   SettlX -> public users have no account -> public deals are not funded ->
 *   a customer sees only contacts in their own mode -> verification needs an
 *   approved KYC and the account as the operator saw it -> an account a
 *   running deal uses keeps its currency and cannot be removed, but its
 *   details can be fixed, which unverifies it -> money on its way in or out keeps a
 *   secure user secure.
 *
 *   tsx src/e2e-modes.ts
 *
 * Run ON THE HOST, against the running service, with the service's .env (it
 * reads the database and mints operator sessions, as the other e2e scripts
 * do). Signup is limited to five per hour per address: this script signs up
 * two; everyone else is created by SettlX through /v1/admin/people.
 *
 * Exits non-zero on any failed check.
 */

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

/** The raw answer, for checking refusals by status and code rather than by message. */
async function answer(s: Session | null, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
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

async function login(email: string, password: string, userId: string): Promise<Session> {
  const res = await fetch(`${API}/v1/auth/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }),
  });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const body = await res.json();
  if (!res.ok || !cookie || body.mfaRequired) throw new Error(`login ${email}: ${res.status} ${JSON.stringify(body)}`);
  return new Session(cookie, userId);
}

/** A customer made by SettlX (public, crypto: the defaults), signed in. */
async function person(op: Session, party: 'BUYER' | 'SELLER', tag: string): Promise<Session> {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-modes-${tag}-${suffix}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E modes ${tag} ${suffix}`, party, country: 'FR' });
  return login(email, made.password, made.userId);
}

const repo = new DealRepository();
async function verifyKyc(...sessions: Session[]) {
  for (const s of sessions) {
    const k = await repo.upsertKyc({ userId: s.userId!, legalName: 'E2E Modes Trading', countryCode: 'FR', documentType: 'passport' });
    await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-modes.ts' });
  }
}

const DEAL = {
  totalAmount: '1000.00', buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
  assetDescription: 'E2E modes cashew, 1 t',
};
const createDeal = (buyer: Session, sellerId: string, extra: Record<string, unknown>) =>
  answer(buyer, 'POST', '/v1/deals', { ...DEAL, sellerId, ...extra });

async function submit(buyer: Session, dealId: string) {
  await buyer.call('PUT', `/v1/deals/${dealId}/milestones`, { milestones: [{ seq: 1, title: 'Delivered', pct: 100 }] });
  await buyer.call('POST', `/v1/deals/${dealId}/submit`);
}

/**
 * The seller's activation signature, when the deal settles on SecureX
 * (accepting carries it there), and on a public crypto deal their payout
 * permit (the return permit's payload, signed with the same deal key).
 */
async function acceptBody(seller: Session, dealId: string, extra: Record<string, unknown>) {
  const deal = await repo.get(dealId);
  if (deal?.settlementChain !== 'securex') return extra;
  const vault = randomBytes(32);
  await registerKey(seller, vault, dealId);
  const { signature } = await signStep(seller, vault, dealId, 'activate');
  const body: Record<string, unknown> = { ...extra, signature };
  // A public seller, crypto or fiat, gives the payout permit when accepting.
  if (deal.privacy === 'PUBLIC') {
    const p = await seller.call('GET', `/v1/deals/${dealId}/securex/return-permit`);
    if (p.needed) {
      const w = await dealWallet(vault, dealId);
      body.payoutPermit = { signature: await w.signTypedData(p.payload.domain, p.payload.types, p.payload.value), deadline: p.deadline };
    }
  }
  return body;
}

/**
 * A wallet on `chain` that can be paid: on Stellar an account that exists
 * and trusts the asset (a refund or payout wallet must, part B), opened by
 * the rail's sponsor; on Ethereum any fresh address.
 */
const walletOn = async (chain: string) =>
  chain.startsWith('stellar-') ? devnetReceiver(stellarRail()!) : ethers.Wallet.createRandom().address;
const wrongWalletFor = (chain: string) =>
  chain.startsWith('stellar-') ? ethers.Wallet.createRandom().address : Keypair.random().publicKey();

async function auditSince(sinceId: number, types: string[]) {
  const rows = await db.select().from(schema.auditEvents)
    .where(inArray(schema.auditEvents.eventType, types))
    .orderBy(desc(schema.auditEvents.id)).limit(200);
  return (await openRows(keys(), 'audit_events', rows.filter((r) => r.id > sinceId))) as any[];
}

async function main() {
  const op = await operatorSession();
  const delubac = await operatorSession('DELUBAC').catch(() => null);
  const [lastAudit] = await db.select({ id: schema.auditEvents.id }).from(schema.auditEvents).orderBy(desc(schema.auditEvents.id)).limit(1);
  const auditFrom = lastAudit?.id ?? 0;
  console.log('Platform modes, part A, end to end');

  // ---- the bank's currencies: SettlX only, audited ------------------------
  // XTS is ISO 4217's code reserved for testing: never a real currency of the bank's.
  // It is added and removed again around the fiat refusals below.
  const codesOf = (list: Array<{ code: string }>) => list.map((c) => c.code);
  if (codesOf(await op.call('GET', '/v1/admin/fiat-currencies')).includes('XTS')) await op.call('DELETE', '/v1/admin/fiat-currencies/XTS');
  await refusedWith('removing one not on the list', 404, null, answer(op, 'DELETE', '/v1/admin/fiat-currencies/XTS'));
  const currencies = codesOf(await op.call('POST', '/v1/admin/fiat-currencies', { code: 'EUR' }));
  check('EUR is on the bank\'s list', currencies.includes('EUR'), JSON.stringify(currencies));
  await refusedWith('a currency that is not three letters is refused', 400, null, answer(op, 'POST', '/v1/admin/fiat-currencies', { code: 'EURO' }));

  // ---- signup with rails --------------------------------------------------
  await refusedWith('signup refuses rails it does not know', 400, null, answer(null, 'POST', '/v1/auth/register', {
    email: `e2e-modes-bad-${Date.now()}@example.test`, password: randomBytes(18).toString('base64url'), party: 'BUYER', rails: 'SEPA',
  }));
  const fiatBuyer = await register('BUYER', { mode: 'PUBLIC', rails: 'FIAT' });
  let profile = await fiatBuyer.call('GET', '/v1/me/profile');
  check('a new signup is public, on the rails it chose', profile.mode === 'PUBLIC' && profile.rails === 'FIAT' && profile.bankAccounts.length === 0, JSON.stringify(profile));

  check('the profile lists the chains a public crypto deal can use', JSON.stringify(profile.availableChains) === JSON.stringify(availableRails()), JSON.stringify(profile.availableChains));

  const fiatSeller = await person(op, 'SELLER', 'fiat-seller');
  check('a person SettlX creates is public, crypto', (await fiatSeller.call('GET', '/v1/me/profile')).rails === 'CRYPTO');
  profile = await fiatSeller.call('PUT', '/v1/me/rails', { rails: 'both' });
  check('a public user chooses fiat and crypto', profile.rails === 'BOTH');
  await refusedWith('rails it does not know are refused', 400, null, answer(fiatSeller, 'PUT', '/v1/me/rails', { rails: 'SWIFT' }));
  await refusedWith('an operator has no profile', 403, null, answer(op, 'GET', '/v1/me/profile'));

  const cryptoBuyer = await person(op, 'BUYER', 'crypto-buyer');
  const cryptoSeller = await person(op, 'SELLER', 'crypto-seller');
  const driftSeller = await person(op, 'SELLER', 'drift-seller');
  const secBuyer = await person(op, 'BUYER', 'secure-buyer');
  const secSeller = await person(op, 'SELLER', 'secure-seller');
  await verifyKyc(fiatBuyer, fiatSeller, cryptoBuyer, cryptoSeller, driftSeller, secBuyer, secSeller);

  // ---- modes: SettlX only, audited ----------------------------------------
  for (const s of [secBuyer, secSeller]) {
    const made = await op.call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: 'secure' });
    check('SettlX makes a user secure', made.mode === 'SECURE' && made.rails === 'CRYPTO', JSON.stringify(made));
  }
  const view = await op.call('GET', `/v1/admin/people/${fiatBuyer.userId}`);
  check('SettlX sees a person: identity, KYC, mode, rails, accounts',
    view.person?.userId === fiatBuyer.userId && view.kycStatus === 'APPROVED' && view.mode === 'PUBLIC' && view.rails === 'FIAT' && Array.isArray(view.bankAccounts),
    JSON.stringify(view));
  await refusedWith('a mode it does not know is refused', 400, null, answer(op, 'PUT', `/v1/admin/people/${fiatBuyer.userId}/mode`, { mode: 'PRIVATE' }));
  await refusedWith('a secure user may not deal in fiat', 409, 'RAIL_NOT_ALLOWED_SECURE', answer(secBuyer, 'PUT', '/v1/me/rails', { rails: 'BOTH' }));

  // ---- bank accounts ------------------------------------------------------
  await refusedWith('an account in a currency the bank does not hold is refused', 400, 'CURRENCY_NOT_OFFERED',
    answer(fiatBuyer, 'POST', '/v1/me/bank-accounts', { holderName: 'E2E Buyer SAS', accountNumber: 'XX00', currency: 'XYZ' }));
  await refusedWith('an account without a holder is refused', 400, null,
    answer(fiatBuyer, 'POST', '/v1/me/bank-accounts', { accountNumber: 'FR7600', currency: 'EUR' }));
  const BUYER_HOLDER = `E2E Buyer SAS ${randomBytes(3).toString('hex')}`;
  const BUYER_IBAN = `FR76${Date.now()}${randomBytes(4).toString('hex').toUpperCase()}`;
  const buyerAcct = await fiatBuyer.call('POST', '/v1/me/bank-accounts', { holderName: BUYER_HOLDER, accountNumber: BUYER_IBAN, currency: 'eur', bic: 'BNPAFRPP' });
  check('a new account is stored, in upper-case currency, unverified', buyerAcct.currency === 'EUR' && !buyerAcct.verifiedAt && buyerAcct.holderName === BUYER_HOLDER);
  const [raw] = await db.select().from(schema.bankAccounts).where(eq(schema.bankAccounts.id, buyerAcct.id));
  check('its holder and number are sealed at rest',
    !!raw && raw.holderName !== BUYER_HOLDER && !String(raw.holderName).includes(BUYER_HOLDER)
      && raw.accountNumber !== BUYER_IBAN && !String(raw.accountNumber).includes(BUYER_IBAN) && raw.bic !== 'BNPAFRPP',
    raw ? `${String(raw.holderName).slice(0, 24)}... / ${String(raw.accountNumber).slice(0, 24)}...` : 'no row');
  const sellerAcct = await fiatSeller.call('POST', '/v1/me/bank-accounts', { holderName: 'E2E Seller SARL', accountNumber: 'FR7612345', currency: 'EUR' });
  const sellerSpare = await fiatSeller.call('POST', '/v1/me/bank-accounts', { holderName: 'E2E Seller SARL', accountNumber: 'FR7667890', currency: 'EUR', label: 'spare' });
  check('anyone signed in reads the bank\'s currencies', (await fiatBuyer.call('GET', '/v1/fiat-currencies')).includes('EUR'));
  await refusedWith('someone else\'s account cannot be changed', 404, null,
    answer(fiatBuyer, 'POST', '/v1/me/bank-accounts', { id: sellerAcct.id, holderName: 'Mine now', accountNumber: 'X1', currency: 'EUR' }));
  await refusedWith('or removed', 404, null, answer(fiatBuyer, 'DELETE', `/v1/me/bank-accounts/${sellerAcct.id}`));

  // ---- SettlX only, Delubac and customers refused -------------------------
  const adminCalls: Array<[string, string, unknown?]> = [
    ['GET', `/v1/admin/people/${fiatBuyer.userId}`],
    ['PUT', `/v1/admin/people/${fiatBuyer.userId}/mode`, { mode: 'SECURE' }],
    ['POST', `/v1/admin/bank-accounts/${buyerAcct.id}/verify`, {}],
    ['POST', '/v1/admin/fiat-currencies', { code: 'GBP' }],
    ['DELETE', '/v1/admin/fiat-currencies/EUR'],
    ['GET', '/v1/admin/fees'],
    ['PUT', '/v1/admin/fees', { key: 'dealFeePublicBps', bps: 1 }],
  ];
  for (const [m, p, b] of adminCalls) {
    await refusedWith(`a customer may not ${m} ${p.replace(/[0-9a-f-]{36}/g, ':id')}`, 403, null, answer(fiatBuyer, m, p, b));
    if (delubac) await refusedWith(`nor Banque Delubac`, 403, null, answer(delubac, m, p, b));
  }
  if (!delubac) console.log('  --   no DELUBAC operator here: its refusals skipped');
  check('the buyer is still public, the account still unverified',
    (await fiatBuyer.call('GET', '/v1/me/profile')).mode === 'PUBLIC' && !(await repo.getBankAccount(buyerAcct.id))?.verifiedAt);

  // ---- creating: every refusal --------------------------------------------
  const fiat = { rail: 'FIAT', currency: 'EUR', buyerBankAccountId: buyerAcct.id };
  await refusedWith('public buyer, secure seller: modes differ', 409, 'MODE_MISMATCH', createDeal(fiatBuyer, secSeller.userId!, fiat));
  await refusedWith('fiat buyer, crypto seller: no rail in common', 409, 'RAIL_NOT_SHARED', createDeal(fiatBuyer, cryptoSeller.userId!, fiat));
  await refusedWith('a secure deal is never fiat', 409, 'RAIL_NOT_ALLOWED_SECURE', createDeal(secBuyer, secSeller.userId!, { rail: 'FIAT', currency: 'EUR' }));
  await refusedWith('fiat with no currency: not offered (never "a bank account in null")', 409, 'CURRENCY_NOT_OFFERED',
    createDeal(fiatBuyer, fiatSeller.userId!, { rail: 'FIAT', buyerBankAccountId: buyerAcct.id }).then((r) => {
      if (/null|undefined/.test(String(r.body?.error))) r.status = -1;
      return r;
    }));
  // XXX is ISO 4217's "no currency": never on the bank's list.
  await refusedWith('fiat in a currency the bank does not offer', 409, 'CURRENCY_NOT_OFFERED',
    createDeal(fiatBuyer, fiatSeller.userId!, { ...fiat, currency: 'XXX' }));
  // The bank offers XTS for the length of this check; the seller holds no XTS account.
  check('SettlX puts XTS on the bank\'s list for this check',
    codesOf(await op.call('POST', '/v1/admin/fiat-currencies', { code: 'xts' })).includes('XTS'));
  await refusedWith('fiat in a currency the bank offers but the seller does not hold', 409, 'CURRENCY_NOT_OFFERED',
    createDeal(fiatBuyer, fiatSeller.userId!, { ...fiat, currency: 'XTS' }));
  check('and takes it off again', !codesOf(await op.call('DELETE', '/v1/admin/fiat-currencies/xts')).includes('XTS'));
  await refusedWith('fiat without a refund account', 409, 'BANK_ACCOUNT_REQUIRED',
    createDeal(fiatBuyer, fiatSeller.userId!, { rail: 'FIAT', currency: 'EUR' }));
  await refusedWith('fiat with someone else\'s account as the refund account', 409, 'BANK_ACCOUNT_REQUIRED',
    createDeal(fiatBuyer, fiatSeller.userId!, { ...fiat, buyerBankAccountId: sellerAcct.id }));
  await refusedWith('fiat with an unverified refund account', 409, 'BANK_ACCOUNT_UNVERIFIED',
    createDeal(fiatBuyer, fiatSeller.userId!, fiat));

  const chains = availableRails();
  const chain = chains[0];
  if (chain) {
    await refusedWith('public crypto without a refund wallet', 409, 'WALLET_INVALID_FOR_CHAIN',
      createDeal(cryptoBuyer, cryptoSeller.userId!, { rail: 'CRYPTO', chain }));
    await refusedWith('public crypto with a wallet of another chain', 409, 'WALLET_INVALID_FOR_CHAIN',
      createDeal(cryptoBuyer, cryptoSeller.userId!, { rail: 'CRYPTO', chain, buyerRefundWallet: wrongWalletFor(chain) }));
    await refusedWith('public crypto on a chain this deployment does not run', 409, 'WALLET_INVALID_FOR_CHAIN',
      createDeal(cryptoBuyer, cryptoSeller.userId!, { rail: 'CRYPTO', chain: 'bnb-testnet', buyerRefundWallet: ethers.Wallet.createRandom().address }));
    // Part B: EVM wallets are checked strictly; a Stellar one must be able to receive USDC.
    const evm = chains.find((c) => c.startsWith('ethereum-'));
    if (evm) {
      await refusedWith('the zero address is not a refund wallet', 409, 'WALLET_INVALID_FOR_CHAIN',
        createDeal(cryptoBuyer, cryptoSeller.userId!, { rail: 'CRYPTO', chain: evm, buyerRefundWallet: ethers.ZeroAddress }));
      const good = ethers.Wallet.createRandom().address;
      const i = [...good].findIndex((ch, k) => k > 1 && /[a-f]/i.test(ch));
      const badSum = good.slice(0, i) + (good[i] === good[i].toUpperCase() ? good[i].toLowerCase() : good[i].toUpperCase()) + good.slice(i + 1);
      await refusedWith('a mixed-case address with a wrong checksum is refused', 409, 'WALLET_INVALID_FOR_CHAIN',
        createDeal(cryptoBuyer, cryptoSeller.userId!, { rail: 'CRYPTO', chain: evm, buyerRefundWallet: badSum }));
      const lower = await createDeal(cryptoBuyer, cryptoSeller.userId!, { rail: 'CRYPTO', chain: evm, buyerRefundWallet: good.toLowerCase() });
      check('an all lower-case refund wallet is accepted and stored checksummed',
        lower.status === 201 && (await repo.get(lower.body?.id))?.buyerRefundWallet === good, `${lower.status} ${JSON.stringify(lower.body)}`);
    }
    if (chains.includes('stellar-testnet')) {
      await refusedWith('a Stellar refund wallet with no account and no USDC trustline cannot receive', 409, 'WALLET_CANNOT_RECEIVE',
        createDeal(cryptoBuyer, cryptoSeller.userId!, { rail: 'CRYPTO', chain: 'stellar-testnet', buyerRefundWallet: Keypair.random().publicKey() }));
    }
  } else {
    console.log('  --   no rail on this deployment: public crypto checks skipped');
  }

  // ---- verification: SettlX only, audited ---------------------------------
  // The owner's KYC must be approved: the holder is compared with it.
  const noKyc = await person(op, 'SELLER', 'no-kyc');
  const noKycAcct = await noKyc.call('POST', '/v1/me/bank-accounts', { holderName: 'E2E No KYC SARL', accountNumber: 'FR7600011', currency: 'EUR' });
  const kycRefusal = await refusedWith('an account whose owner has no approved KYC cannot be verified', 409, 'KYC_NOT_APPROVED',
    answer(op, 'POST', `/v1/admin/bank-accounts/${noKycAcct.id}/verify`, { updatedAt: noKycAcct.updatedAt }));
  check('the refusal names the KYC', /KYC/.test(String(kycRefusal.body?.error)), String(kycRefusal.body?.error));
  check('and the account stays unverified', !(await repo.getBankAccount(noKycAcct.id))?.verifiedAt);
  // What is verified is what the operator saw: an older updatedAt is refused.
  await refusedWith('verifying without saying which version was seen is refused', 400, null,
    answer(op, 'POST', `/v1/admin/bank-accounts/${buyerAcct.id}/verify`, {}));
  const stale = new Date(Date.parse(buyerAcct.updatedAt) - 1000).toISOString();
  const changed = await refusedWith('verifying an account that changed since the page loaded is refused', 409, 'BANK_ACCOUNT_CHANGED',
    answer(op, 'POST', `/v1/admin/bank-accounts/${buyerAcct.id}/verify`, { updatedAt: stale }));
  check('the refusal says to reload', /reload/.test(String(changed.body?.error)), String(changed.body?.error));
  check('and the account stays unverified', !(await repo.getBankAccount(buyerAcct.id))?.verifiedAt);
  const verified = await op.call('POST', `/v1/admin/bank-accounts/${buyerAcct.id}/verify`, { updatedAt: buyerAcct.updatedAt });
  check('SettlX verifies the buyer\'s account, as it saw it', !!verified.verifiedAt);
  await op.call('POST', `/v1/admin/bank-accounts/${sellerAcct.id}/verify`, { updatedAt: sellerAcct.updatedAt });

  // ---- public fiat: created and accepted ----------------------------------
  const created = await createDeal(fiatBuyer, fiatSeller.userId!, { ...fiat, currency: 'eur' });
  check('a public fiat deal is created', created.status === 201, `${created.status} ${JSON.stringify(created.body)}`);
  const fiatDealId: string = created.body?.id;
  if (fiatDealId) {
    const d = await repo.get(fiatDealId);
    check('stamped public, fiat, EUR, with the buyer\'s refund account',
      d?.privacy === 'PUBLIC' && d?.rail === 'FIAT' && d?.currency === 'EUR' && d?.buyerBankAccountId === buyerAcct.id && !d?.chain, JSON.stringify(d && { p: d.privacy, r: d.rail, c: d.currency }));
    await submit(fiatBuyer, fiatDealId);
    await refusedWith('accepting fiat without a payout account', 409, 'BANK_ACCOUNT_REQUIRED',
      answer(fiatSeller, 'POST', `/v1/deals/${fiatDealId}/accept`, {}));
    await refusedWith('accepting fiat to the buyer\'s account', 409, 'BANK_ACCOUNT_REQUIRED',
      answer(fiatSeller, 'POST', `/v1/deals/${fiatDealId}/accept`, { sellerBankAccountId: buyerAcct.id }));
    await refusedWith('accepting fiat to an unverified account', 409, 'BANK_ACCOUNT_UNVERIFIED',
      answer(fiatSeller, 'POST', `/v1/deals/${fiatDealId}/accept`, { sellerBankAccountId: sellerSpare.id }));
    const acc = await answer(fiatSeller, 'POST', `/v1/deals/${fiatDealId}/accept`,
      await acceptBody(fiatSeller, fiatDealId, { sellerBankAccountId: sellerAcct.id }));
    const after = await repo.get(fiatDealId);
    check('the seller accepts to a verified account of their own', acc.status === 200 && after?.state === 'ACCEPTED' && after?.sellerBankAccountId === sellerAcct.id,
      `${acc.status} ${JSON.stringify(acc.body).slice(0, 300)}`);
    await refusedWith('accepting again is refused', 409, null,
      answer(fiatSeller, 'POST', `/v1/deals/${fiatDealId}/accept`, { sellerBankAccountId: sellerSpare.id }));
    check('and the payout account stays the one accepted', (await repo.get(fiatDealId))?.sellerBankAccountId === sellerAcct.id);

    // ---- an account in use stays; a spare one goes; an edit unverifies ----
    await refusedWith('an account a running deal uses cannot be removed', 409, null, answer(fiatSeller, 'DELETE', `/v1/me/bank-accounts/${sellerAcct.id}`));
    check('a spare one can', (await answer(fiatSeller, 'DELETE', `/v1/me/bank-accounts/${sellerSpare.id}`)).status === 204);

    // ---- a public fiat deal is funded by its wire only (part C) ------------
    await refusedWith('a bank transfer request naming the deal', 400, null,
      answer(fiatBuyer, 'POST', '/v1/transfers/bank/request', { amount: '1100', currency: 'EURC', dealId: fiatDealId }));
    if (after?.settlementChain === 'securex') {
      await refusedWith('a deposit into the fiat deal', 409, 'DEPOSIT_WRONG_CHAIN',
        answer(fiatBuyer, 'POST', `/v1/deals/${fiatDealId}/securex/deposits`, { network: chain }));
      // Funding is no longer refused as such: the approval is, for what it lacks.
      const unsigned = await answer(fiatBuyer, 'POST', `/v1/deals/${fiatDealId}/finalise/cosign`, {});
      check('the buyer approving finalisation with no signatures is refused, for what it lacks',
        unsigned.status >= 400 && unsigned.status < 500 && unsigned.body?.code !== 'PUBLIC_FUNDING_NOT_READY', `${unsigned.status} ${JSON.stringify(unsigned.body)}`);
    }
    await refusedWith('the legacy escrow step', 409, 'PUBLIC_FUNDING_NOT_READY', answer(op, 'POST', `/v1/deals/${fiatDealId}/escrow`, {}));
    await refusedWith('the legacy inspection step, which funds', 409, 'PUBLIC_FUNDING_NOT_READY', answer(op, 'POST', `/v1/deals/${fiatDealId}/inspection`, {}));
    check('and nothing moved: still ACCEPTED, no escrow', (await repo.get(fiatDealId))?.state === 'ACCEPTED' && !(await repo.get(fiatDealId))?.escrowContractId);

    // The running deal pays in its currency: an account it uses never moves to
    // another one, nor goes. Its details may be fixed (part C), which clears
    // its verification: its wire orders are held until SettlX verifies it again.
    // XTS is ISO 4217's code reserved for testing, listed only for this check.
    await op.call('POST', '/v1/admin/fiat-currencies', { code: 'XTS' });
    await refusedWith('an account a running deal uses cannot change currency', 409, 'BANK_ACCOUNT_IN_USE',
      answer(fiatBuyer, 'POST', '/v1/me/bank-accounts', { id: buyerAcct.id, holderName: BUYER_HOLDER, accountNumber: BUYER_IBAN, currency: 'XTS' }));
    await op.call('DELETE', '/v1/admin/fiat-currencies/XTS');
    await refusedWith('nor be removed', 409, 'BANK_ACCOUNT_IN_USE', answer(fiatBuyer, 'DELETE', `/v1/me/bank-accounts/${buyerAcct.id}`));
    const unchanged = await repo.getBankAccount(buyerAcct.id);
    check('and it keeps its currency, its number and its verification', unchanged?.currency === 'EUR' && unchanged?.accountNumber === BUYER_IBAN && !!unchanged?.verifiedAt);
    const fixed = await answer(fiatBuyer, 'POST', '/v1/me/bank-accounts', { id: buyerAcct.id, holderName: BUYER_HOLDER, accountNumber: `${BUYER_IBAN}9`, currency: 'EUR', label: 'fixed' });
    check('its details can be fixed', fixed.status === 200 && fixed.body?.accountNumber === `${BUYER_IBAN}9` && fixed.body?.label === 'fixed', `${fixed.status} ${JSON.stringify(fixed.body)}`);
    const refixed = await repo.getBankAccount(buyerAcct.id);
    check('which clears its verification', refixed?.accountNumber === `${BUYER_IBAN}9` && !refixed?.verifiedAt && refixed?.currency === 'EUR');
    const spare = await fiatBuyer.call('POST', '/v1/me/bank-accounts', { holderName: BUYER_HOLDER, accountNumber: `${BUYER_IBAN}7`, currency: 'EUR', label: 'spare' });
    await op.call('POST', `/v1/admin/bank-accounts/${spare.id}/verify`, { updatedAt: spare.updatedAt });
    const edited = await fiatBuyer.call('POST', '/v1/me/bank-accounts', { id: spare.id, holderName: BUYER_HOLDER, accountNumber: `${BUYER_IBAN}8`, currency: 'EUR' });
    check('editing a verified account no deal uses clears its verification', !edited.verifiedAt);
  }

  // ---- public crypto: created and accepted --------------------------------
  if (chain) {
    const refund = (await walletOn(chain));
    const c = await createDeal(cryptoBuyer, cryptoSeller.userId!, { chain, buyerRefundWallet: refund });
    check('a public crypto deal is created, the only shared rail chosen without asking', c.status === 201, `${c.status} ${JSON.stringify(c.body)}`);
    const id: string = c.body?.id;
    if (id) {
      const d = await repo.get(id);
      check('stamped public, crypto, its chain and the buyer\'s refund wallet',
        d?.privacy === 'PUBLIC' && d?.rail === 'CRYPTO' && d?.chain === chain && d?.buyerRefundWallet === refund && !d?.currency);
      await submit(cryptoBuyer, id);
      await refusedWith('accepting without a payout wallet', 409, 'WALLET_INVALID_FOR_CHAIN', answer(cryptoSeller, 'POST', `/v1/deals/${id}/accept`, {}));
      await refusedWith('accepting with a wallet of another chain', 409, 'WALLET_INVALID_FOR_CHAIN',
        answer(cryptoSeller, 'POST', `/v1/deals/${id}/accept`, { sellerPayoutWallet: wrongWalletFor(chain) }));
      const payout = (await walletOn(chain));
      if (d?.settlementChain !== 'securex') {
        // Part B pays a public deal out through SecureX only: elsewhere it cannot be accepted.
        await refusedWith('a public crypto deal not on SecureX cannot be accepted: nothing could pay it out', 409, 'PUBLIC_FUNDING_NOT_READY',
          answer(cryptoSeller, 'POST', `/v1/deals/${id}/accept`, { sellerPayoutWallet: payout }));
      } else {
        const full = await acceptBody(cryptoSeller, id, { sellerPayoutWallet: payout });
        check('the payout permit is offered to sign', !!full.payoutPermit);
        if (full.payoutPermit) {
          const { payoutPermit: _omitted, ...withoutPermit } = full;
          await refusedWith('accepting a public crypto deal without the payout permit', 409, 'PAYOUT_PERMIT_REQUIRED',
            answer(cryptoSeller, 'POST', `/v1/deals/${id}/accept`, withoutPermit));
        }
        const acc = await answer(cryptoSeller, 'POST', `/v1/deals/${id}/accept`, full);
        const after = await repo.get(id);
        check('the seller accepts with a wallet on the deal\'s chain', acc.status === 200 && after?.state === 'ACCEPTED' && after?.sellerPayoutWallet === payout,
          `${acc.status} ${JSON.stringify(acc.body).slice(0, 300)}`);
        await refusedWith('accepting again, to another wallet, is refused', 409, null,
          answer(cryptoSeller, 'POST', `/v1/deals/${id}/accept`, { sellerPayoutWallet: (await walletOn(chain)) }));
        check('and the payout wallet stays the one accepted', (await repo.get(id))?.sellerPayoutWallet === payout);
        // Part B: funded on its own chain, from its own deposit.
        if (after?.settlementChain === 'securex') {
          const other = chains.find((c) => c !== chain) ?? 'bnb-testnet';
          await refusedWith('a deposit on another chain than the deal\'s is refused', 409, 'DEPOSIT_WRONG_CHAIN',
            answer(cryptoBuyer, 'POST', `/v1/deals/${id}/securex/deposits`, { network: other }));
          const view = await answer(cryptoBuyer, 'GET', `/v1/deals/${id}/securex/deposits`);
          check('the deposits view offers the deal\'s chain only',
            view.status === 200 && JSON.stringify((view.body?.rails ?? []).map((r: any) => r.network)) === JSON.stringify([chain]), JSON.stringify(view.body?.rails));
          await refusedWith('a public party cannot withdraw from their deal address', 403, 'ACCOUNT_SECURE_ONLY',
            answer(cryptoSeller, 'GET', `/v1/deals/${id}/securex/withdrawals`));
        }
      }
    }

    // A party whose mode changed after creation cannot accept.
    const drift = await createDeal(cryptoBuyer, driftSeller.userId!, { chain, buyerRefundWallet: (await walletOn(chain)) });
    if (drift.body?.id) {
      await submit(cryptoBuyer, drift.body.id);
      await op.call('PUT', `/v1/admin/people/${driftSeller.userId}/mode`, { mode: 'SECURE' });
      await refusedWith('a seller made secure since cannot accept a public deal', 409, 'MODE_MISMATCH',
        answer(driftSeller, 'POST', `/v1/deals/${drift.body.id}/accept`, { sellerPayoutWallet: (await walletOn(chain)) }));
      // No balance and no secure deal of their own: SettlX may make them public again.
      const back = await answer(op, 'PUT', `/v1/admin/people/${driftSeller.userId}/mode`, { mode: 'PUBLIC' });
      check('an empty secure user with no running secure deal can be made public', back.status === 200 && back.body?.mode === 'PUBLIC',
        `${back.status} ${JSON.stringify(back.body)}`);
    } else check('the drift deal is created', false, JSON.stringify(drift.body));
  }

  // ---- fees are settings ---------------------------------------------------
  if (chain) {
    const fees = await answer(op, 'GET', '/v1/admin/fees');
    check('SettlX reads the fees: 2% secure, 1% public, and the transfer fee is fixed',
      fees.status === 200 && fees.body?.dealFeeSecureBps === 200 && fees.body?.dealFeePublicBps === 100
        && fees.body?.transferFeeBps === 20 && fees.body?.transferFeeFixed === true, JSON.stringify(fees.body));
    await refusedWith('a fee above 10% is refused', 400, null, answer(op, 'PUT', '/v1/admin/fees', { key: 'dealFeePublicBps', bps: 1001 }));
    await refusedWith('a fractional fee is refused', 400, null, answer(op, 'PUT', '/v1/admin/fees', { key: 'dealFeePublicBps', bps: 1.5 }));
    await refusedWith('an unknown fee is refused', 400, null, answer(op, 'PUT', '/v1/admin/fees', { key: 'transferFeeBps', bps: 10 }));
    const before = await createDeal(cryptoBuyer, cryptoSeller.userId!, { chain, buyerRefundWallet: (await walletOn(chain)) });
    check('a public deal made at the default carries 1%', before.status === 201 && (await repo.get(before.body?.id))?.feeBps === 100,
      `${before.status} ${JSON.stringify(before.body)}`);
    const set = await answer(op, 'PUT', '/v1/admin/fees', { key: 'dealFeePublicBps', bps: 75 });
    check('SettlX sets the public fee to 0.75%', set.status === 200 && set.body?.dealFeePublicBps === 75 && set.body?.dealFeeSecureBps === 200, JSON.stringify(set.body));
    try {
      // A feeBps in the request is ignored: the fee is the setting's.
      const after = await createDeal(cryptoBuyer, cryptoSeller.userId!, { chain, buyerRefundWallet: (await walletOn(chain)), feeBps: 5 });
      check('a public deal made now carries 0.75%, whatever the request says',
        after.status === 201 && (await repo.get(after.body?.id))?.feeBps === 75, `${after.status} ${JSON.stringify(after.body)}`);
      check('a deal made before keeps its fee', (await repo.get(before.body?.id))?.feeBps === 100);
    } finally {
      const back = await answer(op, 'PUT', '/v1/admin/fees', { key: 'dealFeePublicBps', bps: 100 });
      check('and SettlX sets it back to 1%', back.status === 200 && back.body?.dealFeePublicBps === 100, JSON.stringify(back.body));
    }
  }

  // ---- secure: unchanged --------------------------------------------------
  const s = await createDeal(secBuyer, secSeller.userId!, { rail: 'CRYPTO' });
  check('a secure deal is created as before', s.status === 201, `${s.status} ${JSON.stringify(s.body)}`);
  if (s.body?.id) {
    const d = await repo.get(s.body.id);
    check('stamped secure, crypto, no chain', d?.privacy === 'SECURE' && d?.rail === 'CRYPTO' && !d?.chain && !d?.currency);
    check('and it carries the secure fee, 2%', d?.feeBps === 200, String(d?.feeBps));
    await submit(secBuyer, s.body.id);
    const acc = await answer(secSeller, 'POST', `/v1/deals/${s.body.id}/accept`, await acceptBody(secSeller, s.body.id, {}));
    check('and accepted as before', acc.status === 200 && (await repo.get(s.body.id))?.state === 'ACCEPTED', `${acc.status} ${JSON.stringify(acc.body).slice(0, 300)}`);
    const blocked = await refusedWith('a secure user with a running secure deal cannot be made public', 409, 'MODE_CHANGE_BLOCKED',
      answer(op, 'PUT', `/v1/admin/people/${secBuyer.userId}/mode`, { mode: 'PUBLIC' }));
    check('the refusal says why', /secure deal/.test(String(blocked.body?.error)), String(blocked.body?.error));
    check('and the user stays secure', (await secBuyer.call('GET', '/v1/me/profile')).mode === 'SECURE');
  }

  // ---- a secure buyer's invitee waits for SettlX --------------------------
  const inviteEmail = `e2e-modes-invitee-${Date.now()}-${randomBytes(3).toString('hex')}@example.test`;
  const inv = await secBuyer.call('POST', '/v1/sellers/invite', { email: inviteEmail, name: `E2E invitee ${randomBytes(3).toString('hex')}` });
  await refusedWith('a deal with the invitee, not registered yet, waits for SettlX', 409, 'SECURE_PENDING_FOR_SELLER',
    createDeal(secBuyer, inv.userId, { rail: 'CRYPTO' }));
  let contact = (await secBuyer.call('GET', '/v1/contacts')).find((x: any) => x.userId === inv.userId);
  check('the buyer sees the invitee pending secure', contact?.pendingSecure === true && contact?.mode === 'PUBLIC' && contact?.registered === false, JSON.stringify(contact));
  // The link is emailed to the invitee; the devnet captures mail, so the reply carries it as devLink.
  if (!inv.devLink) throw new Error('the invite reply has no devLink: run the devnet with MAIL_TRANSPORT=capture');
  const token = new URLSearchParams(new URL(inv.devLink).hash.replace(/^#/, '')).get('token')!; // the link keeps it in the fragment
  const password = randomBytes(18).toString('base64url');
  await answer(null, 'POST', '/v1/sellers/register', { token, password });
  const invitee = await login(inviteEmail, password, inv.userId);
  profile = await invitee.call('GET', '/v1/me/profile');
  check('the invitee registers public, and sees the wait too', profile.mode === 'PUBLIC' && profile.pendingSecure === true, JSON.stringify(profile));
  await refusedWith('still waiting once registered', 409, 'SECURE_PENDING_FOR_SELLER', createDeal(secBuyer, inv.userId, { rail: 'CRYPTO' }));
  await op.call('PUT', `/v1/admin/people/${inv.userId}/mode`, { mode: 'SECURE' });
  contact = (await secBuyer.call('GET', '/v1/contacts')).find((x: any) => x.userId === inv.userId);
  check('once SettlX makes them secure, nothing is pending', contact?.pendingSecure === false && contact?.mode === 'SECURE' && contact?.rails === 'CRYPTO', JSON.stringify(contact));
  check('and the secure deal can be made', (await createDeal(secBuyer, inv.userId, { rail: 'CRYPTO' })).status === 201);
  // ---- contacts: a customer sees only their own mode ------------------------
  const publicBook: any[] = await fiatBuyer.call('GET', '/v1/contacts');
  check('another buyer never sees someone else\'s invitation pending', !publicBook.some((x) => x.userId === inv.userId && x.pendingSecure));
  check('a public customer sees no secure contact', !publicBook.some((x) => x.mode === 'SECURE'),
    JSON.stringify(publicBook.filter((x) => x.mode === 'SECURE').map((x) => x.name)).slice(0, 300));
  check('so a secure seller is not even listed to them', !publicBook.some((x) => x.userId === secSeller.userId || x.userId === inv.userId));
  check('while public sellers are', publicBook.some((x) => x.userId === fiatSeller.userId && x.mode === 'PUBLIC'));
  const secureBook: any[] = await secBuyer.call('GET', '/v1/contacts');
  check('a secure customer sees no public contact but their own invitees waiting for SettlX',
    !secureBook.some((x) => x.mode === 'PUBLIC' && !x.pendingSecure),
    JSON.stringify(secureBook.filter((x) => x.mode === 'PUBLIC' && !x.pendingSecure).map((x) => x.name)).slice(0, 300));
  check('and sees the secure sellers', secureBook.some((x) => x.userId === secSeller.userId && x.mode === 'SECURE'));
  const fullBook: any[] = await op.call('GET', '/v1/contacts');
  check('SettlX sees the whole book, both modes', fullBook.some((x) => x.userId === secSeller.userId) && fullBook.some((x) => x.userId === fiatSeller.userId));

  // ---- money on its way in or out keeps a secure user secure ----------------
  // Written straight to the database: a deposit the watcher could still
  // credit (a recipient, on network 'e2e-modes', which no watcher runs) and a
  // withdrawal STUCK at zero (the worker runs only REQUESTED and BURNED ones),
  // each closed again after its check: the deposit by moving its opening
  // beyond the watch window, which is what ends it.
  const holder = await person(op, 'BUYER', 'pending-money');
  await verifyKyc(holder);
  await op.call('PUT', `/v1/admin/people/${holder.userId}/mode`, { mode: 'SECURE' });
  const [intent] = await db.insert(schema.depositIntents).values({
    userId: holder.userId!, accountRef: `e2e-modes-${randomBytes(8).toString('hex')}`, origin: 'e2e-modes', currency: 'USDC',
    declaredAmount: '0', quotedFee: '0', quotedNet: '0', expiresAt: new Date(Date.now() + 3_600_000),
    network: 'e2e-modes', recipient: ethers.Wallet.createRandom().address,
  }).returning();
  const depositBlock = await refusedWith('a secure user with a deposit that can still be credited cannot be made public', 409, 'MODE_CHANGE_BLOCKED',
    answer(op, 'PUT', `/v1/admin/people/${holder.userId}/mode`, { mode: 'PUBLIC' }));
  check('the refusal names the deposit and the date the block lifts',
    /deposit/.test(String(depositBlock.body?.error)) && /until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/.test(String(depositBlock.body?.error)),
    String(depositBlock.body?.error));
  // Expired is not over: a payment after expiry is still credited.
  await db.update(schema.depositIntents).set({ status: 'EXPIRED' }).where(eq(schema.depositIntents.id, intent.id));
  await refusedWith('an expired deposit still inside the watch window still blocks', 409, 'MODE_CHANGE_BLOCKED',
    answer(op, 'PUT', `/v1/admin/people/${holder.userId}/mode`, { mode: 'PUBLIC' }));
  await db.update(schema.depositIntents)
    .set({ createdAt: new Date(Date.now() - (DEPOSIT_WATCH_DAYS + 1) * 86_400_000) })
    .where(eq(schema.depositIntents.id, intent.id));
  const w = await repo.createWithdrawal({
    userId: holder.userId!, party: 'BUYER', holder: 'e2e-modes', network: 'e2e-modes', destination: 'e2e-modes',
    gross: '0', fee: '0', net: '0', redemptionRef: `e2e-modes-${randomBytes(8).toString('hex')}`,
    permitDeadline: '0', permitSignature: '0x', intentSignature: '0x', status: 'STUCK',
  });
  const withdrawalBlock = await refusedWith('a secure user with a withdrawal not paid out cannot be made public', 409, 'MODE_CHANGE_BLOCKED',
    answer(op, 'PUT', `/v1/admin/people/${holder.userId}/mode`, { mode: 'PUBLIC' }));
  check('the refusal names the withdrawal', /withdrawal/.test(String(withdrawalBlock.body?.error)), String(withdrawalBlock.body?.error));
  await db.update(schema.securexWithdrawals).set({ status: 'FAILED', error: 'e2e-modes: closed after its check' })
    .where(eq(schema.securexWithdrawals.id, w.id));
  const freed = await answer(op, 'PUT', `/v1/admin/people/${holder.userId}/mode`, { mode: 'PUBLIC' });
  check('once the deposit is closed and the withdrawal final, they can be made public', freed.status === 200 && freed.body?.mode === 'PUBLIC',
    `${freed.status} ${JSON.stringify(freed.body)}`);

  // ---- a public user has no account ---------------------------------------
  const acct = await cryptoBuyer.call('GET', '/v1/account');
  check('a public user\'s account is empty, so the app hides it', acct.mode === 'PUBLIC' && Array.isArray(acct.balances) && acct.balances.length === 0, JSON.stringify(acct));
  const fake = '00000000-0000-4000-8000-000000000000';
  for (const [m, p, b] of [
    ['POST', '/v1/account/deposits', { network: chain ?? 'stellar-testnet', amount: '100' }],
    ['POST', '/v1/account/withdrawals', { legs: [] }],
    ['POST', '/v1/account/devnet-topup', {}],
    ['POST', `/v1/account/deposits/${fake}/devnet-pay`, {}],
    ['POST', `/v1/account/deposits/${fake}/devnet-transfer`, {}],
  ] as Array<[string, string, unknown]>) {
    await refusedWith(`a public user may not ${p.replace(fake, ':id')}`, 403, 'ACCOUNT_SECURE_ONLY', answer(cryptoBuyer, m, p, b));
  }
  // The legacy wallet money paths, and a wire with no deal (a balance top-up).
  await refusedWith('a public user may not withdraw from the legacy wallet', 403, 'ACCOUNT_SECURE_ONLY',
    answer(cryptoBuyer, 'POST', `/v1/wallets/${cryptoBuyer.userId}/withdraw`, { destination: Keypair.random().publicKey(), currency: 'USDC', amount: '1' }));
  const mint = await answer(cryptoBuyer, 'POST', `/v1/wallets/${cryptoBuyer.userId}/demo-mint`, { amount: '1', currency: 'USDC' });
  if (mint.status === 403 && !mint.body?.code && /not available/.test(String(mint.body?.error))) {
    console.log('  --   demo-mint is off on this deployment: its public refusal skipped');
  } else {
    check('a public user may not mint test funds to the legacy wallet', mint.status === 403 && mint.body?.code === 'ACCOUNT_SECURE_ONLY', JSON.stringify(mint.body));
  }
  await refusedWith('a public user may not wire money to a balance they do not have', 403, 'ACCOUNT_SECURE_ONLY',
    answer(cryptoBuyer, 'POST', '/v1/transfers/bank/request', { amount: '100', currency: 'USDC' }));
  const secAcct = await answer(secBuyer, 'GET', '/v1/account');
  check('a secure user\'s account is unchanged', secAcct.body?.mode !== 'PUBLIC', JSON.stringify(secAcct.body).slice(0, 200));

  // ---- the audit log ------------------------------------------------------
  const events = await auditSince(auditFrom, ['FEE_SETTING_CHANGED', 'CUSTOMER_MODE_CHANGED', 'BANK_ACCOUNT_VERIFIED', 'FIAT_CURRENCY_ADDED', 'FIAT_CURRENCY_REMOVED', 'CUSTOMER_SELF_REGISTERED']);
  const of = (t: string) => events.filter((e) => e.eventType === t);
  check('every mode change is audited, from and to',
    of('CUSTOMER_MODE_CHANGED').some((e) => e.payload?.userId === secBuyer.userId && e.payload?.from === 'PUBLIC' && e.payload?.to === 'SECURE')
      && of('CUSTOMER_MODE_CHANGED').some((e) => e.payload?.userId === inv.userId), JSON.stringify(of('CUSTOMER_MODE_CHANGED').map((e) => e.payload)).slice(0, 400));
  check('every verification is audited, with the holder',
    of('BANK_ACCOUNT_VERIFIED').some((e) => e.payload?.bankAccountId === buyerAcct.id && e.payload?.holderName === BUYER_HOLDER));
  check('currency changes are audited', of('FIAT_CURRENCY_ADDED').some((e) => e.payload?.code === 'XTS')
    && of('FIAT_CURRENCY_REMOVED').some((e) => e.payload?.code === 'XTS'));
  check('a signup records its mode and rails', of('CUSTOMER_SELF_REGISTERED').some((e) => e.payload?.mode === 'PUBLIC' && e.payload?.rails === 'FIAT'));
  if (chain) check('a fee change is audited, key, from and to',
    of('FEE_SETTING_CHANGED').some((e) => e.payload?.key === 'dealFeePublicBps' && e.payload?.from === 100 && e.payload?.to === 75)
      && of('FEE_SETTING_CHANGED').some((e) => e.payload?.key === 'dealFeePublicBps' && e.payload?.from === 75 && e.payload?.to === 100),
    JSON.stringify(of('FEE_SETTING_CHANGED').map((e) => e.payload)).slice(0, 400));
  check('the operator is the actor', of('CUSTOMER_MODE_CHANGED').every((e) => e.actor && e.actor !== secBuyer.userId));

  console.log(failures ? `\nFAIL: ${failures}` : '\nPASS');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
