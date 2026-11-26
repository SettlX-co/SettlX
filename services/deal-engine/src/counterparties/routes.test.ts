import Fastify from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { COUNTERPARTY_RATE_LIMITS, registerCounterpartyRoutes, type CounterpartyRouteDeps } from './routes';
import { AcceptRefused, INVALID_INVITE_MESSAGE, InviteError, INVITE_RATE_LIMITED, NOT_INVITABLE, RESEND_TOO_SOON } from './invites';

const ME = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
const THEM = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';
const EXPIRES = new Date('2026-12-03T12:00:00Z');

type Who = { party?: 'BUYER' | 'SELLER'; trader?: boolean; role?: string } | null;

function harness(over: { user?: Who; repo?: Record<string, unknown>; mailTransport?: 'resend' | 'capture' | 'none' } = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const who = over.user === undefined ? { party: 'BUYER' as const } : over.user;
  const repo = {
    customerByUserId: async (id: string) => (who ? { userId: id, mode: 'PUBLIC', rails: 'CRYPTO', party: who.party ?? 'BUYER', trader: !!who.trader } : null),
    inviteCounterparty: async (input: any) => {
      calls.push(['inviteCounterparty', input]);
      return { token: 'tok', userId: THEM, name: input.name, email: input.email, role: input.role, expiresAt: EXPIRES, reused: false };
    },
    lookupCounterparty: async (viewer: string, email: string) => { calls.push(['lookup', viewer, email]); return { kind: 'invitable' }; },
    resendInvite: async (inviter: string, invitee: string) => {
      calls.push(['resend', inviter, invitee]);
      return { token: 'tok2', userId: THEM, expiresAt: EXPIRES, resendCount: 1, emailQueued: true };
    },
    inviteView: async (token: string) => (token === 'good'
      ? { email: 'ada@example.com', name: 'Ada', inviterName: 'Acme', role: 'SELLER', dealRef: null, cryptoOnly: false }
      : token === 'secure'
        ? { email: 'ada@example.com', name: 'Ada', inviterName: 'Acme', role: 'SELLER', dealRef: 'SX-1', cryptoOnly: true }
        : null),
    getInvite: async (token: string) => (token === 'good'
      ? { email: 'ada@example.com', name: 'Ada', status: 'PENDING', expiresAt: EXPIRES.toISOString() }
      : null),
    inviteForAccept: async (token: string) => {
      calls.push(['inviteForAccept', token]);
      return token === 'good' ? { forMode: 'PUBLIC' } : token === 'secure' ? { forMode: 'SECURE' } : null;
    },
    acceptInvite: async (token: string, hash: string, rails: string) => {
      calls.push(['accept', token, hash, rails]);
      if (token !== 'good') throw new AcceptRefused(INVALID_INVITE_MESSAGE);
      return { email: 'ada@example.com', userId: THEM, party: 'SELLER', customerId: 'cust-1', displayName: 'Ada', dealId: 'deal-1' };
    },
    ...over.repo,
  };
  const deps = {
    repo,
    requireAuth: async (req: any) => {
      const userId = String(req.headers['x-user'] ?? ME);
      req.user = who ? { role: who.role ?? 'CUSTOMER', userId, sub: 'c-me', party: who.party ?? 'BUYER' } : { role: 'OPERATOR', sub: 'op' };
    },
    actsAs: async (u: any, want: string) => u?.role === 'CUSTOMER' && (u.party === want || !!who?.trader),
    completeLogin: async (reply: any, subject: any, extra?: Record<string, unknown>) => {
      calls.push(['completeLogin', subject, extra]);
      return reply.send({ ...subject.claims, mfaRequired: false, ...(extra ?? {}) });
    },
    hashPassword: async (p: string) => { calls.push(['hash']); return `hash(${p})`; },
    appOrigin: 'https://app.example',
    mailTransport: over.mailTransport ?? 'resend',
  } as unknown as CounterpartyRouteDeps;
  return { deps, calls };
}

