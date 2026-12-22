/**
 * The back-to-back refusals (docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md).
 *
 * Each code is written as `code: 'X'`: error-code-coverage.test.ts reads them from this file, and the app words
 * each one (apps/web/src/mode-refusal.ts b2bRefusal). A refusal without a code is one whose sentence is enough.
 */
export type B2bRefusal = { status: number; code?: string; error: string };

export const TRADER_KYC_REQUIRED: B2bRefusal = {
  status: 409, code: 'TRADER_KYC_REQUIRED', error: 'a trader must have an approved identity verification',
};
export const TRADER_HAS_OPEN_PAIRS: B2bRefusal = {
  status: 409, code: 'TRADER_HAS_OPEN_PAIRS', error: 'this trader has back-to-back deals that are not closed yet',
};
export const TRADER_REQUIRED: B2bRefusal = {
  status: 403, code: 'TRADER_REQUIRED', error: 'only a trader can buy for a sale',
};
export const SALE_NOT_LINKABLE: B2bRefusal = {
  status: 409, code: 'B2B_SALE_NOT_LINKABLE',
  error: 'a purchase can be linked only to a SecureX sale proposed to you that has none yet',
};
export const SUPPLIER_INVALID: B2bRefusal = {
  status: 409, code: 'B2B_SUPPLIER_INVALID', error: 'the supplier must be a customer other than you and your buyer',
};
export const MILESTONES_MISMATCH: B2bRefusal = {
  status: 400, code: 'B2B_MILESTONES_MISMATCH', error: 'give one amount for each milestone of the sale, by its number',
};
export const MARGIN_NEGATIVE: B2bRefusal = {
  status: 409, code: 'B2B_MARGIN_NEGATIVE',
  error: 'each amount must be above zero and at most what the sale pays for that milestone',
};
export const AMOUNT_FORMAT: B2bRefusal = {
  status: 400, error: 'each amount is money with at most two decimals, like 1250.50',
};
/** A fiat sale's supplier is paid by wire in the sale currency: they must deal in fiat and hold an account in it. */
export const SUPPLIER_CURRENCY: B2bRefusal = {
  status: 409, code: 'CURRENCY_NOT_OFFERED',
  error: 'the supplier must deal in fiat and hold a bank account in the sale currency',
};
/** A supplier's share is collected and paid in the USD mirror (b2b/supplier-pay.ts): a sale in BTC has none of that. */
export const SALE_CURRENCY: B2bRefusal = {
  status: 409, code: 'CURRENCY_NOT_SUPPORTED', error: 'a back-to-back purchase cannot be made for a sale in BTC',
};
export const PURCHASE_NOT_ACCEPTED: B2bRefusal = {
  status: 409, code: 'B2B_PURCHASE_NOT_ACCEPTED', error: 'your supplier has not accepted the purchase for this sale yet',
};
export const PURCHASE_DISPUTED: B2bRefusal = {
  status: 409, code: 'B2B_PURCHASE_DISPUTED',
  error: 'the matching purchase milestone is disputed: SettlX does not sign this release until the dispute is closed',
};
/** What the end buyer is told instead of PURCHASE_DISPUTED: the supplier side of a pair is not theirs to learn (spec §3). */
export const RELEASE_HELD: B2bRefusal = {
  status: 409, code: 'B2B_RELEASE_HELD', error: 'SettlX cannot sign this release yet: contact SettlX',
};
export const PURCHASE_MANAGED: B2bRefusal = {
  status: 409, code: 'B2B_PURCHASE_MANAGED',
  error: 'a purchase deal holds no money and follows its sale: this step does not apply to it',
};
export const PAIR_LOCKED: B2bRefusal = {
  status: 409, code: 'B2B_PAIR_LOCKED', error: 'you accepted the sale: its purchase can no longer be cancelled on its own',
};
/** A linked sale is accepted only with the trader's ApproveRider signature (DealEscrow.setRider, spec 2026-11-26 D20). */
export const RIDER_SIGNATURE_REQUIRED: B2bRefusal = {
  status: 409, code: 'B2B_RIDER_SIGNATURE_REQUIRED',
  error: "sign your supplier's share of each tranche with your key vault before accepting: the escrow pays it to SettlX for your supplier and the rest to you",
};
/**
 * The trader is paid by SettlX's collection of the sale address, never by a withdrawal: the trader's amounts would
 * otherwise enter the sale's history, which the end buyer reads, and tranche minus them is the supplier's price (spec
 * 2026-11-26 D15).
 */
export const SALE_WITHDRAWAL_REFUSED: B2bRefusal = {
  status: 403, code: 'B2B_SALE_WITHDRAWAL_REFUSED',
  error: "the escrow pays your supplier's share of each tranche directly; SettlX collects the rest and pays it to you: nothing is withdrawn from the sale's deal address",
};
/** SettlX records a missed release only once the escrow shows that milestone released (b2b/routes.ts record-release). */
export const RELEASE_NOT_ON_CHAIN: B2bRefusal = {
  status: 409, code: 'B2B_RELEASE_NOT_ON_CHAIN',
  error: 'the escrow has not released this milestone: there is no release of it to record',
};
/** The transaction named is not that milestone's release of this sale (b2b/release-proof.ts); `error` says why. */
export const RELEASE_TX_MISMATCH: B2bRefusal = {
  status: 409, code: 'B2B_RELEASE_TX_MISMATCH', error: "this transaction is not this milestone's release of this sale",
};
export const NOT_DISPUTED: B2bRefusal = { status: 409, error: 'this milestone is not disputed' };

/** Sends a refusal as every route of this module does: `{ error, code? }`. */
export function sendRefusal(reply: any, r: B2bRefusal) {
  return reply.code(r.status).send({ error: r.error, ...(r.code ? { code: r.code } : {}) });
}
