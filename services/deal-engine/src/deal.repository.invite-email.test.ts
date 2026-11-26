// The invitation email (docs/superpowers/specs/2026-11-26-invite-by-email-design.md, D1, D4, D7, D9) against a mocked
// database, as deal.repository.invites.test.ts: the first deal naming a pending invitee queues one email with its
// reference, a later deal queues none, a deal that fails to create queues nothing, a failure to queue never fails the
// deal, a resend queues a new email whose link is the new token, the inviter's view of a waiting counterparty, and the
// token kept sealed in the invitation row only until its email is queued. The real key service seals and digests.

import { randomBytes } from 'node:crypto';

const inserted: Array<{ table: string; v: Record<string, any> }> = [];
const updates: Array<{ table: string; set: Record<string, any> }> = [];
/** What each select from a table answers, in order; an empty queue answers no rows. */
let selects: Record<string, unknown[][]> = {};
/** Throws this from the next insert into the table. */
let failInsert: Record<string, unknown> = {};
let log: string[] = [];

jest.mock('./db/client', () => {
  const insert = (table: any) => ({
    values: (v: Record<string, any>) => {
      const t = String(table.__table);
      const run = () => {
        const e = failInsert[t];
        if (e) { delete failInsert[t]; throw e; }
        inserted.push({ table: t, v }); log.push(`insert ${t}`);
      };
      const q: any = {
        onConflictDoNothing: () => q,
        onConflictDoUpdate: () => q,
        returning: async () => { run(); return [{ ...v }]; },
        then: (res: (x: unknown) => unknown, rej: (e: unknown) => unknown) => {
          try { run(); } catch (e) { return Promise.reject(e).then(res, rej); }
          return Promise.resolve(undefined).then(res, rej);
        },
      };
      return q;
    },
  });
  const select = () => {
    let t = '?';
    const q: any = {
      from: (table: any) => { t = String(table.__table); return q; },
      where: () => q, orderBy: () => q, limit: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
        log.push(`select ${t}`);
        return Promise.resolve(selects[t]?.shift() ?? []).then(res, rej);
      },
    };
    return q;
  };
  const update = (table: any) => ({
    set: (s: Record<string, any>) => {
      const t = String(table.__table);
      updates.push({ table: t, set: s });
      log.push(`update ${t}`);
      const q: any = { where: () => q, returning: async () => [{ id: 'row' }], then: (res: (x: unknown) => unknown) => res(undefined) };
      return q;
    },
  });
  const execute = async () => { log.push('execute'); return []; };
  const tx = { insert, select, update, execute };
  const transaction = async (fn: (t: unknown) => Promise<unknown>) => fn(tx);
  const tableProxy = (table: string) => new Proxy({ __table: table }, { get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`) });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  return { db: { insert, select, update, execute, transaction }, schema };
});

import { setKeyService, LocalKeyService, resetKeyService, keys, blindIndex, openRow, sealRow, tokenDigest } from './crypto';
import { DealRepository } from './deal.repository';

const repo = new DealRepository();
const keyA = new LocalKeyService(randomBytes(32));
const BUYER = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
const INVITEE = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';
const STRANGER = '1a9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c92';
const INVITE_ID = '9f9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c93';
const EMAIL = 'ada@example.com';
const TOKEN = 'the-sealed-token-AAAAAAAAAAAAAAAAAAAAAAAAAA';
const DAY = 86_400_000;
const ORIGIN = 'https://app.example';

let audits: Array<{ type: string; payload: any }> = [];
let logged: unknown[][] = [];

beforeAll(() => setKeyService(keyA));
afterAll(() => resetKeyService());
beforeEach(() => {
  inserted.length = 0; updates.length = 0; selects = {}; failInsert = {}; log = [];
  audits = []; logged = [];
  jest.restoreAllMocks();
  repo.configureInviteMail({ appOrigin: ORIGIN, log: (...a: unknown[]) => { logged.push(a); } });
  jest.spyOn(repo as any, 'writeAudit').mockResolvedValue(undefined);
  jest.spyOn(repo, 'recordAudit').mockImplementation(async (_d, _a, type, payload) => { audits.push({ type, payload }); });
  jest.spyOn(repo, 'findCustomerByUserId').mockImplementation(async (id: string) => (id === BUYER ? ({ displayName: 'Acme Imports' } as any) : null));
  jest.spyOn(repo, 'findContactByUserId').mockResolvedValue(null as any);
});

/** A seller_invites row as the database holds it: sealed, with a digest of `token` and the token itself sealed. */
async function storedInvite(over: Record<string, any> = {}) {
  const id = over.id ?? INVITE_ID;
  const plain: Record<string, any> = { id, userId: INVITEE, email: EMAIL, name: 'Ada' };
  if (over.mailToken !== null) plain.mailToken = over.mailToken ?? TOKEN;
  if (over.dealRef) plain.dealRef = over.dealRef;
  const sealed = await sealRow(keys(), 'seller_invites', plain);
  const { mailToken: _m, dealRef: _d, ...rest } = over;
  return {
    mailToken: null, dealRef: null, ...sealed,
    tokenDigest: await tokenDigest(keys(), over.token ?? TOKEN), emailBidx: await blindIndex(keys(), EMAIL, 'ci'),
    invitedBy: BUYER, forMode: 'PUBLIC', status: 'PENDING', role: 'SELLER', emailQueuedAt: null,
    resendCount: 0, lastSentAt: null, expiresAt: new Date(Date.now() + 3 * DAY), createdAt: new Date(Date.now() - 4 * DAY),
    ...rest,
  };
}

const createDeal = (over: Record<string, any> = {}) => repo.create({
  reference: 'SX-261126-K7J2', buyerId: BUYER, sellerId: INVITEE, fundingCurrency: 'USDC', payoutCurrency: 'USDC',
  totalAmount: '1000', feeBps: 100, feeAmount: '10', fundedAmount: '1000', context: {} as any,
  privacy: 'PUBLIC', rail: 'CRYPTO', ...over,
} as any);

const outbox = () => inserted.filter((i) => i.table === 'outboundEmails');
const inviteUpdates = () => updates.filter((u) => u.table === 'sellerInvites');
const opened = async (v: Record<string, any>) => (await openRow(keys(), 'outbound_emails', v)) as any;
// The link carries the token in the fragment, which a browser never sends to a server (so no access log holds it).
const tokenOf = (text: string) => /register#token=([A-Za-z0-9_-]+)/.exec(text)?.[1];

function nothingInTheClear(...secrets: string[]) {
  const all = JSON.stringify({ inserted, updates, audits, logged });
  for (const s of secrets) expect(all).not.toContain(s);
}

describe('the first deal naming a pending invitee', () => {
  it('queues exactly one invitation email naming the reference, the inviter, the role and the link', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    const deal = await createDeal();
    expect(deal.reference).toBe('SX-261126-K7J2');

    expect(outbox()).toHaveLength(1);
    const row = outbox()[0].v;
    expect(row).toMatchObject({ kind: 'invite', dedupeKey: `invite:${INVITE_ID}:0` });
    const mail = await opened(row);
    expect(mail.toEmail).toBe(EMAIL);
    expect(mail.subject).toBe('Acme Imports invited you to deal on SettlX');
    expect(mail.textBody).toContain('Deal reference: SX-261126-K7J2');
    expect(mail.textBody).toContain('Your role: seller');
    expect(mail.textBody).toContain(`${ORIGIN}/register#token=${TOKEN}`);
    expect(mail.htmlBody).toContain('SX-261126-K7J2');

    // The invitation records the reference (sealed) and the time, and its sealed token is blanked.
    const marked = inviteUpdates();
    expect(marked).toHaveLength(1);
    expect(marked[0].set.emailQueuedAt).toBeInstanceOf(Date);
    expect(marked[0].set.mailToken).toBeNull();
    expect(marked[0].set.dealRef).not.toBe('SX-261126-K7J2');
    const ref = await openRow(keys(), 'seller_invites', { id: INVITE_ID, userId: INVITEE, dealRef: marked[0].set.dealRef });
    expect(ref!.dealRef).toBe('SX-261126-K7J2');

    // Nothing in the clear outside the sealed outbox row.
    expect(JSON.stringify(row)).not.toContain(EMAIL);
    expect(JSON.stringify(row)).not.toContain(TOKEN);
    nothingInTheClear(EMAIL, TOKEN);
  });

  it('queues the email after the deal row and its audit exist', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    await createDeal();
    expect(log.indexOf('insert deals')).toBeLessThan(log.indexOf('select sellerInvites'));
    expect(log.indexOf('select sellerInvites')).toBeLessThan(log.indexOf('insert outboundEmails'));
    expect(log.indexOf('insert outboundEmails')).toBeLessThan(log.indexOf('update sellerInvites'));
  });

  it('an invitee on the buyer side (a trader inviting an end buyer) is mailed the same way', async () => {
    selects.sellerInvites = [[await storedInvite({ userId: INVITEE, role: 'BUYER' })]];
    const trader = BUYER;
    await createDeal({ buyerId: INVITEE, sellerId: trader });
    expect(outbox()).toHaveLength(1);
    expect((await opened(outbox()[0].v)).textBody).toContain('Your role: buyer');
  });

  it('the inviter display name falls back to "A SettlX customer"', async () => {
    (repo.findCustomerByUserId as jest.Mock).mockResolvedValue(null);
    selects.sellerInvites = [[await storedInvite()]];
    await createDeal();
    expect((await opened(outbox()[0].v)).subject).toBe('A SettlX customer invited you to deal on SettlX');
  });
});

