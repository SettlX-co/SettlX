import { TRADER_HAS_OPEN_PAIRS, TRADER_KYC_REQUIRED, type B2bRefusal } from './refusals';

/**
 * Whether a session passes a route check that tests the customer's party. A customer has one party
 * (customers.party), and a trader is both: seller on the sale, buyer on its purchase. The checks that compare the
 * caller with the deal's own buyer or seller (userId) are unchanged and still decide which deal is whose.
 */
export function partyAllows(
  u: { role?: string; party?: string } | null | undefined, want: 'BUYER' | 'SELLER', trader: boolean,
): boolean {
  return u?.role === 'CUSTOMER' && (u.party === want || trader);
}

/**
 * Why SettlX may not grant or revoke the status now, or null. A trader deals on behalf of others, so the status
 * needs a verified identity; revoking it while a pair is not closed would leave a purchase no one can act on.
 */
export function traderChangeRefusal(i: { from: boolean; to: boolean; kycApproved: boolean; openPairs: number }): B2bRefusal | null {
  if (i.from === i.to) return null;
  if (i.to && !i.kycApproved) return TRADER_KYC_REQUIRED;
  if (!i.to && i.openPairs > 0) return TRADER_HAS_OPEN_PAIRS;
  return null;
}