async function call(deps: CounterpartyRouteDeps, method: 'GET' | 'POST', url: string, payload?: unknown) {
  const app = Fastify();
  await app.register(rateLimit, { global: false });
  registerCounterpartyRoutes(app, deps);
  const res = await app.inject({ method, url, payload: payload as any });
  await app.close();
  return res;
}

describe('POST /v1/counterparties/invite', () => {
  it('a buyer invites a seller: the reply never carries the link (the invitee credential), and no email is queued yet', async () => {
    const h = harness();
    const res = await call(h.deps, 'POST', '/v1/counterparties/invite', { email: ' Ada@Example.com ', name: 'Ada', role: 'SELLER' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: THEM, name: 'Ada', email: 'ada@example.com', emailQueued: false });
    expect(res.body).not.toContain('tok');
    expect(h.calls[0]).toEqual(['inviteCounterparty', expect.objectContaining({ email: 'ada@example.com', role: 'SELLER', invitedBy: ME, forMode: 'PUBLIC' })]);
  });

  it('carries devLink only when the engine captures mail (MAIL_TRANSPORT=capture)', async () => {
    for (const t of ['resend', 'none'] as const) {
      const res = await call(harness({ mailTransport: t }).deps, 'POST', '/v1/counterparties/invite', { email: 'ada@example.com', name: 'Ada', role: 'SELLER' });
      expect(res.json().devLink).toBeUndefined();
    }
    const cap = await call(harness({ mailTransport: 'capture' }).deps, 'POST', '/v1/counterparties/invite', { email: 'ada@example.com', name: 'Ada', role: 'SELLER' });
    expect(cap.json()).toEqual({ userId: THEM, name: 'Ada', email: 'ada@example.com', emailQueued: false, devLink: 'https://app.example/register#token=tok' });
    const old = await call(harness({ mailTransport: 'capture' }).deps, 'POST', '/v1/sellers/invite', { email: 'ada@example.com', name: 'Ada' });
    expect(old.json().devLink).toBe('https://app.example/register#token=tok');
  });

  it('a re-invite that queued the email at once says so', async () => {
    const h = harness({ repo: { inviteCounterparty: async (input: any) => ({ token: 'tok', userId: THEM, name: input.name, email: input.email, role: input.role, expiresAt: EXPIRES, reused: true, emailQueued: true }) } });
    expect((await call(h.deps, 'POST', '/v1/counterparties/invite', { email: 'ada@example.com', name: 'Ada', role: 'SELLER' })).json().emailQueued).toBe(true);
  });

  it('only a trader invites a buyer', async () => {
    const plain = harness();
    const res = await call(plain.deps, 'POST', '/v1/counterparties/invite', { email: 'a@b.co', name: 'A', role: 'BUYER' });
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('ONLY_TRADERS_INVITE_BUYERS');
    expect(plain.calls).toEqual([]);

    const trader = harness({ user: { party: 'SELLER', trader: true } });
    expect((await call(trader.deps, 'POST', '/v1/counterparties/invite', { email: 'a@b.co', name: 'A', role: 'BUYER' })).statusCode).toBe(200);
    expect(trader.calls[0][1]).toMatchObject({ role: 'BUYER' });
  });

  it('a plain seller invites nobody', async () => {
    const h = harness({ user: { party: 'SELLER' } });
    expect((await call(h.deps, 'POST', '/v1/counterparties/invite', { email: 'a@b.co', name: 'A', role: 'SELLER' })).statusCode).toBe(403);
    expect(h.calls).toEqual([]);
  });

  it('answers the repository refusals with their code, the same message for every not-invitable address', async () => {
    const h = harness({ repo: { inviteCounterparty: async () => { throw new InviteError(NOT_INVITABLE); } } });
    const res = await call(h.deps, 'POST', '/v1/counterparties/invite', { email: 'taken@example.com', name: 'A', role: 'SELLER' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: NOT_INVITABLE.message, code: 'COUNTERPARTY_NOT_INVITABLE' });
    expect(res.body).not.toContain('taken@example.com');

    const capped = harness({ repo: { inviteCounterparty: async () => { throw new InviteError(INVITE_RATE_LIMITED); } } });
    const r2 = await call(capped.deps, 'POST', '/v1/counterparties/invite', { email: 'a@b.co', name: 'A', role: 'SELLER' });
    expect(r2.statusCode).toBe(429);
    expect(r2.json().code).toBe('INVITE_RATE_LIMITED');
  });

  it('refuses a bad email, a missing name and an unknown role', async () => {
    const h = harness();
    expect((await call(h.deps, 'POST', '/v1/counterparties/invite', { email: 'nope', name: 'A', role: 'SELLER' })).statusCode).toBe(400);
    expect((await call(h.deps, 'POST', '/v1/counterparties/invite', { email: 'a@b.co', role: 'SELLER' })).statusCode).toBe(400);
    expect((await call(h.deps, 'POST', '/v1/counterparties/invite', { email: 'a@b.co', name: 'A', role: 'INSPECTOR' })).statusCode).toBe(400);
    expect(h.calls).toEqual([]);
  });
});

