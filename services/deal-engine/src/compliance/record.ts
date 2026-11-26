import { hkdfSync, randomBytes } from 'node:crypto';
import { and, eq, isNull, lt, sql } from 'drizzle-orm';
import { db, schema } from '../db/client';
import type { DealRepository } from '../deal.repository';
import { encryptJson, decryptJson, type KeyService } from '../crypto';
import { secretOrUndefined } from '../secrets';
import { ethers } from 'ethers';
import { securex } from '../securex.service';
import { feeLines } from '../b2b/purchase';
import { loanStore } from '../loans/store';

/**
 * The compliance record of a deal: what anti-money-laundering rules require
 * be kept, kept APART from the deal.
 *
 * WHAT IT HOLDS. Who, when and how much -- and nothing commercial. The
 * parties and their verified identities (from KYC), the screening results,
 * the amounts and dates, the goods only as category and HS code, the
 * countries they travel between, and every transaction on every chain:
 * deposits with the paying addresses, withdrawals with their destinations,
 * the escrow's own references. Not the description, the terms, the
 * milestones' wording or the documents: those go with the deal's key.
 *
 * HOW IT IS KEPT. Encrypted under the compliance key: derived from its own
 * root (COMPLIANCE_ROOT_KEY, not the application's) and from this record's
 * own secret. Deleting a deal -- or a deal's key -- never touches it.
 * Reading it needs a stated reason and is logged, every time.
 *
 * HOW LONG. Until `retainUntil`: the deal's close plus the retention period
 * (COMPLIANCE_RETENTION_YEARS, ten by default -- to be confirmed by counsel).
 * Then it is destroyed verifiably: its secret is deleted, so it can never be
 * decrypted again, and the platform log records that it was.
 */

/** Records are kept only where the compliance root is set; without it, nothing is written. */
export const complianceEnabled = () => Boolean(secretOrUndefined('COMPLIANCE_ROOT_KEY'));

const RETENTION_YEARS = Number(process.env.COMPLIANCE_RETENTION_YEARS ?? 10);

function complianceRoot(): Buffer {
  const b64 = secretOrUndefined('COMPLIANCE_ROOT_KEY');
  if (!b64) throw new Error('COMPLIANCE_ROOT_KEY is not set: compliance records cannot be kept');
  const key = Buffer.from(b64, 'base64');
  if (key.length !== 32) throw new Error('COMPLIANCE_ROOT_KEY must decode to 32 bytes');
  return key;
}

/** A key service whose one data key is this record's: the compliance root and the record's own secret. */
function recordKeys(recordId: string, secret: string): KeyService {
  const key = Buffer.from(hkdfSync('sha256', complianceRoot(), Buffer.from(secret, 'hex'), `settlx/compliance/${recordId}`, 32));
  return {
    dataKey: async () => key,
    blindIndexKey: async () => { throw new Error('not used'); },
    pepperKey: async () => { throw new Error('not used'); },
  };
}

const ctx = (recordId: string) => ({ scope: { kind: 'global' as const }, table: 'compliance_records', column: 'payload', rowId: recordId });

