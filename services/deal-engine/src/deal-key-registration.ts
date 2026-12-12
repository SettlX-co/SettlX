/**
 * Who may register a key on a deal (POST /v1/signing-keys with a dealId).
 *
 * A deal key's address is that party's deal address: what the escrow pays
 * to, and what the account sweep and the public payout pass collect from and
 * pay on. So only the deal's own buyer or seller may register one, and an
 * address can be the key of one party on one deal only -- registered on a
 * second deal (or by a second person), the same release could be collected
 * and paid out for both. Re-registering one's own key on the same deal is
 * allowed (the browser does it again after a reload). Replacing it with a
 * different address is not once the key is locked (dealKeyLocked): the
 * escrow, the deposits and the permits given on the old address name it, and
 * what it holds would be left where no key reaches it.
 */
export function dealKeyRegistrationRefusal(input: {
  caller: { role?: string; userId?: string };
  deal: { buyerId: string | null; sellerId: string | null } | null;
  /** The address is already a key on another deal, or another person's on this one. */
  addressTaken: boolean;
  /** The caller already has a key on this deal with a different address, and that key is locked (dealKeyLocked). */
  replacesLockedKey?: boolean;
}): { status: number; error: string } | null {
  if (!input.deal) return { status: 404, error: 'not_found' };
  const { caller, deal } = input;
  const party = caller.role === 'CUSTOMER' && !!caller.userId
    && (caller.userId === deal.buyerId || caller.userId === deal.sellerId);
  if (!party) return { status: 403, error: 'only the buyer or the seller of this deal can register a key for it' };
  if (input.addressTaken) return { status: 409, error: 'this address is already another key (another deal or the other party): each deal has its own key' };
  if (input.replacesLockedKey) {
    return {
      status: 409,
      error: 'this deal already has your key and it can no longer be replaced (the deal is accepted, has an escrow or an expected wire, or money reached your deal address): only registered again as it is',
    };
  }
  return null;
}

/**
 * A party's key on a deal is locked -- it may be registered again as it is,
 * never replaced by another address -- once anything names its address: on a
 * public deal from ACCEPTED on (the payout permit, the deposit's recipient),
 * on any deal once it has an escrow, on any deal once the current address
 * holds money (`currentHoldsMoney`: a credited deposit, or the hot wallet
 * already allowed to collect from it), and the buyer's key once their fiat
 * deal has an expected wire (`wireExpected`): every arrival on it is issued
 * to the address fixed when the wire was opened.
 */
export function dealKeyLocked(
  deal: { privacy?: string | null; state: string; escrowContractId?: string | null },
  currentHoldsMoney: boolean,
  wireExpected = false,
): boolean {
  if (currentHoldsMoney || wireExpected || !!deal.escrowContractId) return true;
  return deal.privacy === 'PUBLIC' && deal.state !== 'DRAFT' && deal.state !== 'PROPOSED';
}

/**
 * The post-quantum half of a deal registration. On a hybrid deal (pq-deal.ts) the key must carry one: the escrow
 * commits it at createHybrid and takes no signature without it. Once the key is locked (dealKeyLocked) the
 * post-quantum key is held like the address: registered again as it is, never replaced; the escrow names it.
 */
export function dealPqRegistrationRefusal(input: {
  hybrid: boolean;
  key: { pq?: { publicKey: string } };
  current: { pq?: { publicKey: string } } | null;
  locked: boolean;
}): { status: number; code: string; error: string } | null {
  if (input.hybrid && !input.key.pq) {
    return {
      status: 409, code: 'PQ_KEY_REQUIRED',
      error: 'this deal is signed with a post-quantum key as well: reload the app so it registers one, then try again',
    };
  }
  const was = input.current?.pq?.publicKey?.toLowerCase();
  const now = input.key.pq?.publicKey?.toLowerCase();
  if (input.locked && was && now !== was) {
    return {
      status: 409, code: 'PQ_KEY_LOCKED',
      error: 'this deal already has your post-quantum key and it can no longer be replaced: only registered again as it is',
    };
  }
  return null;
}
