import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db, schema } from '../db/client';
import { keys, openRow, sealRow } from '../crypto';
import type { LedgerTx } from '../accounts/ledger';
import { BITCOIN_NETWORK_NAMES } from '../rails/mirror-currency';
import { fundingStarted, LoanRefused, type FundingContext } from './refusals';
import {
  FINANCED, HOLDS_DEAL, OUTSTANDING,
  type DealLoan, type LoanRepayment, type LoanStatus, type RepaymentSource, type TransferState,
} from './types';

/**
 * Deal loans in the database. The operator's note is sealed under the
 * borrower's key (crypto/schema-map.ts): every read goes through openRow.
 */

type Q = typeof db | LedgerTx;
type LoanRow = typeof schema.dealLoans.$inferSelect;
type RepaymentRow = typeof schema.loanRepayments.$inferSelect;

export function loanFromRow(r: LoanRow): DealLoan {
  return {
    id: r.id, dealId: r.dealId, borrowerId: r.borrowerId,
    requestedAmount: BigInt(r.requestedAmount), principal: r.principal == null ? null : BigInt(r.principal),
    aprBps: r.aprBps ?? null, termDays: r.termDays, status: r.status as LoanStatus,
    requestedAt: r.requestedAt, offeredAt: r.offeredAt ?? null, offeredBy: r.offeredBy ?? null, acceptedAt: r.acceptedAt ?? null,
    disbursedAt: r.disbursedAt ?? null, dueAt: r.dueAt ?? null, closedAt: r.closedAt ?? null,
    disburseTx: r.disburseTx ?? null, disburseNonce: r.disburseNonce ?? null, deliveredAt: r.deliveredAt ?? null, note: r.note ?? null,
  };
}

export function repaymentFromRow(r: RepaymentRow): LoanRepayment {
  return {
    id: r.id, loanId: r.loanId, amount: BigInt(r.amount), interestPart: BigInt(r.interestPart), principalPart: BigInt(r.principalPart),
    excess: BigInt(r.excess), source: r.source as RepaymentSource, ref: r.ref, transfer: r.transfer as TransferState,
    tx: r.tx ?? null, txNonce: r.txNonce ?? null, claim: r.claim ?? null, claimedAt: r.claimedAt ?? null, createdAt: r.createdAt,
  };
}

async function opened(r: LoanRow | undefined): Promise<DealLoan | null> {
  if (!r) return null;
  return loanFromRow((await openRow(keys(), 'deal_loans', r)) as LoanRow);
}

const whole = (v: unknown) => BigInt(String(v ?? '0').split('.')[0] || '0');

/** The Postgres error code wherever drizzle put it (as deal.repository.ts pgErrorCode; not imported, to keep this module free of the repository). */
function pgCode(e: unknown): string | undefined {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | undefined;
  return (err?.code as string | undefined) ?? (err?.cause?.code as string | undefined);
}

export interface LoanPatch {
  status?: LoanStatus;
  principal?: bigint;
  aprBps?: number;
  termDays?: number;
  offeredAt?: Date;
  offeredBy?: string;
  acceptedAt?: Date;
  closedAt?: Date;
  note?: string | null;
}

