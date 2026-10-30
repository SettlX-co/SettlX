/**
 * Who may register a key on a deal (POST /v1/signing-keys with a dealId).
 *
 * A deal key's address is that party's deal address: what the escrow pays
 * to, and what the account sweep and the public payout pass collect from and
 * pay on. So only the deal's own buyer or seller may register one, and an
 * address can be the key of one party on one deal only -- registered on a
 * second deal (or by a second person), the same release could be collected
 * and paid out for both. Re-registering one's own key on the same deal is
 * allowed (the browser does it again after a reload).
 */
export function dealKeyRegistrationRefusal(input: {
  caller: { role?: string; userId?: string };
  deal: { buyerId: string | null; sellerId: string | null } | null;
  /** The address is already a key on another deal, or another person's on this one. */
  addressTaken: boolean;
}): { status: number; error: string } | null {
  if (!input.deal) return { status: 404, error: 'not_found' };
  const { caller, deal } = input;
  const party = caller.role === 'CUSTOMER' && !!caller.userId
    && (caller.userId === deal.buyerId || caller.userId === deal.sellerId);
  if (!party) return { status: 403, error: 'only the buyer or the seller of this deal can register a key for it' };
  if (input.addressTaken) return { status: 409, error: 'this address is already another key (another deal or the other party): each deal has its own key' };
  return null;
}
