import { arrivalDepositRef } from './amounts';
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
