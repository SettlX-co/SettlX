import type { FastifyInstance } from 'fastify';
import type { DealRepository } from '../deal.repository';
import { UUID_RE } from '../modes-guards';
import {
  AcceptRefused, INVALID_INVITE_MESSAGE, INVITE_NOT_FOUND, InviteError, MAX_RESENDS, NOT_INVITABLE, acceptRails,
  inviteLink, inviteRoleRefusal, normaliseInviteEmail, parseInviteRole, type InviteRole,
} from './invites';
import type { MailTransport } from '../mail/sender';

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
  /** Where the register page lives: links are `${appOrigin}/register#token=…`. */
  appOrigin: string;
  /** mailConfig(env).transport: only under 'capture' (the devnet) do the replies carry the link, as `devLink`. */
  mailTransport: MailTransport;
}

/** The signed-in user's bucket, run after requireAuth (the preHandler hook), so it is never only the IP. */
const perUser = (req: any) => (req.user?.userId ? `user:${req.user.userId}` : req.user?.sub ? `sub:${req.user.sub}` : `ip:${req.ip}`);

/**
 * The routes' rate limits (@fastify/rate-limit, registered `global: false` in server.ts, so a route opts in by its
 * `config`, and each route's `config` limit has a store of its own). The authenticated ones are keyed per signed-in
 * user, not per IP: behind a proxy every user shares one IP, and one user may use many.
 *
 * - invite: the two invitation routes (POST /v1/counterparties/invite and its alias POST /v1/sellers/invite) answer
 *   whether an address is invitable as surely as the lookup does, so they share ONE budget per user, tighter than the
 *   lookup's. They take it through one handler made with `app.rateLimit` (one store), not a `config` each.
 * - resend: by user id, not by address, so it reveals nothing about an address; its own budget.
 * - view: the public token views. A person reloads the register page, and several invitees may share an address
 *   (an office NAT), so 30 per 15 minutes per IP; that is still nothing against guessing a 192-bit token.
 * - accept: the public accepts hash a password and create an account, so they are limited like
 *   self-registration: 5 an hour per IP. Each route's limit is its own: viewing the invitation never uses up the
 *   accept.
 */
export const COUNTERPARTY_RATE_LIMITS = {
  lookup: { rateLimit: { max: 30, timeWindow: '15 minutes', hook: 'preHandler' as const, keyGenerator: perUser } },
  invite: { max: 20, timeWindow: '15 minutes', keyGenerator: perUser },
  resend: { rateLimit: { max: 20, timeWindow: '15 minutes', hook: 'preHandler' as const, keyGenerator: perUser } },
  view: { rateLimit: { max: 30, timeWindow: '15 minutes', keyGenerator: (req: any) => req.ip } },
  accept: { rateLimit: { max: 5, timeWindow: '1 hour', keyGenerator: (req: any) => req.ip } },
};

const MIN_PASSWORD_LENGTH = 8;

/** An InviteError as its reply; anything else is not ours to answer. */
function sendInviteError(reply: any, e: unknown) {
  if (e instanceof InviteError) return reply.code(e.status).send({ error: e.message, code: e.code });
  throw e;
}

/**
 * A dead invitation link: one reply, whatever made it dead. The code lets the register page say it in the reader's
 * language; it tells nothing the sentence does not.
 */
const invalidInvite = (reply: any, status: 400 | 404) =>
  reply.code(status).send({ error: INVALID_INVITE_MESSAGE, code: 'INVITE_INVALID' });

const notInvitable = (reply: any) => reply.code(NOT_INVITABLE.status).send({ error: NOT_INVITABLE.message, code: 'COUNTERPARTY_NOT_INVITABLE' });

/**
 * Inviting a counterparty by email (docs/superpowers/specs/2026-11-26-invite-by-email-design.md): the picker's lookup,
 * the invitation of a SELLER or a BUYER, its resend, and the invitee's side (the token's view and the accept, which
 * signs them in). The old seller routes stay as aliases. No reply, log or audit row here holds an address the caller
 * did not type themself. The invitation email is queued by the repository: when the first deal naming the invitee
 * exists (DealRepository.create), at invite time for an invitation no deal can name yet (a BUYER, a secure inviter's
 * seller), and at once on a resend or re-invite.
 */
