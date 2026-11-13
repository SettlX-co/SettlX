/**
 * Who may cast one of the two approvals on a money-moving proposal.
 *
 * THE ESCROW IS 2-OF-3 BETWEEN THE BUYER, THE SELLER AND SETTLX. Any two of
 * them move funds. That is what makes it an escrow rather than a platform
 * wallet: buyer and seller can settle between themselves with no involvement
 * from SettlX, and SettlX is the tie-breaker that unlocks a deal when one side
 * stalls or a dispute is resolved. No single party can move anything, and the
 * platform is not on the critical path for a cooperative settlement.
 *
 * Banque Delubac is the fiat custodian. It holds no key in the escrow, approves
 * nothing, and executes the payment instructions SettlX sends it.
 *
 * FINALISE is the exception, and deliberately so. It is not an escrow operation
 * — it provisions the deal's escrow and funds it with the buyer's money: on
 * SecureX from the buyer's deal address, under the buyer's own funding permit;
 * on a Stellar deal by deploying the contract and minting the invoice and
 * buffer into it. The money being committed is the buyer's, so the buyer has to
 * be one of the two; seller plus SettlX must not be able to commit funds the
 * buyer has not agreed to put up.
 *
 * Where the separation of the three signers is cryptographic, and where it is
 * not. On SecureX, where every new deal settles, the buyer and the seller sign
 * in their own browser with the key their vault derives for that deal; SettlX
 * cannot sign for them, and the contract checks every signature. On Stellar,
 * party wallets are custodial unless PARTY_CUSTODY=vault, so PLATFORM_SIGNER
 * signs for the buyer's and seller's addresses and the separation there is
 * structural rather than cryptographic. It is still worth having — the
 * approvals are recorded per party and the contract enforces the threshold —
 * but on Stellar it should not be described as three independent keys.
 */
export type ApproverIdentity = 'SETTLX' | 'BUYER' | 'SELLER';

export type ApproverVerdict =
  | { ok: true; approver: ApproverIdentity }
  | { ok: false; status: 403; code: 'WEBAUTHN_REQUIRED' | 'APPROVER_NOT_PERMITTED'; error: string };

export interface ApproverCaller {
  role?: string;
  institution?: string;
  userId?: string;
  amr?: unknown;
}

/** Session established with a security key — the `on` enforcement bar. */
export function usedWebAuthn(caller: ApproverCaller): boolean {
  return Array.isArray(caller?.amr) && (caller.amr as string[]).includes('webauthn');
}

export function permittedApprover(
  caller: ApproverCaller,
  deal: { buyerId?: string | null; sellerId?: string | null } | null | undefined,
  allowed: readonly ApproverIdentity[],
  opts: { requireWebAuthnForOperators: boolean },
): ApproverVerdict {
  if (caller?.role === 'OPERATOR') {
    // These routes take `requireAuth` rather than `requireOperator` so a buyer
    // can reach them. Without re-checking here, that swap would silently drop
    // the WebAuthn requirement for operators on exactly the endpoints that
    // move money — a permission widened for one role weakening another.
    if (opts.requireWebAuthnForOperators && !usedWebAuthn(caller)) {
      return {
        ok: false, status: 403, code: 'WEBAUTHN_REQUIRED',
        error: 'this session was not established with a security key; operator actions require WebAuthn',
      };
    }
    const institution = caller.institution;
    if (institution === 'SETTLX' && allowed.includes('SETTLX')) {
      return { ok: true, approver: 'SETTLX' };
    }
    return {
      ok: false, status: 403, code: 'APPROVER_NOT_PERMITTED',
      error: institution === 'DELUBAC'
        ? 'Banque Delubac is the fiat custodian and does not approve settlement decisions'
        : `${institution ?? 'this operator'} cannot approve this action`,
    };
  }

  // Identity by userId, not by email or display name: those are encrypted at
  // rest and decrypted per request, so comparing them here would compare
  // ciphertext on any path that skipped the decrypt.
  if (caller?.role === 'CUSTOMER') {
    if (allowed.includes('BUYER') && deal?.buyerId && caller.userId === deal.buyerId) {
      return { ok: true, approver: 'BUYER' };
    }
    if (allowed.includes('SELLER') && deal?.sellerId && caller.userId === deal.sellerId) {
      return { ok: true, approver: 'SELLER' };
    }
  }

  return {
    ok: false, status: 403, code: 'APPROVER_NOT_PERMITTED',
    error: 'you are not permitted to approve this action',
  };
}

/**
 * May a partner bank (Banque Delubac first) perform this request?
 *
 * It is a fiat custodian: it sees everything an operator sees and changes
 * nothing, except the fiat transfers it exists to execute. Expressed as one
 * predicate over method and route rather than a per-route allowlist, because
 * "read-only" has to hold for routes nobody has written yet — an allowlist is a
 * list somebody eventually forgets to extend, and forgetting fails open.
 */
export function custodianMayPerform(method: string, routeUrl: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  // Confirming a wire it has seen land, or rejecting one it has not, IS the
  // custodian's job.
  if (/^\/v1\/transfers\/bank\/[^/]+\/(confirm|reject)$/.test(routeUrl)) return true;
  // And its bank desk (public fiat deals): the arrivals it confirms, the
  // unmatched wires it sends back, the wire orders it executes, the custody
  // balance it reports. Each route checks again that the caller acts for
  // the bank concerned (fiat/desk.ts).
  return /^\/v1\/bank\/(expected\/[^/]+\/arrivals|arrivals\/unmatched|arrivals\/[^/]+\/returned|wire-orders\/[^/]+\/(sent|returned)|custody)$/.test(routeUrl);
}
