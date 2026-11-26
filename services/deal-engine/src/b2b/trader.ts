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
 * Which side of this deal a customer acts on: its own buyer or seller (by user id), passing the party check for that
 * side. A trader is the buyer of a purchase and the seller of its sale whatever their session party; anyone else is
 * the side their session party says, as before.
 */
export function sidesOnDeal(
  u: { role?: string; party?: string; userId?: string } | null | undefined,
  deal: { buyerId?: string | null; sellerId?: string | null }, trader: boolean,
): { buyer: boolean; seller: boolean } {
  const on = (id: string | null | undefined, want: 'BUYER' | 'SELLER') => !!u?.userId && u.userId === id && partyAllows(u, want, trader);
  return { buyer: on(deal.buyerId, 'BUYER'), seller: on(deal.sellerId, 'SELLER') };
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