describe('POST /v1/sellers/invite (the seller alias)', () => {
  it('answers userId, name, email and emailQueued, never the link', async () => {
    const h = harness();
    const res = await call(h.deps, 'POST', '/v1/sellers/invite', { email: 'ada@example.com', name: 'Ada', productTypes: ['steel', 3] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: THEM, name: 'Ada', email: 'ada@example.com', emailQueued: false });
    expect(h.calls[0][1]).toMatchObject({ role: 'SELLER', productTypes: ['steel'] });
  });

  it('still answers a non-buyer with the old 403', async () => {
    const h = harness({ user: { party: 'SELLER' } });
    const res = await call(h.deps, 'POST', '/v1/sellers/invite', { email: 'ada@example.com', name: 'Ada' });
    expect(res.statusCode).toBe(403);
    expect(res.json().error).toBe('only buyers can invite sellers');
  });
});

describe('POST /v1/counterparties/lookup', () => {
  it('answers the repository verdict for a normalised email', async () => {
    const h = harness();
    const res = await call(h.deps, 'POST', '/v1/counterparties/lookup', { email: 'ADA@example.com', role: 'SELLER' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ kind: 'invitable' });
    expect(h.calls).toEqual([['lookup', ME, 'ada@example.com']]);
  });

  it('answers a visible contact as the contact', async () => {
    const contact = { userId: THEM, name: 'Acme', mode: 'PUBLIC' };
    const h = harness({ repo: { lookupCounterparty: async () => ({ kind: 'contact', contact }) } });
    expect((await call(h.deps, 'POST', '/v1/counterparties/lookup', { email: 'a@b.co', role: 'SELLER' })).json()).toEqual({ kind: 'contact', contact });
  });

  it('refuses with the one not-invitable reply', async () => {
    const h = harness({ repo: { lookupCounterparty: async () => ({ kind: 'refused' }) } });
    const res = await call(h.deps, 'POST', '/v1/counterparties/lookup', { email: 'op@settlx.co', role: 'SELLER' });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: NOT_INVITABLE.message, code: 'COUNTERPARTY_NOT_INVITABLE' });
  });

  it('is for customers only, and checks the email and role', async () => {
    expect((await call(harness({ user: null }).deps, 'POST', '/v1/counterparties/lookup', { email: 'a@b.co', role: 'SELLER' })).statusCode).toBe(403);
    expect((await call(harness().deps, 'POST', '/v1/counterparties/lookup', { email: 'x', role: 'SELLER' })).statusCode).toBe(400);
    expect((await call(harness().deps, 'POST', '/v1/counterparties/lookup', { email: 'a@b.co', role: 'X' })).statusCode).toBe(400);
  });
});

