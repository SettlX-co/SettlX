import { actionId } from './mfa';
import { canonicalBankRef } from './fiat/amounts';

/**
 * Step-up authentication on money movement — see docs/Authentication-Spec.md
 * §A2/A3.
 *
 * A session proves who logged in this morning. It does not prove who is at the
 * keyboard when a release executes, which is precisely the moment an attacker
 * on a stolen session, or malware in the operator's browser, wants to act.
 * Step-up demands a fresh authenticator assertion at that moment.
 *
 * The BINDING is what makes it more than a presence check. A ceremony collected
 * for "release deal A" cannot be presented for "release deal B", or for a
 * different amount or destination, because the challenge is stored against the
 * canonical action and `consumeChallenge` compares it. Without that, malware
 * could let the operator authorise a small payment and reuse the assertion for
 * a large one.
 *
 * The action lives here rather than in server.ts so the derivation is testable
 * on its own — an action string that is not stable, or that omits a field an
 * attacker controls, is a control that looks present and is not.
 */

/**
 * The operations that move money. Deliberately a closed union rather than a
 * free-form string: the action is computed from THIS shape on both the issuing
 * and the enforcing side, so the two cannot drift, and a client cannot smuggle
 * extra fields into the binding.
 */
export type StepUpOperation =
  | { op: 'deal-release'; dealId: string }
  | { op: 'milestone-release'; dealId: string; milestoneSeq: number }
  | { op: 'deal-refund'; dealId: string }
  // Provisions the escrow and, for a crypto-funded deal, immediately mints the
  // invoice and buffer into it. It looks administrative and is not.
  | { op: 'deal-finalise'; dealId: string }
  // A SettlX operator cancelling a deal before it is funded: it decides
  // where the buyer's deposit goes (back), so it is bound to the deal.
  | { op: 'deal-cancel'; dealId: string }
  | { op: 'withdraw'; userId: string; destination: string; currency: string; amount: string }
  // Registering a destination is a money-moving action in disguise:
  // `withdrawal_destinations.verified` defaults to true, so a newly added
  // address is immediately spendable. Guarding only the withdrawal would leave
  // the step that chooses WHERE the money goes unguarded.
  | { op: 'add-destination'; userId: string; address: string }
  | { op: 'bank-confirm'; requestId: string }
  /**
   * Removing a second factor.
   *
   * Bound to the factor id, not just the account: an assertion collected to
   * remove a dead key must not be replayable to remove the live one --
   * which is the removal an attacker actually wants.
   */
  | { op: 'remove-factor'; factorId: string }
  /**
   * Changing your own password.
   *
   * Not a money movement, which is what the rest of this union is -- but it
   * is the credential every one of them ultimately rests on. Taking over an
   * account's password is how a stolen session becomes a permanent one, and
   * it locks the real owner out of reporting it.
   *
   * Bound to the SUBJECT, so an assertion collected for one account cannot
   * be presented for another. There is nothing else to bind: the new
   * password is not known when the challenge is issued, and binding to it
   * would mean the ceremony had to be re-run for every typo.
   */
  | { op: 'change-password'; subjectId: string }
  /** Replacing a rail's vaults now: it moves every vault's reserves to fresh ones. */
  | { op: 'reserves-rotate'; network: string }
  /** Opening a deal's compliance record: bound to the deal it opens. */
  | { op: 'compliance-read'; dealId: string }
  /** Taking money out of a company's SecureX account: bound to every leg (rail, destination, amount). */
  | { op: 'account-withdraw'; userId: string; legs: string }
  /** Giving a stuck payout back to the account it came from (operators). */
  | { op: 'withdrawal-return'; withdrawalId: string }
  /**
   * SettlX giving up a Bitcoin sweep, or a withdrawal's payment (unsigned, or proven never to confirm): the coins it held
   * may be spent again, and the withdrawal paid again. Bound to the sweep or the withdrawal, and to which of the two.
   */
  | { op: 'bitcoin-sweep-abandon'; sweepId: string }
  | { op: 'bitcoin-payment-abandon-unsigned'; redemptionRef: string }
  | { op: 'bitcoin-payment-abandon-conflicted'; redemptionRef: string }
  /**
   * A bank's operator confirming a wire that landed for a public fiat deal:
   * it issues mirror tokens, so it is bound to the expected wire, the bank's
   * reference and the amount the operator typed.
   */
  | { op: 'fiat-arrival'; expectedId: string; bankRef: string; amount: string }
  /** A bank's operator saying a wire order went out: it burns the tokens behind it. */
  | { op: 'wire-sent'; orderId: string; bankRef: string }
  /** A bank's operator saying a wire order came back: it issues the tokens again. */
  | { op: 'wire-returned'; orderId: string }
  /** A SettlX operator granting or revoking the trader status: bound to the person and to which way it goes. */
  | { op: 'admin-trader'; userId: string; trader: string }
  /** A SettlX operator closing a dispute on a purchase deal's milestone (b2b/routes.ts). */
  | { op: 'b2b-resolve'; dealId: string; milestoneSeq: number }
  /** A SettlX operator recording a sale release the escrow made and its bookkeeping missed (b2b/routes.ts). */
  | { op: 'b2b-record-release'; dealId: string; milestoneSeq: number }
  /** SettlX offering a loan: bound to the terms it offers. */
  | { op: 'loan-offer'; loanId: string; principal: string; aprBps: number; termDays: number }
  | { op: 'loan-decline'; loanId: string }
  /** The buyer accepting an offer: bound to the terms they read, so an offer revised since cannot be accepted with it. */
  | { op: 'loan-accept'; loanId: string; principal: string; aprBps: number; termDays: number }
  /** Repaying from the account: the amount is the caller's. */
  | { op: 'loan-repay'; loanId: string; amount: string }
  | { op: 'loan-write-off'; loanId: string };