export function registerCounterpartyRoutes(app: FastifyInstance, d: CounterpartyRouteDeps) {
  const { repo } = d;
  /**
   * The link is the invitee's credential (its holder opens the account), so a reply to the inviter never carries it:
   * the invitee gets it by email. Only when the engine captures mail instead of sending it (the devnet) does the reply
   * carry it, as `devLink`, so the devnet can be driven without a mailbox.
   */
  const devLink = (token: string) => (d.mailTransport === 'capture' ? { devLink: inviteLink(d.appOrigin, token) } : {});

  // One budget for both invitation routes (m-1). The plugin's decorator exists once the plugin has loaded, which is
  // after this runs in server.ts, so the shared handler is made on the first request; without the plugin the routes
  // refuse to run rather than go unlimited.
  let inviteLimiter: ((req: any, reply: any) => Promise<unknown>) | null = null;
  const inviteBudget = async (req: any, reply: any) => {
    if (!inviteLimiter) {
      const make = (app as any).rateLimit;
      if (typeof make !== 'function') throw new Error('@fastify/rate-limit is not registered');
      inviteLimiter = make(COUNTERPARTY_RATE_LIMITS.invite) as (req: any, reply: any) => Promise<unknown>;
    }
    return inviteLimiter(req, reply);
  };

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
      // Returned to the inviter's UI, never the link. The email went out now (a BUYER, a secure inviter's seller, a
      // re-invite) or goes out with the first deal naming the invitee (a plain seller): emailQueued says which.
      return reply.send({ userId: inv.userId, name: inv.name, email: inv.email, emailQueued: !!(inv as any).emailQueued, ...devLink(inv.token) });
    } catch (e) {
      return sendInviteError(reply, e);
    }
  }

  // A buyer or a trader invites a seller (a supplier); only a trader invites a buyer (D3).
  app.post('/v1/counterparties/invite', { preHandler: [d.requireAuth, inviteBudget] }, async (req, reply) => {
    const role = parseInviteRole((req.body as any)?.role);
    if (!role) return reply.code(400).send({ error: 'role must be SELLER or BUYER' });
    return invite(req, reply, role);
  });

  // The old seller invitation: role SELLER. Its body is userId, name, email and emailQueued: no link any more (D3).
  app.post('/v1/sellers/invite', { preHandler: [d.requireAuth, inviteBudget] }, async (req, reply) => invite(req, reply, 'SELLER'));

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

  // The inviter resends their invitation (D7): a new link, the old one void, emailed to the invitee at once.
  app.post('/v1/counterparties/invite/:userId/resend', { preHandler: d.requireAuth, config: COUNTERPARTY_RATE_LIMITS.resend }, async (req, reply) => {
    const u = (req as any).user;
    const { userId } = req.params as any;
    if (u?.role !== 'CUSTOMER' || !u.userId || !UUID_RE.test(String(userId))) {
      return reply.code(INVITE_NOT_FOUND.status).send({ error: INVITE_NOT_FOUND.message, code: 'INVITE_NOT_FOUND' });
    }
    try {
      const out = await repo.resendInvite(u.userId, userId);
      // The new link goes to the invitee by email; the inviter never gets a live one.
      return reply.send({
        userId: out.userId, emailQueued: !!out.emailQueued, expiresAt: out.expiresAt,
        resendsLeft: Math.max(0, MAX_RESENDS - out.resendCount), ...devLink(out.token),
      });
    } catch (e) {
      return sendInviteError(reply, e);
    }
  });

  // Public: what the register page shows the holder of the token (D6, D9). A POST with the token in the body, never
  // a GET with it in the path: a URL is logged (the engine's request log, any proxy's), and the token is a live
  // credential until it is used. An unknown, used, revoked or expired token, or none, is the one 404.
  app.post('/v1/counterparties/invite/view', { config: COUNTERPARTY_RATE_LIMITS.view }, async (req, reply) => {
    const token = (req.body as any)?.token;
    const view = typeof token === 'string' && token ? await repo.inviteView(token) : null;
    if (!view) return invalidInvite(reply, 404);
    const { dealRef, ...rest } = view;
    return reply.send(dealRef ? { ...rest, dealRef } : rest);
  });

  /**
   * Opens the invited account and signs it in, the session exactly as /v1/auth/register issues it. The token is
   * checked before the password is hashed, so a dead token costs no bcrypt; an unknown, used, revoked or expired
   * token is one reply. Any other failure is a 500 that carries none of its message.
   */
  async function accept(reply: any, token: string, password: string, rails: unknown, extra: Record<string, unknown>) {
    let out: Awaited<ReturnType<DealRepository['acceptInvite']>>;
    const pending = await repo.inviteForAccept(token);
    if (!pending) return invalidInvite(reply, 400);
    const chosen = acceptRails(rails, pending.forMode);
    if ('error' in chosen) return reply.code(400).send({ error: chosen.error });
    try {
      out = await repo.acceptInvite(token, await d.hashPassword(password), chosen.rails);
    } catch (e) {
      if (e instanceof AcceptRefused) {
        return e.message === INVALID_INVITE_MESSAGE ? invalidInvite(reply, 400) : reply.code(400).send({ error: e.message });
      }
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
  app.post('/v1/counterparties/accept', { config: COUNTERPARTY_RATE_LIMITS.accept }, async (req, reply) => {
    const { token, password, rails } = (req.body as any) ?? {};
    if (!token || !password) return reply.code(400).send({ error: 'token and password required' });
    if (String(password).length < MIN_PASSWORD_LENGTH) {
      return reply.code(400).send({ error: `password must be at least ${MIN_PASSWORD_LENGTH} characters` });
    }
    return accept(reply, String(token), String(password), rails, {});
  });

  // Public, kept: the old register page. Answers ok and the email as before, and now the session too.
  app.post('/v1/sellers/register', { config: COUNTERPARTY_RATE_LIMITS.accept }, async (req, reply) => {
    const { token, password } = (req.body as any) ?? {};
    if (!token || !password) return reply.code(400).send({ error: 'token and password required' });
    if (String(password).length < MIN_PASSWORD_LENGTH) return reply.code(400).send({ error: 'password too short' });
    return accept(reply, String(token), String(password), undefined, { ok: true });
  });
}