describe('POST /v1/counterparties/invite/:userId/resend', () => {
  it('resends the caller own invitation', async () => {
    const h = harness();
    const res = await call(h.deps, 'POST', `/v1/counterparties/invite/${THEM}/resend`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ userId: THEM, emailQueued: true, expiresAt: EXPIRES.toISOString(), resendsLeft: 2 });
    expect(res.body).not.toContain('tok2');
    expect(h.calls).toEqual([['resend', ME, THEM]]);
  });

  it('says when nothing could be queued yet (no deal names the invitee)', async () => {
    const h = harness({ repo: { resendInvite: async () => ({ token: 'tok2', userId: THEM, expiresAt: EXPIRES, resendCount: 1, emailQueued: false }) } });
    expect((await call(h.deps, 'POST', `/v1/counterparties/invite/${THEM}/resend`)).json().emailQueued).toBe(false);
  });

  it('carries devLink only in capture mode', async () => {
    const h = harness({ mailTransport: 'capture' });
    expect((await call(h.deps, 'POST', `/v1/counterparties/invite/${THEM}/resend`)).json().devLink).toBe('https://app.example/register#token=tok2');
  });

  it('answers a refusal with its code', async () => {
    const h = harness({ repo: { resendInvite: async () => { throw new InviteError(RESEND_TOO_SOON); } } });
    const res = await call(h.deps, 'POST', `/v1/counterparties/invite/${THEM}/resend`);
    expect(res.statusCode).toBe(429);
    expect(res.json().code).toBe('INVITE_RESEND_TOO_SOON');
  });

  it('refuses a malformed user id as not found', async () => {
    const res = await call(harness().deps, 'POST', '/v1/counterparties/invite/nope/resend');
    expect(res.statusCode).toBe(404);
    expect(res.json().code).toBe('INVITE_NOT_FOUND');
  });
});

