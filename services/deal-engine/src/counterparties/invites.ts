/**
 * The rules of inviting a counterparty by email (docs/superpowers/specs/2026-11-26-invite-by-email-design.md, D2, D3,
 * D7, D8): who may invite which role, when an address may be invited, the daily cap, resending, and the rails the
 * invitee registers with. Pure, so the repository and the routes take their decisions from here and the tests read
 * them without a database. No message here ever holds an address.
 */
import type { Rails } from '../modes';
import { parseRails } from '../modes-guards';

export type InviteRole = 'SELLER' | 'BUYER';

/** A refusal as the routes answer it. The `code` literals are what the error-code coverage test scrapes. */
export interface InviteRefusal { code: string; status: number; message: string }

/**
 * One reply for every address that cannot be invited: an operator, a customer the inviter cannot see, another
 * inviter's invitation. Telling them apart would let a customer enumerate accounts and staff by email.
 */
export const NOT_INVITABLE: InviteRefusal = { code: 'COUNTERPARTY_NOT_INVITABLE', status: 409, message: 'this address cannot be invited' };
export const INVITE_RATE_LIMITED: InviteRefusal = {
  code: 'INVITE_RATE_LIMITED', status: 429, message: 'you have sent the most invitations allowed in 24 hours, try again later',
};
export const RESEND_TOO_SOON: InviteRefusal = {
  code: 'INVITE_RESEND_TOO_SOON', status: 429, message: 'this invitation was sent less than 24 hours ago',
};
export const RESEND_LIMIT: InviteRefusal = {
  code: 'INVITE_RESEND_LIMIT', status: 409, message: 'this invitation has been resent the most times allowed',
};
export const INVITE_NOT_FOUND: InviteRefusal = { code: 'INVITE_NOT_FOUND', status: 404, message: 'no invitation of yours to resend' };
export const ONLY_TRADERS_INVITE_BUYERS: InviteRefusal = {
  code: 'ONLY_TRADERS_INVITE_BUYERS', status: 403, message: 'only a trader can invite a buyer',
};
/** The old seller route's refusal, kept word for word; it never had a code. */
export const ONLY_BUYERS_INVITE_SELLERS = { status: 403, message: 'only buyers can invite sellers' };

/** A refusal thrown by the repository; the routes answer `{ error: message, code }` with `status`. */
export class InviteError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(r: InviteRefusal) {
    super(r.message);
    this.code = r.code;
    this.status = r.status;
  }
}

/**
 * The one reply to an accept, and to the token view, for a token that is unknown, used, revoked, expired, or whose
 * address an account took meanwhile: the holder of a dead link learns nothing about why.
 */
export const INVALID_INVITE_MESSAGE = 'invalid or expired invite';

/** An accept refused for a reason its caller may be told (the message is safe to answer as is). */
export class AcceptRefused extends Error {}

export const INVITE_TTL_MS = 7 * 86_400_000;
export const INVITE_CAP = 20;
export const INVITE_CAP_WINDOW_MS = 86_400_000;
export const RESEND_GAP_MS = 86_400_000;
export const MAX_RESENDS = 3;

/** `SELLER` or `BUYER`, in any case; anything else is null. */
export function parseInviteRole(v: unknown): InviteRole | null {
  if (typeof v !== 'string') return null;
  const r = v.trim().toUpperCase();
  return r === 'SELLER' || r === 'BUYER' ? r : null;
}

/** The address trimmed and lower-cased, or null when it is not one (the same check as self-registration). */
export function normaliseInviteEmail(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const e = v.trim().toLowerCase();
  return /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e) ? e : null;
}

/**
 * Why this caller may not invite `role`, or null. A SELLER is invited by whoever acts as a buyer (a buyer, or a
 * trader on their purchase); a BUYER only by a trader, for their sale.
 */
export function inviteRoleRefusal(c: { role: InviteRole; actsAsBuyer: boolean; trader: boolean }): { status: number; message: string; code?: string } | null {
  if (c.role === 'BUYER') return c.trader ? null : ONLY_TRADERS_INVITE_BUYERS;
  return c.actsAsBuyer ? null : ONLY_BUYERS_INVITE_SELLERS;
}

/** An invitation's status as of `now`: a pending one past its expiry is EXPIRED, whatever the row still says. */
export function inviteStatus(inv: { status: string; expiresAt: Date | string }, now = new Date()): string {
  if (inv.status === 'PENDING' && new Date(inv.expiresAt).getTime() < now.getTime()) return 'EXPIRED';
  return inv.status;
}

/**
 * Whether an address that already has an invitation row may be invited again: by the same inviter, reused in place,
 * unless it was accepted (an account then exists). Another inviter's invitation, whatever its status, is not ours to take.
 */
export function existingInviteRefusal(inv: { invitedBy: string | null; status: string }, inviter: string): InviteRefusal | null {
  if (!inv.invitedBy || inv.invitedBy !== inviter) return NOT_INVITABLE;
  if (inv.status === 'ACCEPTED') return NOT_INVITABLE;
  return null;
}

/** Whether an inviter who created `createdInWindow` invitations in the last 24 hours has reached the cap. */
export function inviteCapReached(createdInWindow: number): boolean {
  return createdInWindow >= INVITE_CAP;
}

interface ResendState { resendCount: number; lastSentAt: Date | string | null; emailQueuedAt: Date | string | null; status: string }

