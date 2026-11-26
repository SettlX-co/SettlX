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
/*
 * Public crypto deals (part B): WALLET_CANNOT_RECEIVE is the stamped wallet
 * (a Stellar account with no USDC trustline), DEPOSIT_WRONG_CHAIN a deposit
 * on another chain than the deal's, and PAYOUT_PERMIT_REQUIRED /
 * REFUND_PERMIT_REQUIRED the one-time permit a party signs with their key
 * vault so SettlX can pay what the deal releases to them on to their wallet.
 */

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
  WALLET_CANNOT_RECEIVE: 'wallet',
  DEPOSIT_WRONG_CHAIN: 'funding',
  PAYOUT_PERMIT_REQUIRED: 'funding',
  REFUND_PERMIT_REQUIRED: 'funding',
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

/**
 * The back-to-back refusals (services/deal-engine/src/b2b/refusals.ts), in plain words. Matched on the code,
 * never on the English sentence. CURRENCY_NOT_OFFERED, BANK_ACCOUNT_*, WALLET_* keep their platform-modes words.
 */
const B2B_CODES = new Set([
  'TRADER_KYC_REQUIRED', 'TRADER_HAS_OPEN_PAIRS', 'TRADER_REQUIRED', 'B2B_SALE_NOT_LINKABLE', 'B2B_SUPPLIER_INVALID',
  'B2B_MILESTONES_MISMATCH', 'B2B_MARGIN_NEGATIVE', 'B2B_PURCHASE_NOT_ACCEPTED', 'B2B_PURCHASE_DISPUTED', 'B2B_RELEASE_HELD',
  'B2B_PURCHASE_MANAGED', 'B2B_PAIR_LOCKED', 'B2B_SALE_WITHDRAWAL_REFUSED', 'B2B_RETURN_PERMIT_REQUIRED',
  'B2B_RELEASE_NOT_ON_CHAIN', 'B2B_RELEASE_TX_MISMATCH', 'B2B_RIDER_SIGNATURE_REQUIRED',
]);

/** The sentence for a back-to-back refusal, a platform-modes one, or null. */
export function b2bRefusal(e: unknown, t: T): string | null {
  const code = (e as { body?: { code?: unknown } } | null)?.body?.code;
  if (typeof code === 'string' && B2B_CODES.has(code)) return t(`b2b.refusal.${code}`);
  return modeRefusal(e, t, 'accept')?.text ?? null;
}
