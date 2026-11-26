import type { FastifyInstance } from 'fastify';
import type { DealRepository } from '../deal.repository';
import { UUID_RE } from '../modes-guards';
import {
  AcceptRefused, INVALID_INVITE_MESSAGE, INVITE_NOT_FOUND, InviteError, MAX_RESENDS, NOT_INVITABLE, acceptRails,
  inviteRoleRefusal, normaliseInviteEmail, parseInviteRole, type InviteRole,
} from './invites';

type Guard = (req: any, reply: any) => Promise<any>;

/** The session subject server.ts completeLogin signs. */
export interface LoginSubject {
  id: string; kind: 'OPERATOR' | 'CUSTOMER'; claims: Record<string, unknown>; userId: string;
}

/**
 * What the counterparty invitation routes take from server.ts. Tests hand in fakes (routes.test.ts), so the
 * repository is typed loosely there.
 */
export interface CounterpartyRouteDeps {
  repo: DealRepository;
  requireAuth: Guard;
  /** server.ts actsAs: whether the session acts as `want` (its party, or a trader on the other side). */
  actsAs: (u: any, want: 'BUYER' | 'SELLER') => Promise<boolean>;
  /** server.ts completeLogin: the session exactly as /v1/auth/register issues it; `extra` joins the reply only. */
  completeLogin: (reply: any, subject: LoginSubject, extra?: Record<string, unknown>) => Promise<unknown>;
  hashPassword: (password: string) => Promise<string>;
  /** Where the register page lives: links are `${appOrigin}/register?token=…`. */
  appOrigin: string;
}

/** The signed-in user's bucket, run after requireAuth (the preHandler hook), so it is never only the IP. */
const perUser = (req: any) => (req.user?.userId ? `user:${req.user.userId}` : req.user?.sub ? `sub:${req.user.sub}` : `ip:${req.ip}`);

/**
 * The routes' rate limits (@fastify/rate-limit, registered `global: false` in server.ts, so a route opts in by its
 * `config`). The authenticated ones are keyed per signed-in user, not per IP: behind a proxy every user shares one
 * IP, and one user may use many. The invitation routes answer whether an address is invitable as surely as the
 * lookup does, so they are limited at least as tightly. The public ones (the token view and the accept, which hashes
 * a password and creates an account) are limited like self-registration: 5 an hour per IP.
 */
export const COUNTERPARTY_RATE_LIMITS = {
  lookup: { rateLimit: { max: 30, timeWindow: '15 minutes', hook: 'preHandler' as const, keyGenerator: perUser } },
  invite: { rateLimit: { max: 20, timeWindow: '15 minutes', hook: 'preHandler' as const, keyGenerator: perUser } },
  public: { rateLimit: { max: 5, timeWindow: '1 hour', keyGenerator: (req: any) => req.ip } },
};

const MIN_PASSWORD_LENGTH = 8;

/** An InviteError as its reply; anything else is not ours to answer. */
function sendInviteError(reply: any, e: unknown) {
  if (e instanceof InviteError) return reply.code(e.status).send({ error: e.message, code: e.code });
  throw e;
}

const notInvitable = (reply: any) => reply.code(NOT_INVITABLE.status).send({ error: NOT_INVITABLE.message, code: 'COUNTERPARTY_NOT_INVITABLE' });

/**
 * Inviting a counterparty by email (docs/superpowers/specs/2026-11-26-invite-by-email-design.md): the picker's lookup,
 * the invitation of a SELLER or a BUYER, its resend, and the invitee's side (the token's view and the accept, which
 * signs them in). The old seller routes stay as aliases. No reply, log or audit row here holds an address the caller
 * did not type themself; nothing is emailed here (the email goes out when the first deal naming the invitee exists).
 */