export interface LoanStore {
  byId(id: string): Promise<DealLoan | null>;
  /** The deal's loan (any status but DECLINED or CANCELLED), or null. */
  ofDeal(dealId: string): Promise<DealLoan | null>;
  /** Every loan the deal ever had, oldest first (the compliance record). */
  allOfDeal(dealId: string): Promise<DealLoan[]>;
  list(statuses?: readonly LoanStatus[]): Promise<DealLoan[]>;
  hasOverdue(borrowerId: string): Promise<boolean>;
  /** A back-to-back purchase deal (deal_links.purchase_deal_id): it holds no money. */
  isPurchaseDeal(dealId: string): Promise<boolean>;
  /** The deal's funding began (refusals.ts fundingStarted): a loan is then refused LOAN_FUNDING_STARTED. */
  fundingStarted(dealId: string): Promise<boolean>;
  /** A new REQUESTED loan; LoanRefused LOAN_EXISTS when the deal has one already. */
  request(i: { dealId: string; borrowerId: string; requestedAmount: bigint; termDays: number }): Promise<DealLoan>;
  /** Compare-and-set from one of `from`; `sameTerms` also requires the offer's terms unchanged. Null when it did not apply. */
  transition(id: string, from: readonly LoanStatus[], patch: LoanPatch,
    sameTerms?: { principal: bigint; aprBps: number; termDays: number }): Promise<DealLoan | null>;
  /**
   * As transition, for a change the deal's funding counts on (an acceptance; the withdrawal of an accepted loan):
   * in one transaction under the deal row's lock, the one claimFunding takes, the funding is read again, and
   * 'started' is answered, nothing written, once it began. A claim can then never land between the read and the write.
   */
  transitionBeforeFunding(id: string, dealId: string, from: readonly LoanStatus[], patch: LoanPatch,
    sameTerms?: { principal: bigint; aprBps: number; termDays: number }): Promise<DealLoan | null | 'started'>;
  /** ACCEPTED -> DISBURSED, disbursed now, due now + term; null when it was not ACCEPTED. */
  claimDisbursement(id: string, now: Date): Promise<DealLoan | null>;
  /** DISBURSED -> ACCEPTED, only while no transfer was written down for it. */
  unclaimDisbursement(id: string): Promise<void>;
  /**
   * The lender's transfer, written before it is broadcast, as a compare-and-set on `previous` (the transfer read on the
   * loan; null: none). A new transfer restarts the loan at `now`: DISBURSED, disbursed now, due now + term, so interest
   * and the term run from the transfer that lends, never from one that did not land. The same transfer written again
   * (a resend at its nonce) keeps them. Throws, so it is never broadcast, when the loan is no longer being disbursed or
   * no longer carries `previous`.
   */
  recordDisburseTx(id: string, s: { tx: string; nonce: number }, previous: string | null, now: Date): Promise<void>;
  /** The state of the loan's deal (null: no deal row): a write-off waits while its funding is still under way. */
  dealState(dealId: string): Promise<string | null>;
  repayments(loanId: string): Promise<LoanRepayment[]>;
  /** The principal of the deal's ACCEPTED loan, not paid in yet; 0n when none. */
  undisbursedPrincipal(dealId: string): Promise<bigint>;
  /** The principal of the deal's loan accepted or later; 0n when none. */
  financedPrincipal(dealId: string): Promise<bigint>;
  /** DISBURSED loans past their due date become OVERDUE; the ones that did. */
  markOverdue(now: Date): Promise<DealLoan[]>;
  /** Loans their deal left behind (interpretation 9); the ones cancelled. Never a loan paid out (closeUndelivered). */
  cancelStale(): Promise<DealLoan[]>;
  /** Loans paid out (DISBURSED, OVERDUE) not seen delivered, each with its deal's state (null: no deal row). */
  undelivered(): Promise<Array<{ loan: DealLoan; dealState: string | null }>>;
  /**
   * A loan paid out whose transfer never landed, on a deal that will not be funded with it (loans/tick.ts): CANCELLED,
   * closed now, with `note`, compare-and-set on what the pass read: still paid out, not seen delivered, never repaid
   * on (no loan_repayments row at all), and its transfer still `tx` (null: still none written down). `written` writes
   * its audit in the same transaction. Null when it did not apply.
   */
  closeUndelivered(id: string, tx: string | null, note: string, now: Date, written: (q: LedgerTx) => Promise<void>): Promise<DealLoan | null>;
  /** The loan's repayment rows, whatever their source, and what they took. */
  repaid(loanId: string): Promise<{ count: number; amount: bigint }>;
  totals(): Promise<{ outstandingPrincipal: bigint; interestEarned: bigint; acceptedPrincipal: bigint; depositExcess: bigint }>;
}

/** The columns a patch writes, the note sealed under the borrower's key; null when the loan is gone. */
async function patchSet(id: string, patch: LoanPatch): Promise<Partial<typeof schema.dealLoans.$inferInsert> | null> {
  const set: Partial<typeof schema.dealLoans.$inferInsert> = { updatedAt: new Date() };
  if (patch.status) set.status = patch.status;
  if (patch.principal !== undefined) set.principal = patch.principal.toString();
  if (patch.aprBps !== undefined) set.aprBps = patch.aprBps;
  if (patch.termDays !== undefined) set.termDays = patch.termDays;
  if (patch.offeredAt) set.offeredAt = patch.offeredAt;
  if (patch.offeredBy) set.offeredBy = patch.offeredBy;
  if (patch.acceptedAt) set.acceptedAt = patch.acceptedAt;
  if (patch.closedAt) set.closedAt = patch.closedAt;
  if (patch.note !== undefined) {
    const current = await loanStore.byId(id);
    if (!current) return null;
    const sealed = await sealRow(keys(), 'deal_loans', { id, borrowerId: current.borrowerId, note: patch.note });
    set.note = (sealed as unknown as { note: string | null }).note;
  }
  return set;
}

