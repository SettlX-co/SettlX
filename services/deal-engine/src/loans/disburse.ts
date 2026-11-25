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

/**
 * The buyer's deal address holds less than their part when the loan is to be
 * paid in (what is short exceeds the principal: the address lost money since
 * the buyer's part was brought). The loan cannot make up the funding, so
 * SettlX's money is not sent at all: it would sit on a key the buyer holds
 * with the escrow pull bound to fail.
 */
export class LoanNotCoveredError extends Error {
  constructor(readonly short: bigint, readonly principal: bigint) {
    super('the buyer\'s deal address holds less than their part of the funding: nothing was lent. Finalise again once it holds it.');
    this.name = 'LoanNotCoveredError';
  }
}

/**
 * The lender's transfer was written down and may still land: the funding
 * stops, and nothing retries it by itself; finalising again checks it first.
 */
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
  /** A back-to-back purchase deal (loanStore.isPurchaseDeal): it holds no money and is never financed. */
  isPurchase(dealId: string): Promise<boolean>;
  claim(loanId: string, now: Date): Promise<DealLoan | null>;
  unclaim(loanId: string): Promise<void>;
  /**
   * The ACCEPTED loan, not needed by the funding (the buyer brought the whole amount): CANCELLED, closed `now`, noted
   * LOAN_NOT_NEEDED, compare-and-set on its status and terms. False when it did not apply.
   */
  cancelUnneeded(loan: DealLoan, now: Date): Promise<boolean>;
  /**
   * The ACCEPTED loan's principal written down as `to`, what the funding still lacked and what is lent:
   * compare-and-set on its status and terms. False when it did not apply.
   */
  reducePrincipal(loan: DealLoan, to: bigint): Promise<boolean>;
  /**
   * The lender's transfer `s`, written before it is broadcast (loanStore.recordDisburseTx): a compare-and-set on
   * `previous`, the transfer read on the loan (null: none). A new transfer restarts the loan's disbursedAt and dueAt
   * at `now`, so interest and the term run from the one that lends; the same one written again keeps them. Throws,
   * so it is never broadcast, when the loan no longer carries `previous`.
   */
  record(loanId: string, s: Sent, previous: string | null, now: Date): Promise<void>;
  /**
   * The loan's transfer `tx` is read paying the buyer's deal address (loanStore.markLoanDelivered): written on the
   * loan, so what its buyer gets back repays it without reading the chain again (loans/repay.ts loanDeliveredTo).
   */
  markDelivered(loanId: string, tx: string): Promise<void>;
  /** A warning for the operators' log (a delivery that could not be written down). */
  warn(msg: string, detail?: unknown): void;
  /** Null when lending is off. */
  lender: null | {
    balance(): Promise<bigint>;
    /** What lender transaction `tx` paid `to` (lenderPaidIn): this loan's own transfer, never another's. */
    delivered(tx: string, to: string): Promise<bigint>;
    standing(s: Sent): Promise<'MINED' | 'PENDING' | 'FAILED'>;
    /** Does the node hold this transaction, waiting or mined? */
    held(tx: string): Promise<boolean>;
    /** The lender's next nonce as the node counts it, its waiting transactions included. */
    pendingNonce(): Promise<number>;
    /**
     * transferFromHotRecorded on the lender wallet: `record` runs before the broadcast. With `nonce`, at that
     * nonce (a written-down transfer the node never got), not the counter's next.
     */
    send(to: string, amount: bigint, record: (s: Sent) => Promise<void>, nonce?: number): Promise<string>;
  };
  audit(type: string, payload: Record<string, unknown>): Promise<void>;
  /**
   * Whether the platform log holds the loan's LOAN_DISBURSED (DealRepository.platformAuditHas): an attempt that paid
   * it in and stopped before writing it leaves it to the attempt that finds the money delivered.
   */
  disbursedAudited(loanId: string): Promise<boolean>;
  now(): Date;
  /** Wait `ms` (DISBURSE_RECHECK_MS before a FAILED transfer is replaced). */
  pause(ms: number): Promise<void>;
}