export function registerCounterpartyRoutes(app: FastifyInstance, d: CounterpartyRouteDeps) {
  const { repo } = d;
  const link = (token: string) => `${d.appOrigin}/register?token=${token}`;

  /** The shared invitation: the role checks, the repository, the reply. `role` was parsed by the caller. */
  async function invite(req: any, reply: any, role: InviteRole) {
    const u = req.user;
    const inviter = u?.role === 'CUSTOMER' && u.userId ? await repo.customerByUserId(u.userId) : null;
    const trader = !!inviter?.trader;
    const refusal = inviteRoleRefusal({ role, actsAsBuyer: await d.actsAs(u, 'BUYER'), trader });
    if (refusal) return reply.code(refusal.status).send(refusal.code ? { error: refusal.message, code: refusal.code } : { error: refusal.message });

    const { email: emailIn, name: nameIn, productTypes } = req.body ?? {};
    if (!emailIn || !nameIn) return reply.code(400).send({ error: 'email and name required' });
    const email = normaliseInviteEmail(emailIn);
    if (!email) return reply.code(400).send({ error: 'that does not look like an email address' });
    const name = String(nameIn).trim().slice(0, 120);
    if (!name) return reply.code(400).send({ error: 'email and name required' });

    // Platform modes: the invitee registers public. A secure inviter's invitation is recorded as one for secure
    // dealing, so both sides see it waiting for SettlX to make the invitee secure.
    try {
      const inv = await repo.inviteCounterparty({
        email, name, role, invitedBy: u.userId, forMode: inviter?.mode,
        productTypes: Array.isArray(productTypes) ? productTypes.filter((p: unknown) => typeof p === 'string') : undefined,
      });
      // Returned to the inviter's UI; the invitation email itself is queued when the deal naming the invitee exists.
      return reply.send({ userId: inv.userId, name: inv.name, email: inv.email, link: link(inv.token), emailQueued: false });
    } catch (e) {
      return sendInviteError(reply, e);
    }
  }

  // A buyer or a trader invites a seller (a supplier); only a trader invites a buyer (D3).
  app.post('/v1/counterparties/invite', { preHandler: d.requireAuth, config: COUNTERPARTY_RATE_LIMITS.invite }, async (req, reply) => {
    const role = parseInviteRole((req.body as any)?.role);
    if (!role) return reply.code(400).send({ error: 'role must be SELLER or BUYER' });
    return invite(req, reply, role);
  });

  // The old seller invitation: role SELLER, the same body as before plus emailQueued.
  app.post('/v1/sellers/invite', { preHandler: d.requireAuth, config: COUNTERPARTY_RATE_LIMITS.invite }, async (req, reply) => invite(req, reply, 'SELLER'));

  // Typing an email in the counterparty picker (D2). A POST, so the address is never in a URL; rate limited.
  app.post('/v1/counterparties/lookup', { preHandler: d.requireAuth, config: COUNTERPARTY_RATE_LIMITS.lookup }, async (req, reply) => {
    const u = (req as any).user;
    if (u?.role !== 'CUSTOMER' || !u.userId) return reply.code(403).send({ error: 'only a customer looks up a counterparty' });
    const { email: emailIn, role } = (req.body as any) ?? {};
    const email = normaliseInviteEmail(emailIn);
    if (!email) return reply.code(400).send({ error: 'that does not look like an email address' });
    if (!parseInviteRole(role)) return reply.code(400).send({ error: 'role must be SELLER or BUYER' });
    const out = await repo.lookupCounterparty(u.userId, email);
    if (out.kind === 'refused') return notInvitable(reply);
    return reply.send(out);
  });

  // The inviter resends their invitation (D7): a new link, the old one void.
  app.post('/v1/counterparties/invite/:userId/resend', { preHandler: d.requireAuth, config: COUNTERPARTY_RATE_LIMITS.invite }, async (req, reply) => {
    const u = (req as any).user;
    const { userId } = req.params as any;
    if (u?.role !== 'CUSTOMER' || !u.userId || !UUID_RE.test(String(userId))) {
      return reply.code(INVITE_NOT_FOUND.status).send({ error: INVITE_NOT_FOUND.message, code: 'INVITE_NOT_FOUND' });
    }
    try {
      const out = await repo.resendInvite(u.userId, userId);
      return reply.send({
        userId: out.userId, link: link(out.token), emailQueued: false, expiresAt: out.expiresAt,
        resendsLeft: Math.max(0, MAX_RESENDS - out.resendCount),
      });
    } catch (e) {
      return sendInviteError(reply, e);
    }
  });

  // Public: what the register page shows the holder of the token (D6, D9).
  app.get('/v1/counterparties/invite/:token', { config: COUNTERPARTY_RATE_LIMITS.public }, async (req, reply) => {
    const view = await repo.inviteView(String((req.params as any).token));
    if (!view) return reply.code(404).send({ error: INVALID_INVITE_MESSAGE });
    const { dealRef, ...rest } = view;
    return reply.send(dealRef ? { ...rest, dealRef } : rest);
  });

  // Public, kept: validate a token for the old register page.
  app.get('/v1/sellers/invite/:token', { config: COUNTERPARTY_RATE_LIMITS.public }, async (req, reply) => {
    const inv: any = await repo.getInvite((req.params as any).token);
    if (!inv || inv.status !== 'PENDING' || new Date(inv.expiresAt) < new Date()) {
      return reply.code(404).send({ error: 'invalid or expired invite' });
    }
    return reply.send({ email: inv.email, name: inv.name });
  });

  /**
   * Opens the invited account and signs it in, the session exactly as /v1/auth/register issues it. The token is
   * checked before the password is hashed, so a dead token costs no bcrypt; an unknown, used, revoked or expired
   * token is one reply. Any other failure is a 500 that carries none of its message.
   */
  async function accept(reply: any, token: string, password: string, rails: unknown, extra: Record<string, unknown>) {
    let out: Awaited<ReturnType<DealRepository['acceptInvite']>>;
    const pending = await repo.inviteForAccept(token);
    if (!pending) return reply.code(400).send({ error: INVALID_INVITE_MESSAGE });
    const chosen = acceptRails(rails, pending.forMode);
    if ('error' in chosen) return reply.code(400).send({ error: chosen.error });
    try {
      out = await repo.acceptInvite(token, await d.hashPassword(password), chosen.rails);
    } catch (e) {
      if (e instanceof AcceptRefused) return reply.code(400).send({ error: e.message });
      reply.log.error({ err: e }, 'invitation accept failed');
      return reply.code(500).send({ error: 'registration failed, please try again' });
    }
    return d.completeLogin(reply, {
      id: out.customerId,
      kind: 'CUSTOMER',
      userId: out.userId,
      claims: {
        sub: out.customerId, role: 'CUSTOMER', userId: out.userId,
        party: out.party, email: out.email, displayName: out.displayName,
      },
    }, { ...extra, ...(out.dealId ? { dealId: out.dealId } : {}) });
  }

  // Public: the invitee sets a password and the rails, and is signed in (D6).
  app.post('/v1/counterparties/accept', { config: COUNTERPARTY_RATE_LIMITS.public }, async (req, reply) => {
    const { token, password, rails } = (req.body as any) ?? {};
    if (!token || !password) return reply.code(400).send({ error: 'token and password required' });
    if (String(password).length < MIN_PASSWORD_LENGTH) {
      return reply.code(400).send({ error: `password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    }
    return accept(reply, String(token), String(password), rails, {});
  });

  // Public, kept: the old register page. Answers ok and the email as before, and now the session too.
  app.post('/v1/sellers/register', { config: COUNTERPARTY_RATE_LIMITS.public }, async (req, reply) => {
    const { token, password } = (req.body as any) ?? {};
    if (!token || !password) return reply.code(400).send({ error: 'token and password required' });
    if (String(password).length < MIN_PASSWORD_LENGTH) return reply.code(400).send({ error: 'password too short' });
    return accept(reply, String(token), String(password), undefined, { ok: true });
  });
}
