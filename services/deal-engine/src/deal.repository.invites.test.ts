// The invitation domain against a mocked database (no Postgres-backed test exists in this package, as in
// deal.repository.outbox.test.ts): who may be invited, the same-inviter reuse, the daily cap, resends, the accept, the
// lookup, and that no audit row and no stored column holds a plain address. The real key service seals and digests.

import { randomBytes } from 'node:crypto';

const inserted: Array<{ table: string; v: Record<string, any> }> = [];
let selectResults: unknown[][] = [];
const updates: Array<{ table: string; set: Record<string, any> }> = [];
/** What each update's returning() answers, in order; an empty queue answers one row. */
let updateReturns: unknown[][] = [];
/** What each insert's returning() answers, in order; an empty queue answers the row inserted. */
let insertReturns: unknown[][] = [];
/** Throws this from the next insert into seller_invites. */
let inviteInsertError: unknown = null;

jest.mock('./db/client', () => {
  const insert = (table: any) => ({
    values: (v: Record<string, any>) => {
      const t = String(table.__table);
      const q: any = {
        onConflictDoNothing: () => q,
        returning: async () => { inserted.push({ table: t, v }); return insertReturns.shift() ?? [{ ...v }]; },
        then: (res: (x: unknown) => unknown, rej: (e: unknown) => unknown) => {
          if (t === 'sellerInvites' && inviteInsertError) { const e = inviteInsertError; inviteInsertError = null; return Promise.reject(e).then(res, rej); }
          inserted.push({ table: t, v }); return Promise.resolve(undefined).then(res, rej);
        },
      };
      return q;
    },
  });
  const select = () => {
    const q: any = {
      from: () => q, where: () => q, orderBy: () => q, limit: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(selectResults.shift() ?? []).then(res, rej),
    };
    return q;
  };
  const update = (table: any) => ({
    set: (s: Record<string, any>) => {
      updates.push({ table: String(table.__table), set: s });
      const q: any = {
        where: () => q,
        returning: async () => updateReturns.shift() ?? [{ id: 'row' }],
        then: (res: (x: unknown) => unknown) => res(undefined),
      };
      return q;
    },
  });
  const tableProxy = (table: string) => new Proxy({ __table: table }, { get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`) });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  return { db: { insert, select, update }, schema };
});

import { setKeyService, LocalKeyService, resetKeyService, keys, blindIndex, sealRow, tokenDigest } from './crypto';
import { DealRepository } from './deal.repository';
import { InviteError, NOT_INVITABLE } from './counterparties/invites';

const repo = new DealRepository();
const keyA = new LocalKeyService(randomBytes(32));
const ME = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
const OTHER = '1a9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c92';
const THEM = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';
const EMAIL = 'ada@example.com';
const DAY = 86_400_000;

let audits: Array<{ dealId: string | null; actor: string; type: string; payload: any }> = [];
let operatorEmail: string | null = null;
let customerByEmail: Record<string, { userId: string }> = {};
let book: any[] = [];

beforeAll(() => setKeyService(keyA));
afterAll(() => resetKeyService());
beforeEach(() => {
  inserted.length = 0; updates.length = 0; selectResults = []; updateReturns = []; insertReturns = []; inviteInsertError = null;
  audits = []; operatorEmail = null; customerByEmail = {}; book = [];
  jest.restoreAllMocks();
  jest.spyOn(repo, 'findOperatorByEmail').mockImplementation(async (e: string) => (operatorEmail && e.toLowerCase() === operatorEmail ? ({ id: 'op' } as any) : null));
  jest.spyOn(repo, 'findCustomerByEmail').mockImplementation(async (e: string) => (customerByEmail[e.toLowerCase()] as any) ?? null);
  jest.spyOn(repo, 'provisionWalletForUser').mockResolvedValue('GPUBLICKEY');
  jest.spyOn(repo, 'recordAudit').mockImplementation(async (dealId, actor, type, payload) => { audits.push({ dealId, actor, type, payload }); });
  jest.spyOn(repo, 'visibleContacts').mockImplementation(async () => book);
});

/** A seller_invites row as the database holds it: sealed, with a digest of `token`. */
async function storedInvite(over: Record<string, any> = {}) {
  const id = over.id ?? '9f9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c93';
  const sealed = await sealRow(keys(), 'seller_invites', { id, userId: THEM, email: EMAIL, name: 'Ada' });
  return {
    ...sealed, tokenDigest: await tokenDigest(keys(), over.token ?? 'the-token'), emailBidx: await blindIndex(keys(), EMAIL, 'ci'),
    invitedBy: ME, forMode: 'PUBLIC', status: 'PENDING', role: 'SELLER', dealRef: null, emailQueuedAt: null,
    resendCount: 0, lastSentAt: null, expiresAt: new Date(Date.now() + 3 * DAY), createdAt: new Date(Date.now() - 4 * DAY),
    ...over,
  };
}

function noPlainEmail() {
  for (const a of audits) expect(JSON.stringify(a)).not.toMatch(/ada@example\.com/i);
  for (const i of inserted) expect(JSON.stringify(i.v)).not.toMatch(/ada@example\.com/i);
  for (const u of updates) expect(JSON.stringify(u.set)).not.toMatch(/ada@example\.com/i);
}

describe('inviteCounterparty', () => {
  it('creates a sealed invitation of the role, its contact, and an audit row with a digest of the email', async () => {
    selectResults.push([]);          // no invitation for this address
    selectResults.push([{ n: 3 }]);  // three invitations by ME today
    const out = await repo.inviteCounterparty({ email: ' Ada@Example.com ', name: 'Ada', role: 'BUYER', invitedBy: ME, forMode: 'PUBLIC' });
    expect(out).toMatchObject({ email: EMAIL, name: 'Ada', role: 'BUYER', reused: false });
    expect(typeof out.token).toBe('string');

    const invite = inserted.find((i) => i.table === 'sellerInvites')!.v;
    expect(invite).toMatchObject({ role: 'BUYER', invitedBy: ME, forMode: 'PUBLIC', userId: out.userId });
    expect(invite.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(inserted.find((i) => i.table === 'contacts')!.v).toMatchObject({ role: 'BUYER', userId: out.userId, publicKey: 'GPUBLICKEY' });

    const digest = await blindIndex(keys(), EMAIL, 'ci');
    expect(audits).toEqual([{ dealId: null, actor: ME, type: 'COUNTERPARTY_INVITED', payload: { inviter: ME, invitee: out.userId, emailDigest: digest, role: 'BUYER', reused: false } }]);
    noPlainEmail();
  });

  it('refuses a customer, an operator, and another inviter with one identical error', async () => {
    const messages: string[] = [];
    const attempt = async () => {
      try { await repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: ME }); throw new Error('not refused'); }
      catch (e) { expect(e).toBeInstanceOf(InviteError); expect((e as InviteError).code).toBe('COUNTERPARTY_NOT_INVITABLE'); messages.push((e as Error).message); }
    };
    customerByEmail = { [EMAIL]: { userId: THEM } };
    await attempt();
    customerByEmail = {}; operatorEmail = EMAIL;
    await attempt();
    operatorEmail = null;
    selectResults.push([await storedInvite({ invitedBy: OTHER })]);
    await attempt();
    selectResults.push([await storedInvite({ invitedBy: OTHER, status: 'ACCEPTED' })]);
    await attempt();
    expect(new Set(messages)).toEqual(new Set([NOT_INVITABLE.message]));
    expect(messages[0]).not.toContain('@');
    expect(inserted).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('a race on the unique email is the same refusal', async () => {
    selectResults.push([]); selectResults.push([{ n: 0 }]);
    inviteInsertError = Object.assign(new Error('duplicate key'), { code: '23505' });
    await expect(repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: ME })).rejects.toMatchObject({ code: 'COUNTERPARTY_NOT_INVITABLE' });
    expect(inserted.filter((i) => i.table === 'contacts')).toEqual([]);
  });

  it('reuses the same inviter row in place: new token and expiry, pending again, no new row, the cap not read', async () => {
    const before = await storedInvite({ status: 'REVOKED', expiresAt: new Date(Date.now() - DAY), emailQueuedAt: new Date() });
    selectResults.push([before]);
    const out = await repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: ME });
    expect(out).toMatchObject({ userId: THEM, reused: true, role: 'SELLER' });
    expect(inserted).toEqual([]);
    expect(selectResults).toEqual([]);
    const set = updates.find((u) => u.table === 'sellerInvites')!.set;
    expect(set.status).toBe('PENDING');
    expect(set.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(set.tokenDigest).not.toBe(before.tokenDigest);
    expect(set.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * DAY);
    expect(set.emailQueuedAt).toBeNull();
    expect(audits[0]).toMatchObject({ type: 'COUNTERPARTY_INVITED', payload: { reused: true, invitee: THEM } });
    noPlainEmail();
  });

  it('refuses the 21st invitation of the day', async () => {
    selectResults.push([]); selectResults.push([{ n: 20 }]);
    await expect(repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: ME })).rejects.toMatchObject({ code: 'INVITE_RATE_LIMITED', status: 429 });
    expect(inserted).toEqual([]);
  });

  it('accepts the 20th', async () => {
    selectResults.push([]); selectResults.push([{ n: 19 }]);
    await expect(repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: ME })).resolves.toMatchObject({ reused: false });
  });
});

describe('resendInvite', () => {
  it('rotates the token, extends the expiry, counts the resend and records it', async () => {
    const row = await storedInvite({ emailQueuedAt: new Date(Date.now() - 2 * DAY), resendCount: 1 });
    selectResults.push([row]);
    const out = await repo.resendInvite(ME, THEM);
    expect(out).toMatchObject({ userId: THEM, email: EMAIL, resendCount: 2 });
    const set = updates[0].set;
    expect(set).toMatchObject({ status: 'PENDING', resendCount: 2 });
    expect(set.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(set.tokenDigest).not.toBe(row.tokenDigest);
    expect(set.lastSentAt).toBeInstanceOf(Date);
    expect(audits).toEqual([{ dealId: null, actor: ME, type: 'COUNTERPARTY_INVITE_RESENT', payload: { inviter: ME, invitee: THEM, emailDigest: row.emailBidx, resendCount: 2 } }]);
    noPlainEmail();
  });

  it('resends an expired invitation', async () => {
    selectResults.push([await storedInvite({ expiresAt: new Date(Date.now() - DAY), emailQueuedAt: new Date(Date.now() - 8 * DAY) })]);
    await expect(repo.resendInvite(ME, THEM)).resolves.toMatchObject({ resendCount: 1 });
  });

  it('refuses too soon, past the limit, and an invitation that is not the caller own', async () => {
    selectResults.push([await storedInvite({ lastSentAt: new Date(Date.now() - 3600_000) })]);
    await expect(repo.resendInvite(ME, THEM)).rejects.toMatchObject({ code: 'INVITE_RESEND_TOO_SOON' });
    selectResults.push([await storedInvite({ resendCount: 3, lastSentAt: new Date(Date.now() - 3 * DAY) })]);
    await expect(repo.resendInvite(ME, THEM)).rejects.toMatchObject({ code: 'INVITE_RESEND_LIMIT' });
    selectResults.push([]);
    await expect(repo.resendInvite(OTHER, THEM)).rejects.toMatchObject({ code: 'INVITE_NOT_FOUND', status: 404 });
    selectResults.push([await storedInvite({ status: 'ACCEPTED' })]);
    await expect(repo.resendInvite(ME, THEM)).rejects.toMatchObject({ code: 'INVITE_NOT_FOUND' });
    expect(updates).toEqual([]);
  });

  it('a concurrent resend that won the row makes this one too soon', async () => {
    selectResults.push([await storedInvite()]);
    updateReturns.push([]);
    await expect(repo.resendInvite(ME, THEM)).rejects.toMatchObject({ code: 'INVITE_RESEND_TOO_SOON' });
    expect(audits).toEqual([]);
  });
});

describe('acceptInvite', () => {
  it('creates the customer with the invited role and the chosen rails, public, and lands on the latest deal', async () => {
    selectResults.push([await storedInvite({ role: 'BUYER' })]); // getInvite
    selectResults.push([{ id: 'deal-7' }]);                       // the deal waiting for them
    const out = await repo.acceptInvite('the-token', 'pw-hash', 'BOTH');
    expect(out).toMatchObject({ email: EMAIL, userId: THEM, party: 'BUYER', displayName: 'Ada', dealId: 'deal-7' });
    expect(typeof out.customerId).toBe('string');
    const cust = inserted.find((i) => i.table === 'customers')!.v;
    expect(cust).toMatchObject({ userId: THEM, party: 'BUYER', rails: 'BOTH', mode: 'PUBLIC', passwordHash: 'pw-hash' });
    expect(updates[0]).toEqual({ table: 'sellerInvites', set: { status: 'ACCEPTED' } });
    expect(audits).toEqual([{ dealId: null, actor: THEM, type: 'COUNTERPARTY_REGISTERED', payload: {
      inviter: ME, invitee: THEM, emailDigest: await blindIndex(keys(), EMAIL, 'ci'), party: 'BUYER', rails: 'BOTH',
    } }]);
    noPlainEmail();
  });

  it('an old row with no role makes a seller, rails crypto by default', async () => {
    selectResults.push([await storedInvite({ role: undefined })]);
    selectResults.push([]);
    const out = await repo.acceptInvite('the-token', 'pw-hash');
    expect(out.party).toBe('SELLER');
    expect(out.dealId).toBeUndefined();
    expect(inserted.find((i) => i.table === 'customers')!.v).toMatchObject({ party: 'SELLER', rails: 'CRYPTO' });
  });

  it('a secure invitation deals in crypto only', async () => {
    selectResults.push([await storedInvite({ forMode: 'SECURE' })]);
    await expect(repo.acceptInvite('the-token', 'pw-hash', 'FIAT')).rejects.toThrow(/crypto/);
    expect(inserted).toEqual([]);
  });

  it('keeps the old refusals: not found, already used, expired', async () => {
    selectResults.push([]);
    await expect(repo.acceptInvite('nope', 'h')).rejects.toThrow('invite not found');
    selectResults.push([await storedInvite({ status: 'ACCEPTED' })]);
    await expect(repo.acceptInvite('the-token', 'h')).rejects.toThrow('invite already used');
    selectResults.push([await storedInvite({ expiresAt: new Date(Date.now() - 1000) })]);
    await expect(repo.acceptInvite('the-token', 'h')).rejects.toThrow('invite expired');
  });

  it('a concurrent accept that won the row is already used, and creates nothing', async () => {
    selectResults.push([await storedInvite()]);
    updateReturns.push([]);
    await expect(repo.acceptInvite('the-token', 'h')).rejects.toThrow('invite already used');
    expect(inserted).toEqual([]);
  });

  it('an account created for the address meanwhile puts the invitation back and refuses', async () => {
    selectResults.push([await storedInvite()]);
    insertReturns.push([]);
    await expect(repo.acceptInvite('the-token', 'h')).rejects.toThrow('an account already exists for that address');
    expect(updates.map((u) => u.set.status)).toEqual(['ACCEPTED', 'PENDING']);
    expect(audits).toEqual([]);
  });
});

describe('lookupCounterparty', () => {
  const visible = { userId: THEM, name: 'Acme', mode: 'PUBLIC', rails: 'CRYPTO', pendingSecure: false };

  it('answers a customer the viewer sees as the contact, matched case-insensitively', async () => {
    customerByEmail = { [EMAIL]: { userId: THEM } };
    book = [visible];
    expect(await repo.lookupCounterparty(ME, 'ADA@Example.com')).toEqual({ kind: 'contact', contact: visible });
    expect(repo.visibleContacts).toHaveBeenCalledWith(ME, true);
  });

  it('refuses a customer the viewer does not see, and an operator', async () => {
    customerByEmail = { [EMAIL]: { userId: THEM } };
    book = [];
    expect(await repo.lookupCounterparty(ME, EMAIL)).toEqual({ kind: 'refused' });
    customerByEmail = {}; operatorEmail = EMAIL;
    expect(await repo.lookupCounterparty(ME, EMAIL)).toEqual({ kind: 'refused' });
  });

  it('answers an unknown address as invitable', async () => {
    selectResults.push([]);
    expect(await repo.lookupCounterparty(ME, EMAIL)).toEqual({ kind: 'invitable' });
  });

  it('answers the viewer own pending invitation as the contact, not registered; another inviter one is refused', async () => {
    const pending = { ...visible, mode: 'PUBLIC', registered: false };
    book = [pending];
    selectResults.push([{ userId: THEM, invitedBy: ME, status: 'PENDING', expiresAt: new Date(Date.now() + DAY) }]);
    expect(await repo.lookupCounterparty(ME, EMAIL)).toEqual({ kind: 'contact', contact: pending });
    selectResults.push([{ userId: THEM, invitedBy: OTHER, status: 'PENDING', expiresAt: new Date(Date.now() + DAY) }]);
    expect(await repo.lookupCounterparty(ME, EMAIL)).toEqual({ kind: 'refused' });
  });
});