describe('what queues nothing', () => {
  it('a later deal: the invitation was already mailed', async () => {
    // The database answers only invitations not yet mailed; a row that slips through is still skipped.
    selects.sellerInvites = [[await storedInvite({ emailQueuedAt: new Date(), mailToken: null })]];
    await createDeal();
    expect(outbox()).toHaveLength(0);
    expect(inviteUpdates()).toHaveLength(0);
  });

  it('a deal with nobody invited', async () => {
    await createDeal();
    expect(outbox()).toHaveLength(0);
  });

  it('a deal whose other party is not the inviter', async () => {
    selects.sellerInvites = [[await storedInvite({ invitedBy: STRANGER })]];
    await createDeal();
    expect(outbox()).toHaveLength(0);
    expect(inviteUpdates()).toHaveLength(0);
  });

  it('an expired invitation, or one no longer pending', async () => {
    selects.sellerInvites = [
      [await storedInvite({ expiresAt: new Date(Date.now() - 1000) })],
      [await storedInvite({ status: 'ACCEPTED' })],
    ];
    await createDeal();
    await createDeal();
    expect(outbox()).toHaveLength(0);
  });

  it('a deal that fails to create: the invitation is not even read', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    failInsert.deals = new Error('duplicate key value violates unique constraint');
    await expect(createDeal()).rejects.toThrow(/duplicate key/);
    expect(log).not.toContain('select sellerInvites');
    expect(outbox()).toHaveLength(0);
    expect(inviteUpdates()).toHaveLength(0);
  });
});