describe('the invitee side', () => {
  it('POST /v1/counterparties/invite/view shows who invited them, the token in the body', async () => {
    const h = harness();
    const res = await call(h.deps, 'POST', '/v1/counterparties/invite/view', { token: 'good' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ email: 'ada@example.com', name: 'Ada', inviterName: 'Acme', role: 'SELLER', cryptoOnly: false });
  });

  it('POST /v1/counterparties/invite/view says a secure invitation is crypto only, as a boolean and not the mode', async () => {
    const res = await call(harness().deps, 'POST', '/v1/counterparties/invite/view', { token: 'secure' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ email: 'ada@example.com', name: 'Ada', inviterName: 'Acme', role: 'SELLER', dealRef: 'SX-1', cryptoOnly: true });
    expect(res.body).not.toMatch(/SECURE|PUBLIC|forMode/);
  });

  it('answers an unknown, used or expired token, and a missing or non-string one, with the one reply', async () => {
    const h = harness();
    for (const payload of [{ token: 'bad' }, {}, { token: 42 }, { token: ['good'] }, undefined]) {
      const res = await call(h.deps, 'POST', '/v1/counterparties/invite/view', payload);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: INVALID_INVITE_MESSAGE, code: 'INVITE_INVALID' });
    }
  });

  it('the token never travels in a URL: the GET views are gone', async () => {
    for (const url of ['/v1/counterparties/invite/good', '/v1/sellers/invite/good']) {
      const res = await call(harness().deps, 'GET', url);
      expect(res.statusCode).toBe(404);
      expect(res.body).not.toContain('ada@example.com');
    }
  });

  it('POST /v1/counterparties/accept creates the account with its rails and signs it in', async () => {
    const h = harness({ user: null });
    const res = await call(h.deps, 'POST', '/v1/counterparties/accept', { token: 'good', password: 'longenough', rails: 'both' });
    expect(res.statusCode).toBe(200);
    expect(h.calls.map((c) => c[0])).toEqual(['inviteForAccept', 'hash', 'accept', 'completeLogin']);
    expect(h.calls[2]).toEqual(['accept', 'good', 'hash(longenough)', 'BOTH']);
    expect(h.calls[3]).toEqual(['completeLogin', {
      id: 'cust-1', kind: 'CUSTOMER', userId: THEM,
      claims: { sub: 'cust-1', role: 'CUSTOMER', userId: THEM, party: 'SELLER', email: 'ada@example.com', displayName: 'Ada' },
    }, { dealId: 'deal-1' }]);
    expect(res.json()).toMatchObject({ role: 'CUSTOMER', party: 'SELLER', dealId: 'deal-1' });
  });

  it('accept defaults the rails to crypto and refuses unknown rails and short passwords', async () => {
    const h = harness({ user: null });
    await call(h.deps, 'POST', '/v1/counterparties/accept', { token: 'good', password: 'longenough' });
    expect(h.calls.find((c) => c[0] === 'accept')![3]).toBe('CRYPTO');
    expect((await call(h.deps, 'POST', '/v1/counterparties/accept', { token: 'good', password: 'longenough', rails: 'GOLD' })).statusCode).toBe(400);
    expect((await call(h.deps, 'POST', '/v1/counterparties/accept', { token: 'good', password: 'short' })).statusCode).toBe(400);
  });

  it('refuses a bad, used or expired token with one reply, before hashing the password', async () => {
    const h = harness({ user: null });
    const res = await call(h.deps, 'POST', '/v1/counterparties/accept', { token: 'bad', password: 'longenough' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: INVALID_INVITE_MESSAGE, code: 'INVITE_INVALID' });
    expect(h.calls.map((c) => c[0])).toEqual(['inviteForAccept']);
  });

  it('refuses fiat on a secure invitation before hashing', async () => {
    const h = harness({ user: null });
    const res = await call(h.deps, 'POST', '/v1/counterparties/accept', { token: 'secure', password: 'longenough', rails: 'FIAT' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toMatch(/crypto only/);
    expect(h.calls.map((c) => c[0])).toEqual(['inviteForAccept']);
  });

  it('a refusal raised inside the accept is the same one reply; any other failure is a 500 without its message', async () => {
    const raced = harness({ user: null, repo: { acceptInvite: async () => { throw new AcceptRefused(INVALID_INVITE_MESSAGE); } } });
    expect((await call(raced.deps, 'POST', '/v1/counterparties/accept', { token: 'good', password: 'longenough' })).json()).toEqual({ error: INVALID_INVITE_MESSAGE, code: 'INVITE_INVALID' });
    const broken = harness({ user: null, repo: { acceptInvite: async () => { throw new Error('connection to 10.0.0.5 refused'); } } });
    const res = await call(broken.deps, 'POST', '/v1/counterparties/accept', { token: 'good', password: 'longenough' });
    expect(res.statusCode).toBe(500);
    expect(res.body).not.toContain('10.0.0.5');
  });

  it('POST /v1/sellers/register still answers ok and the email, and now the session', async () => {
    const h = harness({ user: null });
    const res = await call(h.deps, 'POST', '/v1/sellers/register', { token: 'good', password: 'longenough' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true, email: 'ada@example.com', role: 'CUSTOMER', userId: THEM });
    expect(h.calls.find((c) => c[0] === 'accept')![3]).toBe('CRYPTO');
    expect((await call(h.deps, 'POST', '/v1/sellers/register', { token: 'good', password: 'short' })).json()).toEqual({ error: 'password too short' });
    expect((await call(h.deps, 'POST', '/v1/sellers/register', { token: 'bad', password: 'longenough' })).json()).toEqual({ error: INVALID_INVITE_MESSAGE, code: 'INVITE_INVALID' });
  });
});

