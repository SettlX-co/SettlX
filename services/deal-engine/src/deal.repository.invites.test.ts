// The invitation domain against a mocked database (no Postgres-backed test exists in this package, as in
// deal.repository.outbox.test.ts): who may be invited, the daily cap, a re-invite as a resend, resends, the atomic
// accept, the lookup's equal work on every branch, same-name invitees, and that no audit row and no stored column
// holds a plain address. The real key service seals and digests.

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
/** Every database read, statement run and transaction, in order. */
let log: string[] = [];
let rolledBack = 0;

jest.mock('./db/client', () => {
  const insert = (table: any) => ({
    values: (v: Record<string, any>) => {
      const t = String(table.__table);
      const fail = () => (t === 'sellerInvites' && inviteInsertError ? (() => { const e = inviteInsertError; inviteInsertError = null; return e; })() : null);
      const q: any = {
        onConflictDoNothing: () => q,
        returning: async () => { const e = fail(); if (e) throw e; inserted.push({ table: t, v }); log.push(`insert ${t}`); return insertReturns.shift() ?? [{ ...v }]; },
        then: (res: (x: unknown) => unknown, rej: (e: unknown) => unknown) => {
          const e = fail(); if (e) return Promise.reject(e).then(res, rej);
          inserted.push({ table: t, v }); log.push(`insert ${t}`); return Promise.resolve(undefined).then(res, rej);
        },
      };
      return q;
    },
  });
  const select = () => {
    const q: any = {
      from: () => q, where: () => q, orderBy: () => q, limit: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => { log.push('select'); return Promise.resolve(selectResults.shift() ?? []).then(res, rej); },
    };
    return q;
  };
  const update = (table: any) => ({
    set: (s: Record<string, any>) => {
      updates.push({ table: String(table.__table), set: s });
      log.push(`update ${String(table.__table)}`);
      const q: any = {
        where: () => q,
        returning: async () => updateReturns.shift() ?? [{ id: 'row' }],
        then: (res: (x: unknown) => unknown) => res(undefined),
      };
      return q;
    },
  });
  const execute = async () => { log.push('execute'); return []; };
  const tx = { insert, select, update, execute };
  const transaction = async (fn: (t: unknown) => Promise<unknown>) => {
    log.push('begin');
    try { const out = await fn(tx); log.push('commit'); return out; } catch (e) { rolledBack += 1; log.push('rollback'); throw e; }
  };
  const tableProxy = (table: string) => new Proxy({ __table: table }, { get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`) });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  return { db: { insert, select, update, execute, transaction }, schema };
});

import { setKeyService, LocalKeyService, resetKeyService, keys, blindIndex, sealRow, tokenDigest } from './crypto';
import { DealRepository } from './deal.repository';
import { AcceptRefused, INVALID_INVITE_MESSAGE, InviteError, NOT_INVITABLE } from './counterparties/invites';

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
  log = []; rolledBack = 0;
  audits = []; operatorEmail = null; customerByEmail = {}; book = [];
  jest.restoreAllMocks();
  jest.spyOn(repo, 'findOperatorByEmail').mockImplementation(async (e: string) => { log.push('operator'); return (operatorEmail && e.toLowerCase() === operatorEmail ? ({ id: 'op' } as any) : null); });
  jest.spyOn(repo, 'findCustomerByEmail').mockImplementation(async (e: string) => { log.push('customer'); return (customerByEmail[e.toLowerCase()] as any) ?? null; });
  jest.spyOn(repo, 'provisionWalletForUser').mockResolvedValue('GPUBLICKEY');
  jest.spyOn(repo, 'recordAudit').mockImplementation(async (dealId, actor, type, payload) => { audits.push({ dealId, actor, type, payload }); });
  jest.spyOn(repo, 'visibleContacts').mockImplementation(async () => { log.push('book'); return book; });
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

const invite = (over: Record<string, any> = {}) => repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: ME, ...over } as any);

describe('inviteCounterparty', () => {
  it('creates a sealed invitation of the role, its contact, and an audit row with a digest of the email', async () => {
    selectResults.push([{ n: 3 }]);  // three invitations by ME today
    selectResults.push([]);          // no invitation for this address
    const out = await invite({ email: ' Ada@Example.com ', role: 'BUYER', forMode: 'PUBLIC' });
    expect(out).toMatchObject({ email: EMAIL, name: 'Ada', role: 'BUYER', reused: false });
    expect(typeof out.token).toBe('string');

    const row = inserted.find((i) => i.table === 'sellerInvites')!.v;
    expect(row).toMatchObject({ role: 'BUYER', invitedBy: ME, forMode: 'PUBLIC', userId: out.userId });
    expect(row.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(inserted.find((i) => i.table === 'contacts')!.v).toMatchObject({ role: 'BUYER', userId: out.userId, publicKey: 'GPUBLICKEY' });

    const digest = await blindIndex(keys(), EMAIL, 'ci');
    expect(audits).toEqual([{ dealId: null, actor: ME, type: 'COUNTERPARTY_INVITED', payload: { inviter: ME, invitee: out.userId, emailDigest: digest, role: 'BUYER' } }]);
    noPlainEmail();
  });

  it('serialises an inviter: the cap is counted under a per-inviter lock in the transaction that inserts', async () => {
    selectResults.push([{ n: 0 }]); selectResults.push([]);
    await invite();
    expect(log.slice(0, 3)).toEqual(['begin', 'execute', 'select']);
    expect(log.indexOf('insert sellerInvites')).toBeLessThan(log.indexOf('commit'));
    expect(log.indexOf('insert contacts')).toBeLessThan(log.indexOf('commit'));
  });

  it('refuses a customer, an operator, and another inviter with one identical error', async () => {
    const messages: string[] = [];
    const attempt = async () => {
      selectResults.unshift([{ n: 0 }]);
      try { await invite(); throw new Error('not refused'); }
      catch (e) { expect(e).toBeInstanceOf(InviteError); expect((e as InviteError).code).toBe('COUNTERPARTY_NOT_INVITABLE'); messages.push((e as Error).message); }
      selectResults = [];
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
    selectResults.push([await storedInvite({ status: 'ACCEPTED' })]);
    await attempt();
    expect(new Set(messages)).toEqual(new Set([NOT_INVITABLE.message]));
    expect(messages[0]).not.toContain('@');
    expect(inserted).toEqual([]);
    expect(updates).toEqual([]);
    expect(audits).toEqual([]);
  });

  it('reads both the operator and the customer tables whatever the first one answers', async () => {
    operatorEmail = EMAIL;
    selectResults.push([{ n: 0 }]);
    await expect(invite()).rejects.toMatchObject({ code: 'COUNTERPARTY_NOT_INVITABLE' });
    expect(log.filter((l) => l === 'operator' || l === 'customer')).toEqual(['operator', 'customer']);
  });

  it('a race on the unique email is the same refusal, and nothing is kept', async () => {
    selectResults.push([{ n: 0 }]); selectResults.push([]);
    inviteInsertError = Object.assign(new Error('duplicate key'), { code: '23505' });
    await expect(invite()).rejects.toMatchObject({ code: 'COUNTERPARTY_NOT_INVITABLE' });
    expect(inserted.filter((i) => i.table === 'contacts')).toEqual([]);
    expect(rolledBack).toBe(1);
  });

  it('a capped inviter learns nothing about the address: the cap is checked before any account or invitation', async () => {
    operatorEmail = EMAIL;
    selectResults.push([{ n: 20 }]);
    await expect(invite()).rejects.toMatchObject({ code: 'INVITE_RATE_LIMITED', status: 429 });
    expect(repo.findOperatorByEmail).not.toHaveBeenCalled();
    expect(repo.findCustomerByEmail).not.toHaveBeenCalled();
    expect(selectResults).toEqual([]);
    expect(inserted).toEqual([]);
  });

  it('accepts the 20th', async () => {
    selectResults.push([{ n: 19 }]); selectResults.push([]);
    await expect(invite()).resolves.toMatchObject({ reused: false });
  });

  it('an invitee whose name another contact has still gets a contact, and both show for their inviter', async () => {
    selectResults.push([{ n: 0 }]); selectResults.push([]);
    const first = await invite({ email: 'one@example.com', name: 'Acme Trading' });
    selectResults.push([{ n: 1 }]); selectResults.push([]);
    const second = await invite({ email: 'two@example.com', name: 'acme trading' });
    const contacts = inserted.filter((i) => i.table === 'contacts').map((i) => i.v);
    expect(contacts.map((c) => c.userId)).toEqual([first.userId, second.userId]);
    expect(contacts[0].nameBidx).toBe(contacts[1].nameBidx);

    // The real contact book over those two rows, both pending invitations by ME.
    (repo.visibleContacts as jest.Mock).mockRestore();
    selectResults.push(contacts.map((c) => ({ ...c })));                         // listContacts: the sealed rows
    selectResults.push([{ userId: ME, mode: 'PUBLIC', rails: 'CRYPTO' }]);      // customerModes: only the viewer has an account
    selectResults.push(contacts.map((c) => ({ userId: c.userId, invitedBy: ME, forMode: 'PUBLIC', status: 'PENDING' })));
    selectResults.push([]);
    const seen = await repo.visibleContacts(ME, true);
    expect(seen.map((c: any) => c.userId).sort()).toEqual([first.userId, second.userId].sort());
    expect(seen.every((c: any) => c.registered === false)).toBe(true);
  });

  it('never answers an invitation without its contact', async () => {
    selectResults.push([{ n: 0 }]); selectResults.push([]);
    insertReturns.push([]); // the contact insert writes nothing
    await expect(invite()).rejects.toThrow();
    expect(rolledBack).toBe(1);
    expect(audits).toEqual([]);
  });

  it('the contact book gives the inviter the waiting view of their own invitee only', async () => {
    selectResults.push([{ n: 0 }]); selectResults.push([]);
    const mine = await invite({ email: 'mine@example.com', name: 'Mine Ltd' });
    selectResults.push([{ n: 0 }]); selectResults.push([]);
    const theirs = await invite({ email: 'theirs@example.com', name: 'Theirs Ltd', invitedBy: OTHER });
    const contacts = inserted.filter((i) => i.table === 'contacts').map((i) => i.v);

    (repo.visibleContacts as jest.Mock).mockRestore();
    const sentAt = new Date(Date.now() - 3600_000);
    selectResults.push(contacts.map((c) => ({ ...c })));
    selectResults.push([{ userId: ME, mode: 'PUBLIC', rails: 'CRYPTO' }]);
    selectResults.push([
      { userId: mine.userId, invitedBy: ME, forMode: 'PUBLIC', status: 'PENDING', expiresAt: new Date(Date.now() + 6 * DAY),
        resendCount: 1, lastSentAt: sentAt, emailQueuedAt: sentAt },
      { userId: theirs.userId, invitedBy: OTHER, forMode: 'PUBLIC', status: 'PENDING', expiresAt: new Date(Date.now() + 6 * DAY),
        resendCount: 0, lastSentAt: null, emailQueuedAt: null },
    ]);
    selectResults.push([]);
    const seen = await repo.visibleContacts(ME, true);
    const row = (id: string) => seen.find((c: any) => c.userId === id);
    expect(row(mine.userId).invite).toEqual({
      status: 'PENDING', resendsLeft: 2, resendAvailableAt: new Date(sentAt.getTime() + DAY).toISOString(),
    });
    expect(row(theirs.userId).registered).toBe(false);
    expect(row(theirs.userId)).not.toHaveProperty('invite');
  });
});

describe('a re-invite of an address the same inviter invited is a resend', () => {
  it('goes through the resend rules: too soon', async () => {
    selectResults.push([{ n: 0 }]);
    selectResults.push([await storedInvite({ lastSentAt: new Date(Date.now() - 3600_000) })]);
    await expect(invite()).rejects.toMatchObject({ code: 'INVITE_RESEND_TOO_SOON' });
    expect(updates).toEqual([]);
  });

  it('goes through the resend rules: the limit', async () => {
    selectResults.push([{ n: 0 }]);
    selectResults.push([await storedInvite({ resendCount: 3, lastSentAt: new Date(Date.now() - 3 * DAY) })]);
    await expect(invite()).rejects.toMatchObject({ code: 'INVITE_RESEND_LIMIT' });
  });

  it.each(['PENDING', 'EXPIRED', 'REVOKED'])('reissues a %s row as a counted resend', async (status) => {
    const before = await storedInvite({ status, emailQueuedAt: new Date(Date.now() - 2 * DAY), resendCount: 1 });
    selectResults.push([{ n: 0 }]);
    selectResults.push([before]);
    const out = await invite({ role: 'BUYER' });
    expect(out).toMatchObject({ userId: THEM, reused: true, role: 'BUYER', name: 'Ada', emailQueued: true });
    // No new invitation or contact: only the reissued link's email, queued at once (a re-invite is a resend).
    expect(inserted.map((i) => i.table)).toEqual(['outboundEmails']);
    expect(inserted[0].v.dedupeKey).toBe(`invite:${before.id}:2`);
    const set = updates.find((u) => u.table === 'sellerInvites')!.set;
    expect(set).toMatchObject({ status: 'PENDING', resendCount: 2, emailQueuedAt: null, role: 'BUYER' });
    expect(set.lastSentAt).toBeInstanceOf(Date);
    expect(set.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(set.tokenDigest).not.toBe(before.tokenDigest);
    expect(set.expiresAt.getTime()).toBeGreaterThan(Date.now() + 6 * DAY);
    expect(updates.find((u) => u.table === 'contacts')!.set).toEqual({ role: 'BUYER' });
    expect(audits).toEqual([{ dealId: null, actor: ME, type: 'COUNTERPARTY_INVITE_RESENT', payload: {
      inviter: ME, invitee: THEM, emailDigest: before.emailBidx, resendCount: 2, reinvite: true,
    } }]);
    noPlainEmail();
  });
});

describe('resendInvite', () => {
  it('rotates the token, extends the expiry, counts the resend, clears the queued mark and records it', async () => {
    const row = await storedInvite({ emailQueuedAt: new Date(Date.now() - 2 * DAY), resendCount: 1 });
    selectResults.push([row]);
    const out = await repo.resendInvite(ME, THEM);
    expect(out).toMatchObject({ userId: THEM, email: EMAIL, resendCount: 2 });
    const set = updates[0].set;
    expect(set).toMatchObject({ status: 'PENDING', resendCount: 2, emailQueuedAt: null });
    expect(set.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(set.tokenDigest).not.toBe(row.tokenDigest);
    expect(set.lastSentAt).toBeInstanceOf(Date);
    expect(audits).toEqual([{ dealId: null, actor: ME, type: 'COUNTERPARTY_INVITE_RESENT', payload: { inviter: ME, invitee: THEM, emailDigest: row.emailBidx, resendCount: 2, reinvite: false } }]);
    noPlainEmail();
  });

  it('resends an expired or revoked invitation', async () => {
    selectResults.push([await storedInvite({ expiresAt: new Date(Date.now() - DAY), emailQueuedAt: new Date(Date.now() - 8 * DAY) })]);
    await expect(repo.resendInvite(ME, THEM)).resolves.toMatchObject({ resendCount: 1 });
    selectResults.push([await storedInvite({ status: 'REVOKED' })]);
    await expect(repo.resendInvite(ME, THEM)).resolves.toMatchObject({ resendCount: 1 });
  });

  it('refuses too soon, past the limit, an accepted one, and an invitation that is not the caller own', async () => {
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

  it('a concurrent resend or accept that changed the row makes this one too soon', async () => {
    selectResults.push([await storedInvite()]);
    updateReturns.push([]);
    await expect(repo.resendInvite(ME, THEM)).rejects.toMatchObject({ code: 'INVITE_RESEND_TOO_SOON' });
    expect(audits).toEqual([]);
  });
});

describe('inviteForAccept', () => {
  it('answers a pending unexpired invitation, and null for an unknown, used, revoked or expired one', async () => {
    selectResults.push([await storedInvite()]);
    expect(await repo.inviteForAccept('the-token')).toMatchObject({ forMode: 'PUBLIC', userId: THEM });
    for (const row of [null, await storedInvite({ status: 'ACCEPTED' }), await storedInvite({ status: 'REVOKED' }), await storedInvite({ expiresAt: new Date(Date.now() - 1000) })]) {
      selectResults.push(row ? [row] : []);
      expect(await repo.inviteForAccept('the-token')).toBeNull();
    }
  });
});

describe('inviteView', () => {
  it('tells the token holder whether the account will be crypto only, never the mode', async () => {
    jest.spyOn(repo as any, 'inviterDisplayName').mockResolvedValue('Acme');
    selectResults.push([await storedInvite({ forMode: 'SECURE' })]);
    const secure = await repo.inviteView('the-token');
    expect(secure).toMatchObject({ email: EMAIL, inviterName: 'Acme', cryptoOnly: true });
    selectResults.push([await storedInvite({ forMode: 'PUBLIC' })]);
    const plain = await repo.inviteView('the-token');
    expect(plain).toMatchObject({ cryptoOnly: false });
    for (const v of [secure, plain]) expect(Object.keys(v!).sort()).toEqual(['cryptoOnly', 'dealRef', 'email', 'inviterName', 'name', 'role']);
  });
});

describe('acceptInvite', () => {
  it('claims the invitation and creates the customer in one transaction, then lands on the latest deal', async () => {
    selectResults.push([await storedInvite({ role: 'BUYER' })]); // the read before the claim
    selectResults.push([{ id: 'deal-7' }]);                       // the deal waiting for them
    const out = await repo.acceptInvite('the-token', 'pw-hash', 'BOTH');
    expect(out).toMatchObject({ email: EMAIL, userId: THEM, party: 'BUYER', displayName: 'Ada', dealId: 'deal-7' });
    expect(typeof out.customerId).toBe('string');
    expect(log).toEqual(['select', 'begin', 'update sellerInvites', 'insert customers', 'commit', 'select']);
    const cust = inserted.find((i) => i.table === 'customers')!.v;
    expect(cust).toMatchObject({ userId: THEM, party: 'BUYER', rails: 'BOTH', mode: 'PUBLIC', passwordHash: 'pw-hash' });
    // Accepted: the sealed token kept for the invitation email is blanked in the same claim.
    expect(updates[0]).toEqual({ table: 'sellerInvites', set: { status: 'ACCEPTED', mailToken: null } });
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
    await expect(repo.acceptInvite('the-token', 'pw-hash', 'FIAT')).rejects.toThrow(/crypto only/);
    expect(inserted).toEqual([]);
  });

  it('an unknown, used, or expired token is one refusal', async () => {
    for (const row of [null, await storedInvite({ status: 'ACCEPTED' }), await storedInvite({ expiresAt: new Date(Date.now() - 1000) })]) {
      selectResults.push(row ? [row] : []);
      const e = await repo.acceptInvite('the-token', 'h').catch((x) => x);
      expect(e).toBeInstanceOf(AcceptRefused);
      expect(e.message).toBe(INVALID_INVITE_MESSAGE);
    }
    expect(updates).toEqual([]);
  });

  it('a claim that finds no pending unexpired row for the token (raced, rotated, expired) is the same refusal, rolled back', async () => {
    selectResults.push([await storedInvite()]);
    updateReturns.push([]);
    await expect(repo.acceptInvite('the-token', 'h')).rejects.toThrow(INVALID_INVITE_MESSAGE);
    expect(inserted).toEqual([]);
    expect(rolledBack).toBe(1);
  });

  it('an account created meanwhile for the address rolls the claim back and is the same refusal', async () => {
    selectResults.push([await storedInvite()]);
    insertReturns.push([]);
    const e = await repo.acceptInvite('the-token', 'h').catch((x) => x);
    expect(e).toBeInstanceOf(AcceptRefused);
    expect(e.message).toBe(INVALID_INVITE_MESSAGE);
    expect(rolledBack).toBe(1);
    expect(audits).toEqual([]);
  });

  it('any other failure of the customer insert rolls the claim back too', async () => {
    selectResults.push([await storedInvite()]);
    jest.spyOn(repo, 'createCustomer').mockRejectedValueOnce(new Error('key service unavailable'));
    await expect(repo.acceptInvite('the-token', 'h')).rejects.toThrow('key service unavailable');
    expect(rolledBack).toBe(1);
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

  it('does the same reads on every branch, so its timing tells none of them apart', async () => {
    const foreign = { userId: THEM, invitedBy: OTHER, status: 'PENDING', expiresAt: new Date(Date.now() + DAY) };
    const branches: Array<[string, () => void]> = [
      ['operator', () => { operatorEmail = EMAIL; selectResults.push([]); }],
      ['visible customer', () => { customerByEmail = { [EMAIL]: { userId: THEM } }; book = [visible]; selectResults.push([]); }],
      ['invisible customer', () => { customerByEmail = { [EMAIL]: { userId: THEM } }; selectResults.push([]); }],
      ['another inviter', () => { selectResults.push([foreign]); }],
      ['unknown', () => { selectResults.push([]); }],
    ];
    const seen: string[][] = [];
    for (const [, arrange] of branches) {
      operatorEmail = null; customerByEmail = {}; book = []; log = []; selectResults = [];
      arrange();
      await repo.lookupCounterparty(ME, EMAIL);
      seen.push(log);
    }
    expect(seen[0]).toEqual(['book', 'operator', 'customer', 'select']);
    for (const s of seen) expect(s).toEqual(seen[0]);
  });
});

describe('findContactByName', () => {
  it('refuses to pick one of several contacts of the same name', async () => {
    selectResults.push([{ id: 'a', userId: THEM }, { id: 'b', userId: OTHER }]);
    await expect(repo.findContactByName('Acme')).rejects.toThrow(/more than one contact/);
  });
});