/** Everything the record holds, gathered from the deal as it stands. */
export async function complianceSnapshot(repo: DealRepository, dealId: string) {
  const deal: any = await repo.get(dealId);
  if (!deal || deal.erasedAt) return null;
  const party = async (userId: string | null) => {
    if (!userId) return null;
    const k: any = await repo.kycForUser(userId).catch(() => null);
    let sanctions: unknown = null;
    try { sanctions = k?.sanctionsCheck ? JSON.parse(k.sanctionsCheck) : null; } catch { sanctions = k?.sanctionsCheck ?? null; }
    return {
      userId,
      kyc: k ? {
        id: k.id, status: k.status, legalName: k.legalName, companyName: k.companyName,
        registrationNumber: k.registrationNumber, dateOfBirth: k.dateOfBirth, countryCode: k.countryCode,
        documentType: k.documentType, documentNumber: k.documentNumber, reviewedBy: k.reviewedBy, reviewedAt: k.reviewedAt,
      } : null,
      sanctions,
    };
  };
  const deposits = await repo.dealDeposits(dealId);
  const credits = await repo.depositCredits(deposits.map((d) => d.id));
  const withdrawals = await repo.dealWithdrawals(dealId);
  const milestones = await repo.listMilestones(dealId);
  const pair = deal.b2bRole ? await repo.b2bLinkRead(dealId) : null;
  // The accounts a public fiat deal pays out to and refunds to, as they stand
  // now: an account can be removed once its deal is over, so the record keeps
  // its details, not only its id.
  const bankAccount = async (id: string | null | undefined) => {
    if (!id) return null;
    const a: any = await repo.getBankAccount(id).catch(() => null);
    return a ? {
      id: a.id, userId: a.userId, holderName: a.holderName, accountNumber: a.accountNumber, bic: a.bic,
      bankName: a.bankName, currency: a.currency, verifiedAt: a.verifiedAt, verifiedBy: a.verifiedBy,
    } : { id };
  };
  const b2bFeeBps = Number(deal.b2bFeeBps ?? 0);
  const fees = b2bFeeBps > 0 ? feeLines(String(deal.totalAmount), Number(deal.feeBps ?? 0), b2bFeeBps) : null;
  // Rail amounts are kept in the SecureX token's base units; the record says them in money.
  const decimals = await securex()?.sx.tokenDecimals().catch(() => null);
  const money = (v: string | null | undefined) => (v == null || decimals == null ? v ?? null : ethers.formatUnits(BigInt(v), decimals));
  // A SettlX loan on the deal and every repayment (deal loans §4): the loan outlives the deal's erasure.
  const loans = await Promise.all((await loanStore.allOfDeal(dealId)).map(async (l) => ({
    id: l.id, borrowerId: l.borrowerId, status: l.status,
    requestedAmount: money(l.requestedAmount.toString()), principal: l.principal == null ? null : money(l.principal.toString()),
    aprBps: l.aprBps, termDays: l.termDays, requestedAt: l.requestedAt, offeredAt: l.offeredAt, offeredBy: l.offeredBy,
    acceptedAt: l.acceptedAt, disbursedAt: l.disbursedAt, dueAt: l.dueAt, closedAt: l.closedAt, disburseTx: l.disburseTx,
    repayments: (await loanStore.repayments(l.id)).map((r) => ({
      amount: money(r.amount.toString()), interestPart: money(r.interestPart.toString()), principalPart: money(r.principalPart.toString()),
      excess: money(r.excess.toString()), source: r.source, ref: r.ref, tx: r.tx, at: r.createdAt,
    })),
  })));
  return {
    deal: {
      id: deal.id, reference: deal.reference, state: deal.state, settlementChain: deal.settlementChain,
      rail: deal.rail,
      // Platform modes: public or secure, and where a public deal settles.
      privacy: deal.privacy ?? null, currency: deal.currency ?? null, chain: deal.chain ?? null,
      createdAt: deal.createdAt, proposedAt: deal.proposedAt, activatedAt: deal.activatedAt, completedAt: deal.completedAt,
      updatedAt: deal.updatedAt, escrow: deal.escrowContractId ?? deal.escrowAddress ?? null,
    },
    parties: { buyer: await party(deal.buyerId), seller: await party(deal.sellerId) },
    // Where the money of a public deal goes back to (the buyer's) and goes to (the seller's).
    settlementAccounts: {
      buyerBankAccountId: deal.buyerBankAccountId ?? null, sellerBankAccountId: deal.sellerBankAccountId ?? null,
      buyerBankAccount: await bankAccount(deal.buyerBankAccountId),
      sellerBankAccount: await bankAccount(deal.sellerBankAccountId),
      buyerRefundWallet: deal.buyerRefundWallet ?? null, sellerPayoutWallet: deal.sellerPayoutWallet ?? null,
    },
    amounts: {
      currency: deal.fundingCurrency, payoutCurrency: deal.payoutCurrency, total: String(deal.totalAmount),
      // The escrow takes fee_bps from the guaranty fund; on a back-to-back sale that is the base fee plus the
      // back-to-back fee (b2b_fee_bps, kept on the sale after its link is erased), while fee_amount was written at
      // creation with the base fee alone. So both lines, from the rates.
      feeBps: Number(deal.feeBps ?? 0), b2bFeeBps,
      fee: fees ? fees.feeAmount : deal.feeAmount,
      b2bFee: fees?.b2bFeeAmount ?? null,
      guarantyFund: deal.bufferAmount, funded: deal.fundedAmount,
      // Each tranche paid out: how much and when, not what the milestone was.
      tranches: milestones.filter((m: any) => m.releasedAt || m.txHash)
        .map((m: any) => ({ seq: m.seq, amount: m.trancheAmount, releasedAt: m.releasedAt, txHash: m.txHash })),
    },
    goods: {
      category: deal.productType, hsCode: deal.hsCode, originCountry: deal.originCountry,
      destinationCountry: deal.destinationCountry,
      buyerCountry: deal.buyerCountry, sellerCountry: deal.sellerCountry,
    },
    // A back-to-back pair (b2b/): which side this deal is, its other deal, how the supplier was paid, and each
    // supplier payout. The purchase is erased when it closes, its link and payout rows with it, so this is where who
    // was paid what is kept. A payout's ref is its ledger entry's (ACCOUNT), its wire order (WIRE, kept with the
    // bank's records) or its withdrawal (WALLET, kept below under transactions, by id).
    backToBack: deal.b2bRole ? {
      role: deal.b2bRole,
      saleDealId: pair?.link.saleDealId ?? null, purchaseDealId: pair?.link.purchaseDealId ?? null,
      traderId: pair?.link.traderId ?? null, supplierChannel: pair?.link.supplierChannel ?? null,
      supplierPayouts: (pair?.payouts ?? []).map((p) => ({ seq: p.seq, amount: money(p.amount), channel: p.channel, status: p.status, ref: p.ref ?? null, paidAt: p.paidAt ?? null })),
    } : null,
    transactions: {
      deposits: deposits.map((d) => ({
        network: d.network, account: d.accountRef, recipient: d.recipient, openedAt: d.createdAt, declared: d.declaredAmount,
        payments: credits.filter((c) => c.intentId === d.id).map((c) => ({ ref: c.depositRef, gross: money(c.gross), fee: money(c.fee), net: money(c.net), mintTx: c.mintTx, sweepTx: c.sweepTx, at: c.createdAt })),
      })),
      withdrawals: withdrawals.map((w) => ({
        id: w.id, network: w.network, party: w.party, holder: w.holder, destination: w.destination, gross: money(w.gross), fee: money(w.fee), net: money(w.net),
        status: w.status, burnTx: w.burnTx, payTx: w.payTx, ref: w.redemptionRef, requestedAt: w.createdAt,
      })),
    },
    loans,
    takenAt: new Date().toISOString(),
  };
}