/**
 * How long a retry waits before it reads a FAILED transfer's receipt once
 * more and sends the loan afresh. Every read is of one consistent node
 * (SECUREX_RPC, lender-wallet.ts); the wait covers a receipt that node shows
 * a moment after the nonce it took.
 */
export const DISBURSE_RECHECK_MS = 2000;

const PAYABLE = ['ACCEPTED', 'DISBURSED', 'OVERDUE'];

/** The note on a loan the funding cancelled because the deal address already held what the escrow pulls. */
export const LOAN_NOT_NEEDED = 'not needed: the buyer brought the whole amount';

/** The deal's loan when it has a principal to pay in or to check; throws on a purchase deal, which is never financed. */
async function payableLoan(d: Pick<DisburseDeps, 'loan' | 'isPurchase'>, dealId: string): Promise<DealLoan & { principal: bigint } | null> {
  const loan = await d.loan(dealId);
  if (!loan || !loan.principal || !PAYABLE.includes(loan.status)) return null;
  if (await d.isPurchase(dealId)) throw new Error('a back-to-back purchase holds no money: its loan is never paid in');
  return loan as DealLoan & { principal: bigint };
}

const uncheckable = () =>
  new LendingDisabledError('lending is not available on this deployment: whether the loan was paid in cannot be checked');

/**
 * What the deal's loan still has to bring to the buyer's deal address before
 * the escrow pulls the funding (SecurexSettlement.fund): an accepted loan's
 * principal; a claimed one's unless its own written-down transfer delivered
 * it; 0n without a loan. The buyer's part is the funding less this and the
 * balance. Every read that fails throws: the funding never runs on a guess.
 */
export async function loanStillToPayIn(
  d: Pick<DisburseDeps, 'loan' | 'isPurchase' | 'lender'>, dealId: string, buyer: string,
): Promise<bigint> {
  const loan = await payableLoan(d, dealId);
  if (!loan) return 0n;
  if (loan.status === 'ACCEPTED') return loan.principal;
  if (!d.lender) throw uncheckable();
  if (!loan.disburseTx) return loan.principal;
  return (await d.lender.delivered(loan.disburseTx, buyer)) >= loan.principal ? 0n : loan.principal;
}

/**
 * Pay the deal's accepted loan into the buyer's deal address, inside the
 * funding, after the buyer's own part and just before the escrow pulls it
 * (SecurexSettlement.fund).
 *
 * `short` is what the deal address still lacks of the funding then (omitted:
 * the whole principal). SettlX's money never sits on the buyer's key beyond
 * what the escrow pulls: an accepted loan pays in at most that much. Nothing
 * short, the loan is cancelled, not needed (LOAN_CANCELLED); less than its
 * principal short, the principal is written down as that before anything is
 * sent (LOAN_PRINCIPAL_REDUCED), so the buyer owes only what was lent. A
 * claimed loan with no transfer written down was never broadcast: it is given
 * back and paid in the same way. More short than the principal (the address
 * lost money after the buyer's part was brought), nothing is sent on any path
 * (LoanNotCoveredError): SettlX lends only while the address and the
 * principal together reach the funding.
 *
 * The loan is claimed ACCEPTED -> DISBURSED first, so it is paid in once
 * however many times funding runs. The transfer is written down before it is
 * broadcast: if sending fails before that, nothing left and the claim is
 * given back; after it, the outcome is unknown and the next attempt reads
 * what that transfer paid the address, then how it stands. Every chain read
 * that fails throws: nothing is sent on a guess.
 */