/** A transition's compare-and-set: the loan, in one of `from`, and with `sameTerms` its offer's terms unchanged. */
function casWhere(id: string, from: readonly LoanStatus[], sameTerms?: { principal: bigint; aprBps: number; termDays: number }) {
  const conds = [eq(schema.dealLoans.id, id), inArray(schema.dealLoans.status, [...from])];
  if (sameTerms) {
    conds.push(
      eq(schema.dealLoans.principal, sameTerms.principal.toString()),
      eq(schema.dealLoans.aprBps, sameTerms.aprBps),
      eq(schema.dealLoans.termDays, sameTerms.termDays),
    );
  }
  return and(...conds);
}

export const loanStore: LoanStore = {
  async byId(id) {
    const [r] = await db.select().from(schema.dealLoans).where(eq(schema.dealLoans.id, id)).limit(1);
    return opened(r);
  },

  async ofDeal(dealId) {
    const [r] = await db.select().from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.dealId, dealId), inArray(schema.dealLoans.status, [...HOLDS_DEAL]))).limit(1);
    return opened(r);
  },

  async allOfDeal(dealId) {
    const rows = await db.select().from(schema.dealLoans).where(eq(schema.dealLoans.dealId, dealId)).orderBy(asc(schema.dealLoans.requestedAt));
    return (await Promise.all(rows.map(opened))) as DealLoan[];
  },

  async list(statuses) {
    const rows = await db.select().from(schema.dealLoans)
      .where(statuses?.length ? inArray(schema.dealLoans.status, [...statuses]) : undefined)
      .orderBy(desc(schema.dealLoans.requestedAt)).limit(500);
    return (await Promise.all(rows.map(opened))) as DealLoan[];
  },

  async hasOverdue(borrowerId) {
    const [r] = await db.select({ id: schema.dealLoans.id }).from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.borrowerId, borrowerId), eq(schema.dealLoans.status, 'OVERDUE'))).limit(1);
    return !!r;
  },

  async isPurchaseDeal(dealId) {
    const rows = await db.execute(sql`SELECT 1 FROM deal_links WHERE purchase_deal_id = ${dealId} LIMIT 1`);
    return (rows as unknown as unknown[]).length > 0;
  },

  async fundingStarted(dealId) {
    const [deal] = await db.select({ context: schema.deals.context }).from(schema.deals).where(eq(schema.deals.id, dealId)).limit(1);
    const [debit] = await db.select({ id: schema.accountEntries.id }).from(schema.accountEntries)
      .where(and(eq(schema.accountEntries.kind, 'DEAL_FUND'), eq(schema.accountEntries.ref, dealId))).limit(1);
    return fundingStarted({ context: deal?.context as FundingContext | null | undefined, dealFundDebited: !!debit });
  },

  async request(i) {
    try {
      const [r] = await db.insert(schema.dealLoans).values({
        dealId: i.dealId, borrowerId: i.borrowerId, requestedAmount: i.requestedAmount.toString(), termDays: i.termDays,
      }).returning();
      return (await opened(r))!;
    } catch (e) {
      if (pgCode(e) === '23505') throw new LoanRefused(409, { error: 'this deal already has a loan', code: 'LOAN_EXISTS' });
      throw e;
    }
  },

  async transition(id, from, patch, sameTerms) {
    const set = await patchSet(id, patch);
    if (!set) return null;
    const [r] = await db.update(schema.dealLoans).set(set).where(casWhere(id, from, sameTerms)).returning();
    return opened(r);
  },

  async transitionBeforeFunding(id, dealId, from, patch, sameTerms) {
    const set = await patchSet(id, patch);
    if (!set) return null;
    return db.transaction(async (q) => {
      // The lock claimFunding takes on the deal row (deal.repository.ts): a claim waits for this transaction, and
      // this one for a claim, so the funding read below is the one the write goes with.
      const [deal] = await q.select({ context: schema.deals.context }).from(schema.deals)
        .where(eq(schema.deals.id, dealId)).for('update');
      const [debit] = await q.select({ id: schema.accountEntries.id }).from(schema.accountEntries)
        .where(and(eq(schema.accountEntries.kind, 'DEAL_FUND'), eq(schema.accountEntries.ref, dealId))).limit(1);
      if (fundingStarted({ context: deal?.context as FundingContext | null | undefined, dealFundDebited: !!debit })) return 'started' as const;
      const [r] = await q.update(schema.dealLoans).set(set).where(casWhere(id, from, sameTerms)).returning();
      return opened(r);
    });
  },

  async claimDisbursement(id, now) {
    const [r] = await db.update(schema.dealLoans).set({
      status: 'DISBURSED', disbursedAt: now, updatedAt: now, disburseTx: null, disburseNonce: null,
      dueAt: sql`${now.toISOString()}::timestamptz + make_interval(days => ${schema.dealLoans.termDays})`,
    }).where(and(eq(schema.dealLoans.id, id), eq(schema.dealLoans.status, 'ACCEPTED'))).returning();
    return opened(r);
  },

  async unclaimDisbursement(id) {
    await db.update(schema.dealLoans).set({ status: 'ACCEPTED', disbursedAt: null, dueAt: null, updatedAt: new Date() })
      .where(and(eq(schema.dealLoans.id, id), eq(schema.dealLoans.status, 'DISBURSED'), isNull(schema.dealLoans.disburseTx)));
  },

  async recordDisburseTx(id, s, previous, now) {
    const set: Partial<typeof schema.dealLoans.$inferInsert> = { disburseTx: s.tx, disburseNonce: s.nonce, updatedAt: now };
    if (s.tx !== previous) {
      // A new transfer lends from now: an earlier one that never landed lent nothing, so it starts neither interest nor term.
      Object.assign(set, {
        status: 'DISBURSED', disbursedAt: now,
        dueAt: sql`${now.toISOString()}::timestamptz + make_interval(days => ${schema.dealLoans.termDays})`,
      });
    }
    const rows = await db.update(schema.dealLoans).set(set)
      .where(and(
        eq(schema.dealLoans.id, id), inArray(schema.dealLoans.status, [...OUTSTANDING]),
        previous === null ? isNull(schema.dealLoans.disburseTx) : eq(schema.dealLoans.disburseTx, previous),
      ))
      .returning({ id: schema.dealLoans.id });
    if (!rows.length) throw new Error('the loan is no longer being disbursed, or another attempt wrote on it: nothing sent');
  },

  async dealState(dealId) {
    const [r] = await db.select({ state: schema.deals.state }).from(schema.deals).where(eq(schema.deals.id, dealId)).limit(1);
    return r?.state ?? null;
  },

  async repayments(loanId) {
    return repaymentsIn(db, loanId);
  },

  async undisbursedPrincipal(dealId) {
    const [r] = await db.select({ principal: schema.dealLoans.principal }).from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.dealId, dealId), eq(schema.dealLoans.status, 'ACCEPTED'))).limit(1);
    return r?.principal ? BigInt(r.principal) : 0n;
  },

  async financedPrincipal(dealId) {
    const [r] = await db.select({ principal: schema.dealLoans.principal }).from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.dealId, dealId), inArray(schema.dealLoans.status, [...FINANCED]))).limit(1);
    return r?.principal ? BigInt(r.principal) : 0n;
  },

  async markOverdue(now) {
    const rows = await db.update(schema.dealLoans).set({ status: 'OVERDUE', updatedAt: now })
      .where(and(eq(schema.dealLoans.status, 'DISBURSED'), lt(schema.dealLoans.dueAt, now))).returning();
    return (await Promise.all(rows.map(opened))) as DealLoan[];
  },

  async cancelStale() {
    const rows = await db.execute(sql`
      UPDATE deal_loans l SET status = 'CANCELLED', closed_at = now(), updated_at = now()
      FROM deals d
      WHERE d.id = l.deal_id AND (
        (l.status IN ('REQUESTED', 'OFFERED', 'ACCEPTED') AND d.state = 'CANCELLED')
        OR (l.status IN ('REQUESTED', 'OFFERED') AND d.state NOT IN ('DRAFT', 'PROPOSED', 'ACCEPTED')))
      RETURNING l.id`);
    const ids = (rows as unknown as Array<{ id: string }>).map((r) => r.id);
    return (await Promise.all(ids.map((id) => loanStore.byId(id)))).filter((l): l is DealLoan => !!l);
  },

  async undelivered() {
    const rows = await db.select({ loan: schema.dealLoans, dealState: schema.deals.state }).from(schema.dealLoans)
      .leftJoin(schema.deals, eq(schema.deals.id, schema.dealLoans.dealId))
      .where(and(inArray(schema.dealLoans.status, [...OUTSTANDING]), isNull(schema.dealLoans.deliveredAt)));
    return Promise.all(rows.map(async (r) => ({ loan: (await opened(r.loan))!, dealState: r.dealState ?? null })));
  },

  async closeUndelivered(id, tx, note, now, written) {
    const current = await loanStore.byId(id);
    if (!current) return null;
    const sealed = await sealRow(keys(), 'deal_loans', { id, borrowerId: current.borrowerId, note });
    return db.transaction(async (q) => {
      const [r] = await q.update(schema.dealLoans).set({
        status: 'CANCELLED', closedAt: now, updatedAt: now, note: (sealed as unknown as { note: string | null }).note,
      }).where(and(
        eq(schema.dealLoans.id, id), inArray(schema.dealLoans.status, [...OUTSTANDING]), isNull(schema.dealLoans.deliveredAt),
        // Money repaid on a loan never lent is an operator's to return: such a loan is never cancelled here.
        sql`NOT EXISTS (SELECT 1 FROM loan_repayments r WHERE r.loan_id = ${schema.dealLoans.id})`,
        tx === null ? isNull(schema.dealLoans.disburseTx) : eq(schema.dealLoans.disburseTx, tx),
      )).returning();
      if (!r) return null;
      await written(q);
      return opened(r);
    });
  },

  async repaid(loanId) {
    const [r] = await db.select({
      count: sql<string>`count(*)`, amount: sql<string>`coalesce(sum(${schema.loanRepayments.amount}::numeric), 0)`,
    }).from(schema.loanRepayments).where(eq(schema.loanRepayments.loanId, loanId));
    return { count: Number(r?.count ?? 0), amount: whole(r?.amount) };
  },

  async totals() {
    const rows = await db.execute(sql`
      SELECT
        COALESCE((SELECT SUM(principal::numeric) FROM deal_loans WHERE status IN ('DISBURSED', 'OVERDUE')), 0)
          - COALESCE((SELECT SUM(r.principal_part::numeric) FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
                      WHERE l.status IN ('DISBURSED', 'OVERDUE')), 0) AS outstanding,
        COALESCE((SELECT SUM(interest_part::numeric) FROM loan_repayments), 0) AS interest,
        COALESCE((SELECT SUM(principal::numeric) FROM deal_loans WHERE status = 'ACCEPTED'), 0) AS accepted,
        COALESCE((SELECT SUM(excess::numeric) FROM loan_repayments WHERE source = 'DEPOSIT'), 0) AS excess`);
    const [t] = rows as unknown as Array<Record<string, unknown>>;
    return {
      outstandingPrincipal: whole(t?.outstanding), interestEarned: whole(t?.interest),
      acceptedPrincipal: whole(t?.accepted), depositExcess: whole(t?.excess),
    };
  },
};