/** Bring a deal's compliance record up to date. Never after it has been destroyed. */
export async function recordCompliance(repo: DealRepository, dealId: string): Promise<boolean> {
  const snapshot = await complianceSnapshot(repo, dealId);
  if (!snapshot) return false;
  let [row] = await db.select().from(schema.complianceRecords).where(eq(schema.complianceRecords.dealId, dealId)).limit(1);
  if (row?.destroyedAt) return false;
  if (!row) {
    [row] = await db.insert(schema.complianceRecords)
      .values({ dealId, secret: randomBytes(32).toString('hex') })
      .onConflictDoNothing().returning();
    if (!row) [row] = await db.select().from(schema.complianceRecords).where(eq(schema.complianceRecords.dealId, dealId)).limit(1);
  }
  const payload = await encryptJson(recordKeys(row.id, row.secret!), ctx(row.id), snapshot);
  const closed = ['COMPLETED', 'RELEASED', 'REFUNDED', 'CANCELLED'].includes(snapshot.deal.state);
  const retainUntil = closed && !row.retainUntil
    ? new Date(Date.now() + RETENTION_YEARS * 365.25 * 86_400_000) : row.retainUntil;
  await db.update(schema.complianceRecords)
    .set({ payload, version: row.version + 1, updatedAt: new Date(), retainUntil })
    .where(eq(schema.complianceRecords.id, row.id));
  return true;
}

