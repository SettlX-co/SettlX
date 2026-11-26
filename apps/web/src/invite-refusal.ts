/**
 * Plain words for a refusal of the invite-by-email routes (services/deal-engine/src/counterparties/), or null when
 * the error is not one of these and its own message should be shown. Each code here is one those routes send, so
 * the app answers every one in the reader's language.
 */
export const INVITE_CODES = [
  'COUNTERPARTY_NOT_INVITABLE',
  'INVITE_RATE_LIMITED',
  'ONLY_TRADERS_INVITE_BUYERS',
  'INVITE_RESEND_TOO_SOON',
  'INVITE_RESEND_LIMIT',
  'INVITE_NOT_FOUND',
  // A dead invitation link (unknown, used, revoked or expired): the register page's one refusal.
  'INVITE_INVALID',
] as const;

export function inviteRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.body?.code;
  if (!(INVITE_CODES as readonly string[]).includes(code)) return null;
  return t(`invite.refusal.${code}`);
}

/**
 * The register page's error in the reader's language: an invite code by its sentence, too many tries (the engine's
 * rate limit, a 429 with no code of ours) by its own, anything else as the engine said it.
 */
export function registerRefusal(e: any, t: (key: string, options?: any) => string): string {
  return inviteRefusal(e, t) ?? (e?.status === 429 ? t('invite.tooManyTries') : e?.message ?? String(e));
}

/** Where the invitation page asks the app to land once the invitee is signed in: the deal naming them (App.tsx Shell reads it). */
export const OPEN_DEAL_KEY = 'settlx.openDealAfterSignIn';

/** A valid-looking address, the same loose shape the engine accepts: something@something.tld, no spaces. */
export const looksLikeEmail = (v: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim());