// ---- inside a caller's transaction (loans/repay.ts) ---------------------------

/** The loan, row-locked for the rest of `tx`, when its status is one of `statuses`. */
export async function loanForUpdate(tx: LedgerTx, by: { id: string } | { dealId: string }, statuses: readonly LoanStatus[]): Promise<DealLoan | null> {
  const where = 'id' in by ? eq(schema.dealLoans.id, by.id) : eq(schema.dealLoans.dealId, by.dealId);
  const [r] = await tx.select().from(schema.dealLoans)
    .where(and(where, inArray(schema.dealLoans.status, [...statuses]))).limit(1).for('update');
  return opened(r);
}

export async function repaymentsIn(q: Q, loanId: string): Promise<LoanRepayment[]> {
  const rows = await q.select().from(schema.loanRepayments)
    .where(eq(schema.loanRepayments.loanId, loanId)).orderBy(asc(schema.loanRepayments.createdAt));
  return rows.map(repaymentFromRow);
}

export async function repaymentByRef(q: Q, ref: string): Promise<LoanRepayment | null> {
  const [r] = await q.select().from(schema.loanRepayments).where(eq(schema.loanRepayments.ref, ref)).limit(1);
  return r ? repaymentFromRow(r) : null;
}

/** The repayment recorded under `ref`, with the deal its loan finances: a collect ref is only ever one deal's. */
export async function repaymentWithDealByRef(q: Q, ref: string): Promise<{ repayment: LoanRepayment; dealId: string } | null> {
  const [r] = await q.select({ repayment: schema.loanRepayments, dealId: schema.dealLoans.dealId }).from(schema.loanRepayments)
    .innerJoin(schema.dealLoans, eq(schema.dealLoans.id, schema.loanRepayments.loanId))
    .where(eq(schema.loanRepayments.ref, ref)).limit(1);
  return r ? { repayment: repaymentFromRow(r.repayment), dealId: r.dealId } : null;
}