describe('a failure to queue', () => {
  it('never fails the deal, leaves the invitation unmarked for the next deal or a resend, and logs no address or token', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    failInsert.outboundEmails = Object.assign(new Error(`insert failed for ${EMAIL} with ${TOKEN}`), { code: '57P01' });
    const deal = await createDeal();
    expect(deal.reference).toBe('SX-261126-K7J2');
    expect(inviteUpdates()).toHaveLength(0);
    expect(logged.length).toBeGreaterThan(0);
    expect(JSON.stringify(logged)).toContain(INVITE_ID);
    nothingInTheClear(EMAIL, TOKEN);
  });

  it('a failure reading the invitations does not fail the deal either', async () => {
    jest.spyOn(repo as any, 'queueInviteEmailsForDealOrThrow').mockRejectedValueOnce(new Error('boom'));
    await expect(createDeal()).resolves.toMatchObject({ reference: 'SX-261126-K7J2' });
  });

  it('a deal whose email was already queued (a concurrent deal) does not overwrite the reference that email names', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    selects.outboundEmails = [[{ id: 'already-queued' }]];
    await createDeal();
    expect(outbox()).toHaveLength(0);
    const [marked] = inviteUpdates();
    expect(marked.set).toMatchObject({ mailToken: null });
    expect('dealRef' in marked.set).toBe(false);
  });
});

