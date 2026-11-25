import type { DealLoan } from './types';

/** The lender wallet holds less than the principal to pay in (spec §2.5). */
export class LoanLenderShortError extends Error {
  readonly code = 'LOAN_LENDER_SHORT';
  constructor(readonly balance: bigint, readonly needed: bigint) {
    super('SettlX cannot pay the loan in right now: its lender wallet is short. SettlX has been told.');
    this.name = 'LoanLenderShortError';
  }
}

/** A loan to pay in, or to check, on a deployment with no lender wallet. */
export class LendingDisabledError extends Error {
  readonly code = 'LENDING_DISABLED';
  constructor(message = 'lending is not available on this deployment: the accepted loan cannot be paid in') {
    super(message);
    this.name = 'LendingDisabledError';
  }
}

/** The lender's transfer was written down and may still land: funding waits and is retried. */
export class LoanDisburseUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoanDisburseUnconfirmedError';
  }
}

type Sent = { tx: string; nonce: number };

export interface DisburseDeps {
  /** The deal's loan (loanStore.ofDeal). */
  loan(dealId: string): Promise<DealLoan | null>;
  claim(loanId: string, now: Date): Promise<DealLoan | null>;
  unclaim(loanId: string): Promise<void>;
  record(loanId: string, s: Sent): Promise<void>;
  /** Null when lending is off. */
  lender: null | {
    balance(): Promise<bigint>;
    /** What the lender ever sent to `to` (lenderTransfersTo). */
    delivered(to: string): Promise<bigint>;
    standing(s: Sent): Promise<'MINED' | 'PENDING' | 'FAILED'>;
    /** Does the node hold this transaction, waiting or mined? */
    held(tx: string): Promise<boolean>;
    /**
     * transferFromHotRecorded on the lender wallet: `record` runs before the broadcast. With `nonce`, at that
     * nonce (a written-down transfer the node never got), not the counter's next.
     */
    send(to: string, amount: bigint, record: (s: Sent) => Promise<void>, nonce?: number): Promise<string>;
  };
  audit(type: string, payload: Record<string, unknown>): Promise<void>;
  now(): Date;
}

/**
 * Pay the deal's accepted loan into the buyer's deal address, inside the
 * funding, just before the balance is read (SecurexSettlement.fund).
 *
 * The loan is claimed ACCEPTED -> DISBURSED first, so it is paid in once
 * however many times funding runs. The transfer is written down before it is
 * broadcast: if sending fails before that, nothing left and the claim is
 * given back; after it, the outcome is unknown and the next attempt checks
 * the lender's transfers to the address, then the recorded transaction.
 * Every chain read that fails throws: nothing is sent on a guess.
 */
export async function disburseLoan(d: DisburseDeps, dealId: string, buyer: string): Promise<'none' | 'sent' | 'already'> {
  const loan = await d.loan(dealId);
  if (!loan || !loan.principal || !['ACCEPTED', 'DISBURSED', 'OVERDUE'].includes(loan.status)) return 'none';
  if (!d.lender) {
    if (loan.status === 'ACCEPTED') throw new LendingDisabledError();
    // Claimed by an earlier attempt, and nothing here can read whether it reached the deal address: never funded on a guess.
    throw new LendingDisabledError('lending is not available on this deployment: whether the loan was paid in cannot be checked');
  }
  const lender = d.lender;
  const principal = loan.principal;

  const lenderHolds = async (): Promise<void> => {
    const balance = await lender.balance();
    if (balance >= principal) return;
    await d.audit('LOAN_LENDER_SHORT', { loanId: loan.id, dealId, needed: principal.toString(), balance: balance.toString() });
    throw new LoanLenderShortError(balance, principal);
  };

  const send = async (l: DealLoan, nonce?: number): Promise<'sent'> => {
    let recorded = false;
    try {
      const tx = await lender.send(buyer, principal, async (s) => { await d.record(l.id, s); recorded = true; }, nonce);
      await d.audit('LOAN_DISBURSED', { loanId: l.id, dealId, principal: principal.toString(), tx });
      return 'sent';
    } catch (e) {
      if (!recorded) {
        // Never broadcast. Back to ACCEPTED only while no transfer is written down on the loan (unclaimDisbursement).
        await d.unclaim(l.id);
        throw e;
      }
      throw new LoanDisburseUnconfirmedError(`the loan was sent and is not confirmed yet: funding is retried once it is (${String(e)})`);
    }
  };

  if (loan.status !== 'ACCEPTED') {
    // Claimed by an earlier attempt: did its money reach the buyer's deal address?
    if ((await lender.delivered(buyer)) >= principal) return 'already';
    if (loan.disburseTx && loan.disburseNonce != null) {
      const standing = await lender.standing({ tx: loan.disburseTx, nonce: loan.disburseNonce });
      if (standing === 'MINED') return 'already';
      if (standing === 'PENDING') {
        if (await lender.held(loan.disburseTx)) {
          throw new LoanDisburseUnconfirmedError('the loan is on its way to the deal address: funding is retried once it lands');
        }
        // Written down, never reached the node, its nonce still free: sent again at that nonce, so it pays once.
        await lenderHolds();
        return send(loan, loan.disburseNonce);
      }
    }
    // Nothing written down (never broadcast), or a transfer that can never land: sent afresh.
    await lenderHolds();
    return send(loan);
  }

  await lenderHolds();
  const claimed = await d.claim(loan.id, d.now());
  if (!claimed) throw new Error('the loan changed while it was being paid in: try again');
  return send(claimed);
}

/** At the buyer's approval of finalisation: is an accepted loan payable now? */
export async function lenderShortfall(
  d: Pick<DisburseDeps, 'loan' | 'lender'>, dealId: string,
): Promise<{ loanId: string; needed: bigint; balance: bigint } | 'disabled' | null> {
  const loan = await d.loan(dealId);
  if (!loan || loan.status !== 'ACCEPTED' || !loan.principal) return null;
  if (!d.lender) return 'disabled';
  const balance = await d.lender.balance();
  return balance < loan.principal ? { loanId: loan.id, needed: loan.principal, balance } : null;
}