/**
 * The loan's transfer `tx` was read paying the buyer's deal address: written once, against that transfer only (a
 * loan whose transfer was replaced since is left alone). Returns then repay it without reading the chain again.
 */
export async function markLoanDelivered(id: string, tx: string, at = new Date()): Promise<void> {
  await db.update(schema.dealLoans).set({ deliveredAt: at })
    .where(and(eq(schema.dealLoans.id, id), eq(schema.dealLoans.disburseTx, tx), isNull(schema.dealLoans.deliveredAt)));
}

/** Deals whose loan is owed and not seen delivered: what their buyers get back waits on it (loans/waiting.ts). */
export async function dealsWithUndeliveredLoans(): Promise<Set<string>> {
  const rows = await db.select({ dealId: schema.dealLoans.dealId }).from(schema.dealLoans)
    .where(and(inArray(schema.dealLoans.status, [...OUTSTANDING]), isNull(schema.dealLoans.deliveredAt)));
  return new Set(rows.map((r) => r.dealId));
}

export interface NewRepayment {
  id?: string;
  loanId: string;
  amount: bigint;
  interestPart: bigint;
  principalPart: bigint;
  excess: bigint;
  source: RepaymentSource;
  ref: string;
  transfer: TransferState;
  tx: string | null;
  /** The moment the position was computed at: the next computation replays from it. */
  at: Date;
}