export async function disburseLoan(
  d: DisburseDeps, dealId: string, buyer: string, short?: bigint,
): Promise<'none' | 'sent' | 'already' | 'not-needed'> {
  const loan = await payableLoan(d, dealId);
  if (!loan) return 'none';
  if (!d.lender) {
    if (loan.status === 'ACCEPTED') throw new LendingDisabledError();
    // Claimed by an earlier attempt, and nothing here can read whether it reached the deal address: never funded on a guess.
    throw uncheckable();
  }
  const lender = d.lender;
  // What is paid in: the principal, written down lower by fresh() when less is short.
  let principal = loan.principal;
  const changed = () => new Error('the loan changed while it was being paid in: try again');
  // Checked before every send: the loan pays in `p`, and the deal address must then hold all the funding.
  const covers = (p: bigint): void => {
    if (short !== undefined && short > p) throw new LoanNotCoveredError(short, p);
  };

  const lenderHolds = async (): Promise<void> => {
    const balance = await lender.balance();
    if (balance >= principal) return;
    await d.audit('LOAN_LENDER_SHORT', { loanId: loan.id, dealId, needed: principal.toString(), balance: balance.toString() });
    throw new LoanLenderShortError(balance, principal);
  };

  // Delivered (its receipt read, or the send's own awaited): written on the loan. A failed write does not fail the
  // funding, and it is said: the loan stays in the undelivered set (loans/store.ts dealsWithUndeliveredLoans, which
  // the bridge map reads) until a return proves it from the chain again (loans/repay.ts), and while it does, a
  // lender key removed from this deployment holds its buyer's returns.
  const written = (id: string, tx: string) => d.markDelivered(id, tx).catch((e: unknown) => {
    d.warn('the loan was paid in and its delivery was not written down: it reads as undelivered until a return proves it', {
      loanId: id, dealId, tx, error: String(e),
    });
  });
  // Found delivered by a later attempt: the LOAN_DISBURSED the attempt that sent it did not write (it stopped after
  // the broadcast) is written now, once. Neither the look nor the write fails the funding: the money is there.
  const disbursedAudit = async (tx: string) => {
    try {
      if (await d.disbursedAudited(loan.id)) return;
      await d.audit('LOAN_DISBURSED', { loanId: loan.id, dealId, principal: principal.toString(), tx });
    } catch (e) {
      d.warn('the loan was found paid in and its LOAN_DISBURSED could not be looked for or written', {
        loanId: loan.id, dealId, tx, error: String(e),
      });
    }
  };
  const already = async (): Promise<'already'> => {
    if (loan.disburseTx) {
      await written(loan.id, loan.disburseTx);
      await disbursedAudit(loan.disburseTx);
    }
    return 'already';
  };

  const send = async (l: DealLoan, nonce?: number): Promise<'sent'> => {
    let recorded = false;
    const record = async (s: Sent) => {
      // A resend is the transaction written down, signed again: one that signs to any other hash is never broadcast.
      if (nonce !== undefined && s.tx !== l.disburseTx) {
        throw new LoanDisburseUnconfirmedError(
          'the loan transfer written down could not be signed again as it was: nothing was sent; SettlX must look at it',
        );
      }
      await d.record(l.id, s, l.disburseTx, d.now());
      recorded = true;
    };
    try {
      const tx = await lender.send(buyer, principal, record, nonce);
      await written(l.id, tx);
      await d.audit('LOAN_DISBURSED', { loanId: l.id, dealId, principal: principal.toString(), tx });
      return 'sent';
    } catch (e) {
      if (!recorded) {
        // Never broadcast. Back to ACCEPTED only while no transfer is written down on the loan (unclaimDisbursement).
        await d.unclaim(l.id);
        throw e;
      }
      throw new LoanDisburseUnconfirmedError(
        `the loan was sent to the deal address and is not confirmed yet; nothing retries it by itself: finalise again once it has landed (${String(e)})`,
      );
    }
  };

  /**
   * Before a claimed loan is sent afresh (a new nonce): read again, so a transfer another attempt wrote down
   * meanwhile is never sent over; and one written down that reads FAILED is read once more after
   * DISBURSE_RECHECK_MS, so a receipt the node shows a moment late is never paid twice.
   */
  const stillUnsent = async (): Promise<'already' | null> => {
    const now = await d.loan(dealId);
    if (!now || now.id !== loan.id || now.status !== loan.status || now.disburseTx !== loan.disburseTx) {
      throw new Error('the loan changed while it was being paid in: try again');
    }
    if (!loan.disburseTx || loan.disburseNonce == null) return null;
    const s = { tx: loan.disburseTx, nonce: loan.disburseNonce };
    await d.pause(DISBURSE_RECHECK_MS);
    if ((await lender.delivered(s.tx, buyer)) >= principal) return 'already';
    if ((await lender.standing(s)) !== 'FAILED') {
      throw new LoanDisburseUnconfirmedError(
        'the loan transfer may still land; nothing retries it by itself: finalise again once it has landed',
      );
    }
    return null;
  };

  /** An ACCEPTED loan paid in now: at most what is short, cancelled when nothing is, then claimed and sent. */
  const fresh = async (l: DealLoan & { principal: bigint }): Promise<'sent' | 'not-needed'> => {
    covers(l.principal);
    const need = short ?? l.principal;
    if (need <= 0n) {
      if (!(await d.cancelUnneeded(l, d.now()))) throw changed();
      await d.audit('LOAN_CANCELLED', { loanId: l.id, dealId, from: 'ACCEPTED', reason: LOAN_NOT_NEEDED });
      return 'not-needed';
    }
    if (need < l.principal) {
      if (!(await d.reducePrincipal(l, need))) throw changed();
      await d.audit('LOAN_PRINCIPAL_REDUCED', { loanId: l.id, dealId, from: l.principal.toString(), to: need.toString() });
      principal = need;
    }
    await lenderHolds();
    const claimed = await d.claim(l.id, d.now());
    if (!claimed) throw changed();
    return send(claimed);
  };

  if (loan.status !== 'ACCEPTED') {
    // Claimed by an earlier attempt, nothing written down: nothing was ever broadcast. Given back (unclaimDisbursement,
    // only while no transfer is written down) and paid in afresh, as what is short now.
    if (!loan.disburseTx) {
      if (await stillUnsent()) return already();
      covers(loan.principal);
      await d.unclaim(loan.id);
      const back = await d.loan(dealId);
      if (!back || back.id !== loan.id || back.status !== 'ACCEPTED' || back.principal !== loan.principal) throw changed();
      return fresh(back as DealLoan & { principal: bigint });
    }
    // A transfer written down with no nonce to read it by: sent afresh, as before.
    if (loan.disburseNonce == null) {
      if (await stillUnsent()) return already();
      covers(principal);
      await lenderHolds();
      return send(loan);
    }
    const s = { tx: loan.disburseTx, nonce: loan.disburseNonce };
    // Did its own transfer reach the buyer's deal address? Read first, so a copy mined meanwhile is never paid twice.
    if ((await lender.delivered(s.tx, buyer)) >= principal) return already();
    const standing = await lender.standing(s);
    if (standing === 'MINED') {
      if ((await lender.delivered(s.tx, buyer)) >= principal) return already();
      throw new Error(`the loan transfer ${s.tx} was mined and did not pay the deal address: SettlX must look at it`);
    }
    if (standing === 'PENDING') {
      const onItsWay = new LoanDisburseUnconfirmedError(
        'the loan is on its way to the deal address; nothing retries it by itself: finalise again once it has landed',
      );
      if (await lender.held(s.tx)) throw onItsWay;
      // Another lender transaction holds that nonce in the node: it settles the nonce first.
      if ((await lender.pendingNonce()) > s.nonce) throw onItsWay;
      // Written down, never reached the node, its nonce still free: sent again at that nonce, so it pays once.
      covers(principal);
      await lenderHolds();
      return send(loan, s.nonce);
    }
    // FAILED: it can never land (reverted, or its nonce went to another transaction): sent afresh, once read again.
    if (await stillUnsent()) return already();
    covers(principal);
    await lenderHolds();
    return send(loan);
  }

  return fresh(loan);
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
