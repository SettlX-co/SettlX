import { arrivalDepositRef, wireRedemptionRef, wireReissueRef } from './amounts';
import { bankOrigin } from './banks';

/**
 * Money moved for a public fiat deal on SecureX (platform modes part C): the
 * Issuer, in the deal's currency's mirror token, booked under the bank that
 * holds the currency. The chain behind it is an interface, so the steps are
 * tested without one; fiat/runtime.ts gives the live one.
 */
export interface FiatChain {
  /** Issuer.issue in `token`; `{ txHash: null }` when `depositRef` was already used (done before). */
  issue(token: string, to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }>;
  /** Issuer.redeem in `token` from the hot wallet (approved once, no permit); `{ txHash: null }` when `redemptionRef` was already used. */
  redeemFromHot(token: string, amount: bigint, origin: string, redemptionRef: string): Promise<{ txHash: string | null }>;
}

/**
 * Issue a confirmed arrival: its amount less 0.2% to the buyer's deal address,
 * under the bank's origin. The depositRef is the arrival's own, so the Issuer
 * issues it once whatever happens: a retry after a crash gets "already used"
 * (`txHash: null`) and issues nothing more.
 */
export async function issueArrival(
  c: FiatChain,
  a: { id: string; token: string; recipient: string; issued: bigint; bankCode: string },
): Promise<{ txHash: string | null }> {
  if (a.issued <= 0n) throw new Error(`arrival ${a.id} issues nothing`);
  return c.issue(a.token, a.recipient, a.issued, bankOrigin(a.bankCode), arrivalDepositRef(a.id));
}

/**
 * A wire order the bank's operator marked sent: what was collected for it
 * (its gross) is burned from the hot wallet under the bank's origin, so the
 * tokens in circulation follow the money that left the bank. One reference
 * per attempt: a retry of the same attempt burns nothing more, a resend after
 * a return (attempt 2) burns again under a new one.
 */
export async function burnSentOrder(
  c: FiatChain, o: { id: string; token: string; gross: bigint; attempt: number; bankCode: string },
): Promise<{ txHash: string | null }> {
  if (o.attempt < 1) throw new Error(`wire order ${o.id} is not sent`);
  if (o.gross <= 0n) throw new Error(`wire order ${o.id} burns nothing`);
  return c.redeemFromHot(o.token, o.gross, bankOrigin(o.bankCode), wireRedemptionRef(o.id, o.attempt));
}

/**
 * A sent wire order that came back: the bank holds the money again, so what
 * was burned is issued again to the hot wallet under the bank's origin, once
 * per attempt.
 */
export async function reissueReturnedOrder(
  c: FiatChain, o: { id: string; token: string; gross: bigint; attempt: number; bankCode: string; hotWallet: string },
): Promise<{ txHash: string | null }> {
  if (o.attempt < 1) throw new Error(`wire order ${o.id} is not sent`);
  if (o.gross <= 0n) throw new Error(`wire order ${o.id} issues nothing`);
  return c.issue(o.token, o.hotWallet, o.gross, bankOrigin(o.bankCode), wireReissueRef(o.id, o.attempt));
}