/**
 * The repayment, and its loan's updated_at moved on in the same transaction: its created_at is the moment it was
 * computed at, before the commit, so the compliance pass (compliance/record.ts staleComplianceDeals) reads the
 * loan's change instead.
 */
export async function insertRepayment(tx: LedgerTx, r: NewRepayment): Promise<LoanRepayment> {
  const [row] = await tx.insert(schema.loanRepayments).values({
    ...(r.id ? { id: r.id } : {}), loanId: r.loanId, amount: r.amount.toString(), interestPart: r.interestPart.toString(),
    principalPart: r.principalPart.toString(), excess: r.excess.toString(), source: r.source, ref: r.ref,
    transfer: r.transfer, tx: r.tx, createdAt: r.at,
  }).returning();
  await tx.update(schema.dealLoans).set({ updatedAt: new Date() }).where(eq(schema.dealLoans.id, r.loanId));
  return repaymentFromRow(row);
}

/** The loan is paid: REPAID, closed now. */
export async function closeLoanIn(tx: LedgerTx, id: string, now: Date): Promise<void> {
  await tx.update(schema.dealLoans).set({ status: 'REPAID', closedAt: now, updatedAt: now })
    .where(and(eq(schema.dealLoans.id, id), inArray(schema.dealLoans.status, [...OUTSTANDING])));
}

// ---- the hot wallet's transfers to the lender (loans/transfers.ts) ------------

export async function repaymentsToTransfer(): Promise<LoanRepayment[]> {
  const rows = await db.select().from(schema.loanRepayments)
    .where(inArray(schema.loanRepayments.transfer, ['QUEUED', 'SENDING'])).orderBy(asc(schema.loanRepayments.createdAt)).limit(50);
  return rows.map(repaymentFromRow);
}

