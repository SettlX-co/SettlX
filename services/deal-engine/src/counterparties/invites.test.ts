import {
  INVITE_CAP, MAX_RESENDS, NOT_INVITABLE, acceptRails, classifyLookup, existingInviteRefusal, inviteCapReached,
  inviteRoleRefusal, normaliseInviteEmail, parseInviteRole, resendAvailableAt, resendRefusal, REISSUABLE, inviteLink, waitingInviteView,
} from './invites';

const DAY = 86_400_000;
const NOW = new Date('2026-11-26T12:00:00Z');

describe('who may invite which role', () => {
  it('a buyer may invite a seller', () => {
    expect(inviteRoleRefusal({ role: 'SELLER', actsAsBuyer: true, trader: false })).toBeNull();
  });
  it('a trader may invite a seller and a buyer', () => {
    expect(inviteRoleRefusal({ role: 'SELLER', actsAsBuyer: true, trader: true })).toBeNull();
    expect(inviteRoleRefusal({ role: 'BUYER', actsAsBuyer: true, trader: true })).toBeNull();
  });
  it('a plain buyer may not invite a buyer', () => {
    expect(inviteRoleRefusal({ role: 'BUYER', actsAsBuyer: true, trader: false })).toMatchObject({ status: 403, code: 'ONLY_TRADERS_INVITE_BUYERS' });
  });
  it('a plain seller may invite neither', () => {
    expect(inviteRoleRefusal({ role: 'SELLER', actsAsBuyer: false, trader: false })).toMatchObject({ status: 403 });
    expect(inviteRoleRefusal({ role: 'BUYER', actsAsBuyer: false, trader: false })).toMatchObject({ status: 403, code: 'ONLY_TRADERS_INVITE_BUYERS' });
  });
});

describe('reading the request', () => {
  it('takes SELLER or BUYER in any case and nothing else', () => {
    expect(parseInviteRole('seller')).toBe('SELLER');
    expect(parseInviteRole(' BUYER ')).toBe('BUYER');
    expect(parseInviteRole('OPERATOR')).toBeNull();
    expect(parseInviteRole(undefined)).toBeNull();
  });
  it('normalises an email and refuses what is not one', () => {
    expect(normaliseInviteEmail('  Ada@Example.COM ')).toBe('ada@example.com');
    expect(normaliseInviteEmail('not-an-email')).toBeNull();
    expect(normaliseInviteEmail('a b@c.d')).toBeNull();
    expect(normaliseInviteEmail(42)).toBeNull();
  });
  it('rails default to crypto, and a secure invitation deals in crypto only', () => {
    expect(acceptRails(undefined, null)).toEqual({ rails: 'CRYPTO' });
    expect(acceptRails('', 'PUBLIC')).toEqual({ rails: 'CRYPTO' });
    expect(acceptRails('both', 'PUBLIC')).toEqual({ rails: 'BOTH' });
    expect(acceptRails('FIAT', 'SECURE')).toHaveProperty('error');
    expect(acceptRails('CRYPTO', 'SECURE')).toEqual({ rails: 'CRYPTO' });
    expect(acceptRails('GOLD', null)).toHaveProperty('error');
  });
});

describe('an address that already has an invitation', () => {
  it('is reused by the same inviter, refused for another', () => {
    expect(existingInviteRefusal({ invitedBy: 'me', status: 'PENDING' }, 'me')).toBeNull();
    expect(existingInviteRefusal({ invitedBy: 'me', status: 'EXPIRED' }, 'me')).toBeNull();
    expect(existingInviteRefusal({ invitedBy: 'me', status: 'REVOKED' }, 'me')).toBeNull();
    expect(existingInviteRefusal({ invitedBy: 'other', status: 'PENDING' }, 'me')).toBe(NOT_INVITABLE);
    expect(existingInviteRefusal({ invitedBy: null, status: 'PENDING' }, 'me')).toBe(NOT_INVITABLE);
    expect(existingInviteRefusal({ invitedBy: 'me', status: 'ACCEPTED' }, 'me')).toBe(NOT_INVITABLE);
  });
});

describe('the daily cap', () => {
  it('allows the 20th invitation and refuses the 21st', () => {
    expect(INVITE_CAP).toBe(20);
    expect(inviteCapReached(19)).toBe(false);
    expect(inviteCapReached(20)).toBe(true);
  });
});

describe('resending', () => {
  it('is allowed when nothing was sent yet', () => {
    expect(resendRefusal({ resendCount: 0, lastSentAt: null, emailQueuedAt: null, status: 'PENDING' }, NOW)).toBeNull();
  });
  it('waits 24 hours after the last send', () => {
    const inv = { resendCount: 0, lastSentAt: null, emailQueuedAt: new Date(NOW.getTime() - DAY + 60_000), status: 'PENDING' };
    expect(resendRefusal(inv, NOW)?.code).toBe('INVITE_RESEND_TOO_SOON');
    expect(resendAvailableAt(inv)?.getTime()).toBe(inv.emailQueuedAt.getTime() + DAY);
    expect(resendRefusal({ ...inv, emailQueuedAt: new Date(NOW.getTime() - DAY) }, NOW)).toBeNull();
    expect(resendRefusal({ ...inv, lastSentAt: new Date(NOW.getTime() - 1000), emailQueuedAt: new Date(0) }, NOW)?.code).toBe('INVITE_RESEND_TOO_SOON');
  });
  it('stops after three resends', () => {
    expect(MAX_RESENDS).toBe(3);
    expect(resendRefusal({ resendCount: 3, lastSentAt: new Date(0), emailQueuedAt: null, status: 'PENDING' }, NOW)?.code).toBe('INVITE_RESEND_LIMIT');
  });
  it('reissues a pending, expired or revoked invitation, never an accepted one', () => {
    expect(resendRefusal({ resendCount: 0, lastSentAt: null, emailQueuedAt: null, status: 'EXPIRED' }, NOW)).toBeNull();
    expect(resendRefusal({ resendCount: 0, lastSentAt: null, emailQueuedAt: null, status: 'REVOKED' }, NOW)).toBeNull();
    expect(resendRefusal({ resendCount: 0, lastSentAt: null, emailQueuedAt: null, status: 'ACCEPTED' }, NOW)?.code).toBe('INVITE_NOT_FOUND');
    expect(REISSUABLE).toEqual(['PENDING', 'EXPIRED', 'REVOKED']);
  });
});

