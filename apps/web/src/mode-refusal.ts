/**
 * The server's platform-modes refusals, in plain words, and the field of the
 * form each one concerns.
 *
 * Creating a deal, accepting one and funding one answer 409 with `{ error, code }`.
 * The sentence is shown beside the field it is about -- the seller, the rail,
 * the currency, the bank account, the wallet -- rather than in a bar at the
 * bottom that says nothing about where to look. Matching is on the code, never
 * on the English message, so a translated screen says the same thing.
 */
type T = (key: string, opts?: Record<string, unknown>) => string;

/** Where a refusal belongs on the form. `funding` is the action that moves money in. */
export type ModeField = 'seller' | 'rail' | 'currency' | 'account' | 'wallet' | 'funding';

export interface ModeRefusal { code: string; field: ModeField; text: string }

/** `create`: the buyer proposing a deal. `accept`: the seller answering one. */
export type ModeStep = 'create' | 'accept';

const FIELD_OF: Record<string, ModeField> = {
  MODE_MISMATCH: 'seller',
  SECURE_PENDING_FOR_SELLER: 'seller',
  RAIL_NOT_SHARED: 'rail',
  RAIL_NOT_ALLOWED_SECURE: 'rail',
  CURRENCY_NOT_OFFERED: 'currency',
  BANK_ACCOUNT_REQUIRED: 'account',
  BANK_ACCOUNT_UNVERIFIED: 'account',
  WALLET_INVALID_FOR_CHAIN: 'wallet',
  PUBLIC_FUNDING_NOT_READY: 'funding',
};

/** The refusal a failed request carries, or null when it is not one of the platform-modes codes. */
export function modeRefusal(e: unknown, t: T, step: ModeStep): ModeRefusal | null {
  const code = (e as { body?: { code?: unknown } } | null)?.body?.code;
  if (typeof code !== 'string' || !MODE_CODES.has(code)) return null;
  // The same code means a different thing to each side: a buyer picks a seller
  // in their mode, a seller whose own mode moved after the deal was proposed
  // has to ask SettlX.
  const key = code === 'MODE_MISMATCH' && step === 'accept' ? 'MODE_MISMATCH_ACCEPT' : code;
  return { code, field: FIELD_OF[code], text: t(`modes.refusal.${key}`) };
}

const MODE_CODES = new Set(Object.keys(FIELD_OF));