/** QUEUED -> SENDING under a fresh claim token; null when someone else has it. */
export async function claimRepaymentTransfer(id: string): Promise<string | null> {
  const claim = randomUUID();
  const rows = await db.update(schema.loanRepayments)
    .set({ transfer: 'SENDING', claim, claimedAt: new Date(), tx: null, txNonce: null })
    .where(and(eq(schema.loanRepayments.id, id), eq(schema.loanRepayments.transfer, 'QUEUED')))
    .returning({ id: schema.loanRepayments.id });
  return rows.length ? claim : null;
}

/** Written before the transfer is broadcast; throws (so it is never sent) when the claim was taken over. */
export async function recordRepaymentTransfer(id: string, claim: string, s: { tx: string; nonce: number }): Promise<void> {
  const rows = await db.update(schema.loanRepayments).set({ tx: s.tx, txNonce: s.nonce })
    .where(and(eq(schema.loanRepayments.id, id), eq(schema.loanRepayments.claim, claim),
      eq(schema.loanRepayments.transfer, 'SENDING'), isNull(schema.loanRepayments.tx)))
    .returning({ id: schema.loanRepayments.id });
  if (!rows.length) throw new Error('this repayment transfer was taken over: not sent');
}

/** The SENDING row still under `claim`: what a pass looked at, not a claim another pass took since. */
const underClaim = (id: string, claim: string | null) => and(
  eq(schema.loanRepayments.id, id), eq(schema.loanRepayments.transfer, 'SENDING'),
  claim === null ? isNull(schema.loanRepayments.claim) : eq(schema.loanRepayments.claim, claim),
);

export async function finishRepaymentTransfer(id: string, claim: string | null): Promise<void> {
  await db.update(schema.loanRepayments).set({ transfer: 'DONE' }).where(underClaim(id, claim));
}

/** Back to QUEUED, its transfer forgotten: only once that transfer can never land, or none was written down. */
export async function requeueRepaymentTransfer(id: string, claim: string | null): Promise<void> {
  await db.update(schema.loanRepayments).set({ transfer: 'QUEUED', claim: null, claimedAt: null, tx: null, txNonce: null })
    .where(underClaim(id, claim));
}

/** Repaid out of accounts or collections, still in the hot wallet: the bridge map's check counts it. */
export async function loanTransfersInFlight(): Promise<bigint> {
  const [r] = await db.select({ total: sql<string>`coalesce(sum(${schema.loanRepayments.amount}::numeric), 0)` })
    .from(schema.loanRepayments).where(inArray(schema.loanRepayments.transfer, ['QUEUED', 'SENDING']));
  return whole(r?.total);
}

// ---- deposits and public returns --------------------------------------------

/**
 * Loan deposits minted to the lender wallet and not recorded as a repayment yet. Never a Bitcoin credit: loans are in
 * USD, and its net is mBTC (as deal.repository.ts uncreditedAccountDeposits keeps them out of the account ledger).
 */
export async function unrecordedLoanDeposits(): Promise<Array<{ loanId: string; depositRef: string; net: bigint; mintTx: string | null }>> {
  const rows = await db.execute(sql`
    SELECT i.loan_id, c.deposit_ref, c.net, c.mint_tx
    FROM rail_deposit_credits c JOIN deposit_intents i ON i.id = c.intent_id
    WHERE i.loan_id IS NOT NULL
      AND (i.network IS NULL OR i.network NOT IN (${sql.join(BITCOIN_NETWORK_NAMES.map((n) => sql`${n}`), sql`, `)}))
      AND NOT EXISTS (SELECT 1 FROM bitcoin_deposit_credits b WHERE b.deposit_ref = c.deposit_ref)
      AND NOT EXISTS (SELECT 1 FROM loan_repayments r WHERE r.ref = 'deposit:' || c.deposit_ref)`);
  return (rows as unknown as Array<{ loan_id: string; deposit_ref: string; net: string; mint_tx: string | null }>)
    .map((r) => ({ loanId: r.loan_id, depositRef: r.deposit_ref, net: BigInt(r.net), mintTx: r.mint_tx }));
}

/** The deal's public collections that went to its loan in full: they have no refund row (rails/public-payouts.ts). */
export async function collectRefsRepaid(dealId: string): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT substring(r.ref from 6) AS collect_ref
    FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
    WHERE l.deal_id = ${dealId} AND r.source = 'PUBLIC_RETURN' AND r.excess = '0'`);
  return (rows as unknown as Array<{ collect_ref: string }>).map((r) => r.collect_ref);
}