/** Deals whose record is missing or older than the deal: what a pass refreshes. */
export async function staleComplianceDeals(limit = 50): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT d.id FROM deals d
    LEFT JOIN compliance_records c ON c.deal_id = d.id
    WHERE d.erased_at IS NULL AND d.state <> 'DRAFT'
      AND (c.id IS NULL OR (c.destroyed_at IS NULL AND (
        c.updated_at < d.updated_at
        OR EXISTS (SELECT 1 FROM deposit_intents i WHERE i.deal_id = d.id AND i.created_at > c.updated_at)
        OR EXISTS (SELECT 1 FROM deposit_intents i JOIN rail_deposit_credits r ON r.intent_id = i.id
                   WHERE i.deal_id = d.id AND r.created_at > c.updated_at)
        OR EXISTS (SELECT 1 FROM securex_withdrawals w WHERE w.deal_id = d.id AND w.updated_at > c.updated_at)
        OR EXISTS (SELECT 1 FROM deal_loans l WHERE l.deal_id = d.id AND l.updated_at > c.updated_at)
        OR EXISTS (SELECT 1 FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
                   WHERE l.deal_id = d.id AND r.created_at > c.updated_at))))
    LIMIT ${limit}`);
  return (rows as any[]).map((r) => r.id);
}

/** Read a deal's record: compliance only, with a reason, logged before it is decrypted. */
export async function readCompliance(dealId: string, actor: string, reason: string) {
  const [row] = await db.select().from(schema.complianceRecords).where(eq(schema.complianceRecords.dealId, dealId)).limit(1);
  if (!row) return { state: 'none' as const };
  await db.insert(schema.complianceAccess).values({ recordId: row.id, dealId, actor, reason });
  if (row.destroyedAt || !row.secret) return { state: 'destroyed' as const, destroyedAt: row.destroyedAt };
  return {
    state: 'kept' as const, version: row.version, updatedAt: row.updatedAt, retainUntil: row.retainUntil,
    record: await decryptJson(recordKeys(row.id, row.secret), ctx(row.id), row.payload),
  };
}

export async function complianceAccessLog(dealId?: string) {
  const q = db.select().from(schema.complianceAccess);
  return (dealId ? q.where(eq(schema.complianceAccess.dealId, dealId)) : q).orderBy(sql`${schema.complianceAccess.at} desc`).limit(200);
}

/** Destroy every record whose retention has run out: its secret goes, so it can never be read again. */
export async function destroyExpiredCompliance(log: (m: string, x?: unknown) => void): Promise<number> {
  const due = await db.select({ id: schema.complianceRecords.id, dealId: schema.complianceRecords.dealId })
    .from(schema.complianceRecords)
    .where(and(isNull(schema.complianceRecords.destroyedAt), lt(schema.complianceRecords.retainUntil, new Date())));
  for (const r of due) {
    await db.update(schema.complianceRecords).set({ secret: null, payload: null, destroyedAt: new Date() })
      .where(eq(schema.complianceRecords.id, r.id));
    log('compliance record destroyed at the end of its retention', { dealId: r.dealId });
  }
  return due.length;
}

/** One pass: refresh stale records, destroy expired ones. */
export async function complianceTick(repo: DealRepository, log: (m: string, x?: unknown) => void) {
  if (!complianceEnabled()) return;
  let kept = 0;
  for (const id of await staleComplianceDeals()) {
    try { if (await recordCompliance(repo, id)) kept++; } catch (e) { log('compliance record failed', { dealId: id, error: String(e) }); }
  }
  if (kept) log('compliance records brought up to date', { kept });
  await destroyExpiredCompliance(log);
}

export function startCompliance(repo: DealRepository, log: (m: string, x?: unknown) => void) {
  if (!complianceEnabled()) { log('COMPLIANCE_ROOT_KEY is not set: compliance records are NOT being kept'); return false; }
  const every = Number(process.env.COMPLIANCE_EVERY_SECS ?? 60) * 1000;
  const run = () => complianceTick(repo, log).catch((e) => log('compliance pass failed', String(e)));
  void run();
  setInterval(run, every).unref();
  return true;
}