describe('rate limits', () => {
  /** One app with the plugin as server.ts registers it (global: false), so each route's own limit applies. */
  async function limited(deps: CounterpartyRouteDeps) {
    const app = Fastify();
    await app.register(rateLimit, { global: false });
    registerCounterpartyRoutes(app, deps);
    await app.ready();
    return app;
  }
  const OTHER = '1a9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c92';

  it('the two invitation routes share one budget per signed-in user', async () => {
    const app = await limited(harness().deps);
    const max = COUNTERPARTY_RATE_LIMITS.invite.max;
    const routes = [
      ['/v1/counterparties/invite', { email: 'a@b.co', name: 'A', role: 'SELLER' }],
      ['/v1/sellers/invite', { email: 'a@b.co', name: 'A' }],
    ] as const;
    for (let i = 0; i < max; i++) {
      const [url, payload] = routes[i % 2];
      expect((await app.inject({ method: 'POST', url, payload })).statusCode).not.toBe(429);
    }
    for (const [url, payload] of routes) {
      const over = await app.inject({ method: 'POST', url, payload });
      expect(over.statusCode).toBe(429);
      expect(over.json().code).not.toBe('INVITE_RATE_LIMITED');
    }
    // Another user from the same address has their own budget.
    expect((await app.inject({ method: 'POST', url: routes[1][0], payload: routes[1][1], headers: { 'x-user': OTHER } })).statusCode).not.toBe(429);
    await app.close();
  });

  it.each([
    ['POST', `/v1/counterparties/invite/${THEM}/resend`, undefined, 'resend'],
    ['POST', '/v1/counterparties/lookup', { email: 'a@b.co', role: 'SELLER' }, 'lookup'],
  ] as const)('%s %s is limited per signed-in user', async (method, url, payload, which) => {
    const app = await limited(harness().deps);
    const max = COUNTERPARTY_RATE_LIMITS[which].rateLimit.max;
    for (let i = 0; i < max; i++) {
      expect((await app.inject({ method, url, payload: payload as any })).statusCode).not.toBe(429);
    }
    const over = await app.inject({ method, url, payload: payload as any });
    expect(over.statusCode).toBe(429);
    expect(over.json().code).not.toBe('INVITE_RATE_LIMITED');
    expect((await app.inject({ method, url, payload: payload as any, headers: { 'x-user': OTHER } })).statusCode).not.toBe(429);
    await app.close();
  });

  it.each([
    ['POST', '/v1/counterparties/accept', { token: 'bad', password: 'longenough' }],
    ['POST', '/v1/sellers/register', { token: 'bad', password: 'longenough' }],
  ] as const)('%s %s is limited like self-registration', async (method, url, payload) => {
    const app = await limited(harness({ user: null }).deps);
    const max = COUNTERPARTY_RATE_LIMITS.accept.rateLimit.max;
    expect(max).toBe(5);
    for (let i = 0; i < max; i++) {
      expect((await app.inject({ method, url, payload: payload as any })).statusCode).not.toBe(429);
    }
    expect((await app.inject({ method, url, payload: payload as any })).statusCode).toBe(429);
    await app.close();
  });

  it('POST /v1/counterparties/invite/view tolerates a person reloading, and still stops guessing', async () => {
    const { max, timeWindow } = COUNTERPARTY_RATE_LIMITS.view.rateLimit;
    expect(max).toBe(30);
    expect(timeWindow).toBe('15 minutes');
    const app = await limited(harness({ user: null }).deps);
    const view = () => app.inject({ method: 'POST', url: '/v1/counterparties/invite/view', payload: { token: 'good' } });
    for (let i = 0; i < max; i++) expect((await view()).statusCode).toBe(200);
    expect((await view()).statusCode).toBe(429);
    await app.close();
  });

  it('viewing the invitation, however often, never uses up the accept', async () => {
    const app = await limited(harness({ user: null }).deps);
    for (let i = 0; i < 40; i++) await app.inject({ method: 'POST', url: '/v1/counterparties/invite/view', payload: { token: 'good' } });
    const res = await app.inject({ method: 'POST', url: '/v1/counterparties/accept', payload: { token: 'good', password: 'longenough' } });
    expect(res.statusCode).toBe(200);
    await app.close();
  });
});