/**
 * Canonical binding for an operation.
 *
 * Amounts appear only where the CALLER chooses them. A milestone tranche and a
 * full release are determined by the deal and the milestone, so naming those
 * pins the amount already; including a caller-supplied figure there would let a
 * wrong one be signed for. A withdrawal amount is caller-chosen and must be
 * bound explicitly.
 */
export function stepUpAction(o: StepUpOperation): string {
  return actionId(o as unknown as Record<string, string | number>);
}

/**
 * Rebuilds the union from request input, dropping anything not in the shape.
 *
 * Reconstruction rather than validation: passing the caller's object through
 * would let an extra field ride along into `actionId`, which sorts and includes
 * every key it is given. The challenge would then be bound to a longer string
 * than the enforcement side computes, and every ceremony would fail — or, worse
 * on a future edit, the reverse.
 */
export function parseStepUpOperation(raw: any): StepUpOperation | null {
  if (!raw || typeof raw !== 'object') return null;
  switch (raw.op) {
    case 'deal-release':
    case 'deal-refund':
    case 'deal-finalise':
    case 'deal-cancel':
      return raw.dealId ? { op: raw.op, dealId: String(raw.dealId) } : null;
    case 'add-destination':
      return raw.userId && raw.address
        ? { op: 'add-destination', userId: String(raw.userId), address: String(raw.address) }
        : null;
    case 'milestone-release':
      return raw.dealId && raw.milestoneSeq != null && Number.isFinite(Number(raw.milestoneSeq))
        ? { op: 'milestone-release', dealId: String(raw.dealId), milestoneSeq: Number(raw.milestoneSeq) }
        : null;
    case 'withdraw':
      return raw.userId && raw.destination && raw.currency && raw.amount
        ? {
            op: 'withdraw',
            userId: String(raw.userId),
            destination: String(raw.destination),
            currency: String(raw.currency),
            amount: String(raw.amount),
          }
        : null;
    case 'change-password':
      return raw.subjectId ? { op: 'change-password', subjectId: String(raw.subjectId) } : null;
    case 'bank-confirm':
      return raw.requestId ? { op: 'bank-confirm', requestId: String(raw.requestId) } : null;
    case 'remove-factor':
      return raw.factorId ? { op: 'remove-factor', factorId: String(raw.factorId) } : null;
    case 'reserves-rotate':
      return raw.network ? { op: 'reserves-rotate', network: String(raw.network) } : null;
    case 'withdrawal-return':
      return raw.withdrawalId ? { op: 'withdrawal-return', withdrawalId: String(raw.withdrawalId) } : null;
    case 'bitcoin-sweep-abandon':
      return raw.sweepId ? { op: 'bitcoin-sweep-abandon', sweepId: String(raw.sweepId) } : null;
    case 'bitcoin-payment-abandon-unsigned':
    case 'bitcoin-payment-abandon-conflicted':
      return raw.redemptionRef ? { op: raw.op, redemptionRef: String(raw.redemptionRef) } : null;
    case 'account-withdraw':
      return raw.userId && raw.legs ? { op: 'account-withdraw', userId: String(raw.userId), legs: String(raw.legs) } : null;
    case 'compliance-read':
      return raw.dealId ? { op: 'compliance-read', dealId: String(raw.dealId) } : null;
    case 'fiat-arrival': {
      // The bank reference as the desk records it (fiat/desk.ts parseArrival).
      const bankRef = raw.bankRef ? canonicalBankRef(String(raw.bankRef)) : '';
      return raw.expectedId && bankRef && raw.amount
        ? { op: 'fiat-arrival', expectedId: String(raw.expectedId), bankRef, amount: String(raw.amount) }
        : null;
    }
    case 'wire-sent': {
      // The bank reference as the desk records it (fiat/desk.ts parseSent).
      const bankRef = raw.bankRef ? canonicalBankRef(String(raw.bankRef)) : '';
      return raw.orderId && bankRef
        ? { op: 'wire-sent', orderId: String(raw.orderId), bankRef }
        : null;
    }
    case 'wire-returned':
      return raw.orderId ? { op: 'wire-returned', orderId: String(raw.orderId) } : null;
    case 'admin-trader':
      return raw.userId && (raw.trader === 'true' || raw.trader === 'false')
        ? { op: 'admin-trader', userId: String(raw.userId), trader: String(raw.trader) }
        : null;
    case 'b2b-resolve':
      return raw.dealId && raw.milestoneSeq != null && Number.isFinite(Number(raw.milestoneSeq))
        ? { op: 'b2b-resolve', dealId: String(raw.dealId), milestoneSeq: Number(raw.milestoneSeq) }
        : null;
    case 'b2b-record-release':
      return raw.dealId && raw.milestoneSeq != null && Number.isFinite(Number(raw.milestoneSeq))
        ? { op: 'b2b-record-release', dealId: String(raw.dealId), milestoneSeq: Number(raw.milestoneSeq) }
        : null;
    case 'loan-offer':
    case 'loan-accept':
      return raw.loanId && raw.principal && Number.isInteger(Number(raw.aprBps)) && Number.isInteger(Number(raw.termDays))
        ? { op: raw.op, loanId: String(raw.loanId), principal: String(raw.principal), aprBps: Number(raw.aprBps), termDays: Number(raw.termDays) }
        : null;
    case 'loan-repay':
      return raw.loanId && raw.amount ? { op: 'loan-repay', loanId: String(raw.loanId), amount: String(raw.amount) } : null;
    case 'loan-decline':
    case 'loan-write-off':
      return raw.loanId ? { op: raw.op, loanId: String(raw.loanId) } : null;
    default:
      return null;
  }
}