describe('resending', () => {
  it('queues a new email whose link is the new token, under the next dedupe key, naming the stored reference; the old link is void', async () => {
    selects.sellerInvites = [[await storedInvite({ dealRef: 'SX-OLD-1', emailQueuedAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    const out = await repo.resendInvite(BUYER, INVITEE);
    expect(out.emailQueued).toBe(true);

    expect(outbox()).toHaveLength(1);
    expect(outbox()[0].v.dedupeKey).toBe(`invite:${INVITE_ID}:1`);
    const mail = await opened(outbox()[0].v);
    expect(mail.textBody).toContain('Deal reference: SX-OLD-1');
    const linked = tokenOf(mail.textBody)!;
    expect(linked).toBe(out.token);
    expect(linked).not.toBe(TOKEN);

    // The reissue stored the new digest (the old token no longer matches) and sealed the new token; the queueing
    // then marked the email queued and blanked the sealed token.
    const [reissue, marked] = inviteUpdates();
    expect(reissue.set.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(reissue.set.tokenDigest).not.toBe(await tokenDigest(keys(), TOKEN));
    expect(reissue.set.mailToken).not.toBe(out.token);
    expect(marked.set).toMatchObject({ mailToken: null });
    expect(marked.set.emailQueuedAt).toBeInstanceOf(Date);
    nothingInTheClear(EMAIL, out.token);
  });

  it('with no stored reference, names the most recent deal between inviter and invitee', async () => {
    selects.sellerInvites = [[await storedInvite({ lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    const dealId = 'd1d1d1d1-1c5e-4b8a-9f4e-2f7b5a1d3c94';
    selects.deals = [[await sealRow(keys(), 'deals', { id: dealId, reference: 'SX-LATEST-9' })]];
    const out = await repo.resendInvite(BUYER, INVITEE);
    expect(out.emailQueued).toBe(true);
    expect((await opened(outbox()[0].v)).textBody).toContain('Deal reference: SX-LATEST-9');
  });

  it('the latest deal skips a cancelled deal and an orphan SecureX DRAFT (never put on chain)', async () => {
    selects.sellerInvites = [[await storedInvite({ lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    const deal = async (id: string, reference: string, over: Record<string, any>) => ({
      ...(await sealRow(keys(), 'deals', { id, reference })), state: 'DRAFT', settlementChain: 'stellar', b2bRole: null, escrowContractId: null, ...over,
    });
    selects.deals = [[
      await deal('d1d1d1d1-1c5e-4b8a-9f4e-2f7b5a1d3c01', 'SX-CANCELLED', { state: 'CANCELLED' }),
      await deal('d1d1d1d1-1c5e-4b8a-9f4e-2f7b5a1d3c02', 'SX-ORPHAN', { settlementChain: 'securex', context: { chain: 'securex' } }),
      await deal('d1d1d1d1-1c5e-4b8a-9f4e-2f7b5a1d3c03', 'SX-LIVE-1', { settlementChain: 'securex', escrowContractId: '0xabc' }),
    ]];
    await repo.resendInvite(BUYER, INVITEE);
    expect((await opened(outbox()[0].v)).textBody).toContain('Deal reference: SX-LIVE-1');
  });

  it('a DRAFT made by POST /v1/deals on a SecureX deployment (no escrow yet) still counts', async () => {
    selects.sellerInvites = [[await storedInvite({ lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    selects.deals = [[{
      ...(await sealRow(keys(), 'deals', { id: 'd1d1d1d1-1c5e-4b8a-9f4e-2f7b5a1d3c05', reference: 'SX-DRAFT' })),
      state: 'DRAFT', settlementChain: 'securex', b2bRole: null, escrowContractId: null, context: {},
    }]];
    await repo.resendInvite(BUYER, INVITEE);
    expect((await opened(outbox()[0].v)).textBody).toContain('Deal reference: SX-DRAFT');
  });

  it('a draft purchase (b2b, no escrow by design) and a public draft still count as live deals', async () => {
    selects.sellerInvites = [[await storedInvite({ lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    selects.deals = [[{
      ...(await sealRow(keys(), 'deals', { id: 'd1d1d1d1-1c5e-4b8a-9f4e-2f7b5a1d3c04', reference: 'SX-PURCHASE' })),
      state: 'DRAFT', settlementChain: 'securex', b2bRole: 'PURCHASE', escrowContractId: null,
    }]];
    await repo.resendInvite(BUYER, INVITEE);
    expect((await opened(outbox()[0].v)).textBody).toContain('Deal reference: SX-PURCHASE');
  });

  it('with no deal reference at all, queues the email without a reference', async () => {
    selects.sellerInvites = [[await storedInvite({ lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    const out = await repo.resendInvite(BUYER, INVITEE);
    expect(out.emailQueued).toBe(true);
    expect(outbox()).toHaveLength(1);
    expect(outbox()[0].v.dedupeKey).toBe(`invite:${INVITE_ID}:1`);
    const mail = await opened(outbox()[0].v);
    expect(mail.textBody).not.toContain('Deal reference');
    expect(mail.textBody).toContain('You will deal on SettlX as a seller.');
    expect(tokenOf(mail.textBody)).toBe(out.token);
    const [reissue, marked] = inviteUpdates();
    expect(reissue.set.tokenDigest).toBe(await tokenDigest(keys(), out.token));
    expect(marked.set).toMatchObject({ mailToken: null });
    expect('dealRef' in marked.set).toBe(false);
    nothingInTheClear(out.token, EMAIL);
  });

  it('a resend whose email is already queued under its dedupe key sends nothing twice and still marks the invitation', async () => {
    selects.sellerInvites = [[await storedInvite({ dealRef: 'SX-OLD-1', lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    selects.outboundEmails = [[{ id: 'already-queued' }]];
    const out = await repo.resendInvite(BUYER, INVITEE);
    expect(out.emailQueued).toBe(true);
    expect(outbox()).toHaveLength(0);
    const [, marked] = inviteUpdates();
    // The queued email was built by an earlier call: its reference is not this call's to record (review m-1).
    expect(marked.set).toMatchObject({ mailToken: null });
    expect('dealRef' in marked.set).toBe(false);
  });

  it('an expired invitation can be resent and is mailed again', async () => {
    selects.sellerInvites = [[await storedInvite({
      dealRef: 'SX-OLD-1', expiresAt: new Date(Date.now() - DAY), emailQueuedAt: new Date(Date.now() - 8 * DAY), mailToken: null,
    })]];
    const out = await repo.resendInvite(BUYER, INVITEE);
    expect(out.emailQueued).toBe(true);
    expect(new Date(out.expiresAt).getTime()).toBeGreaterThan(Date.now() + 6 * DAY);
    expect(outbox()).toHaveLength(1);
  });

  it('a failure to queue the resent email still answers the resend, unqueued', async () => {
    selects.sellerInvites = [[await storedInvite({ dealRef: 'SX-OLD-1', lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    failInsert.outboundEmails = new Error(`no ${EMAIL}`);
    const out = await repo.resendInvite(BUYER, INVITEE);
    expect(out.emailQueued).toBe(false);
    expect(inviteUpdates()).toHaveLength(1);
    nothingInTheClear(EMAIL, out.token);
  });
});

describe('an invitation no deal can name before the invitee registers (emailed at invite time)', () => {
  beforeEach(() => {
    jest.spyOn(repo, 'findOperatorByEmail').mockResolvedValue(null as any);
    jest.spyOn(repo, 'findCustomerByEmail').mockResolvedValue(null as any);
    jest.spyOn(repo, 'provisionWalletForUser').mockResolvedValue('GPUBLICKEY');
  });
  const inviteNew = (over: Record<string, any>) => {
    selects.sellerInvites = [[{ n: 0 }], []];
    return repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: BUYER, ...over } as any);
  };

  it('a trader inviting an end buyer: one email now, without a reference, and the invitation marked', async () => {
    const out = await inviteNew({ role: 'BUYER', forMode: 'PUBLIC' });
    expect(out.emailQueued).toBe(true);
    expect(outbox()).toHaveLength(1);
    const row = inserted.find((i) => i.table === 'sellerInvites')!.v;
    expect(outbox()[0].v.dedupeKey).toBe(`invite:${row.id}:0`);
    const mail = await opened(outbox()[0].v);
    expect(mail.toEmail).toBe(EMAIL);
    expect(mail.textBody).not.toContain('Deal reference');
    expect(mail.textBody).toContain('You will deal on SettlX as a buyer.');
    expect(tokenOf(mail.textBody)).toBe(out.token);
    const [marked] = inviteUpdates();
    expect(marked.set).toMatchObject({ mailToken: null });
    expect(marked.set.emailQueuedAt).toBeInstanceOf(Date);
    expect('dealRef' in marked.set).toBe(false);
    nothingInTheClear(EMAIL, out.token);
  });

  it('a secure inviter inviting a seller (their deal waits for SettlX): one email now', async () => {
    const out = await inviteNew({ role: 'SELLER', forMode: 'SECURE' });
    expect(out.emailQueued).toBe(true);
    expect(outbox()).toHaveLength(1);
    expect((await opened(outbox()[0].v)).textBody).toContain('You will deal on SettlX as a seller.');
  });

  it('a plain seller invitation: nothing until the deal exists', async () => {
    const out = await inviteNew({ role: 'SELLER', forMode: 'PUBLIC' });
    expect(out.emailQueued).toBe(false);
    expect(outbox()).toHaveLength(0);
    expect(inviteUpdates()).toHaveLength(0);
  });

  it('a failure to queue at invite time still answers the invitation, unqueued, and logs nothing personal', async () => {
    failInsert.outboundEmails = new Error(`no ${EMAIL}`);
    const out = await inviteNew({ role: 'BUYER' });
    expect(out.emailQueued).toBe(false);
    expect(inviteUpdates()).toHaveLength(0);
    nothingInTheClear(EMAIL, out.token);
  });

  it('a re-invite of an invitation already mailed under the same dedupe key does not send it twice', async () => {
    // The reissue moves the count to 1; an email already queued as invite:<id>:1 (an earlier call whose mark failed)
    // is the one email of that token.
    selects.sellerInvites = [[{ n: 0 }], [await storedInvite({ role: 'BUYER', lastSentAt: new Date(Date.now() - 2 * DAY), mailToken: null })]];
    selects.outboundEmails = [[{ id: 'already-queued' }]];
    const out = await repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'BUYER', invitedBy: BUYER } as any);
    expect(out.reused).toBe(true);
    expect(out.emailQueued).toBe(true);
    expect(outbox()).toHaveLength(0);
  });
});

describe('the opt-out of the hook in create (routes with later steps that can fail)', () => {
  it('create with queueInviteEmail: false reads no invitation and queues nothing', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    await repo.create({
      reference: 'SX-B2B-1', buyerId: BUYER, sellerId: INVITEE, fundingCurrency: 'USDC', payoutCurrency: 'USDC',
      totalAmount: '1', feeBps: 0, feeAmount: '0', fundedAmount: '1', context: {} as any, privacy: 'SECURE', rail: 'CRYPTO',
    } as any, { queueInviteEmail: false });
    expect(log).not.toContain('select sellerInvites');
    expect(outbox()).toHaveLength(0);
  });

  it('the route then queues it itself, and that call never throws', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    await repo.queueInviteEmailsForDeal({ id: 'd', reference: 'SX-B2B-1', buyerId: BUYER, sellerId: INVITEE });
    expect(outbox()).toHaveLength(1);
    expect((await opened(outbox()[0].v)).textBody).toContain('Deal reference: SX-B2B-1');

    jest.spyOn(repo as any, 'inviterDisplayName').mockRejectedValueOnce(new Error(`boom ${EMAIL}`));
    selects.sellerInvites = [[await storedInvite({ id: 'aaaaaaaa-1c5e-4b8a-9f4e-2f7b5a1d3c93' })]];
    await expect(repo.queueInviteEmailsForDeal({ id: 'd2', reference: 'SX-B2B-2', buyerId: BUYER, sellerId: INVITEE })).resolves.toBeUndefined();
    nothingInTheClear(EMAIL);
  });
});

describe('the sealed token', () => {
  it('a new invitation keeps its token sealed in the row, never in the clear', async () => {
    jest.spyOn(repo, 'findOperatorByEmail').mockResolvedValue(null as any);
    jest.spyOn(repo, 'findCustomerByEmail').mockResolvedValue(null as any);
    jest.spyOn(repo, 'provisionWalletForUser').mockResolvedValue('GPUBLICKEY');
    selects.sellerInvites = [[{ n: 0 }], []];
    const out = await repo.inviteCounterparty({ email: EMAIL, name: 'Ada', role: 'SELLER', invitedBy: BUYER });
    const row = inserted.find((i) => i.table === 'sellerInvites')!.v;
    expect(row.mailToken).toBeTruthy();
    expect(row.mailToken).not.toBe(out.token);
    expect((await openRow(keys(), 'seller_invites', row))!.mailToken).toBe(out.token);
    nothingInTheClear(out.token, EMAIL);
  });

  it('never leaves the row through the invitation reads', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    const inv: any = await repo.getInvite(TOKEN);
    expect(inv).toBeTruthy();
    expect('mailToken' in inv).toBe(false);
    expect(JSON.stringify(inv)).not.toContain(TOKEN);
  });

  it('is blanked when the invitation is accepted', async () => {
    selects.sellerInvites = [[await storedInvite()]];
    jest.spyOn(repo, 'createCustomer').mockResolvedValue({ id: 'cust-1' } as any);
    await repo.acceptInvite(TOKEN, 'hash');
    const claim = inviteUpdates()[0];
    expect(claim.set).toMatchObject({ status: 'ACCEPTED', mailToken: null });
  });

  it('is swept from invitations that ended without their email', async () => {
    await repo.sweepInviteMailTokens();
    expect(inviteUpdates()).toEqual([{ table: 'sellerInvites', set: { mailToken: null } }]);
  });
});

describe("the inviter's view of a waiting counterparty", () => {
  const deal = { buyerId: BUYER, sellerId: INVITEE };
  const customer = (userId: string) => ({ role: 'CUSTOMER', userId });

  it('the inviter sees a pending invitation and how many resends are left', async () => {
    selects.sellerInvites = [[await storedInvite({ emailQueuedAt: new Date(Date.now() - 3_600_000) })]];
    const v = await repo.counterpartyInviteFor(deal, customer(BUYER));
    expect(v).toMatchObject({ status: 'PENDING', resendsLeft: 3 });
    expect(typeof v!.resendAvailableAt).toBe('string');
    expect(Object.keys(v!).sort()).toEqual(['resendAvailableAt', 'resendsLeft', 'status']);
  });

  it('the inviter sees an expired invitation', async () => {
    selects.sellerInvites = [[await storedInvite({ expiresAt: new Date(Date.now() - 1000), emailQueuedAt: new Date(Date.now() - 8 * DAY) })]];
    expect(await repo.counterpartyInviteFor(deal, customer(BUYER))).toEqual({ status: 'EXPIRED', resendsLeft: 3 });
  });

  it('a stranger and an operator never get it, and nothing is read for them', async () => {
    expect(await repo.counterpartyInviteFor(deal, customer(STRANGER))).toBeNull();
    expect(await repo.counterpartyInviteFor(deal, { role: 'OPERATOR', sub: 'op' })).toBeNull();
    expect(log).toEqual([]);
  });

  it('the invitee never gets it: only an invitation the viewer sent is read', async () => {
    // Read for the invitee is the other side's invitation by them, which does not exist; the inviter's row is never
    // the invitee's to see, even if the database answered it.
    selects.sellerInvites = [[await storedInvite()]];
    expect(await repo.counterpartyInviteFor(deal, customer(INVITEE))).toBeNull();
  });

  it('another inviter of the counterparty is not this viewer', async () => {
    selects.sellerInvites = [[await storedInvite({ invitedBy: STRANGER })]];
    expect(await repo.counterpartyInviteFor(deal, customer(BUYER))).toBeNull();
  });

  it('an accepted invitation is not shown', async () => {
    selects.sellerInvites = [[await storedInvite({ status: 'ACCEPTED' })]];
    expect(await repo.counterpartyInviteFor(deal, customer(BUYER))).toBeNull();
  });
});

describe('the seed contact (findSeedContact)', () => {
  const contact = async (userId: string, name: string, role: string) => ({
    ...(await sealRow(keys(), 'contacts', { id: randomBytes(4).toString('hex'), userId, name })), role, createdAt: new Date(),
  });

  it('skips an invitee who bears the seed name, and takes the seed contact of the role', async () => {
    const SEEDED = '2a9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c95';
    selects.contacts = [[await contact(INVITEE, 'Casa Cashew', 'SELLER'), await contact(SEEDED, 'Casa Cashew', 'SELLER')]];
    selects.sellerInvites = [[{ userId: INVITEE }]];
    const c: any = await repo.findSeedContact('Casa Cashew', 'SELLER');
    expect(c.userId).toBe(SEEDED);
    expect(c.name).toBe('Casa Cashew');
  });

  it('is null when only an invitee bears the name, so the seed creates its own contact', async () => {
    selects.contacts = [[await contact(INVITEE, 'Casa Cashew', 'SELLER')]];
    selects.sellerInvites = [[{ userId: INVITEE }]];
    expect(await repo.findSeedContact('Casa Cashew', 'SELLER')).toBeNull();
  });

  it('tolerates duplicates: the oldest matching contact, and filters by role', async () => {
    const A = '3a9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c96';
    const B = '4a9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c97';
    selects.contacts = [[await contact(A, 'Midwest', 'SELLER'), await contact(B, 'Midwest', 'BUYER')]];
    selects.sellerInvites = [[]];
    expect(((await repo.findSeedContact('Midwest', 'BUYER')) as any).userId).toBe(B);
    selects.contacts = [[await contact(A, 'Midwest', 'BUYER'), await contact(B, 'Midwest', 'BUYER')]];
    selects.sellerInvites = [[]];
    expect(((await repo.findSeedContact('Midwest')) as any).userId).toBe(A);
  });

  it('no contact of that name', async () => {
    expect(await repo.findSeedContact('Nobody')).toBeNull();
  });
});