describe('what a lookup answers', () => {
  const contact = { userId: 'u1', name: 'Acme' };
  it('an operator address is refused', () => {
    expect(classifyLookup({ viewer: 'me', operator: true, customerUserId: null, invite: null, visible: undefined })).toEqual({ kind: 'refused' });
  });
  it('a customer the viewer sees is the contact; one they do not is refused; the viewer is refused', () => {
    expect(classifyLookup({ viewer: 'me', operator: false, customerUserId: 'u1', invite: null, visible: contact })).toEqual({ kind: 'contact', contact });
    expect(classifyLookup({ viewer: 'me', operator: false, customerUserId: 'u1', invite: null, visible: undefined })).toEqual({ kind: 'refused' });
    expect(classifyLookup({ viewer: 'me', operator: false, customerUserId: 'me', invite: null, visible: contact })).toEqual({ kind: 'refused' });
  });
  it('the viewer own invitation is the contact, another inviter one is refused', () => {
    expect(classifyLookup({ viewer: 'me', operator: false, customerUserId: null, invite: { invitedBy: 'me', status: 'PENDING' }, visible: contact })).toEqual({ kind: 'contact', contact });
    expect(classifyLookup({ viewer: 'me', operator: false, customerUserId: null, invite: { invitedBy: 'me', status: 'EXPIRED' }, visible: undefined })).toEqual({ kind: 'invitable' });
    expect(classifyLookup({ viewer: 'me', operator: false, customerUserId: null, invite: { invitedBy: 'x', status: 'PENDING' }, visible: contact })).toEqual({ kind: 'refused' });
  });
  it('an unknown address is invitable', () => {
    expect(classifyLookup({ viewer: 'me', operator: false, customerUserId: null, invite: null, visible: undefined })).toEqual({ kind: 'invitable' });
  });
});

describe('the invitation link', () => {
  it('is the register page with the token, on the app origin', () => {
    expect(inviteLink('https://app.settlx.co', 'abc_-1')).toBe('https://app.settlx.co/register#token=abc_-1');
    expect(inviteLink('https://app.settlx.co/', 'abc')).toBe('https://app.settlx.co/register#token=abc');
  });
});

describe('what the inviter sees of a waiting counterparty on the deal (D7)', () => {
  const ME = 'me';
  const base = { invitedBy: ME, status: 'PENDING', expiresAt: new Date(NOW.getTime() + 3 * DAY), resendCount: 0, lastSentAt: null, emailQueuedAt: null, forMode: 'SECURE' };

  it('a pending invitation never mailed: resendable now, three resends left', () => {
    expect(waitingInviteView(base, ME, NOW)).toEqual({ status: 'PENDING', resendsLeft: MAX_RESENDS });
  });
  it('mailed an hour ago: resendable 24 hours after it was queued', () => {
    const queued = new Date(NOW.getTime() - 3_600_000);
    expect(waitingInviteView({ ...base, emailQueuedAt: queued }, ME, NOW)).toEqual({
      status: 'PENDING', resendsLeft: 3, resendAvailableAt: new Date(queued.getTime() + DAY).toISOString(),
    });
  });
  it('an expired invitation shows, resendable', () => {
    const v = waitingInviteView({ ...base, expiresAt: new Date(NOW.getTime() - 1), resendCount: 1, lastSentAt: new Date(NOW.getTime() - 8 * DAY) }, ME, NOW);
    expect(v).toEqual({ status: 'EXPIRED', resendsLeft: 2 });
  });
  it('no resends left: no availability time', () => {
    expect(waitingInviteView({ ...base, resendCount: 3, lastSentAt: new Date(NOW.getTime() - 1000) }, ME, NOW)).toEqual({ status: 'PENDING', resendsLeft: 0 });
  });
  it('nothing for an accepted or revoked invitation, or for anyone but the inviter', () => {
    expect(waitingInviteView({ ...base, status: 'ACCEPTED' }, ME, NOW)).toBeNull();
    expect(waitingInviteView({ ...base, status: 'REVOKED' }, ME, NOW)).toBeNull();
    expect(waitingInviteView(base, 'someone-else', NOW)).toBeNull();
    expect(waitingInviteView({ ...base, invitedBy: null }, ME, NOW)).toBeNull();
    expect(waitingInviteView(null, ME, NOW)).toBeNull();
  });
  it('carries no mode, address or token', () => {
    const v = waitingInviteView(base, ME, NOW)!;
    expect(Object.keys(v).sort()).toEqual(['resendsLeft', 'status']);
  });
});