/** When the invitation may next be resent: 24 hours after it was last sent, or now (null) if it never was. */
export function resendAvailableAt(inv: Pick<ResendState, 'lastSentAt' | 'emailQueuedAt'>): Date | null {
  const last = inv.lastSentAt ?? inv.emailQueuedAt;
  return last ? new Date(new Date(last).getTime() + RESEND_GAP_MS) : null;
}

/** The statuses an invitation may be reissued from (resent, or re-invited): anything but ACCEPTED. */
export const REISSUABLE = ['PENDING', 'EXPIRED', 'REVOKED'] as const;

/**
 * Why the invitation may not be reissued now, or null: a resend, and a re-invite of an address the inviter already
 * invited, which is the same thing. `status` is as `inviteStatus` reads it.
 */
export function resendRefusal(inv: ResendState, now = new Date()): InviteRefusal | null {
  if (!(REISSUABLE as readonly string[]).includes(inv.status)) return INVITE_NOT_FOUND;
  if (inv.resendCount >= MAX_RESENDS) return RESEND_LIMIT;
  const at = resendAvailableAt(inv);
  if (at && at.getTime() > now.getTime()) return RESEND_TOO_SOON;
  return null;
}

/**
 * The rails the invitee registers with: what they chose (FIAT, CRYPTO or BOTH, crypto when absent), as in
 * self-registration. An invitation for secure dealing opens an account that SettlX will make secure, and a secure
 * account deals in crypto only, so it takes crypto only.
 */
export function acceptRails(v: unknown, forMode: string | null | undefined): { rails: Rails } | { error: string } {
  const rails = v === undefined || v === null || v === '' ? 'CRYPTO' : parseRails(v);
  if (!rails) return { error: 'rails must be FIAT, CRYPTO or BOTH' };
  if (forMode === 'SECURE' && rails !== 'CRYPTO') return { error: 'an invitation for secure dealing deals in crypto only' };
  return { rails };
}

export type LookupResult<C> = { kind: 'contact'; contact: C } | { kind: 'invitable' } | { kind: 'refused' };

/**
 * What typing an email in the counterparty picker answers (D2). `visible` is the contact of that address among the
 * ones the viewer sees (contactsVisibleTo), if any. A customer the viewer sees is that contact; an operator, a
 * customer the viewer does not see, the viewer themself, or another inviter's invitation is refused; the viewer's
 * own invitation is its contact while the viewer still sees it, else it may be invited again (reused in place).
 */
export function classifyLookup<C>(i: {
  viewer: string; operator: boolean; customerUserId: string | null;
  invite: { invitedBy: string | null; status: string } | null; visible: C | undefined;
}): LookupResult<C> {
  if (i.operator) return { kind: 'refused' };
  if (i.customerUserId) {
    if (i.customerUserId === i.viewer || !i.visible) return { kind: 'refused' };
    return { kind: 'contact', contact: i.visible };
  }
  if (i.invite) {
    if (existingInviteRefusal(i.invite, i.viewer)) return { kind: 'refused' };
    return i.visible ? { kind: 'contact', contact: i.visible } : { kind: 'invitable' };
  }
  return { kind: 'invitable' };
}

/**
 * The invitation link: the register page on the app's origin, carrying the token (D4) in the fragment. A browser
 * never sends the fragment to a server, so no web server or engine access log holds the token; the register page
 * reads it from the location's hash.
 */
export function inviteLink(appOrigin: string, token: string): string {
  return `${appOrigin.replace(/\/+$/, '')}/register#token=${token}`;
}

/** What the inviter's deal view shows of a counterparty still invited (D7). No mode, address or token. */
export interface WaitingInvite { status: 'PENDING' | 'EXPIRED'; resendsLeft: number; resendAvailableAt?: string }

/**
 * The deal view's `counterpartyInvite` for `viewer`: only the inviter sees it, and only while the invitation is
 * PENDING or EXPIRED. `resendAvailableAt` is given while a resend is left and not yet allowed.
 */
export function waitingInviteView(
  inv: { invitedBy: string | null; status: string; expiresAt: Date | string; resendCount?: number | null;
    lastSentAt?: Date | string | null; emailQueuedAt?: Date | string | null } | null | undefined,
  viewer: string, now = new Date(),
): WaitingInvite | null {
  if (!inv || !inv.invitedBy || inv.invitedBy !== viewer) return null;
  const status = inviteStatus(inv, now);
  if (status !== 'PENDING' && status !== 'EXPIRED') return null;
  const resendsLeft = Math.max(0, MAX_RESENDS - (inv.resendCount ?? 0));
  const at = resendsLeft > 0 ? resendAvailableAt({ lastSentAt: inv.lastSentAt ?? null, emailQueuedAt: inv.emailQueuedAt ?? null }) : null;
  return at && at.getTime() > now.getTime()
    ? { status, resendsLeft, resendAvailableAt: at.toISOString() }
    : { status, resendsLeft };
}

/**
 * Whether the invitation is emailed when it is made, without a deal reference, rather than with the first deal
 * naming the invitee: no deal can name a trader's end buyer (a BUYER), nor a secure inviter's seller (their deal is
 * refused as SECURE_PENDING_FOR_SELLER), before they register. A plain seller's waits for the deal and its reference.
 */
export function emailedAtInvite(role: InviteRole, forMode: string | null | undefined): boolean {
  return role === 'BUYER' || forMode === 'SECURE';
}
