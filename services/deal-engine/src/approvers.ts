/**
 * Who may cast one of the two approvals on a money-moving proposal.
 *
 * Banque Delubac no longer validates anything. It is the fiat custodian: it
 * views deals and executes the transfer orders the platform sends it.
 *
 * That removal is not a relabelling. Approvals are counted per institution and
 * the threshold is 2, and there were exactly two operator institutions — so
 * taking Delubac out leaves a seat that something else must fill, or every
 * release deadlocks at one signature forever.
 *
 * For RELEASE and FINALISE the buyer fills it, which is strictly stronger than
 * what it replaces: the party whose money is at stake has to agree before it
 * moves, instead of two arms of the same platform agreeing with each other.
 * Both of the old institutional keys live in one .env on one host, so that
 * quorum was never two independent parties.
 *
 * REFUND is SettlX plus the buyer as well. An earlier version kept Delubac in
 * that seat, on the reasoning that a buyer should not approve the return of
 * their own escrowed funds. That reasoning is now moot: Delubac approves
 * nothing, so leaving it listed here meant this policy said one thing while
 * the read-only guard said another — and the guard won, which made refunds
 * unapprovable by anyone. Two rules disagreeing is worse than either.
 *
 * The residual risk is real and worth naming: buyer plus platform can return
 * undistributed escrow. It is bounded by what a refund can reach — funds not
 * yet released — and the contract already lets ANYONE trigger that refund to
 * the buyer once the rolling timelock lapses, so this is a shortening of a
 * path that exists, not a new one. An independent arbitration operator is what
 * would properly hold that seat.
 *
 * Delubac's key still co-signs the on-chain transaction: the deployed escrow
 * contracts demand 2-of-3 from a signer set fixed at construction and cannot be
 * changed. That is mechanical. The decision is made here.
 */

export type ApproverIdentity = 'SETTLX' | 'DELUBAC' | 'BUYER';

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
  deal: { buyerId?: string | null } | null | undefined,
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
    const institution = caller.institution as ApproverIdentity | undefined;
    if (institution && allowed.includes(institution)) return { ok: true, approver: institution };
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
  if (allowed.includes('BUYER') && caller?.role === 'CUSTOMER' && deal?.buyerId && caller.userId === deal.buyerId) {
    return { ok: true, approver: 'BUYER' };
  }

  return {
    ok: false, status: 403, code: 'APPROVER_NOT_PERMITTED',
    error: 'you are not permitted to approve this action',
  };
}

/**
 * May Banque Delubac perform this request?
 *
 * It is the fiat custodian: it sees everything an operator sees and changes
 * nothing, except the fiat transfers it exists to execute. Expressed as one
 * predicate over method and route rather than a per-route allowlist, because
 * "read-only" has to hold for routes nobody has written yet — an allowlist is a
 * list somebody eventually forgets to extend, and forgetting fails open.
 */
export function custodianMayPerform(method: string, routeUrl: string): boolean {
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return true;
  // Confirming a wire it has seen land, or rejecting one it has not, IS the
  // custodian's job.
  return /^\/v1\/transfers\/bank\/[^/]+\/(confirm|reject)$/.test(routeUrl);
}
