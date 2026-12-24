import { eq, and, or, asc, desc, isNull, isNotNull, ilike, sql, inArray, notInArray, lt, lte, gt, gte } from 'drizzle-orm';
import { ethers } from 'ethers';
import { db, schema } from './db/client';
import type { PurchaseLine } from './b2b/purchase';
import { purchaseCancelRefusal, saleAcceptRefusal, type SupplierChannel } from './b2b/lifecycle';
import type { SupplierPayContext } from './b2b/supplier-pay';
import { moneyAuditTarget } from './b2b/view';
import { BTC, bitcoinNetwork, transition, DealState, DealEvent, DealContext } from '@settlx/shared';
import { computeHash } from './audit';
import { keys, tokenDigest, blindIndex, sealRow, openRow, openRows, setDealSecrets, encryptField, decryptField, type DealSecrets } from './crypto';
import { deleteBlob } from './blob-store';
import { randomBytes, randomUUID } from 'node:crypto';
import { provisionAddress, activeChain } from './chain-wallets';
import { assertRegisteredKey } from './signing';
import { railsAllowed, type Mode, type Rails } from './modes';
import { FEE_DEFAULTS, FEE_KEYS, LENDING_DEFAULTS, LENDING_KEYS, type FeeKey, type LendingKey } from './settings';
import { publicDealFee, publicReserveRow } from './rails/reserve';
import { BITCOIN_NETWORK_NAMES, type MirrorCurrency } from './rails/mirror-currency';
import { finaliseUnderWay, fundingClaimRefusal, stillUnfunded } from './deal-cancel';
import { canonicalDealAmount } from './deal-amount';
import type { BankPartner, FiatCurrencyRow } from './fiat/banks';
import { SYSTEM_SENT, type HeldReason, type WireOrderRow } from './fiat/payouts';
import type { CustodyArrival, CustodyOrder, CustodyReport } from './fiat/backing';
import { moneyToBase } from './fiat/amounts';
import type { InspectionSite, InspectionWindow } from '@settlx/shared';
import { inspectionColumns } from './inspections/milestone-terms';
import type { LedgerTx } from './accounts/ledger';
import { displayToBase } from './securex/actions';
import { TopUpClaimLostError } from './securex/settlement';
import { isMilestoneSeq, MAX_MILESTONE_SEQ } from './securex/nonces';
import { owedBeforeErase } from './rails/eraser';
import type { NewEmail, OutboundEmail, OutboxStore } from './mail/outbox';
import { inviteEmail } from './mail/templates/invite';
import { INVITED_SELLER, contactsVisibleTo, secureInvitePending } from './modes-guards';
import {
  AcceptRefused, INVALID_INVITE_MESSAGE, INVITE_CAP_WINDOW_MS, INVITE_NOT_FOUND, INVITE_RATE_LIMITED, INVITE_TTL_MS, InviteError,
  NOT_INVITABLE, REISSUABLE, RESEND_TOO_SOON,
  acceptRails, classifyLookup, emailedAtInvite, existingInviteRefusal, inviteCapReached, inviteLink, inviteStatus, normaliseInviteEmail,
  resendRefusal,
  waitingInviteView, type InviteRole, type LookupResult, type WaitingInvite,
} from './counterparties/invites';

/** Where the invitation email's link points and where a failure to queue it is said (server.ts configures both). */
export interface InviteMailConfig {
  appOrigin: string;
  /** Given the invitation id and the error's kind only: never an address, a token or an error message. */
  log: (msg: string, detail: Record<string, unknown>) => void;
}

/** The inviter's name in the invitation email and on the register page when they have none on record. */
const NO_INVITER_NAME = 'A SettlX customer';

/**
 * An invitation row opened without its sealed token: the token leaves the row only into the sealed outbox body
 * (DealRepository.queueInviteEmail), never into a caller's hands.
 */
async function openInvite(row: any): Promise<any | null> {
  if (!row) return null;
  const { mailToken: _sealed, ...rest } = row;
  return openRow(keys(), 'seller_invites', rest);
}

/**
 * Whether an invitation email may name this deal: not a cancelled one, and not an orphan of the SecureX relay
 * (POST /v1/securex/deals records the row, context `{ chain: 'securex' }`, before putting it on chain; one left
 * DRAFT with no escrow never got there). A DRAFT made by POST /v1/deals has no escrow yet either and counts, as does
 * a b2b purchase, which has none by design.
 */
function liveDealForInvite(d: { state?: string | null; b2bRole?: string | null; escrowContractId?: string | null; context?: any }): boolean {
  if (d.state === 'CANCELLED') return false;
  const relayOrphan = d.state === 'DRAFT' && !d.b2bRole && !d.escrowContractId && d.context?.chain === 'securex';
  return !relayOrphan;
}

/**
 * The deal's context with `patch`'s top-level keys merged in, as an UPDATE's SET value: evaluated on the row the
 * UPDATE locked, so keys other writers stored stay. JSON drops undefined values, so those keys are left as stored.
 */
function mergeContext(patch: object) {
  return sql`COALESCE(${schema.deals.context}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb`;
}

/** What a log may say of an error on the invitation email path: its kind, never its message (which may hold data). */
function errorKind(e: unknown): string {
  const code = (e as any)?.code ?? (e as any)?.cause?.code;
  if (typeof code === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(code)) return code;
  return e instanceof Error ? e.name : 'error';
}

/** The funding of a deal could not be claimed (deal-cancel.ts fundingClaimRefusal): the message says why. */
export class FundingClaimRefused extends Error {}

/**
 * Whether new deals get a fresh address per party (§R10).
 *
 * Off by default: turning it on changes where a deal's money lands, and that is
 * an operator's decision. It only ever affects deals provisioned AFTER it is
 * set — an existing contract's buyer and seller addresses are immutable.
 */
const PER_DEAL_ADDRESSES = (process.env.PER_DEAL_ADDRESSES ?? 'off').toLowerCase() === 'on';

export type DealLink = typeof schema.dealLinks.$inferSelect;

/**
 * The Postgres error code (e.g. '23505' for a unique violation) from a
 * failed query, wherever drizzle-orm put it.
 *
 * drizzle-orm 0.45 wraps every driver error in `DrizzleQueryError`, whose own
 * `.code` is undefined — the original `PostgresError`, the one that actually
 * carries `.code`, is set as `.cause` (see drizzle-orm/errors.ts). Reading
 * `e.code` directly (as every unique-violation catch in this file did before
 * this helper existed) silently never matches, so the race-loser branch never
 * ran and a benign "someone else already inserted this" collapsed into a raw
 * 500. Checking both keeps working whichever shape a given drizzle/driver
 * version hands back.
 */
export function pgErrorCode(e: unknown): string | undefined {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | undefined;
  return (err?.code as string | undefined) ?? (err?.cause?.code as string | undefined);
}

/**
 * Holds a deal row for the rest of `tx` against eraseDeal, which locks it to
 * read again what the deal owes, and refuses a deal already erased. A share
 * lock: two inserts on one deal do not wait on each other, only on the erase.
 */
export async function holdDealAgainstErase(tx: LedgerTx, dealId: string): Promise<void> {
  const [deal] = await tx.select({ erasedAt: schema.deals.erasedAt }).from(schema.deals)
    .where(eq(schema.deals.id, dealId)).for('share');
  if (!deal) throw new Error(`deal ${dealId} not found`);
  if (deal.erasedAt) throw new Error(`deal ${dealId} is erased`);
}

// Stellar amounts are integers of 1e-7 ("stroops"). Money comparisons are done
// in these integers rather than as JS floats: `0.1 + 0.2 > 0.3` is true in
// binary floating point, and a ceiling check that can be off by one ulp is a
// ceiling check that can be crossed.
const STROOP_DECIMALS = 7;

export function toStroops(decimal: string | number): bigint {
  const s = String(decimal).trim();
  if (!/^-?\d+(\.\d+)?$/.test(s)) {
    throw new Error(`not a valid decimal amount: ${JSON.stringify(decimal)}`);
  }
  const neg = s.startsWith('-');
  const [whole, frac = ''] = (neg ? s.slice(1) : s).split('.');
  if (frac.length > STROOP_DECIMALS) {
    throw new Error(`amount has more than ${STROOP_DECIMALS} decimal places: ${s}`);
  }
  const v = BigInt(whole + frac.padEnd(STROOP_DECIMALS, '0'));
  return neg ? -v : v;
}

export function fromStroops(v: bigint): string {
  const neg = v < 0n;
  const abs = (neg ? -v : v).toString().padStart(STROOP_DECIMALS + 1, '0');
  const whole = abs.slice(0, -STROOP_DECIMALS);
  const frac = abs.slice(-STROOP_DECIMALS);
  return `${neg ? '-' : ''}${whole}.${frac}`;
}

/**
 * Each deal's erasable secret, for the key service. Cached: it is read on
 * every decrypt. A deal with no row is an older one, keyed from the root
 * alone; that answer is re-checked after a minute rather than trusted forever.
 */
const secretCache = new Map<string, { v: Buffer | 'erased' | null; at: number }>();
const dealSecretStore: DealSecrets = {
  async secretFor(dealId) {
    const c = secretCache.get(dealId);
    if (c && (c.v !== null || Date.now() - c.at < 60_000)) return c.v;
    const [row] = await db.select().from(schema.dealSecrets).where(eq(schema.dealSecrets.dealId, dealId)).limit(1);
    const v = !row ? null : row.erasedAt || !row.secret ? 'erased' as const : Buffer.from(row.secret, 'hex');
    secretCache.set(dealId, { v, at: Date.now() });
    return v;
  },
};
setDealSecrets(dealSecretStore);

/**
 * Where a deal is over: a bank account it names can then be edited or
 * deleted. Every other state is open. (There is no CLOSED or REJECTED state:
 * a rejected proposal goes back to DRAFT, which is still open.) SETTLED is
 * what a SecureX deal settled on chain is set to (setSecurexDealState).
 */
export const TERMINAL_DEAL_STATES = ['COMPLETED', 'RELEASED', 'REFUNDED', 'CANCELLED', 'SETTLED'] as const;

/** A wire order still to be sent to its bank account: queued, held, or returned and to be sent again. */
export const WIRE_ORDERS_TO_SEND = ['QUEUED', 'HELD', 'RETURNED'] as const;

/**
 * How long a deposit is watched for payments after it is opened, whatever its
 * status: a payment after expiry is still that user's money and is credited.
 */
export const DEPOSIT_WATCH_DAYS = 30;
/** A deposit the watcher still reads: it has a recipient and is inside the window. */
const depositWatched = () => and(
  sql`${schema.depositIntents.recipient} IS NOT NULL`,
  sql`${schema.depositIntents.createdAt} > now() - ${sql.raw(`interval '${DEPOSIT_WATCH_DAYS} days'`)}`,
);

/** The Bitcoin networks as a SQL list: what a sum in USD leaves out and a sum in BTC takes, and nothing else. */
const bitcoinNetworksSql = () => sql.join(BITCOIN_NETWORK_NAMES.map((n) => sql`${n}`), sql`, `);

/** What the seller fixes when accepting a public deal, as deal columns. Only what is given is written. */
export function acceptStampColumns(stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string }) {
  const set: { sellerBankAccountId?: string; sellerPayoutWallet?: string } = {};
  if (stamp.sellerBankAccountId !== undefined) set.sellerBankAccountId = stamp.sellerBankAccountId;
  if (stamp.sellerPayoutWallet !== undefined) set.sellerPayoutWallet = stamp.sellerPayoutWallet;
  return set;
}

/** A public fiat deal's expected incoming wire (fiat_expected_wires). */
export type ExpectedWire = typeof schema.fiatExpectedWires.$inferSelect;
/** A wire the bank saw land (fiat_arrivals), its note opened. */
export type FiatArrival = typeof schema.fiatArrivals.$inferSelect;
/** A wire a public fiat deal pays out or refunds (fiat_wire_orders). */
export type WireOrder = typeof schema.fiatWireOrders.$inferSelect;
export interface NewArrival {
  id: string; bankId: string; expectedId: string | null; dealId: string | null; currency: string;
  amount: string; valueDate: string; bankRef: string;
  status: 'CONFIRMED' | 'UNMATCHED'; issued: string | null; fee: string | null; note: string | null; confirmedBy: string;
}

/** A user's bank account, decrypted. */
export interface BankAccount {
  id: string; userId: string; holderName: string; accountNumber: string;
  bic: string | null; bankName: string | null; currency: string; label: string | null;
  verifiedAt: Date | null; verifiedBy: string | null; createdAt: Date; updatedAt: Date;
}

export class DealRepository {
  private inviteMail: InviteMailConfig = {
    appOrigin: process.env.APP_ORIGIN ?? 'http://localhost:5173',
    log: (msg, detail) => console.warn(msg, detail),
  };

  /** The app origin for invitation links and the log for a failure to queue one (server.ts). */
  configureInviteMail(cfg: Partial<InviteMailConfig>): void {
    this.inviteMail = { ...this.inviteMail, ...cfg };
  }

  async create(input: {
    reference: string;
    buyerId: string;
    sellerId: string;
    fundingCurrency: string;
    payoutCurrency: string;
    totalAmount: string;
    feeBps: number;
    feeAmount?: string;
    feePayer?: string;
    fundedAmount?: string;
    context: DealContext;
    refundDeadline?: Date;
    lcMode?: boolean;
    assetDescription?: string;
    productType?: string;
    destinationPort?: string;
    buyerCountry?: string;
    sellerCountry?: string;
    governingLawCountry?: string;
    incoterm?: string;
    hsCode?: string;
    originCountry?: string;
    destinationCountry?: string;
    /** Platform modes: stamped at creation, never changed (part A). */
    privacy: 'PUBLIC' | 'SECURE';
    rail: 'FIAT' | 'CRYPTO';
    currency?: string;
    /** Fiat deals: the bank holding the currency now (fiat/banks.ts). */
    bankId?: string;
    chain?: string;
    buyerBankAccountId?: string;
    buyerRefundWallet?: string;
    bufferAmount?: string;
    settlementChain?: 'stellar' | 'securex';
    /** A back-to-back purchase deal (b2b/): no escrow, private, erased when it closes. */
    b2bRole?: 'PURCHASE';
  }, opts: {
    /**
     * False for a route with a step after create that can still fail and abandon the deal (the b2b purchase, the
     * SecureX relay): it calls queueInviteEmailsForDeal itself after that step, so no email names a deal it gave up.
     */
    queueInviteEmail?: boolean;
  } = {}) {
    // Before anything is written: an amount its currency cannot hold is refused, never rounded.
    const totalAmount = canonicalDealAmount(String(input.totalAmount), input);
    const fxMode = input.fundingCurrency === input.payoutCurrency ? 'NONE' : 'PATH_PAYMENT';
    // `deals` is scoped to its OWN id, and the id is bound into the AAD, so it
    // has to exist before the encrypt — a database-side gen_random_uuid()
    // default would only be known after the write.
    const id = randomUUID();
    // The deal's own secret, before anything is encrypted under its key, so
    // that destroying it later erases the deal (see crypto/key-service.ts).
    await db.insert(schema.dealSecrets).values({ dealId: id, secret: randomBytes(32).toString('hex') });
    secretCache.delete(id);
    const sealed = await sealRow(keys(), 'deals', {
      id,
      reference: input.reference,
      assetDescription: input.assetDescription,
      productType: input.productType,
      destinationPort: input.destinationPort,
      incoterm: input.incoterm,
    });
    const [deal] = await db.insert(schema.deals).values({
      id: sealed.id,
      reference: sealed.reference,
      assetDescription: sealed.assetDescription,
      productType: sealed.productType,
      destinationPort: sealed.destinationPort,
      incoterm: sealed.incoterm,
      referenceBidx: await blindIndex(keys(), input.reference, 'ci'),
      buyerId: input.buyerId,
      sellerId: input.sellerId,
      fundingCurrency: input.fundingCurrency,
      payoutCurrency: input.payoutCurrency,
      fxMode,
      totalAmount,
      feeBps: input.feeBps,
      feeAmount: input.feeAmount,
      feePayer: input.feePayer ?? 'BUYER',
      privacy: input.privacy,
      rail: input.rail,
      currency: input.currency,
      bankId: input.bankId,
      chain: input.chain,
      buyerBankAccountId: input.buyerBankAccountId,
      buyerRefundWallet: input.buyerRefundWallet,
      bufferAmount: input.bufferAmount,
      fundedAmount: input.fundedAmount,
      state: 'DRAFT',
      lcMode: input.lcMode ?? false,
      buyerCountry: input.buyerCountry,
      sellerCountry: input.sellerCountry,
      governingLawCountry: input.governingLawCountry,
      hsCode: input.hsCode,
      originCountry: input.originCountry,
      destinationCountry: input.destinationCountry,
      context: input.context,
      settlementChain: input.settlementChain ?? 'stellar',
      b2bRole: input.b2bRole ?? null,
      refundDeadline: input.refundDeadline,
    }).returning();
    await this.writeAudit(deal.id, 'system', 'DEAL_CREATED', {
      reference: input.reference,
      totalAmount: input.totalAmount,
      feeAmount: input.feeAmount,
      fundedAmount: input.fundedAmount,
      feePayer: input.feePayer ?? 'BUYER',
    });
    const created = (await openRow(keys(), 'deals', deal))!;
    // Every deal is created here, so this is where the invitation email of a pending invitee it names goes out (D4):
    // the deal exists and its reference is known. A route whose later steps can still abandon the deal opts out and
    // queues after them. Queueing never fails the deal; a deal whose insert threw never gets here.
    if (opts.queueInviteEmail !== false) await this.queueInviteEmailsForDeal(created);
    return created;
  }

  async get(id: string) {
    const [deal] = await db.select().from(schema.deals).where(eq(schema.deals.id, id));
    return (await openRow(keys(), 'deals', deal))!;
  }

  // Apply an event: validate via the state machine, persist, audit — atomically.
  async apply(id: string, event: DealEvent, actor = 'system') {
    return await db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, id));
      if (!deal) throw new Error(`Deal ${id} not found`);
      return this.transitionInTx(tx, deal, event, actor, {});
    });
  }

  /**
   * One state transition inside the caller's transaction: validated by the
   * state machine against the context being written, persisted with `set`
   * in the same update, and appended to the deal's audit chain.
   */
  private async transitionInTx(
    tx: any, deal: any, event: DealEvent, actor: string, set: Record<string, unknown>,
  ) {
    const id: string = deal.id;
    const context = (set.context ?? deal.context) as DealContext;
    const next: DealState = transition(deal.state as DealState, event, context);

    await tx.update(schema.deals)
      .set({ ...set, state: next, updatedAt: new Date() })
      .where(eq(schema.deals.id, id));

    // Every deal's every state transition goes through here — by far the
    // highest-frequency audit write in the system — and it inserted
    // `payload` raw instead of sealing it like writeAudit() does. db:verify
    // flagged the result: audit_events.payload sitting unencrypted for most
    // of the table.
    await this.chainAuditInTx(tx, id, actor, { event, from: deal.state, to: next });

    return { ...deal, ...set, state: next };
  }

  /** Append one event to a deal's audit chain inside the caller's transaction (sealed like writeAudit). */
  private async chainAuditInTx(tx: any, dealId: string, actor: string, payload: unknown, eventType = 'STATE_TRANSITION') {
    const [last] = await tx.select().from(schema.auditEvents)
      .where(eq(schema.auditEvents.dealId, dealId))
      .orderBy(desc(schema.auditEvents.id))
      .limit(1);
    const prevHash = last?.thisHash ?? null;
    const thisHash = computeHash({ dealId, actor, eventType, payload, prevHash });
    const sealed = await sealRow(keys(), 'audit_events', { thisHash, dealId, payload });
    await tx.insert(schema.auditEvents).values({ dealId, actor, eventType, payload: sealed.payload, prevHash, thisHash });
  }

  /**
   * A state written directly, outside the state machine, with its audit line: for a purchase deal, which has no
   * escrow, so FINALISE (escrowFunded), COMPLETE and the refund events cannot apply. `why` names the reason.
   */
  private async forceStateInTx(tx: any, deal: { id: string; state: string }, to: DealState, actor: string, why: string, set: Record<string, unknown> = {}) {
    await tx.update(schema.deals).set({ ...set, state: to, updatedAt: new Date() }).where(eq(schema.deals.id, deal.id));
    await this.chainAuditInTx(tx, deal.id, actor, { event: why, from: deal.state, to });
  }

  async recordFxSwap(id: string, fx: {
    swapTxHash: string;
    rate: number;
    fundingCurrency: string;
    payoutCurrency: string;
    invoiceFunding: string;   // invoice in funding ccy (e.g. "100.00" EURC)
    payoutAmount: string;     // converted amount in payout ccy (e.g. "110.0000000" USDC)
    feeTxHash?: string;
    feeCollected?: string;    // fee in funding ccy
    sourceMax?: string;       // sendMax cap on the swap
  }) {
    await this.writeAudit(id, 'settlement', 'FX_SWAP', {
      ...fx,
      explorer: `https://stellar.expert/explorer/testnet/tx/${fx.swapTxHash}`,
    });
  }

  async recordRefund(id: string, refund: {
    txHash: string;
    amount: string;
    currency: string;
    mode: 'TIMELOCK' | 'DISPUTE';   // timelock (no signers) vs early 2-of-3
    recipient: string;              // 'BUYER'
  }) {
    await this.writeAudit(id, 'settlement', 'REFUNDED_ONCHAIN', {
      ...refund,
      explorer: `https://stellar.expert/explorer/testnet/tx/${refund.txHash}`,
    });
  }


  /**
   * Merge `patch` into the deal's context in one statement, on the row as it stands when the UPDATE holds its lock:
   * a read-merge-write here would drop whatever another writer stored in between (the post-quantum decision, a funding
   * claim). Top-level keys, as a spread; a key whose value is undefined is left as stored (JSON drops it).
   */
  async updateContext(id: string, patch: Partial<DealContext>) {
    const [row] = await db.update(schema.deals)
      .set({ context: mergeContext(patch), updatedAt: new Date() })
      .where(eq(schema.deals.id, id))
      .returning({ context: schema.deals.context });
    if (!row) throw new Error(`Deal ${id} not found`);
    return row.context as DealContext;
  }

  /**
   * Store a deal's post-quantum decision (securex/pq-deal.ts) unless one is stored already: the first writer wins, and
   * what is answered is the decision stored, which may be another writer's. Legacy is stored as JSON null, a key that
   * exists, so it is never decided twice. An erased deal (eraseDeal) is never written: it has no parties, no escrow and
   * nothing left to sign, so it stores nothing and answers legacy.
   */
  async setSecurexPqOnce(id: string, pq: { scheme: 2 } | null): Promise<{ scheme: 2 } | null> {
    const context = sql`COALESCE(${schema.deals.context}, '{}'::jsonb)`;
    await db.update(schema.deals)
      .set({ context: sql`jsonb_set(${context}, '{securexPq}', ${JSON.stringify(pq)}::jsonb)`, updatedAt: new Date() })
      .where(and(eq(schema.deals.id, id), isNull(schema.deals.erasedAt), sql`NOT (${context} ? 'securexPq')`));
    const [row] = await db.select({ context: schema.deals.context, erasedAt: schema.deals.erasedAt }).from(schema.deals)
      .where(eq(schema.deals.id, id));
    if (!row) throw new Error(`Deal ${id} not found`);
    if (row.erasedAt) return null;
    const stored = (row.context ?? {}) as Record<string, unknown>;
    if (!('securexPq' in stored)) throw new Error(`Deal ${id} holds no post-quantum decision after storing one`);
    return stored.securexPq as { scheme: 2 } | null;
  }

  /**
   * Decrypts each payload. Chain verification therefore needs key access — it
   * is an authorized operation now, not something anyone with database read can
   * perform (docs/Confidentiality-Spec.md §R13).
   */
  async getAudit(id: string) {
    const rows = await db.select().from(schema.auditEvents)
      .where(eq(schema.auditEvents.dealId, id))
      .orderBy(asc(schema.auditEvents.id));
    return openRows(keys(), 'audit_events', rows);
  }

  /** `q`: the database, or a caller's transaction the event is written in (recordAuditWithin). */
  private async writeAudit(dealId: string | null, actor: string, eventType: string, payload: unknown, q: typeof db | LedgerTx = db) {
    // An erased deal stays erased: nothing new is written about it.
    if (dealId && (await dealSecretStore.secretFor(dealId)) === 'erased') return;
    // `isNull` for platform-level events, not `eq(col, null)`. SQL `= NULL` is
    // never true, so the latter would silently find no predecessor and make
    // every platform event a chain root — leaving the log for signups, factor
    // removals and key rotations with no tamper-evidence at all, while looking
    // exactly like a working chain.
    const [last] = await q.select().from(schema.auditEvents)
        .where(dealId === null ? isNull(schema.auditEvents.dealId) : eq(schema.auditEvents.dealId, dealId))
        .orderBy(desc(schema.auditEvents.id))   // newest first
        .limit(1);
    const prevHash = last?.thisHash ?? null;
    // The chain is computed over the PLAINTEXT payload and the ciphertext is
    // what gets stored — see docs/Confidentiality-Spec.md §R13. Hashing the
    // ciphertext instead would make the chain unverifiable after a key
    // rotation, and would bind randomness rather than content. The trade-off
    // is that verifyChain becomes an authorized operation needing key access,
    // rather than something anyone with database read can check.
    const thisHash = computeHash({ dealId, actor, eventType, payload, prevHash });
    const sealed = await sealRow(keys(), 'audit_events', { thisHash, dealId, payload });
    await q.insert(schema.auditEvents).values({
      dealId, actor, eventType, payload: sealed.payload, prevHash, thisHash,
    });
  }

  async setEscrowAddress(id: string, escrowAddress: string, sellerWallet: string) {
    await db.update(schema.deals)
      .set({ escrowAddress, updatedAt: new Date() })
      .where(eq(schema.deals.id, id));
    await this.writeAudit(id, 'settlement', 'ESCROW_PROVISIONED', { escrowAddress, sellerWallet });
  }

  async recordSettlement(id: string, txHash: string) {
    await this.writeAudit(id, 'settlement', 'SETTLED_ONCHAIN', {
      txHash,
      explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
    });
  }

  async list(opts: {
    limit?: number; offset?: number; state?: string; search?: string;
    buyerId?: string; sellerId?: string; partyId?: string;
  } = {}) {
    const { limit = 50, offset = 0, state, search, buyerId, sellerId, partyId } = opts;
    const conditions = [];
    if (state) conditions.push(eq(schema.deals.state, state));
    if (buyerId) conditions.push(eq(schema.deals.buyerId, buyerId));
    if (sellerId) conditions.push(eq(schema.deals.sellerId, sellerId));
    // A trader is buyer on some deals and seller on others: both, in one list.
    if (partyId) conditions.push(or(eq(schema.deals.buyerId, partyId), eq(schema.deals.sellerId, partyId))!);
    if (search) {
      // `assetDescription` is encrypted at rest, so it can no longer be reached
      // by a SQL substring match — see docs/Confidentiality-Spec.md §R12. This
      // is the deliberate cost of the requirement, not an oversight.
      //
      // `reference` is encrypted too, so even substring matching on it is gone.
      // What remains is an EXACT reference hit via the blind index — indexed,
      // and the common case, since people paste a reference rather than type a
      // fragment of one. Free-text search across descriptions would require
      // decrypting every candidate row, which does not paginate and would hand
      // any authenticated user an expensive full scan.
      conditions.push(eq(schema.deals.referenceBidx, await blindIndex(keys(), search, 'ci')));
    }
    const where = conditions.length ? and(...conditions) : undefined;
    const [items, countRows] = await Promise.all([
      db.select().from(schema.deals).where(where)
        .orderBy(desc(schema.deals.createdAt)).limit(limit).offset(offset),
      db.select({ count: sql<number>`count(*)::int` }).from(schema.deals).where(where),
    ]);
    return { items: await openRows(keys(), 'deals', items), total: countRows[0]?.count ?? 0 };
  }

  // ---------------------------------------------------------------------
  // Dashboard KPIs — first grouped/aggregate queries in this repository.
  // Every average is computed only over rows where both timestamps in the
  // pair are actually set (real durations, never a fabricated/default one).
  // ---------------------------------------------------------------------

  /** Deals by state. `totalAmount` leaves out the deals in BTC, summed apart in `btcTotalAmount`: BTC is never counted as dollars. */
  async kpiDealVolume() {
    const byState = await db.select({
      state: schema.deals.state,
      count: sql<number>`count(*)::int`,
      totalAmount: sql<string>`coalesce(sum(${schema.deals.totalAmount}) filter (where ${schema.deals.currency} IS DISTINCT FROM 'BTC'), 0)::text`,
      btcTotalAmount: sql<string>`coalesce(sum(${schema.deals.totalAmount}) filter (where ${schema.deals.currency} = 'BTC'), 0)::text`,
    }).from(schema.deals).groupBy(schema.deals.state);

    const avgSecs = async (to: any, from: any) => {
      const [row] = await db.select({
        avgSecs: sql<number | null>`avg(extract(epoch from ${to} - ${from}))::float`,
      }).from(schema.deals).where(and(isNotNull(to), isNotNull(from)));
      return row?.avgSecs ?? null;
    };

    return {
      byState,
      avgSecsDraftToProposed: await avgSecs(schema.deals.proposedAt, schema.deals.createdAt),
      avgSecsProposedToAccepted: await avgSecs(schema.deals.sellerAcceptedAt, schema.deals.proposedAt),
      avgSecsAcceptedToActive: await avgSecs(schema.deals.activatedAt, schema.deals.sellerAcceptedAt),
      avgSecsActiveToCompleted: await avgSecs(schema.deals.completedAt, schema.deals.activatedAt),
    };
  }

  async kpiControllerStats() {
    const byStatus = await db.select({
      status: schema.inspectionMissions.status,
      count: sql<number>`count(*)::int`,
    }).from(schema.inspectionMissions).groupBy(schema.inspectionMissions.status);

    const [accept] = await db.select({
      avgSecs: sql<number | null>`avg(extract(epoch from ${schema.inspectionMissions.acceptedAt} - ${schema.inspectionMissions.assignedAt}))::float`,
    }).from(schema.inspectionMissions).where(isNotNull(schema.inspectionMissions.acceptedAt));

    const [profile] = await db.select({
      avgRating: sql<number | null>`avg(${schema.controllerProfiles.rating})::float`,
      avgTrustScore: sql<number | null>`avg(${schema.controllerProfiles.trustScore})::float`,
      controllerCount: sql<number>`count(*)::int`,
    }).from(schema.controllerProfiles);

    return {
      byStatus,
      avgAcceptSecs: accept?.avgSecs ?? null,
      avgRating: profile?.avgRating ?? null,
      avgTrustScore: profile?.avgTrustScore ?? null,
      controllerCount: profile?.controllerCount ?? 0,
    };
  }

  async kpiDisputeStats(staleAfterDays = 3) {
    const [totals] = await db.select({
      totalMilestones: sql<number>`count(*)::int`,
      everDisputed: sql<number>`count(*) filter (where ${schema.milestones.disputedAt} is not null)::int`,
      currentlyDisputed: sql<number>`count(*) filter (where ${schema.milestones.state} = 'DISPUTED')::int`,
      stale: sql<number>`count(*) filter (where ${schema.milestones.state} = 'DISPUTED' and ${schema.milestones.disputedAt} < now() - (${staleAfterDays} || ' days')::interval)::int`,
    }).from(schema.milestones);

    const [resolution] = await db.select({
      avgResolutionSecs: sql<number | null>`avg(extract(epoch from ${schema.milestones.releasedAt} - ${schema.milestones.disputedAt}))::float`,
    }).from(schema.milestones).where(and(
      isNotNull(schema.milestones.disputedAt),
      isNotNull(schema.milestones.releasedAt),
    ));

    return {
      totalMilestones: totals?.totalMilestones ?? 0,
      everDisputed: totals?.everDisputed ?? 0,
      currentlyDisputed: totals?.currentlyDisputed ?? 0,
      staleDisputes: totals?.stale ?? 0,
      avgResolutionSecs: resolution?.avgResolutionSecs ?? null,
    };
  }

  /**
   * `bufferLocation` is written HERE, together with the contract id, and
   * nowhere else. The marker describes how a specific contract instance was
   * constructed — a deal recorded as 'ESCROW' against a contract built with
   * buffer_total = 0 would panic on its first ancillary payment — so the two
   * values are only ever safe to set in one statement.
   */
  async setEscrowContract(
    dealId: string,
    contractId: string,
    timelockWindowSecs: number,
    bufferLocation: 'ESCROW' | 'POOLED',
  ) {
    await db
      .update(schema.deals)
      .set({ escrowContractId: contractId, timelockWindowSecs, bufferLocation, updatedAt: new Date() })
      .where(eq(schema.deals.id, dealId));
  }

  async getMilestone(dealId: string, seq: number) {
    const [m] = await db.select().from(schema.milestones)
      .where(and(eq(schema.milestones.dealId, dealId), eq(schema.milestones.seq, seq))).limit(1);
    return openRow(keys(), 'milestones', m);
  }

  async setMilestoneState(milestoneId: string, patch: {
    state: string; claimedBy?: string; claimedAt?: Date; acceptedAt?: Date; disputeReason?: string; disputedAt?: Date; releasedAt?: Date; txHash?: string; preDisputeState?: string | null;
  }) {
    await db.update(schema.milestones)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(schema.milestones.id, milestoneId));
  }

  /**
   * A milestone DISPUTED, only while it is still in one of `from` (b2b/lifecycle.ts disputableFrom). The route read
   * its state first: a release recorded in between (markMilestoneReleased) must not be overwritten, which would leave a
   * purchase milestone DISPUTED that its sale released and paid, and the pair never closed. False when it moved on.
   */
  async disputeMilestone(milestoneId: string, from: string[], patch: { disputeReason: string; disputedAt: Date; preDisputeState?: string }): Promise<boolean> {
    const rows = await db.update(schema.milestones)
      .set({ state: 'DISPUTED', ...patch, updatedAt: new Date() })
      .where(and(eq(schema.milestones.id, milestoneId), inArray(schema.milestones.state, from)))
      .returning({ id: schema.milestones.id });
    return rows.length > 0;
  }

  async maybeComplete(dealId: string) {
    const ms = await this.listMilestones(dealId);
    if (ms.length > 0 && ms.every((m) => m.state === 'RELEASED')) {
      await this.updateContext(dealId, { allMilestonesReleased: true } as any);
      await this.markCompleted(dealId);
      return this.apply(dealId, 'COMPLETE', 'system');
    }
  }

  // --- milestone-scoped 2-of-3 proposals (keyed on milestoneId) ---
  async getMilestoneProposal(dealId: string, milestoneId: string) {
    const [p] = await db.select().from(schema.releaseProposals)
      .where(and(
        eq(schema.releaseProposals.dealId, dealId),
        eq(schema.releaseProposals.milestoneId, milestoneId),
      )).limit(1);
    // `approvals` is encrypted at rest (same reasoning as addApproval below) —
    // this sibling read of the same column was missed when that one was
    // fixed, so it came back as a ciphertext string instead of an array.
    // Every caller does `p.approvals.map(...)`, which threw and took down
    // the whole deal detail page (via the top-level ErrorBoundary) the
    // instant an operator opened a deal with a milestone release proposed.
    return openRow(keys(), 'release_proposals', p);
  }

  async createMilestoneProposal(dealId: string, milestoneId: string, approver: string, rationale?: string) {
    const existing = await this.getMilestoneProposal(dealId, milestoneId);
    if (existing && existing.status === 'PROPOSED') return existing;
    const approvals = [{ approver, at: new Date().toISOString(), rationale: rationale || undefined }];
    // Same encrypted-jsonb column as the deal-wide createProposal() below,
    // which seals it — this sibling didn't, so every milestone-scoped
    // release proposal was written to the database in plaintext.
    const sealedNew = await sealRow(keys(), 'release_proposals', { dealId, approvals });
    const [p] = await db.insert(schema.releaseProposals)
      .values({ id: sealedNew.id, dealId, milestoneId, kind: 'RELEASE', approvals: sealedNew.approvals, status: 'PROPOSED', threshold: 2 })
      .returning();
    return p ? openRow(keys(), 'release_proposals', p) : null;
  }

  // `SELECT ... FOR UPDATE` inside a transaction: without this, two
  // near-simultaneous cosign requests for the same milestone (two operators
  // clicking within the same DB round-trip) could both read the proposal
  // BEFORE either write lands, both independently compute "this is the 2nd
  // approval, threshold met", and both go on to call the on-chain
  // `release_amount` for the same milestone — a real double-payout, since
  // the contract itself only tracks a cumulative total, not milestone
  // identity, so it has no way to know the second call was a duplicate. The
  // row lock serializes the two requests: the second one only proceeds
  // after the first has committed, at which point it sees `status !==
  // 'PROPOSED'` and throws instead of executing again.
  async addMilestoneApproval(dealId: string, milestoneId: string, approver: string, rationale?: string) {
    return db.transaction(async (tx) => {
      const [p] = await tx.select().from(schema.releaseProposals)
        .where(and(
          eq(schema.releaseProposals.dealId, dealId),
          eq(schema.releaseProposals.milestoneId, milestoneId),
        ))
        .for('update')
        .limit(1);
      if (!p) throw new Error('no open milestone proposal');
      if (p.status !== 'PROPOSED') throw new Error(`proposal already ${p.status}`);
      // Same fix as addApproval() below: `approvals` is encrypted at rest, so
      // reading it raw hands `approvals.some(...)` a ciphertext string instead
      // of an array. Decrypt, mutate, re-seal, inside the same locked
      // transaction the double-payout guard depends on.
      const opened = await openRow(keys(), 'release_proposals', p as any);
      const approvals = (opened?.approvals as Array<{ approver: string; at: string; rationale?: string }>) ?? [];
      if (approvals.some((a) => a.approver === approver)) {
        // A retry of the approval that met the quorum -- typically the same
        // request again after the passkey check it ran into. Hand the
        // proposal back so the caller can carry on and execute it.
        if (approvals.length >= p.threshold) return { ...(opened ?? p), approvals };
        throw new Error(`${approver} already approved`);
      }
      approvals.push({ approver, at: new Date().toISOString(), rationale: rationale || undefined });
      const sealed = await sealRow(keys(), 'release_proposals', { id: p.id, dealId: p.dealId, approvals });
      await tx.update(schema.releaseProposals).set({ approvals: sealed.approvals, updatedAt: new Date() })
        .where(eq(schema.releaseProposals.id, p.id));
      return { ...(opened ?? p), approvals };
    });
  }

  async markMilestoneProposalExecuted(dealId: string, milestoneId: string, txHash: string) {
    await db.update(schema.releaseProposals)
      .set({ status: 'EXECUTED', txHash, updatedAt: new Date() })
      .where(and(
        eq(schema.releaseProposals.dealId, dealId),
        eq(schema.releaseProposals.milestoneId, milestoneId),
      ));
  }

  async provisionWalletForUser(userId: string): Promise<string> {
    // Idempotent: reuse an existing account-level wallet for this user.
    const [existing] = await db.select().from(schema.userWallets)
      .where(and(eq(schema.userWallets.userId, userId), isNull(schema.userWallets.dealId)))
      .limit(1);
    if (existing) return existing.publicKey;

    // Chain-aware: Stellar creates and funds an account, SecureX has nothing
    // to create. See chain-wallets.ts for why the SecureX address is one
    // nobody can sign with.
    const w = await provisionAddress();
    const publicKey = w.publicKey;

    try {
      await db.insert(schema.userWallets).values({
        userId,
        publicKey,
        usdcTrustline: w.usdcTrustline,
        eurcTrustline: w.eurcTrustline,
        masterKeyDisabled: w.masterKeyDisabled,
        status: w.status,
      });
    } catch (e: any) {
      // Same race as walletForDeal below, for the account-level wallet: two
      // concurrent calls (two tabs, a retried request) can both pass the
      // `existing` check before either inserts. Without this, the loser threw
      // a raw unique-violation past the caller instead of returning the
      // winner's address; the freshly funded account it provisioned is simply
      // abandoned, same trade-off as the per-deal case.
      if (pgErrorCode(e) !== '23505') throw e;
      const [winner] = await db.select().from(schema.userWallets)
        .where(and(eq(schema.userWallets.userId, userId), isNull(schema.userWallets.dealId)))
        .limit(1);
      if (!winner) throw e;
      return winner.publicKey;
    }
    return publicKey;
  }

  /**
   * The address this party uses for THIS deal — see
   * docs/Confidentiality-Spec.md §R10.
   *
   * One address reused across every deal makes a trading house's entire book
   * readable on the public ledger: its deals are linkable to each other, its
   * volume is a sum, its counterparty graph is a query. Encrypting the database
   * does nothing about that, because the leak is on chain.
   *
   * A fresh address is minted only while the deal has NO escrow contract yet.
   * Once the contract exists, the buyer and seller addresses are baked into its
   * immutable config: `refund` pays `cfg.buyer` and `release_amount` pays
   * `cfg.seller`, whatever this table says afterwards. Minting a new address for
   * a provisioned deal would leave the service funding and reading one address
   * while the contract paid another — so a deal that has a contract but no
   * per-deal row (every deal from before this change) correctly falls back to
   * the account-level wallet, which is what its contract was built with.
   */
  async walletForDeal(
    userId: string,
    dealId: string,
    opts: { mayCreate: boolean },
  ): Promise<string> {
    const [existing] = await db.select().from(schema.userWallets)
      .where(and(eq(schema.userWallets.userId, userId), eq(schema.userWallets.dealId, dealId)))
      .limit(1);
    if (existing) return existing.publicKey;

    if (!opts.mayCreate || !PER_DEAL_ADDRESSES) return this.walletForUser(userId);

    const w = await provisionAddress();
    const publicKey = w.publicKey;
    try {
      await db.insert(schema.userWallets).values({
        userId, dealId, publicKey,
        usdcTrustline: w.usdcTrustline, eurcTrustline: w.eurcTrustline,
        masterKeyDisabled: w.masterKeyDisabled, status: w.status,
      });
    } catch (e: any) {
      // Two concurrent provisioning attempts for one deal. The partial unique
      // index decides; the loser's freshly funded account is simply abandoned,
      // which costs a testnet base reserve and is the right trade against two
      // addresses both believing they are this party's.
      if (pgErrorCode(e) !== '23505') throw e;
      const [winner] = await db.select().from(schema.userWallets)
        .where(and(eq(schema.userWallets.userId, userId), eq(schema.userWallets.dealId, dealId)))
        .limit(1);
      if (!winner) throw e;
      return winner.publicKey;
    }
    return publicKey;
  }

  /**
   * Every address this user controls: the account-level wallet first, then one
   * per deal, oldest first.
   *
   * Payouts land in per-deal addresses and are deliberately NOT swept into a
   * single wallet. A consolidating transfer would put every one of a party's
   * per-deal addresses into one transaction graph and undo exactly what §R10
   * buys. Balances are therefore summed here, and withdrawals spend each address
   * in its own transaction (see ReleaseOrchestrator.withdraw).
   */
  async walletsForUser(userId: string): Promise<Array<{ publicKey: string; dealId: string | null }>> {
    const rows = await db.select({
      publicKey: schema.userWallets.publicKey,
      dealId: schema.userWallets.dealId,
      createdAt: schema.userWallets.createdAt,
    }).from(schema.userWallets)
      .where(eq(schema.userWallets.userId, userId))
      .orderBy(asc(schema.userWallets.createdAt));
    return rows
      .sort((a, b) => Number(a.dealId != null) - Number(b.dealId != null))
      .map(({ publicKey, dealId }) => ({ publicKey, dealId }));
  }

  async registerWithdrawalDestination(userId: string, address: string, label?: string): Promise<{ address: string }> {
    const [existing] = await db.select().from(schema.withdrawalDestinations)
      .where(and(
        eq(schema.withdrawalDestinations.userId, userId),
        eq(schema.withdrawalDestinations.address, address),
      )).limit(1);
    if (existing) return { address: existing.address };

    await db.insert(schema.withdrawalDestinations).values({ userId, address, label });
    return { address };
  }

  async listWithdrawalDestinations(userId: string) {
    const rows = await db.select().from(schema.withdrawalDestinations)
      .where(eq(schema.withdrawalDestinations.userId, userId))
      .orderBy(asc(schema.withdrawalDestinations.createdAt));
    return openRows(keys(), 'withdrawal_destinations', rows);
  }

  async isRegisteredDestination(userId: string, address: string): Promise<boolean> {
    const [row] = await db.select().from(schema.withdrawalDestinations)
      .where(and(
        eq(schema.withdrawalDestinations.userId, userId),
        eq(schema.withdrawalDestinations.address, address),
        eq(schema.withdrawalDestinations.verified, true),
      )).limit(1);
    return !!row;
  }

  /** The account-level wallet: identity, balances, the address a customer sees. */
  async walletForUser(userId: string): Promise<string> {
    const [w] = await db.select().from(schema.userWallets)
      .where(and(eq(schema.userWallets.userId, userId), isNull(schema.userWallets.dealId)))
      .limit(1);
    if (!w) throw new Error(`no wallet provisioned for user ${userId}`);
    return w.publicKey;
  }

  // --- bank-transfer funding requests (manual reconciliation rail) ---
  /**
   * A secure user's account top-up by wire. Never for a deal: a public fiat
   * deal is funded by its expected wire (fiat_expected_wires); the deal and
   * PAYOUT rows of the old fiat path stay only as history.
   */
  async createBankTransferRequest(input: {
    userId: string; amount: string; currency: 'USDC' | 'EURC'; note?: string;
  }) {
    // Short, human-friendly, collision-checked reference for the wire memo.
    let reference: string;
    for (;;) {
      reference = `STLX-${randomBytes(4).toString('hex').toUpperCase()}`;
      const [clash] = await db.select({ id: schema.bankTransferRequests.id }).from(schema.bankTransferRequests)
        .where(eq(schema.bankTransferRequests.reference, reference)).limit(1);
      if (!clash) break;
    }
    const [row] = await db.insert(schema.bankTransferRequests)
      .values({
        ...(await sealRow(keys(), 'bank_transfer_requests', {
          userId: input.userId, reference, note: input.note ?? null,
        })),
        referenceBidx: await blindIndex(keys(), reference, 'ci'),
        amount: input.amount, currency: input.currency,
        dealId: null, direction: 'DEPOSIT',
      } as any)
      .returning();
    return openRow(keys(), 'bank_transfer_requests', row);
  }

  async listBankTransferRequestsForUser(userId: string) {
    const rows = await db.select().from(schema.bankTransferRequests)
      .where(eq(schema.bankTransferRequests.userId, userId))
      .orderBy(desc(schema.bankTransferRequests.createdAt));
    return openRows(keys(), 'bank_transfer_requests', rows);
  }

  async listBankTransferRequests() {
    const rows = await db.select().from(schema.bankTransferRequests)
      .orderBy(desc(schema.bankTransferRequests.createdAt));
    return openRows(keys(), 'bank_transfer_requests', rows);
  }

  async getBankTransferRequest(id: string) {
    const [row] = await db.select().from(schema.bankTransferRequests)
      .where(eq(schema.bankTransferRequests.id, id)).limit(1);
    return openRow(keys(), 'bank_transfer_requests', row);
  }

  async confirmBankTransferRequest(id: string, input: { reviewedBy: string; amount: string; mintTxHash?: string; reviewNote?: string }) {
    const [row] = await db.update(schema.bankTransferRequests)
      .set({
        status: 'CONFIRMED', amount: input.amount, mintTxHash: input.mintTxHash ?? null,
        reviewedBy: input.reviewedBy, reviewedAt: new Date(), reviewNote: input.reviewNote ?? null,
      })
      .where(eq(schema.bankTransferRequests.id, id))
      .returning();
    return row;
  }

  async rejectBankTransferRequest(id: string, input: { reviewedBy: string; reviewNote?: string }) {
    const [row] = await db.update(schema.bankTransferRequests)
      .set({ status: 'REJECTED', reviewedBy: input.reviewedBy, reviewedAt: new Date(), reviewNote: input.reviewNote ?? null })
      .where(eq(schema.bankTransferRequests.id, id))
      .returning();
    return row;
  }

  // --- release / refund proposals (2-of-3 governance) ---

  async getProposal(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE') {
    const [p] = await db.select().from(schema.releaseProposals)
      .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.kind, kind)))
      .limit(1);
    return openRow(keys(), 'release_proposals', p);
  }

  async createProposal(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE', approver: string, rationale?: string) {
    // idempotent: if an open proposal exists, return it; else insert with first approval
    const existing = await this.getProposal(dealId, kind);
    if (existing && existing.status === 'PROPOSED') return existing;
    const approvals = [{ approver, at: new Date().toISOString(), rationale: rationale || undefined }];
    // Sealed on the way in — each entry carries an operator's free-text rationale.
    const sealedNew = await sealRow(keys(), 'release_proposals', { dealId, approvals });
    const [p] = await db.insert(schema.releaseProposals)
      .values({ id: sealedNew.id, dealId, kind, approvals: sealedNew.approvals, status: 'PROPOSED', threshold: 2 })
      .onConflictDoUpdate({
        target: [schema.releaseProposals.dealId, schema.releaseProposals.kind],
        // Must match the partial unique index's predicate exactly (release_proposals_deal_id_kind_key),
        // otherwise Postgres can't infer which constraint this ON CONFLICT targets.
        targetWhere: isNull(schema.releaseProposals.milestoneId),
        set: { approvals: sealedNew.approvals, status: 'PROPOSED', txHash: null, updatedAt: new Date() },
        // A finalisation closed by a cancel stays closed: never reopened here.
        setWhere: sql`${schema.releaseProposals.status} <> 'CANCELLED'`,
      })
      .returning();
    // No row back: the conflicting proposal is CANCELLED, so nothing was written.
    if (!p) throw new Error('this deal was cancelled: its proposal cannot be reopened');
    return (await openRow(keys(), 'release_proposals', p))!;
  }

  // Same TOCTOU concern as addMilestoneApproval above: row-locked inside a
  // transaction so two near-simultaneous cosigns for the same deal-level
  // proposal can't both independently observe "threshold met" and both
  // trigger the on-chain release/refund.
  async addApproval(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE', approver: string, rationale?: string) {
    return db.transaction(async (tx) => {
      // A finalisation funds the deal: the deal row is locked first, in the
      // same order as cancelDeal (deal, then proposal), and must still be
      // ACCEPTED, so an approval and a cancel cannot cross.
      if (kind === 'FINALISE') {
        const [deal] = await tx.select({ state: schema.deals.state }).from(schema.deals)
          .where(eq(schema.deals.id, dealId)).for('update');
        if (deal?.state !== 'ACCEPTED') throw new Error('deal not in ACCEPTED state');
      }
      const [p] = await tx.select().from(schema.releaseProposals)
        .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.kind, kind)))
        .for('update')
        .limit(1);
      if (!p) throw new Error('no open proposal to co-sign');
      if (p.status !== 'PROPOSED') throw new Error(`proposal already ${p.status}`);

      // `approvals` is encrypted at rest (it carries each approver's free-text
      // rationale), so it comes back as a ciphertext STRING, not an array.
      // Reading it directly meant `approvals.some(...)` threw — which took the
      // whole 2-of-3 cosign with it, including the duplicate-approver check
      // that stops one institution approving twice. Decrypt, mutate, re-seal,
      // all inside the same locked transaction.
      const opened = await openRow(keys(), 'release_proposals', p as any);
      const approvals = (opened?.approvals as Array<{ approver: string; at: string; rationale?: string }>) ?? [];
      if (approvals.some((a) => a.approver === approver)) {
        // A retry of the approval that met the quorum -- typically the same
        // request again after the passkey check it ran into, which comes
        // after the approval is recorded. Hand the proposal back so the
        // caller can carry on and execute it, rather than strand it.
        if (approvals.length >= p.threshold) return { ...(opened ?? p), approvals };
        throw new Error(`${approver} has already approved`);
      }
      approvals.push({ approver, at: new Date().toISOString(), rationale: rationale || undefined });

      const sealed = await sealRow(keys(), 'release_proposals', {
        id: p.id, dealId: p.dealId, approvals,
      });
      await tx.update(schema.releaseProposals)
        .set({ approvals: sealed.approvals, updatedAt: new Date() })
        .where(eq(schema.releaseProposals.id, p.id));
      return { ...(opened ?? p), approvals };
    });
  }

  async markProposalExecuted(dealId: string, kind: 'RELEASE' | 'REFUND' | 'FINALISE', txHash: string) {
    await db.update(schema.releaseProposals)
      .set({ status: 'EXECUTED', txHash, updatedAt: new Date() })
      .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.kind, kind)));
  }

  async listOpenProposals() {
    // Deal-wide proposals only: milestone-scoped RELEASE proposals share the
    // same 'RELEASE' kind but co-sign through a different (milestone-scoped)
    // endpoint — the generic operator console has no way to tell them apart,
    // so it must not surface them (they're cosigned from the deal page).
    const rows = await db.select().from(schema.releaseProposals)
      .where(and(eq(schema.releaseProposals.status, 'PROPOSED'), isNull(schema.releaseProposals.milestoneId)))
      .orderBy(asc(schema.releaseProposals.createdAt));
    return openRows(keys(), 'release_proposals', rows);
  }

  /**
   * Lookup is by blind index only. There is deliberately no plaintext fallback:
   * a fallback would mean a row written without an index still resolves, which
   * quietly permits un-encrypted rows to keep working and defeats the point.
   */
  // --- KYC ---------------------------------------------------------------

  /** The caller's own submission, decrypted. Null when they have never applied. */
  async kycForUser(userId: string) {
    const [row] = await db.select().from(schema.kycSubmissions)
      .where(eq(schema.kycSubmissions.userId, userId)).limit(1);
    return openRow(keys(), 'kyc_submissions', row);
  }

  /**
   * Create or replace the caller's submission.
   *
   * Upsert rather than insert: a rejected applicant fixes what was wrong and
   * resubmits, and a second row would leave `kycForUser` picking arbitrarily
   * between them. The decision history lives in the audit log, which is
   * append-only and cannot be overwritten this way.
   *
   * Any resubmission returns to PENDING. An applicant must never be able to
   * edit the identity behind an approval that has already been granted.
   */
  async upsertKyc(input: {
    userId: string;
    legalName: string; companyName?: string; registrationNumber?: string;
    dateOfBirth?: string; countryCode: string;
    documentType: string; documentNumber?: string;
    companyCountry?: string | null; lei?: string | null;
  }) {
    const [existing] = await db.select({ id: schema.kycSubmissions.id })
      .from(schema.kycSubmissions).where(eq(schema.kycSubmissions.userId, input.userId)).limit(1);

    // Sealed against the id the row will ACTUALLY have — the AAD binds to it,
    // so sealing against a fresh id and then hitting the conflict branch would
    // write ciphertext bound to an id the row never gets.
    const { companyCountry, lei, ...secret } = input;
    const sealed = await sealRow(keys(), 'kyc_submissions', { id: existing?.id, ...secret });
    const values = {
      id: sealed.id, userId: input.userId,
      status: 'PENDING', tier: 1,
      countryCode: input.countryCode, documentType: input.documentType,
      companyCountry: companyCountry ?? null, lei: lei ?? null,
      // The details it was run on may have changed: looked up again after the save.
      registryCheck: null,
      legalName: sealed.legalName, companyName: sealed.companyName,
      registrationNumber: sealed.registrationNumber, dateOfBirth: sealed.dateOfBirth,
      documentNumber: sealed.documentNumber,
      // A resubmission clears the previous decision rather than leaving a
      // rejection note attached to a pending application.
      reviewedBy: null, reviewNote: null, reviewedAt: null,
      submittedAt: new Date(), updatedAt: new Date(),
    };
    const [row] = await db.insert(schema.kycSubmissions).values(values as any)
      .onConflictDoUpdate({ target: schema.kycSubmissions.userId, set: values as any })
      .returning();
    return openRow(keys(), 'kyc_submissions', row);
  }

  async attachKycDocument(userId: string, documentRef: string, sha256: string, side: 'front' | 'back' = 'front') {
    await db.update(schema.kycSubmissions)
      .set(side === 'back'
        ? { documentBackRef: documentRef, documentBackSha256: sha256, updatedAt: new Date() }
        : { documentRef, documentSha256: sha256, updatedAt: new Date() })
      .where(eq(schema.kycSubmissions.userId, userId));
  }

  async setLivenessResult(id: string, userId: string, selfie: { ref: string; sha256: string } | null, check: unknown) {
    const sealed = await sealRow(keys(), 'kyc_submissions', { id, userId, livenessCheck: check });
    await db.update(schema.kycSubmissions)
      .set({
        livenessCheck: sealed.livenessCheck,
        ...(selfie ? { selfieRef: selfie.ref, selfieSha256: selfie.sha256 } : {}),
        updatedAt: new Date(),
      })
      .where(eq(schema.kycSubmissions.id, id));
  }

  async setSanctionsCheck(id: string, userId: string, check: unknown) {
    const sealed = await sealRow(keys(), 'kyc_submissions', { id, userId, sanctionsCheck: check });
    await db.update(schema.kycSubmissions)
      .set({ sanctionsCheck: sealed.sanctionsCheck })
      .where(eq(schema.kycSubmissions.id, id));
  }

  /**
   * Stores a document check -- unless the documents changed while it ran.
   *
   * OCR takes seconds, and an applicant can upload a better photo in that
   * time. A check finishing late must not land on top of the newer
   * document's, so the write is conditional on the fingerprints the check
   * read still being the ones on file.
   */
  async setKycCheck(id: string, userId: string, check: unknown, readFingerprints: { front: string | null; back: string | null }) {
    const sealed = await sealRow(keys(), 'kyc_submissions', { id, userId, documentCheck: check });
    const k = schema.kycSubmissions;
    // One statement, so an upload landing between a read and a write cannot
    // slip past the comparison.
    const [updated] = await db.update(k)
      .set({ documentCheck: sealed.documentCheck })
      .where(and(
        eq(k.id, id),
        readFingerprints.front === null ? isNull(k.documentSha256) : eq(k.documentSha256, readFingerprints.front),
        readFingerprints.back === null ? isNull(k.documentBackSha256) : eq(k.documentBackSha256, readFingerprints.back),
      ))
      .returning({ id: k.id });
    return !!updated;
  }

  async listKyc(status?: string) {
    const rows = status
      ? await db.select().from(schema.kycSubmissions)
          .where(eq(schema.kycSubmissions.status, status))
          .orderBy(asc(schema.kycSubmissions.submittedAt))
      : await db.select().from(schema.kycSubmissions)
          .orderBy(asc(schema.kycSubmissions.submittedAt));
    return openRows(keys(), 'kyc_submissions', rows);
  }

  async decideKyc(id: string, input: { status: 'APPROVED' | 'REJECTED'; reviewedBy: string; note?: string }) {
    const [row] = await db.select().from(schema.kycSubmissions)
      .where(eq(schema.kycSubmissions.id, id)).limit(1);
    if (!row) return null;
    const sealed = await sealRow(keys(), 'kyc_submissions', {
      id: row.id, userId: row.userId, reviewNote: input.note ?? null,
    });
    const [updated] = await db.update(schema.kycSubmissions)
      .set({
        status: input.status,
        // Tier 0 on rejection: `tier` is what any later "how verified is this
        // party" question reads, and leaving it at 1 would answer that a
        // rejected applicant is Bronze-verified.
        tier: input.status === 'APPROVED' ? 1 : 0,
        reviewedBy: input.reviewedBy, reviewNote: sealed.reviewNote,
        reviewedAt: new Date(), updatedAt: new Date(),
      })
      .where(eq(schema.kycSubmissions.id, id))
      .returning();
    return openRow(keys(), 'kyc_submissions', updated);
  }

  /** One submission by its id, decrypted -- the reviewer's view of it. */
  async kycById(id: string) {
    const [row] = await db.select().from(schema.kycSubmissions)
      .where(eq(schema.kycSubmissions.id, id)).limit(1);
    return openRow(keys(), 'kyc_submissions', row);
  }

  /**
   * Erases the identity behind a submission and keeps only the fact of it.
   *
   * Every encrypted field is nulled and the document reference dropped (the
   * caller deletes the file itself first). What stays is what proves the
   * platform did its job without saying who the person was: that a submission
   * existed, its country and document type, when it was decided and by whom,
   * and the audit trail. Status becomes ERASED, which the deal gate reads as
   * "not verified" -- a customer who is erased cannot keep trading on an
   * approval whose evidence is gone.
   */
  async eraseKyc(id: string) {
    const [updated] = await db.update(schema.kycSubmissions)
      .set({
        status: 'ERASED', tier: 0,
        legalName: null, companyName: null, registrationNumber: null,
        dateOfBirth: null, documentNumber: null, reviewNote: null,
        documentRef: null, documentSha256: null,
        documentBackRef: null, documentBackSha256: null, documentCheck: null, sanctionsCheck: null,
        selfieRef: null, selfieSha256: null, livenessCheck: null,
        registryCheck: null, lei: null,
        updatedAt: new Date(),
      })
      .where(eq(schema.kycSubmissions.id, id))
      .returning({ id: schema.kycSubmissions.id, userId: schema.kycSubmissions.userId });
    // The company's documents and its people go with it (the caller deletes their files first).
    await db.delete(schema.kybDocuments).where(eq(schema.kybDocuments.submissionId, id));
    await db.delete(schema.kybPeople).where(eq(schema.kybPeople.submissionId, id));
    return updated ?? null;
  }

  // --- KYB (kyc/kyb.ts) ----------------------------------------------------

  async setRegistryCheck(id: string, userId: string, check: unknown) {
    const sealed = await sealRow(keys(), 'kyc_submissions', { id, userId, registryCheck: check });
    await db.update(schema.kycSubmissions).set({ registryCheck: sealed.registryCheck })
      .where(eq(schema.kycSubmissions.id, id));
  }

  async setOwnersDeclared(id: string, declared: boolean) {
    await db.update(schema.kycSubmissions)
      .set({ ownersDeclaredAt: declared ? new Date() : null, updatedAt: new Date() })
      .where(eq(schema.kycSubmissions.id, id));
  }

  async kybDocuments(submissionId: string) {
    return db.select().from(schema.kybDocuments)
      .where(eq(schema.kybDocuments.submissionId, submissionId))
      .orderBy(asc(schema.kybDocuments.uploadedAt));
  }

  /** Stores a company document; returns the reference it replaced, if any. */
  async attachKybDocument(input: { submissionId: string; userId: string; kind: string; documentRef: string; sha256: string }): Promise<string | null> {
    const [prev] = await db.select({ ref: schema.kybDocuments.documentRef }).from(schema.kybDocuments)
      .where(and(eq(schema.kybDocuments.submissionId, input.submissionId), eq(schema.kybDocuments.kind, input.kind))).limit(1);
    const values = {
      submissionId: input.submissionId, userId: input.userId, kind: input.kind,
      documentRef: input.documentRef, documentSha256: input.sha256, uploadedAt: new Date(),
    };
    await db.insert(schema.kybDocuments).values(values)
      .onConflictDoUpdate({ target: [schema.kybDocuments.submissionId, schema.kybDocuments.kind], set: values });
    return prev?.ref ?? null;
  }

  async kybPeople(submissionId: string) {
    const rows = await db.select().from(schema.kybPeople)
      .where(eq(schema.kybPeople.submissionId, submissionId))
      .orderBy(asc(schema.kybPeople.createdAt));
    return openRows(keys(), 'kyb_people', rows);
  }

  async kybPersonById(id: string) {
    const [row] = await db.select().from(schema.kybPeople).where(eq(schema.kybPeople.id, id)).limit(1);
    return openRow(keys(), 'kyb_people', row);
  }

  /**
   * Adds a person, or changes one. A change of details clears what was read
   * off their document: it compared the old details.
   */
  async saveKybPerson(input: {
    id?: string; submissionId: string; userId: string;
    isOwner: boolean; isDirector: boolean; sharePct: number | null;
    legalName: string; dateOfBirth: string; nationality: string;
    documentType: string; documentNumber: string | null;
  }) {
    const { id, submissionId, userId, isOwner, isDirector, sharePct, nationality, documentType, ...secret } = input;
    const sealed = await sealRow(keys(), 'kyb_people', { id, userId, ...secret });
    const values = {
      submissionId, userId, isOwner, isDirector, nationality, documentType,
      sharePct: sharePct === null ? null : String(sharePct),
      legalName: sealed.legalName, dateOfBirth: sealed.dateOfBirth, documentNumber: sealed.documentNumber,
      documentCheck: null, updatedAt: new Date(),
    };
    const [row] = id
      ? await db.update(schema.kybPeople).set(values as any)
          .where(and(eq(schema.kybPeople.id, id), eq(schema.kybPeople.submissionId, submissionId))).returning()
      : await db.insert(schema.kybPeople).values({ id: sealed.id, ...values } as any).returning();
    return openRow(keys(), 'kyb_people', row);
  }

  async deleteKybPerson(id: string, submissionId: string) {
    const [row] = await db.delete(schema.kybPeople)
      .where(and(eq(schema.kybPeople.id, id), eq(schema.kybPeople.submissionId, submissionId)))
      .returning({ documentRef: schema.kybPeople.documentRef, documentBackRef: schema.kybPeople.documentBackRef });
    return row ?? null;
  }

  async attachKybPersonDocument(id: string, documentRef: string, sha256: string, side: 'front' | 'back') {
    await db.update(schema.kybPeople)
      .set(side === 'back'
        ? { documentBackRef: documentRef, documentBackSha256: sha256, updatedAt: new Date() }
        : { documentRef, documentSha256: sha256, updatedAt: new Date() })
      .where(eq(schema.kybPeople.id, id));
  }

  /** As setKycCheck: only if the documents it read are still the ones on file. */
  async setKybPersonCheck(id: string, userId: string, check: unknown, readFingerprints: { front: string | null; back: string | null }) {
    const sealed = await sealRow(keys(), 'kyb_people', { id, userId, documentCheck: check });
    const p = schema.kybPeople;
    const [updated] = await db.update(p)
      .set({ documentCheck: sealed.documentCheck })
      .where(and(
        eq(p.id, id),
        readFingerprints.front === null ? isNull(p.documentSha256) : eq(p.documentSha256, readFingerprints.front),
        readFingerprints.back === null ? isNull(p.documentBackSha256) : eq(p.documentBackSha256, readFingerprints.back),
      ))
      .returning({ id: p.id });
    return !!updated;
  }

  /** The gate. Plain boolean so call sites cannot get the comparison wrong. */
  async isKycApproved(userId: string): Promise<boolean> {
    const [row] = await db.select({ status: schema.kycSubmissions.status })
      .from(schema.kycSubmissions).where(eq(schema.kycSubmissions.userId, userId)).limit(1);
    return row?.status === 'APPROVED';
  }

  async findOperatorByEmail(email: string) {
    const [op] = await db.select().from(schema.operators)
      .where(eq(schema.operators.emailBidx, await blindIndex(keys(), email, 'ci'))).limit(1);
    return openRow(keys(), 'operators', op);
  }

  /**
   * @param mustChangePassword defaults TRUE, and the default is the point.
   *        This method is only ever called with a password somebody other
   *        than the account holder chose, so requiring the caller to opt IN
   *        to the lock would mean every caller that forgot issues a
   *        permanent credential. Opting out has to be deliberate.
   */
  async createOperator(
    email: string, passwordHash: string, institution: string, displayName?: string,
    mustChangePassword = true,
  ) {
    const sealed = await sealRow(keys(), 'operators', {
      email: email.toLowerCase(), displayName,
    });
    const [op] = await db.insert(schema.operators)
      .values({
        ...sealed,
        emailBidx: await blindIndex(keys(), email, 'ci'),
        passwordHash, institution, mustChangePassword,
      } as any)
      .onConflictDoNothing()
      .returning();
    return op ? openRow(keys(), 'operators', op) : null;
  }

  async listContacts() {
    const rows = await db.select().from(schema.contacts)
      .orderBy(asc(schema.contacts.name));
    return openRows(keys(), 'contacts', rows);
  }

  /**
   * How operators see the parties of a deal: the verified company name, else
   * the verified legal name, else the contact-book name, else the account's
   * display name or email. Decrypted here,
   * because names are encrypted at rest and cannot be sorted in SQL.
   */
  async partyNames(userIds: string[]): Promise<Record<string, string>> {
    const ids = [...new Set(userIds.filter(Boolean))];
    const out: Record<string, string> = {};
    if (!ids.length) return out;
    const contacts = await this.listContacts();
    for (const id of ids) {
      const k: any = await this.kycForUser(id).catch(() => null);
      const c: any = contacts.find((x: any) => x.userId === id);
      let name = k?.companyName || k?.legalName || c?.name;
      if (!name) {
        const cu: any = await this.findCustomerByUserId(id).catch(() => null);
        name = cu?.displayName || cu?.email;
      }
      if (name) out[id] = String(name);
    }
    return out;
  }

  /** One contact by its user id, decrypted; null when there is none. */
  async findContactByUserId(userId: string) {
    const [c] = await db.select().from(schema.contacts).where(eq(schema.contacts.userId, userId)).limit(1);
    return openRow(keys(), 'contacts', c);
  }

  /**
   * The seed scripts' contact of this name (seed-contacts.ts, seed-customers.ts): never an invitee's contact (an
   * invitee may bear a seeded name, names are not unique), of `role` when given, the oldest when several match. Null
   * when there is none, so the seed creates its own.
   */
  async findSeedContact(name: string, role?: string) {
    const rows = await db.select().from(schema.contacts)
      .where(eq(schema.contacts.nameBidx, await blindIndex(keys(), name, 'ci')))
      .orderBy(asc(schema.contacts.createdAt));
    if (!rows.length) return null;
    const invited = await db.select({ userId: schema.sellerInvites.userId }).from(schema.sellerInvites)
      .where(inArray(schema.sellerInvites.userId, rows.map((r: any) => r.userId).filter((u: unknown): u is string => !!u)));
    const invitees = new Set(invited.map((r: any) => r.userId));
    const seed = rows.find((r: any) => !invitees.has(r.userId) && (!role || r.role === role));
    return seed ? openRow(keys(), 'contacts', seed) : null;
  }

  /**
   * The contact of this name, for the operator tools that link by name. Names are not unique (two invitees may share
   * one, 0043), so a name that more than one contact bears is refused rather than answered with either.
   */
  async findContactByName(name: string) {
    const rows = await db.select().from(schema.contacts)
      .where(eq(schema.contacts.nameBidx, await blindIndex(keys(), name, 'ci'))).limit(2);
    if (rows.length > 1) throw new Error('more than one contact bears that name; link by user id instead');
    return openRow(keys(), 'contacts', rows[0]);
  }

  // Rolling buyer/seller reputation — rated by inspectors on mission submission.
  // Sum+count (not a stored average) so it can always be recomputed exactly.
  async bumpContactRating(userId: string, rating: number) {
    await db.update(schema.contacts).set({
      ratingSum: sql`${schema.contacts.ratingSum} + ${rating}`,
      ratingCount: sql`${schema.contacts.ratingCount} + 1`,
    }).where(eq(schema.contacts.userId, userId));
  }

  async setContactProductTypes(userId: string, productTypes: string[]) {
    await db.update(schema.contacts).set({ productTypes }).where(eq(schema.contacts.userId, userId));
  }

  async createContact(input: {
    userId: string; name: string; role: string; publicKey: string; country?: string;
    productTypes?: string[];
  }) {
    const [c] = await db.insert(schema.contacts)
      .values({
        ...(await sealRow(keys(), 'contacts', { ...input })),
        nameBidx: await blindIndex(keys(), input.name, 'ci'),
      } as any)
      .onConflictDoNothing()   // idempotent on (user_id); names are not unique (0043), seeds check the name first
      .returning();
    return c ? openRow(keys(), 'contacts', c) : null;
  }

  async findCustomerByUserId(userId: string) {
    const [c] = await db.select().from(schema.customers)
      .where(eq(schema.customers.userId, userId)).limit(1);
    // `displayName`/`email` are encrypted at rest (same as findCustomerByEmail
    // below, which already opens the row) — this sibling lookup skipped it,
    // so a customer with no `contacts` entry under their own name (the usual
    // case for the requester of their own bank transfer) surfaced as raw
    // ciphertext anywhere resolvePartyName() fell through to this lookup —
    // e.g. the operator's Bank Transfers list.
    return openRow(keys(), 'customers', c);
  }

  async findCustomerByEmail(email: string) {
    const [c] = await db.select().from(schema.customers)
      .where(eq(schema.customers.emailBidx, await blindIndex(keys(), email, 'ci'))).limit(1);
    return openRow(keys(), 'customers', c);
  }

  /** `q`: the database, or a caller's transaction the account is written in (acceptInvite). */
  async createCustomer(input: {
    email: string; passwordHash: string; userId: string; party: string; displayName?: string;
    mode?: Mode; rails?: Rails;
  }, q: typeof db | LedgerTx = db) {
    // Normalise BEFORE sealing, not after. An `email:` key placed after the
    // spread overwrites the sealed ciphertext with plaintext — which is what
    // this used to do, so every customer created after the encryption rollout
    // would have been written with a readable address. It never surfaced
    // because no customer has been created since the backfill: the seeds all
    // hit onConflictDoNothing. db:verify's `email like '%@%'` probe is what
    // catches a regression here.
    const sealed = await sealRow(keys(), 'customers', {
      ...input,
      email: input.email.trim().toLowerCase(),
    });
    const [c] = await q.insert(schema.customers)
      .values({
        ...sealed,
        emailBidx: await blindIndex(keys(), input.email, 'ci'),
      } as any)
      .onConflictDoNothing()
      .returning();
    return c ?? null;
  }

  // Admin directory view (SettlX operator) — joins the contact "directory"
  // row with its login-capable customer row by the shared userId convention
  // (there's no real FK between them, see schema.ts comments).
  async listPeople() {
    const [contactsList, customersList] = await Promise.all([
      // Sorted AFTER decryption: `name` is encrypted with a random IV, so an
      // ORDER BY in SQL would sort ciphertext — i.e. effectively at random.
      // Ordering is one of the things field-level encryption costs
      // (docs/Confidentiality-Spec.md §R12).
      db.select().from(schema.contacts)
        .then((rows) => openRows(keys(), 'contacts', rows))
        .then((rows) => rows.sort((a, b) => String(a.name ?? '').localeCompare(String(b.name ?? '')))),
      db.select().from(schema.customers)
        .then((rows) => openRows(keys(), 'customers', rows)),
    ]);
    const byUserId = new Map(customersList.map((c) => [c.userId, c]));
    return contactsList.map((c) => ({
      userId: c.userId, name: c.name, role: c.role, country: c.country,
      publicKey: c.publicKey, ratingSum: c.ratingSum, ratingCount: c.ratingCount,
      productTypes: c.productTypes ?? [],
      email: byUserId.get(c.userId)?.email ?? null,
      mode: (byUserId.get(c.userId)?.mode as Mode | undefined) ?? null,
      rails: (byUserId.get(c.userId)?.rails as Rails | undefined) ?? null,
      createdAt: c.createdAt,
    }));
  }

  // --- Platform modes, part A ---------------------------------------------

  async customerByUserId(userId: string): Promise<{ userId: string; mode: Mode; rails: Rails; party: string; trader: boolean } | null> {
    const [c] = await db.select({
      userId: schema.customers.userId, mode: schema.customers.mode,
      rails: schema.customers.rails, party: schema.customers.party, trader: schema.customers.trader,
    }).from(schema.customers).where(eq(schema.customers.userId, userId)).limit(1);
    return c ? { userId: c.userId, mode: c.mode as Mode, rails: c.rails as Rails, party: c.party, trader: !!c.trader } : null;
  }

  /** A secure user deals in crypto only, so going secure also sets the rails. */
  async setCustomerMode(userId: string, mode: Mode): Promise<void> {
    await db.update(schema.customers)
      .set(mode === 'SECURE' ? { mode, rails: 'CRYPTO' } : { mode })
      .where(eq(schema.customers.userId, userId));
  }

  /** Refuses fiat rails for a secure user, so no path can store that pair. */
  async setCustomerRails(userId: string, rails: Rails): Promise<void> {
    const c = await this.customerByUserId(userId);
    if (!c) throw new Error('customer not found');
    if (!railsAllowed(c.mode, rails)) throw new Error('RAIL_NOT_ALLOWED_SECURE: a secure account deals in crypto only');
    await db.update(schema.customers).set({ rails }).where(eq(schema.customers.userId, userId));
  }

  /** Whether this customer is a trader (b2b/trader.ts): read on every check, so a grant or revocation holds at once. */
  async isTrader(userId: string): Promise<boolean> {
    const [c] = await db.select({ trader: schema.customers.trader }).from(schema.customers)
      .where(eq(schema.customers.userId, userId)).limit(1);
    return !!c?.trader;
  }

  async setCustomerTrader(userId: string, trader: boolean): Promise<void> {
    await db.update(schema.customers).set({ trader }).where(eq(schema.customers.userId, userId));
  }

  /** The trader's pairs that are not closed: linked, or active. */
  async openPairCountOfTrader(userId: string): Promise<number> {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.traderId, userId), inArray(schema.dealLinks.state, ['LINKED', 'ACTIVE'])));
    return n;
  }

  async listBankAccounts(userId: string): Promise<BankAccount[]> {
    const rows = await db.select().from(schema.bankAccounts)
      .where(eq(schema.bankAccounts.userId, userId))
      .orderBy(asc(schema.bankAccounts.createdAt));
    return openRows(keys(), 'bank_accounts', rows) as Promise<BankAccount[]>;
  }

  async getBankAccount(id: string): Promise<BankAccount | null> {
    const [row] = await db.select().from(schema.bankAccounts).where(eq(schema.bankAccounts.id, id)).limit(1);
    return row ? ((await openRow(keys(), 'bank_accounts', row)) as BankAccount) : null;
  }

  /**
   * Whether money may still be wired to this bank account. A public fiat
   * deal's wire orders outlive it (a cancel's refund, a payout after it
   * completed, a returned wire sent again), so the account is in use while:
   * a deal that is not over names it, as the buyer's or the seller's; a wire
   * order to it is still to be sent (QUEUED, HELD or RETURNED); or the party
   * whose account a deal names still has that deal's address open, which the
   * payout pass (fiat/payouts.ts) may yet wire out of to it.
   */
  private async bankAccountInUse(id: string): Promise<boolean> {
    const [open] = await db.select({ id: schema.deals.id }).from(schema.deals)
      .where(and(
        or(eq(schema.deals.buyerBankAccountId, id), eq(schema.deals.sellerBankAccountId, id)),
        notInArray(schema.deals.state, [...TERMINAL_DEAL_STATES]),
      )).limit(1);
    if (open) return true;
    const [owed] = await db.select({ id: schema.fiatWireOrders.id }).from(schema.fiatWireOrders)
      .where(and(
        eq(schema.fiatWireOrders.bankAccountId, id),
        inArray(schema.fiatWireOrders.status, [...WIRE_ORDERS_TO_SEND]),
      )).limit(1);
    if (owed) return true;
    const [key] = await db.select({ id: schema.signingKeys.id }).from(schema.signingKeys)
      .innerJoin(schema.deals, eq(schema.signingKeys.dealId, schema.deals.id))
      .where(and(
        isNull(schema.signingKeys.closedAt),
        or(
          and(eq(schema.deals.sellerBankAccountId, id), eq(schema.signingKeys.subjectId, schema.deals.sellerId)),
          and(eq(schema.deals.buyerBankAccountId, id), eq(schema.signingKeys.subjectId, schema.deals.buyerId)),
        ),
      )).limit(1);
    return !!key;
  }

  /**
   * Adds an account, or changes the caller's own. A change clears the
   * verification: the operator checked the old details. An account money
   * may still be wired to (bankAccountInUse) may still be fixed (its wire
   * orders wait, held, until SettlX verifies it again: fiat/payouts.ts), but
   * its currency is never changed ('bank account in use'): that deal pays in
   * its currency.
   */
  async saveBankAccount(userId: string, input: {
    id?: string; holderName: string; accountNumber: string; bic?: string; bankName?: string;
    currency: string; label?: string;
  }): Promise<BankAccount> {
    const { id, currency } = input;
    const sealed = await sealRow(keys(), 'bank_accounts', {
      id, userId,
      holderName: input.holderName, accountNumber: input.accountNumber,
      bic: input.bic ?? null, bankName: input.bankName ?? null, label: input.label ?? null,
    });
    const values = {
      userId,
      holderName: sealed.holderName, accountNumber: sealed.accountNumber,
      bic: sealed.bic, bankName: sealed.bankName, label: sealed.label,
      currency: currency.toUpperCase(),
    };
    if (id) {
      const [own] = await db.select({ id: schema.bankAccounts.id, currency: schema.bankAccounts.currency }).from(schema.bankAccounts)
        .where(and(eq(schema.bankAccounts.id, id), eq(schema.bankAccounts.userId, userId))).limit(1);
      if (!own) throw new Error('bank account not found');
      if (own.currency !== values.currency && await this.bankAccountInUse(id)) throw new Error('bank account in use');
      const [row] = await db.update(schema.bankAccounts)
        .set({ ...values, verifiedAt: null, verifiedBy: null, updatedAt: new Date() } as any)
        .where(and(eq(schema.bankAccounts.id, id), eq(schema.bankAccounts.userId, userId)))
        .returning();
      if (!row) throw new Error('bank account not found');
      return (await openRow(keys(), 'bank_accounts', row)) as BankAccount;
    }
    const [row] = await db.insert(schema.bankAccounts).values({ id: sealed.id, ...values } as any).returning();
    return (await openRow(keys(), 'bank_accounts', row)) as BankAccount;
  }

  /** 'in_use' while money may still be wired to the account (bankAccountInUse). */
  async deleteBankAccount(userId: string, id: string): Promise<'deleted' | 'in_use' | 'not_found'> {
    const [own] = await db.select({ id: schema.bankAccounts.id }).from(schema.bankAccounts)
      .where(and(eq(schema.bankAccounts.id, id), eq(schema.bankAccounts.userId, userId))).limit(1);
    if (!own) return 'not_found';
    if (await this.bankAccountInUse(id)) return 'in_use';
    await db.delete(schema.bankAccounts)
      .where(and(eq(schema.bankAccounts.id, id), eq(schema.bankAccounts.userId, userId)));
    return 'deleted';
  }

  /**
   * Marks the account verified, only if it is still as the operator saw it:
   * `seen` is the `updatedAt` their page was given. Null when no row matches
   * (gone, or changed since). Postgres keeps microseconds and the page has
   * milliseconds, so both sides are compared to the millisecond.
   */
  async verifyBankAccount(id: string, operatorId: string, seen: Date): Promise<BankAccount | null> {
    const [row] = await db.update(schema.bankAccounts)
      .set({ verifiedAt: new Date(), verifiedBy: operatorId })
      .where(and(
        eq(schema.bankAccounts.id, id),
        sql`date_trunc('milliseconds', ${schema.bankAccounts.updatedAt}) = ${seen.toISOString()}::timestamptz`,
      )).returning();
    return row ? ((await openRow(keys(), 'bank_accounts', row)) as BankAccount) : null;
  }

  async listFiatCurrencies(): Promise<string[]> {
    const rows = await db.select({ code: schema.fiatCurrencies.code }).from(schema.fiatCurrencies)
      .orderBy(asc(schema.fiatCurrencies.code));
    return rows.map((r) => r.code);
  }

  /** Every listed currency with its bank and token, offered or not (see fiat/banks.ts offeredCurrencies). */
  async listFiatCurrencyRows(): Promise<FiatCurrencyRow[]> {
    return db.select({ code: schema.fiatCurrencies.code, bankId: schema.fiatCurrencies.bankId, token: schema.fiatCurrencies.token })
      .from(schema.fiatCurrencies).orderBy(asc(schema.fiatCurrencies.code));
  }

  async fiatCurrency(code: string): Promise<FiatCurrencyRow | null> {
    const [row] = await db.select({ code: schema.fiatCurrencies.code, bankId: schema.fiatCurrencies.bankId, token: schema.fiatCurrencies.token })
      .from(schema.fiatCurrencies).where(eq(schema.fiatCurrencies.code, code.toUpperCase()));
    return row ?? null;
  }

  async addFiatCurrency(code: string, operatorId: string, bankId: string): Promise<void> {
    await db.insert(schema.fiatCurrencies)
      .values({ code: code.toUpperCase(), addedBy: operatorId, bankId }).onConflictDoNothing();
  }

  async setCurrencyBank(code: string, bankId: string): Promise<void> {
    await db.update(schema.fiatCurrencies).set({ bankId }).where(eq(schema.fiatCurrencies.code, code.toUpperCase()));
  }

  /** Records the currency's mirror token, once: false when one is already recorded. */
  async setCurrencyToken(code: string, token: string): Promise<boolean> {
    const rows = await db.update(schema.fiatCurrencies).set({ token })
      .where(and(eq(schema.fiatCurrencies.code, code.toUpperCase()), isNull(schema.fiatCurrencies.token)))
      .returning({ code: schema.fiatCurrencies.code });
    return rows.length > 0;
  }

  /** Is a deal that is not over in this currency? */
  async fiatCurrencyInUse(code: string): Promise<boolean> {
    const [row] = await db.select({ id: schema.deals.id }).from(schema.deals)
      .where(and(eq(schema.deals.currency, code.toUpperCase()), notInArray(schema.deals.state, [...TERMINAL_DEAL_STATES])))
      .limit(1);
    return !!row;
  }

  async listBankPartners(): Promise<BankPartner[]> {
    return db.select().from(schema.bankPartners).orderBy(asc(schema.bankPartners.code));
  }

  async getBankPartner(id: string): Promise<BankPartner | null> {
    const [row] = await db.select().from(schema.bankPartners).where(eq(schema.bankPartners.id, id));
    return row ?? null;
  }

  async bankPartnerByCode(code: string): Promise<BankPartner | null> {
    const [row] = await db.select().from(schema.bankPartners).where(eq(schema.bankPartners.code, code));
    return row ?? null;
  }

  async removeFiatCurrency(code: string): Promise<void> {
    await db.delete(schema.fiatCurrencies).where(eq(schema.fiatCurrencies.code, code.toUpperCase()));
  }

  // --- public fiat deals: the expected wire and its arrivals (platform modes part C) ---

  /**
   * The deal's expected wire, opened the first time it is asked for: one per
   * deal (deal_id is unique), so a second call answers the first one as it
   * was. Its reference is `SXW-` and 8 upper-case hex digits, drawn again on
   * the rare clash.
   */
  async openExpectedWire(i: { dealId: string; bankId: string; currency: string; expectedAmount: string; recipient: string }): Promise<ExpectedWire> {
    for (;;) {
      const existing = await this.expectedWireForDeal(i.dealId);
      if (existing) return existing;
      const reference = `SXW-${randomBytes(4).toString('hex').toUpperCase()}`;
      // Nothing on any conflict: the deal's wire opened meanwhile (answered
      // above on the next turn), or the reference is taken (drawn again).
      await db.insert(schema.fiatExpectedWires).values({
        dealId: i.dealId, bankId: i.bankId, currency: i.currency, reference,
        expectedAmount: i.expectedAmount, recipient: i.recipient,
      }).onConflictDoNothing();
    }
  }

  async expectedWireForDeal(dealId: string): Promise<ExpectedWire | null> {
    const [row] = await db.select().from(schema.fiatExpectedWires).where(eq(schema.fiatExpectedWires.dealId, dealId)).limit(1);
    return row ?? null;
  }

  async getExpectedWire(id: string): Promise<ExpectedWire | null> {
    const [row] = await db.select().from(schema.fiatExpectedWires).where(eq(schema.fiatExpectedWires.id, id)).limit(1);
    return row ?? null;
  }

  /** The buyer says the wire is on its way: shown to the bank, changes nothing else. */
  async markWireSentByBuyer(dealId: string, at: Date): Promise<void> {
    await db.update(schema.fiatExpectedWires).set({ buyerSentAt: at }).where(eq(schema.fiatExpectedWires.dealId, dealId));
  }

  /** Expected wires, newest first: one bank's, or every bank's (null, for SettlX). */
  async listExpectedWires(bankId: string | null): Promise<ExpectedWire[]> {
    return db.select().from(schema.fiatExpectedWires)
      .where(bankId ? eq(schema.fiatExpectedWires.bankId, bankId) : undefined)
      .orderBy(desc(schema.fiatExpectedWires.createdAt));
  }

  /**
   * Records an arrival once: (bank, bank reference) is unique in the
   * database, so a second confirmation of the same bank transaction, however
   * it races the first, inserts nothing and answers 'duplicate'.
   */
  async recordArrival(i: NewArrival): Promise<'inserted' | 'duplicate'> {
    const sealed = await sealRow(keys(), 'fiat_arrivals', { id: i.id, dealId: i.dealId, note: i.note });
    const rows = await db.insert(schema.fiatArrivals).values({
      id: i.id, bankId: i.bankId, expectedId: i.expectedId, dealId: i.dealId, currency: i.currency,
      amount: i.amount, valueDate: i.valueDate, bankRef: i.bankRef, status: i.status, source: 'MANUAL',
      issued: i.issued, fee: i.fee, note: sealed.note, confirmedBy: i.confirmedBy,
    }).onConflictDoNothing({ target: [schema.fiatArrivals.bankId, schema.fiatArrivals.bankRef] })
      .returning({ id: schema.fiatArrivals.id });
    return rows.length > 0 ? 'inserted' : 'duplicate';
  }

  async arrivalsForDeal(dealId: string): Promise<FiatArrival[]> {
    const rows = await db.select().from(schema.fiatArrivals)
      .where(eq(schema.fiatArrivals.dealId, dealId)).orderBy(asc(schema.fiatArrivals.createdAt));
    return openRows(keys(), 'fiat_arrivals', rows) as Promise<FiatArrival[]>;
  }

  /** Arrivals, newest first: one bank's, or every bank's (null, for SettlX). */
  async listArrivals(bankId: string | null): Promise<FiatArrival[]> {
    const rows = await db.select().from(schema.fiatArrivals)
      .where(bankId ? eq(schema.fiatArrivals.bankId, bankId) : undefined)
      .orderBy(desc(schema.fiatArrivals.createdAt));
    return openRows(keys(), 'fiat_arrivals', rows) as Promise<FiatArrival[]>;
  }

  async getArrival(id: string): Promise<FiatArrival | null> {
    const [row] = await db.select().from(schema.fiatArrivals).where(eq(schema.fiatArrivals.id, id)).limit(1);
    return row ? ((await openRow(keys(), 'fiat_arrivals', row)) as FiatArrival) : null;
  }

  /** The arrival's issue is done (`issueTx` null: the Issuer had it already); recorded once. */
  async setArrivalIssued(id: string, issueTx: string | null): Promise<void> {
    await db.update(schema.fiatArrivals).set({ issueTx, issuedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(schema.fiatArrivals.id, id), isNull(schema.fiatArrivals.issuedAt)));
  }

  /** Confirmed arrivals whose issue is not recorded yet, oldest first. */
  async arrivalsAwaitingIssue(): Promise<FiatArrival[]> {
    const rows = await db.select().from(schema.fiatArrivals)
      .where(and(eq(schema.fiatArrivals.status, 'CONFIRMED'), isNull(schema.fiatArrivals.issuedAt)))
      .orderBy(asc(schema.fiatArrivals.createdAt));
    return openRows(keys(), 'fiat_arrivals', rows) as Promise<FiatArrival[]>;
  }

  /** How many of the deal's confirmed arrivals are not issued yet (the eraser waits for none). */
  async unissuedArrivalCount(dealId: string): Promise<number> {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.fiatArrivals)
      .where(and(
        eq(schema.fiatArrivals.dealId, dealId),
        eq(schema.fiatArrivals.status, 'CONFIRMED'),
        isNull(schema.fiatArrivals.issuedAt),
      ));
    return Number(n);
  }

  /** An unmatched wire the bank sent back: UNMATCHED -> RETURNED only; false for any other. */
  async markArrivalReturned(id: string): Promise<boolean> {
    const rows = await db.update(schema.fiatArrivals).set({ status: 'RETURNED', updatedAt: new Date() })
      .where(and(eq(schema.fiatArrivals.id, id), eq(schema.fiatArrivals.status, 'UNMATCHED')))
      .returning({ id: schema.fiatArrivals.id });
    return rows.length > 0;
  }

  // --- public fiat deals: wire orders (platform modes part C) ---

  /**
   * Records a wire order once: `collect_ref` (the collecting transfer) is
   * unique in the database, so the same collection, however two passes race,
   * inserts one order. The new order's id, or null when it was there already.
   */
  async recordWireOrder(row: WireOrderRow): Promise<string | null> {
    const rows = await db.insert(schema.fiatWireOrders).values({
      dealId: row.dealId, bankId: row.bankId, currency: row.currency, party: row.party, userId: row.userId,
      bankAccountId: row.bankAccountId, purpose: row.purpose, reason: row.reason, milestoneSeq: row.milestoneSeq,
      gross: row.gross, fee: row.fee, net: row.net, status: row.status, heldReason: row.heldReason,
      attempt: row.attempt, sentBy: row.sentBy, collectRef: row.collectRef, collectTx: row.collectTx,
    }).onConflictDoNothing({ target: schema.fiatWireOrders.collectRef })
      .returning({ id: schema.fiatWireOrders.id });
    return rows[0]?.id ?? null;
  }

  /** The collect references this deal's wire orders carry. */
  async wireCollectRefs(dealId: string): Promise<string[]> {
    const rows = await db.select({ ref: schema.fiatWireOrders.collectRef }).from(schema.fiatWireOrders)
      .where(eq(schema.fiatWireOrders.dealId, dealId));
    return rows.map((r) => r.ref);
  }

  /** The deal whose wire order holds this collect reference, if any. */
  async wireCollectRefOwner(ref: string): Promise<string | null> {
    const [row] = await db.select({ dealId: schema.fiatWireOrders.dealId }).from(schema.fiatWireOrders)
      .where(eq(schema.fiatWireOrders.collectRef, ref)).limit(1);
    return row?.dealId ?? null;
  }

  async wireOrdersForDeal(dealId: string): Promise<WireOrder[]> {
    return db.select().from(schema.fiatWireOrders)
      .where(eq(schema.fiatWireOrders.dealId, dealId)).orderBy(asc(schema.fiatWireOrders.createdAt));
  }

  /** Wire orders, newest first: one bank's, or every bank's (null, for SettlX). */
  async listWireOrders(bankId: string | null): Promise<WireOrder[]> {
    return db.select().from(schema.fiatWireOrders)
      .where(bankId ? eq(schema.fiatWireOrders.bankId, bankId) : undefined)
      .orderBy(desc(schema.fiatWireOrders.createdAt));
  }

  async getWireOrder(id: string): Promise<WireOrder | null> {
    const [row] = await db.select().from(schema.fiatWireOrders).where(eq(schema.fiatWireOrders.id, id)).limit(1);
    return row ?? null;
  }

  /**
   * The bank's operator sent the wire: QUEUED -> SENT only, one attempt more,
   * its burn not done yet, and only while the stamped account is, in the same
   * statement, the one the operator was shown: still there, the party's,
   * verified, in the order's currency, and not changed since `accountSeen`
   * (its `updatedAt`, compared to the millisecond). Null otherwise (sent
   * meanwhile, held, or the account changed): never sent twice, never to
   * details SettlX has not verified.
   */
  async markWireOrderSent(
    id: string, s: { bankRef: string; sentDate: string; sentBy: string; accountSeen: Date },
  ): Promise<WireOrder | null> {
    const o = schema.fiatWireOrders;
    const b = schema.bankAccounts;
    const [row] = await db.update(o).set({
      status: 'SENT', heldReason: null, bankRef: s.bankRef, sentDate: s.sentDate, sentBy: s.sentBy,
      attempt: sql`${o.attempt} + 1`, burnTx: null, burnedAt: null, updatedAt: new Date(),
    }).where(and(
      eq(o.id, id), eq(o.status, 'QUEUED'),
      sql`EXISTS (SELECT 1 FROM ${b} WHERE ${b.id} = ${o.bankAccountId} AND ${b.userId} = ${o.userId}
        AND ${b.verifiedAt} IS NOT NULL AND upper(${b.currency}) = upper(${o.currency})
        AND date_trunc('milliseconds', ${b.updatedAt}) = ${s.accountSeen.toISOString()}::timestamptz)`,
    )).returning();
    return row ?? null;
  }

  /**
   * The burn of attempt `attempt` is done (`burnTx` null: the Issuer had it
   * already); recorded once, and only while the order is still at that
   * attempt: a late call for attempt N never marks attempt N+1 burned.
   */
  async setWireOrderBurned(id: string, attempt: number, burnTx: string | null): Promise<void> {
    await db.update(schema.fiatWireOrders).set({ burnTx, burnedAt: new Date(), updatedAt: new Date() })
      .where(and(
        eq(schema.fiatWireOrders.id, id), eq(schema.fiatWireOrders.attempt, attempt), isNull(schema.fiatWireOrders.burnedAt),
        inArray(schema.fiatWireOrders.status, ['SENT', 'RETURNED']),
      ));
  }

  /**
   * The wire came back: SENT -> RETURNED only, its re-issue not done yet.
   * Null when the order is not SENT, or is dust the system settled (never
   * wired, so nothing comes back).
   */
  async markWireOrderReturned(id: string, _by: string): Promise<WireOrder | null> {
    const [row] = await db.update(schema.fiatWireOrders).set({
      status: 'RETURNED', returnedAt: new Date(), reissueTx: null, reissuedAt: null, updatedAt: new Date(),
    }).where(and(
      eq(schema.fiatWireOrders.id, id), eq(schema.fiatWireOrders.status, 'SENT'),
      sql`${schema.fiatWireOrders.sentBy} IS DISTINCT FROM ${SYSTEM_SENT}`,
    )).returning();
    return row ?? null;
  }

  /**
   * The returned order's tokens are issued again (`reissueTx` null: the
   * Issuer had it already): it is HELD until SettlX verifies the account
   * again. A RETURNED order whose burn is recorded and re-issue is not, only.
   */
  async setWireOrderReissued(id: string, reissueTx: string | null): Promise<void> {
    await db.update(schema.fiatWireOrders).set({
      reissueTx, reissuedAt: new Date(), status: 'HELD', heldReason: 'RETURNED', updatedAt: new Date(),
    }).where(and(
      eq(schema.fiatWireOrders.id, id), eq(schema.fiatWireOrders.status, 'RETURNED'),
      isNotNull(schema.fiatWireOrders.burnedAt), isNull(schema.fiatWireOrders.reissuedAt),
    ));
  }

  /**
   * Holds or queues an order again. Only between QUEUED and HELD: an order
   * the bank marked sent meanwhile is never pulled back. True when changed.
   */
  async setWireOrderState(id: string, status: 'QUEUED' | 'HELD', heldReason: HeldReason | null): Promise<boolean> {
    const rows = await db.update(schema.fiatWireOrders).set({ status, heldReason, updatedAt: new Date() })
      .where(and(eq(schema.fiatWireOrders.id, id), inArray(schema.fiatWireOrders.status, ['QUEUED', 'HELD'])))
      .returning({ id: schema.fiatWireOrders.id });
    return rows.length > 0;
  }

  /**
   * Orders whose tokens are still to move on chain: sent (or returned) with
   * the burn not recorded, and returned with the re-issue not recorded. A
   * returned order is burned first if its burn never happened, so a re-issue
   * never mints beside tokens still in the hot wallet.
   */
  async wireOrdersPendingChain(): Promise<WireOrder[]> {
    return db.select().from(schema.fiatWireOrders).where(or(
      and(inArray(schema.fiatWireOrders.status, ['SENT', 'RETURNED']), isNull(schema.fiatWireOrders.burnedAt)),
      and(eq(schema.fiatWireOrders.status, 'RETURNED'), isNull(schema.fiatWireOrders.reissuedAt)),
    )).orderBy(asc(schema.fiatWireOrders.createdAt));
  }

  // --- the backing check (platform modes part C, fiat/backing.ts) ---

  /**
   * Every bank and currency the backing check covers: each listed currency
   * with its bank, and each pair an arrival or a wire order was booked under
   * (a currency since moved to another bank still has its money at the first
   * one). The currency's mirror token, if it has one.
   */
  async backingPairs(): Promise<Array<{ bankId: string; currency: string; token: string | null }>> {
    const rows = await db.execute(sql`
      SELECT p.bank_id, p.currency, fc.token FROM (
        SELECT bank_id, code AS currency FROM fiat_currencies
        UNION SELECT bank_id, currency FROM fiat_arrivals
        UNION SELECT bank_id, currency FROM fiat_wire_orders
      ) p LEFT JOIN fiat_currencies fc ON fc.code = p.currency
      ORDER BY p.bank_id, p.currency`);
    return (rows as unknown as Array<{ bank_id: string; currency: string; token: string | null }>)
      .map((r) => ({ bankId: r.bank_id, currency: r.currency, token: r.token ?? null }));
  }

  /** The arrivals and wire orders of one bank and currency, as the backing check reads them, in the token's base units. */
  async custodyInputs(bankId: string, currency: string, decimals: number): Promise<{ arrivals: CustodyArrival[]; orders: CustodyOrder[] }> {
    const a = schema.fiatArrivals;
    const o = schema.fiatWireOrders;
    const [arrivals, orders] = await Promise.all([
      db.select({ status: a.status, amount: a.amount, issued: a.issued, issuedAt: a.issuedAt }).from(a)
        .where(and(eq(a.bankId, bankId), eq(a.currency, currency))),
      db.select({ status: o.status, gross: o.gross, net: o.net, burnedAt: o.burnedAt, reissuedAt: o.reissuedAt }).from(o)
        .where(and(eq(o.bankId, bankId), eq(o.currency, currency))),
    ]);
    return {
      arrivals: arrivals.map((r) => ({
        status: r.status as CustodyArrival['status'], amount: moneyToBase(String(r.amount), decimals),
        issued: r.issued == null ? null : BigInt(r.issued), issuedAt: r.issuedAt,
      })),
      orders: orders.map((r) => ({
        status: r.status as CustodyOrder['status'], gross: BigInt(r.gross), net: BigInt(r.net), burnedAt: r.burnedAt, reissuedAt: r.reissuedAt,
      })),
    };
  }

  /** Records a report with what the account was expected to hold at that moment; the report as stored. */
  async recordCustodyReport(r: {
    bankId: string; currency: string; balance: string; asOf: string; expected: string; reportedBy: string;
  }): Promise<CustodyReport> {
    const c = schema.fiatCustodyReports;
    const [row] = await db.insert(c).values({
      bankId: r.bankId, currency: r.currency, balance: r.balance, asOf: r.asOf, expectedCustody: r.expected, reportedBy: r.reportedBy,
    }).returning({ balance: c.balance, asOf: c.asOf, createdAt: c.createdAt, expected: c.expectedCustody });
    return { balance: String(row.balance), asOf: String(row.asOf), createdAt: row.createdAt, expected: String(row.expected) };
  }

  /** The latest balance the bank reported for the currency, with what was expected then, or null. */
  async latestCustodyReport(bankId: string, currency: string): Promise<CustodyReport | null> {
    const c = schema.fiatCustodyReports;
    const [row] = await db.select({ balance: c.balance, asOf: c.asOf, createdAt: c.createdAt, expected: c.expectedCustody }).from(c)
      .where(and(eq(c.bankId, bankId), eq(c.currency, currency)))
      .orderBy(desc(c.createdAt), desc(c.id)).limit(1);
    return row ? { balance: String(row.balance), asOf: String(row.asOf), createdAt: row.createdAt, expected: String(row.expected) } : null;
  }

  /** Orders the pass checks against their stamped account again: QUEUED or HELD. */
  async wireOrdersToRecheck(): Promise<WireOrder[]> {
    return db.select().from(schema.fiatWireOrders)
      .where(inArray(schema.fiatWireOrders.status, ['QUEUED', 'HELD']))
      .orderBy(asc(schema.fiatWireOrders.createdAt));
  }

  /** The deal fees SettlX has set; the default for any that has no row. */
  async getFeeSettings(): Promise<Record<FeeKey, number>> {
    const rows = await db.select().from(schema.platformSettings);
    const out = { ...FEE_DEFAULTS };
    for (const r of rows) if ((FEE_KEYS as string[]).includes(r.key)) out[r.key as FeeKey] = r.value;
    return out;
  }

  /** Set one deal fee, reading the one it replaces in the same transaction. */
  async setFeeSetting(key: FeeKey, bps: number, operatorId: string): Promise<{ from: number; to: number }> {
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(schema.platformSettings)
        .where(eq(schema.platformSettings.key, key)).for('update');
      await tx.insert(schema.platformSettings)
        .values({ key, value: bps, updatedBy: operatorId })
        .onConflictDoUpdate({
          target: schema.platformSettings.key,
          set: { value: bps, updatedAt: new Date(), updatedBy: operatorId },
        });
      return { from: before?.value ?? FEE_DEFAULTS[key], to: bps };
    });
  }

  /** The lending settings SettlX has set; the default for any that has no row. */
  async getLendingSettings(): Promise<Record<LendingKey, number>> {
    const rows = await db.select().from(schema.platformSettings).where(inArray(schema.platformSettings.key, LENDING_KEYS));
    const out = { ...LENDING_DEFAULTS };
    for (const r of rows) out[r.key as LendingKey] = r.value;
    return out;
  }

  /** Set one lending setting, reading the one it replaces in the same transaction. */
  async setLendingSetting(key: LendingKey, value: number, operatorId: string): Promise<{ from: number; to: number }> {
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(schema.platformSettings)
        .where(eq(schema.platformSettings.key, key)).for('update');
      await tx.insert(schema.platformSettings)
        .values({ key, value, updatedBy: operatorId })
        .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value, updatedAt: new Date(), updatedBy: operatorId } });
      return { from: before?.value ?? LENDING_DEFAULTS[key], to: value };
    });
  }

  /** How many secure deals this user is a party to that are not over yet. */
  async openSecureDealCount(userId: string): Promise<number> {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.deals)
      .where(and(
        or(eq(schema.deals.buyerId, userId), eq(schema.deals.sellerId, userId)),
        eq(schema.deals.privacy, 'SECURE'),
        notInArray(schema.deals.state, [...TERMINAL_DEAL_STATES]),
      ));
    return Number(n);
  }

  /**
   * Money on its way to or from this user's secure account: deposits the
   * watcher can still credit (any status: a late or repeat payment is
   * credited), with when the latest of them leaves the window, and
   * withdrawals not paid out (or failed) yet.
   */
  async pendingMoneyFor(userId: string): Promise<{
    openDepositIntents: number; depositsCreditableUntil: Date | null; pendingWithdrawals: number;
  }> {
    const [[d], [w]] = await Promise.all([
      db.select({
        n: sql<number>`count(*)::int`,
        latest: sql<number | null>`(extract(epoch from max(${schema.depositIntents.createdAt})) * 1000)::float8`,
      }).from(schema.depositIntents)
        .where(and(eq(schema.depositIntents.userId, userId), depositWatched())),
      db.select({ n: sql<number>`count(*)::int` }).from(schema.securexWithdrawals)
        .where(and(
          eq(schema.securexWithdrawals.userId, userId),
          sql`${schema.securexWithdrawals.status} IN ('REQUESTED', 'BURNED', 'STUCK', 'HELD')`,
        )),
    ]);
    const latest = d?.latest == null ? null : Number(d.latest);
    return {
      openDepositIntents: Number(d?.n ?? 0),
      depositsCreditableUntil: latest == null ? null : new Date(latest + DEPOSIT_WATCH_DAYS * 86_400_000),
      pendingWithdrawals: Number(w?.n ?? 0),
    };
  }

  /** Everyone this user has a deal with, as buyer or seller. */
  async counterpartiesOf(userId: string): Promise<Set<string>> {
    const rows = await db.select({ buyerId: schema.deals.buyerId, sellerId: schema.deals.sellerId }).from(schema.deals)
      .where(or(eq(schema.deals.buyerId, userId), eq(schema.deals.sellerId, userId)));
    const out = new Set<string>();
    for (const r of rows) for (const p of [r.buyerId, r.sellerId]) if (p && p !== userId) out.add(p);
    return out;
  }

  /** Mode and rails of each customer among these users; a user without a customer row is absent. */
  async customerModes(userIds: string[]): Promise<Map<string, { mode: Mode; rails: Rails }>> {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const rows = await db.select({
      userId: schema.customers.userId, mode: schema.customers.mode, rails: schema.customers.rails,
    }).from(schema.customers).where(inArray(schema.customers.userId, ids));
    return new Map(rows.map((r) => [r.userId, { mode: r.mode as Mode, rails: r.rails as Rails }]));
  }

  /**
   * The latest invitation of each of these users: who sent it, for which mode, whether it was used, and what its
   * waiting view needs (expiry, resends, when it was last sent).
   */
  async invitesFor(userIds: string[]): Promise<Map<string, {
    invitedBy: string | null; forMode: string | null; status: string; expiresAt?: Date | string;
    resendCount?: number | null; lastSentAt?: Date | string | null; emailQueuedAt?: Date | string | null;
  }>> {
    const ids = [...new Set(userIds.filter(Boolean))];
    if (!ids.length) return new Map();
    const rows = await db.select({
      userId: schema.sellerInvites.userId, invitedBy: schema.sellerInvites.invitedBy,
      forMode: schema.sellerInvites.forMode, status: schema.sellerInvites.status,
      expiresAt: schema.sellerInvites.expiresAt, resendCount: schema.sellerInvites.resendCount,
      lastSentAt: schema.sellerInvites.lastSentAt, emailQueuedAt: schema.sellerInvites.emailQueuedAt,
    }).from(schema.sellerInvites)
      .where(inArray(schema.sellerInvites.userId, ids))
      .orderBy(asc(schema.sellerInvites.createdAt));
    // Oldest first, so the latest of a user's invitations is the one kept.
    return new Map(rows.map((r) => [r.userId, {
      invitedBy: r.invitedBy, forMode: r.forMode, status: r.status, expiresAt: r.expiresAt,
      resendCount: r.resendCount, lastSentAt: r.lastSentAt, emailQueuedAt: r.emailQueuedAt,
    }]));
  }

  /**
   * The contact book as GET /v1/contacts answers it to `viewer`. Each contact carries its mode and rails; an invited
   * counterparty who has not registered yet shows as the account the invitation will open (public, crypto), with
   * `registered: false`; `pendingSecure` marks one the viewer invited for secure dealing whom SettlX has not made
   * secure yet. A customer (`customer`) sees only what contactsVisibleTo lets them; anyone else the whole book.
   * The counterparty lookup reads the same list, so it can never answer a contact the book would not show.
   */
  async visibleContacts(viewer: string | null, customer: boolean): Promise<any[]> {
    const contacts = await this.listContacts();
    const ids = [...contacts.map((c: any) => c.userId).filter(Boolean), ...(viewer ? [viewer] : [])];
    const [modes, invites, counterparties] = await Promise.all([
      this.customerModes(ids), this.invitesFor(ids),
      viewer ? this.counterpartiesOf(viewer) : Promise.resolve(new Set<string>()),
    ]);
    const book = contacts.map((c: any) => {
      const invite = invites.get(c.userId) ?? null;
      const own = modes.get(c.userId);
      const party = own ?? (invite?.status === 'PENDING' ? INVITED_SELLER : null);
      // The viewer's own invitation still waiting (PENDING or EXPIRED): its status, resends left and when the next
      // resend opens, so the inviter can resend it from the list (an end buyer has no deal page to resend from).
      // Never on someone else's invitee, and nothing else of the invitation.
      const waiting = !own && invite?.expiresAt && viewer ? waitingInviteView(invite as any, viewer) : null;
      return {
        ...c,
        mode: party?.mode ?? null,
        rails: party?.rails ?? null,
        ...(own || !invite ? {} : { registered: false }),
        ...(waiting ? { invite: waiting } : {}),
        pendingSecure: !!viewer && !!party && secureInvitePending(invite, viewer, party.mode),
      };
    });
    if (!customer) return book;
    return contactsVisibleTo(book, viewer ? modes.get(viewer)?.mode ?? null : null, counterparties);
  }


  async addMilestone(dealId: string, m: { seq: number; title: string; description?: string; pct: number }) {
    if (!isMilestoneSeq(m.seq)) throw new Error(`milestone number ${m.seq} must be a whole number from 1 to ${MAX_MILESTONE_SEQ}`);
    const [row] = await db.insert(schema.milestones)
      .values({ dealId, seq: m.seq, title: m.title, description: m.description, pct: m.pct })
      .returning();
    return row;
  }
  // Consolidated on-chain transaction ledger for a deal: tx hashes live
  // scattered across release_proposals (FINALISE/RELEASE/REFUND, deal-wide or
  // per-milestone), milestones (per-milestone release), and inspection_missions
  // (controller fee payout) — this merges them into one timeline.
  async listTransactions(dealId: string) {
    const [proposals, milestones, missions, refundEvents] = await Promise.all([
      db.select().from(schema.releaseProposals)
        .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.status, 'EXECUTED'))),
      db.select().from(schema.milestones).where(eq(schema.milestones.dealId, dealId))
        .then((rows) => openRows(keys(), 'milestones', rows)),
      db.select().from(schema.inspectionMissions).where(eq(schema.inspectionMissions.dealId, dealId))
        .then((rows) => openRows(keys(), 'inspection_missions', rows)),
      db.select().from(schema.auditEvents)
        .where(and(eq(schema.auditEvents.dealId, dealId), inArray(schema.auditEvents.eventType, ['REFUNDED_ONCHAIN', 'BUFFER_REFUNDED'])))
        .then((rows) => openRows(keys(), 'audit_events', rows)),
    ]);

    const rows: Array<{ type: string; label: string; amount?: string; currency?: string; txHash: string; at: string }> = [];
    for (const p of proposals) {
      if (!p.txHash) continue;
      const scope = p.milestoneId ? ` (milestone)` : '';
      rows.push({ type: p.kind, label: `${p.kind}${scope}`, txHash: p.txHash, at: (p.updatedAt as Date).toISOString() });
    }
    for (const m of milestones) {
      if (!m.txHash) continue;
      rows.push({
        type: 'MILESTONE_RELEASE', label: `Milestone #${m.seq} — ${m.title}`,
        amount: m.trancheAmount ?? undefined, txHash: m.txHash, at: (m.updatedAt as Date).toISOString(),
      });
    }
    for (const ms of missions) {
      if (!ms.paidTxHash) continue;
      rows.push({
        type: 'CONTROLLER_PAYMENT', label: 'Controller fee payment', amount: ms.feeAmount ?? undefined,
        txHash: ms.paidTxHash, at: (ms.paidAt as Date | null)?.toISOString() ?? (ms.assignedAt as Date).toISOString(),
      });
    }
    // Timelock refunds bypass the release_proposals table entirely (no propose/cosign
    // step), so they'd otherwise never show up here — dispute-mode refunds are already
    // covered above via their EXECUTED REFUND proposal row, skip those to avoid duplicates.
    for (const e of refundEvents) {
      const payload = e.payload as { mode?: string; amount?: string; currency?: string; txHash?: string };
      if (e.eventType === 'BUFFER_REFUNDED') {
        if (!payload.txHash) continue;
        rows.push({
          type: 'BUFFER_REFUND', label: 'Unused buffer refund', amount: payload.amount,
          txHash: payload.txHash, at: (e.createdAt as Date).toISOString(),
        });
        continue;
      }
      if (payload.mode !== 'TIMELOCK' || !payload.txHash) continue;
      rows.push({
        type: 'REFUND', label: 'REFUND (timelock)', amount: payload.amount, currency: payload.currency,
        txHash: payload.txHash, at: (e.createdAt as Date).toISOString(),
      });
    }
    return rows.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  }

  async listMilestones(dealId: string) {
    const rows = await db.select().from(schema.milestones)
      .where(eq(schema.milestones.dealId, dealId))
      .orderBy(asc(schema.milestones.seq));
    return openRows(keys(), 'milestones', rows);
  }
  // Cross-deal triage view for operators: every milestone currently stuck in
  // DISPUTED, joined with the deal it belongs to.
  async listDisputes() {
    const rows = await db.select({
      milestoneId: schema.milestones.id,
      // `id` is required for decryption: it is bound into the AAD, so a
      // projection that omits it cannot be opened.
      id: schema.milestones.id,
      dealId: schema.milestones.dealId,
      seq: schema.milestones.seq,
      title: schema.milestones.title,
      disputeReason: schema.milestones.disputeReason,
      disputedAt: schema.milestones.disputedAt,
      trancheAmount: schema.milestones.trancheAmount,
      reference: schema.deals.reference,
      buyerId: schema.deals.buyerId,
      sellerId: schema.deals.sellerId,
      totalAmount: schema.deals.totalAmount,
      fundingCurrency: schema.deals.fundingCurrency,
      privacy: schema.deals.privacy,
    }).from(schema.milestones)
      .innerJoin(schema.deals, eq(schema.milestones.dealId, schema.deals.id))
      .where(eq(schema.milestones.state, 'DISPUTED'))
      .orderBy(desc(schema.milestones.disputedAt));
    // The row is a join across two tables, each encrypted under its own key
    // scope — `openRows(..., 'milestones', ...)` only opens the milestone's
    // own columns (title, disputeReason), so `reference` (a `deals` column,
    // scoped to the deal's own id) came back as ciphertext. Opened separately
    // here under the `deals` spec, keyed by `dealId` — `openRow` only touches
    // columns present on the object, so this touches `reference` alone.
    const opened = await openRows(keys(), 'milestones', rows);
    return Promise.all(opened.map(async (r) => ({
      ...r,
      reference: (await openRow(keys(), 'deals', { id: r.dealId, reference: r.reference }))!.reference,
    })));
  }
  async replaceMilestones(dealId: string, items: Array<{ seq: number; title: string; description?: string; pct: number; inspection?: unknown }>) {
    if (items.length === 0) throw new Error('at least one milestone is required');
    // Summing to 100 does not imply each share is sane on its own — {-50, 150}
    // sums to 100 and would have released 150% of the deal on one milestone
    // and required a negative release on the other. Each pct drives a real
    // on-chain release amount, so it gets the same bound as the total.
    for (const it of items) {
      // The number picks the milestone's release and charge nonces
      // (securex/nonces.ts): out of range its charge would be another order's.
      if (!isMilestoneSeq(it.seq)) {
        throw new Error(`milestone "${it.title}" has an invalid number (${it.seq}): must be a whole number from 1 to ${MAX_MILESTONE_SEQ}`);
      }
      if (!Number.isFinite(it.pct) || it.pct <= 0 || it.pct > 100) {
        throw new Error(`milestone "${it.title}" has an invalid share (${it.pct}) — must be between 0 and 100`);
      }
    }
    const sum = items.reduce((a, b) => a + b.pct, 0);
    if (sum !== 100) throw new Error(`milestones must sum to 100% (got ${sum})`);
    return db.transaction(async (tx) => {
      // The deal row is locked first, as setInspectionSite and sellerAccept
      // do: a site the seller commits cannot fall between the read below and
      // the delete, and the rewrite cannot race the acceptance.
      const [deal] = await tx.select({ state: schema.deals.state }).from(schema.deals)
        .where(eq(schema.deals.id, dealId)).for('update');
      if (!deal || deal.state !== 'DRAFT') throw new Error('milestones editable only in DRAFT');
      // What the seller entered for an inspected milestone (its site and
      // window) survives the buyer's rewrite.
      const before = await openRows(keys(), 'milestones',
        await tx.select().from(schema.milestones).where(eq(schema.milestones.dealId, dealId)));
      const bySeq = new Map(before.map((m) => [m.seq, m]));
      const rows: Array<Record<string, unknown>> = [];
      for (const { inspection, ...it } of items) {
        const cols = inspectionColumns(inspection, bySeq.get(it.seq));
        if (!cols.ok) throw new Error(`milestone "${it.title}": ${cols.error}`);
        rows.push({ dealId, ...it, ...cols.value });
      }
      await tx.delete(schema.milestones).where(eq(schema.milestones.dealId, dealId));
      for (const row of rows) {
        await tx.insert(schema.milestones).values((await sealRow(keys(), 'milestones', row)) as any);
      }
    });
  }

  /**
   * Where and when a milestone's goods can be inspected, while the deal is
   * DRAFT or PROPOSED. Who may set it is the caller's (route's) to enforce;
   * this enforces the state and that the milestone is inspected. Checked on the locked
   * deal row: sellerAccept locks the same row, so the site cannot change
   * after the acceptance it is a condition of. Throws 'INSPECTION_TERMS_FROZEN'
   * or 'MILESTONE_NOT_INSPECTED'.
   */
  async setInspectionSite(dealId: string, seq: number, site: InspectionSite, window: InspectionWindow): Promise<void> {
    await db.transaction(async (tx) => {
      const [deal] = await tx.select({ state: schema.deals.state }).from(schema.deals)
        .where(eq(schema.deals.id, dealId)).for('update');
      if (!deal || (deal.state !== 'DRAFT' && deal.state !== 'PROPOSED')) throw new Error('INSPECTION_TERMS_FROZEN');
      const [m] = await tx.select({ id: schema.milestones.id, inspectionRequired: schema.milestones.inspectionRequired })
        .from(schema.milestones)
        .where(and(eq(schema.milestones.dealId, dealId), eq(schema.milestones.seq, seq))).limit(1);
      if (!m?.inspectionRequired) throw new Error('MILESTONE_NOT_INSPECTED');
      // Sealed against the row's own id: the site is bound to this milestone.
      const sealed = await sealRow(keys(), 'milestones', { id: m.id, dealId, inspectionSite: site });
      await tx.update(schema.milestones)
        .set({ inspectionSite: sealed.inspectionSite, inspectionWindow: window, updatedAt: new Date() })
        .where(eq(schema.milestones.id, m.id));
    });
  }

  // --- documents (hash-anchored) ---
  async addDocument(dealId: string, d: { filename: string; sha256: string; uploadedBy: string }) {
    // `filename` is registered as encrypted (deal_documents.text) — this
    // insert wrote it straight through, so every supporting document
    // uploaded via this path sat in the database in plaintext instead.
    const sealed = await sealRow(keys(), 'deal_documents', { dealId, ...d });
    const [row] = await db.insert(schema.dealDocuments).values(sealed as any).returning();
    await this.writeAudit(dealId, d.uploadedBy, 'DOCUMENT_ANCHORED', { filename: d.filename, sha256: d.sha256 });
    return row ? openRow(keys(), 'deal_documents', row) : null;
  }
  async listDocuments(dealId: string) {
    const rows = await db.select().from(schema.dealDocuments)
      .where(eq(schema.dealDocuments.dealId, dealId))
      .orderBy(asc(schema.dealDocuments.uploadedAt));
    return openRows(keys(), 'deal_documents', rows);
  }

  // --- back-to-back (b2b/) ----------------------------------------------------

  /** A purchase deal's milestones: the sale's seq and title, its own amount in tranche_amount, no inspection. */
  async createPurchaseMilestones(purchaseId: string, lines: PurchaseLine[]): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.delete(schema.milestones).where(eq(schema.milestones.dealId, purchaseId));
      for (const l of lines) {
        await tx.insert(schema.milestones).values((await sealRow(keys(), 'milestones', {
          dealId: purchaseId, seq: l.seq, title: l.title, pct: l.pct, trancheAmount: l.amount, inspectionRequired: false,
        })) as any);
      }
    });
  }

  /**
   * Link a purchase deal to its sale, on the locked sale row: only while the sale is PROPOSED with no live link.
   * The sale's fee becomes its base fee plus the back-to-back fee, in the same transaction. False when the sale
   * moved on or was linked meanwhile (the caller cancels the purchase it just made).
   */
  async linkPurchase(i: { saleId: string; purchaseId: string; traderId: string; b2bFeeBps: number }): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [sale] = await tx.select().from(schema.deals).where(eq(schema.deals.id, i.saleId)).for('update');
      // A purchase deal is never made a sale: its supplier may be a trader too (b2b/purchase.ts checkPurchase).
      if (!sale || sale.state !== 'PROPOSED' || sale.b2bRole === 'PURCHASE') return false;
      const [live] = await tx.select({ id: schema.dealLinks.id }).from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, i.saleId), sql`${schema.dealLinks.state} <> 'CANCELLED'`)).limit(1);
      if (live) return false;
      await tx.insert(schema.dealLinks).values({ saleDealId: i.saleId, purchaseDealId: i.purchaseId, traderId: i.traderId });
      const baseFee = sale.feeBps - sale.b2bFeeBps;
      await tx.update(schema.deals).set({ feeBps: baseFee + i.b2bFeeBps, b2bFeeBps: i.b2bFeeBps, b2bRole: 'SALE', updatedAt: new Date() })
        .where(eq(schema.deals.id, i.saleId));
      await this.chainAuditInTx(tx, i.saleId, 'system', { b2bFeeBps: i.b2bFeeBps, feeBps: baseFee + i.b2bFeeBps }, 'B2B_FEE_APPLIED');
      return true;
    });
  }

  /**
   * A sale milestone released on chain, recorded (milestone-released.ts). On a back-to-back sale, in the same
   * transaction: the supplier's payout for the matching purchase milestone DUE (its tranche_amount in base units,
   * once: ON CONFLICT DO NOTHING), because the escrow paid that carve-out into the hot wallet in this release, and that
   * purchase milestone RELEASED. `decimals` is only read for a linked sale and
   * must not need the network (server.ts): the chain already released, so recording it cannot depend on an RPC.
   */
  async markMilestoneReleased(dealId: string, m: { id: string; seq: number }, patch: { txHash: string; releasedAt: Date }, decimals: () => Promise<number>) {
    const [link] = await db.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, dealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).limit(1);
    const dec = link ? await decimals() : 0;
    await db.transaction(async (tx) => {
      await tx.update(schema.milestones).set({ state: 'RELEASED', txHash: patch.txHash, releasedAt: patch.releasedAt, updatedAt: new Date() })
        .where(eq(schema.milestones.id, m.id));
      if (!link) return;
      const [pm] = await tx.select({ id: schema.milestones.id, trancheAmount: schema.milestones.trancheAmount }).from(schema.milestones)
        .where(and(eq(schema.milestones.dealId, link.purchaseDealId), eq(schema.milestones.seq, m.seq))).for('update');
      // Both sides were made with the same seqs (b2b/purchase.ts checkAmounts): a gap is a bug, not a state.
      if (!pm || pm.trancheAmount == null) throw new Error(`purchase ${link.purchaseDealId} has no milestone ${m.seq}`);
      // An activated link always has the channel the supplier accepted with: a gap is a bug, not an ACCOUNT payout.
      if (!link.supplierChannel) throw new Error(`link ${link.id} has no supplier channel`);
      await tx.insert(schema.b2bSupplierPayouts).values({
        linkId: link.id, saleDealId: dealId, purchaseDealId: link.purchaseDealId, seq: m.seq,
        amount: displayToBase(String(pm.trancheAmount), dec).toString(), channel: link.supplierChannel,
      }).onConflictDoNothing({ target: [schema.b2bSupplierPayouts.purchaseDealId, schema.b2bSupplierPayouts.seq] });
      await tx.update(schema.milestones).set({ state: 'RELEASED', releasedAt: patch.releasedAt, updatedAt: new Date() })
        .where(and(eq(schema.milestones.id, pm.id), notInArray(schema.milestones.state, ['PAID', 'REFUNDED'])));
    });
  }

  /**
   * The sale was refunded (spec §4): every purchase milestone not released yet REFUNDED, the purchase REFUNDED and
   * the link CLOSED. No money moves on the purchase; payouts already DUE are still paid (released before). Answers
   * the purchase it closed, or null.
   */
  async closePurchaseOnSaleRefund(saleId: string): Promise<string | null> {
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleId), eq(schema.dealLinks.state, 'ACTIVE'))).for('update').limit(1);
      if (!link) return null;
      const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
      await tx.update(schema.milestones).set({ state: 'REFUNDED', updatedAt: new Date() })
        .where(and(eq(schema.milestones.dealId, link.purchaseDealId), notInArray(schema.milestones.state, ['RELEASED', 'PAID', 'REFUNDED'])));
      if (purchase && purchase.state === 'ACTIVE') {
        await this.forceStateInTx(tx, purchase, 'REFUNDED', 'system', 'B2B_SALE_REFUNDED');
      }
      await tx.update(schema.dealLinks).set({ state: 'CLOSED', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
      return link.purchaseDealId;
    });
  }

  /** A linked sale's supplier payments (b2b/supplier-pay.ts); null when the sale has no active or closed link. */
  async supplierPayContext(saleDealId: string): Promise<SupplierPayContext | null> {
    const [link] = await db.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, saleDealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).limit(1);
    if (!link?.supplierChannel) return null;
    const d = schema.deals;
    const [sale] = await db.select({ currency: d.currency, bankId: d.bankId, escrowContractId: d.escrowContractId }).from(d).where(eq(d.id, saleDealId));
    const [purchase] = await db.select({
      sellerId: d.sellerId, sellerPayoutWallet: d.sellerPayoutWallet, chain: d.chain, sellerBankAccountId: d.sellerBankAccountId,
    }).from(d).where(eq(d.id, link.purchaseDealId));
    if (!sale?.escrowContractId || !purchase?.sellerId) return null;
    const p = schema.b2bSupplierPayouts;
    const rows = await db.select().from(p).where(and(eq(p.saleDealId, saleDealId), eq(p.status, 'DUE'))).orderBy(asc(p.seq));
    const m = schema.milestones;
    const ms = await db.select({ seq: m.seq, txHash: m.txHash }).from(m).where(eq(m.dealId, saleDealId));
    return {
      linkId: link.id, saleDealId, purchaseDealId: link.purchaseDealId, supplierId: purchase.sellerId,
      channel: link.supplierChannel as SupplierChannel,
      supplierWallet: purchase.sellerPayoutWallet ?? null, supplierChain: purchase.chain ?? null,
      supplierBankAccountId: purchase.sellerBankAccountId ?? null, currency: sale.currency ?? null, bankId: sale.bankId ?? null,
      escrowDealId: sale.escrowContractId,
      due: rows.map((r) => ({ id: r.id, seq: r.seq, amount: BigInt(r.amount), releaseTx: ms.find((x) => x.seq === r.seq)?.txHash ?? null })),
    };
  }

  /**
   * Pay one DUE supplier row (b2b/supplier-pay.ts), in one transaction on the locked link and row: `write` records the
   * money by the supplier's channel, the row becomes PAID under its reference, its purchase milestone PAID (from
   * RELEASED only: a purchase refunded meanwhile keeps REFUNDED), and the purchase completes if its sale has and every
   * purchase milestone is PAID. False when the row is no longer DUE or the link is gone: written by another caller.
   */
  async paySupplierRow(saleDealId: string, row: { id: string; seq: number }, collectRef: string, write: (tx: LedgerTx) => Promise<string>): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleDealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).for('update').limit(1);
      if (!link) return false;
      const p = schema.b2bSupplierPayouts;
      const [due] = await tx.select().from(p).where(and(eq(p.id, row.id), eq(p.saleDealId, saleDealId), eq(p.status, 'DUE'))).for('update').limit(1);
      if (!due) return false;
      const ref = await write(tx);
      const now = new Date();
      await tx.update(p).set({ status: 'PAID', ref, collectRef, paidAt: now }).where(and(eq(p.id, row.id), eq(p.status, 'DUE')));
      await tx.update(schema.milestones).set({ state: 'PAID', updatedAt: now })
        .where(and(eq(schema.milestones.dealId, link.purchaseDealId), eq(schema.milestones.seq, due.seq), eq(schema.milestones.state, 'RELEASED')));
      await this.completePurchaseIfPaidInTx(tx, link);
      return true;
    });
  }

  /** Sales with a supplier row still DUE: what the rails pass pays (b2b/supplier-pay.ts payDueSuppliers). */
  async salesWithDueSupplierRows(): Promise<string[]> {
    const p = schema.b2bSupplierPayouts;
    const rows = await db.selectDistinct({ saleDealId: p.saleDealId }).from(p).where(eq(p.status, 'DUE'));
    return rows.map((r) => r.saleDealId);
  }

  /**
   * Carve-outs the escrow paid into the hot wallet that no supplier was paid from yet: the DUE rows (one exists only
   * once its release is recorded). A public fiat sale's are in its currency's mirror token, not the USDC mirror's; a
   * BTC deal is never a sale (b2b/purchase.ts), and would be in mBTC.
   */
  async b2bSupplierDueInHotWallet(): Promise<bigint> {
    const rows = await db.execute(sql`
      SELECT coalesce(sum(p.amount::numeric), 0)::text AS due
      FROM b2b_supplier_payouts p JOIN deals d ON d.id = p.sale_deal_id
      WHERE p.status = 'DUE' AND d.rail <> 'FIAT' AND d.currency IS DISTINCT FROM 'BTC'`);
    const [r] = rows as unknown as Array<{ due: string | null }>;
    return BigInt(r?.due ?? '0');
  }

  /**
   * The sale COMPLETED (milestone-released.ts, after maybeComplete; b2b/eraser.ts completePurchasesOfCompletedSales
   * each pass): its purchase completes too if the supplier was already paid for every milestone, since the supplier
   * of an earlier milestone may have been paid before the sale's completion. True when it completed the purchase.
   */
  async completePurchaseOfSale(saleDealId: string): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleDealId), eq(schema.dealLinks.state, 'ACTIVE'))).for('update').limit(1);
      return link ? this.completePurchaseIfPaidInTx(tx, link) : false;
    });
  }

  /**
   * The pair is over once the sale COMPLETED and the supplier was paid for every milestone (spec §4 "Completion").
   * True when it completed the purchase.
   */
  private async completePurchaseIfPaidInTx(tx: any, link: DealLink): Promise<boolean> {
    const [sale] = await tx.select({ state: schema.deals.state }).from(schema.deals).where(eq(schema.deals.id, link.saleDealId));
    if (sale?.state !== 'COMPLETED') return false;
    const ms = await tx.select({ state: schema.milestones.state }).from(schema.milestones).where(eq(schema.milestones.dealId, link.purchaseDealId));
    if (!ms.length || ms.some((m: { state: string }) => m.state !== 'PAID')) return false;
    const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
    // The link closes with its purchase's completion only: a purchase in any other state keeps its link as it is.
    if (purchase?.state !== 'ACTIVE') return false;
    await this.forceStateInTx(tx, purchase, 'COMPLETED', 'system', 'B2B_SUPPLIER_PAID', { completedAt: new Date() });
    await tx.update(schema.dealLinks).set({ state: 'CLOSED', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
    return true;
  }

  /** The state of the purchase milestone matching a sale milestone, or null when the sale has no live link. */
  async purchaseMilestoneStateOfSale(saleId: string, seq: number): Promise<string | null> {
    const link = await this.liveLinkOfSale(saleId);
    if (!link) return null;
    const [m] = await db.select({ state: schema.milestones.state }).from(schema.milestones)
      .where(and(eq(schema.milestones.dealId, link.purchaseDealId), eq(schema.milestones.seq, seq))).limit(1);
    return m?.state ?? null;
  }

  /** SettlX closes a purchase milestone's dispute: back to the state it had before. Null when it is not DISPUTED. */
  async resolvePurchaseDispute(purchaseId: string, seq: number): Promise<string | null> {
    return db.transaction(async (tx) => {
      const [m] = await tx.select({ id: schema.milestones.id, state: schema.milestones.state, before: schema.milestones.preDisputeState })
        .from(schema.milestones).where(and(eq(schema.milestones.dealId, purchaseId), eq(schema.milestones.seq, seq))).for('update');
      if (!m || m.state !== 'DISPUTED') return null;
      const to = m.before ?? 'PENDING';
      await tx.update(schema.milestones).set({ state: to, preDisputeState: null, updatedAt: new Date() }).where(eq(schema.milestones.id, m.id));
      return to;
    });
  }

  /** The sale's link that is not cancelled, if any. */
  async liveLinkOfSale(saleId: string): Promise<DealLink | null> {
    const [l] = await db.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, saleId), sql`${schema.dealLinks.state} <> 'CANCELLED'`)).limit(1);
    return l ?? null;
  }

  async linkOfPurchase(purchaseId: string): Promise<DealLink | null> {
    const [l] = await db.select().from(schema.dealLinks).where(eq(schema.dealLinks.purchaseDealId, purchaseId)).limit(1);
    return l ?? null;
  }

  /** A pair as b2b/view.ts reads it, from either of its deals; null when the deal has no link. */
  async b2bLinkRead(dealId: string): Promise<import('./b2b/view').LinkRead | null> {
    const [link] = await db.select().from(schema.dealLinks)
      .where(or(
        and(eq(schema.dealLinks.saleDealId, dealId), sql`${schema.dealLinks.state} <> 'CANCELLED'`),
        eq(schema.dealLinks.purchaseDealId, dealId),
      )).limit(1);
    if (!link) return null;
    const [sale] = await db.select().from(schema.deals).where(eq(schema.deals.id, link.saleDealId));
    const [purchase] = await db.select({ id: schema.deals.id, state: schema.deals.state }).from(schema.deals)
      .where(eq(schema.deals.id, link.purchaseDealId));
    if (!sale || !purchase) return null;
    const m = schema.milestones;
    const [saleMs, purchaseMs, payouts] = await Promise.all([
      db.select({ seq: m.seq, pct: m.pct, state: m.state }).from(m).where(eq(m.dealId, sale.id)).orderBy(asc(m.seq)),
      db.select({ seq: m.seq, state: m.state, trancheAmount: m.trancheAmount }).from(m).where(eq(m.dealId, purchase.id)).orderBy(asc(m.seq)),
      db.select().from(schema.b2bSupplierPayouts).where(eq(schema.b2bSupplierPayouts.linkId, link.id)).orderBy(asc(schema.b2bSupplierPayouts.seq)),
    ]);
    return {
      link: { id: link.id, saleDealId: link.saleDealId, purchaseDealId: link.purchaseDealId, traderId: link.traderId, state: link.state, supplierChannel: link.supplierChannel },
      sale: { id: sale.id, state: sale.state, totalAmount: String(sale.totalAmount), privacy: sale.privacy, rail: sale.rail, chain: sale.chain ?? null, milestones: saleMs },
      purchase: { id: purchase.id, state: purchase.state, milestones: purchaseMs.map((x) => ({ ...x, trancheAmount: x.trancheAmount == null ? null : String(x.trancheAmount) })) },
      payouts: payouts.map((p) => ({ seq: p.seq, amount: p.amount, status: p.status, channel: p.channel, ref: p.ref, paidAt: p.paidAt })),
    };
  }

  /**
   * The trader forwards one of the purchase's documents to the sale (spec §3 "Documents"): a new row on the sale,
   * sealed under the sale's own key, with the same SHA-256. deal_documents keeps no file, only its name and hash.
   */
  async forwardDocument(purchaseId: string, docId: string, saleId: string, actor: string) {
    const [row] = await db.select().from(schema.dealDocuments)
      .where(and(eq(schema.dealDocuments.id, docId), eq(schema.dealDocuments.dealId, purchaseId))).limit(1);
    if (!row) return null;
    const doc = (await openRow(keys(), 'deal_documents', row))!;
    const copy = await this.addDocument(saleId, { filename: doc.filename, sha256: doc.sha256, uploadedBy: actor });
    await this.writeAudit(purchaseId, actor, 'B2B_DOCUMENT_FORWARDED', { documentId: docId, sha256: doc.sha256 });
    return copy;
  }

  /** New amounts for a purchase the supplier sent back (DRAFT only), and its total. False when it is not DRAFT. */
  async replacePurchaseAmounts(purchaseId: string, lines: PurchaseLine[], total: string): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [p] = await tx.select({ state: schema.deals.state, rail: schema.deals.rail, currency: schema.deals.currency })
        .from(schema.deals).where(eq(schema.deals.id, purchaseId)).for('update');
      if (!p || p.state !== 'DRAFT') return false;
      for (const l of lines) {
        await tx.update(schema.milestones).set({ trancheAmount: l.amount, pct: l.pct, updatedAt: new Date() })
          .where(and(eq(schema.milestones.dealId, purchaseId), eq(schema.milestones.seq, l.seq)));
      }
      await tx.update(schema.deals).set({ totalAmount: canonicalDealAmount(total, p), fundedAmount: total, updatedAt: new Date() }).where(eq(schema.deals.id, purchaseId));
      return true;
    });
  }

  /**
   * The supplier accepts a purchase (spec §2): the stamp of where they are paid, the acceptance and the transition,
   * on the locked row, only from PROPOSED; the channel on the link in the same transaction.
   */
  async acceptPurchase(purchaseId: string, channel: string, stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string; chain?: string }) {
    await db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, purchaseId)).for('update');
      if (!deal) throw new Error(`Deal ${purchaseId} not found`);
      if (deal.state !== 'PROPOSED') throw new Error('deal not in PROPOSED state');
      const context = { ...(deal.context as DealContext), sellerAccepted: true };
      await this.transitionInTx(tx, deal, 'SELLER_ACCEPT', 'seller', {
        context, sellerAcceptedAt: new Date(), ...acceptStampColumns(stamp), ...(stamp.chain ? { chain: stamp.chain } : {}),
      });
      await tx.update(schema.dealLinks).set({ supplierChannel: channel, updatedAt: new Date() })
        .where(eq(schema.dealLinks.purchaseDealId, purchaseId));
    });
  }

  /**
   * Locks of a pair are taken in one order everywhere: the sale row, then its link, then the purchase row.
   * FINALISE on a sale and, if it is linked, its purchase to ACTIVE and the link to ACTIVE, in one transaction
   * (spec §2 "Activating the pair"). An unlinked deal is finalised exactly as repo.apply did.
   */
  async finaliseWithLinkedPurchase(saleId: string, actor: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [sale] = await tx.select().from(schema.deals).where(eq(schema.deals.id, saleId)).for('update');
      if (!sale) throw new Error(`Deal ${saleId} not found`);
      await this.transitionInTx(tx, sale, 'FINALISE', actor, {});
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleId), eq(schema.dealLinks.state, 'LINKED'))).for('update').limit(1);
      if (!link) return;
      const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
      // Backstop: the accept gate (saleAcceptRefusal) keeps a sale from getting here before its purchase is accepted.
      if (purchase?.state !== 'ACCEPTED') throw new Error('B2B_PURCHASE_NOT_ACCEPTED');
      await this.forceStateInTx(tx, purchase, 'ACTIVE', 'system', 'B2B_SALE_ACTIVATED', { activatedAt: new Date() });
      await tx.update(schema.dealLinks).set({ state: 'ACTIVE', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
    });
  }

  /** Undo a link before activation: the link CANCELLED, the sale an ordinary deal again with its base fee. */
  private async unlinkInTx(tx: any, link: DealLink) {
    await tx.update(schema.dealLinks).set({ state: 'CANCELLED', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
    const [sale] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.saleDealId)).for('update');
    if (sale) {
      await tx.update(schema.deals).set({ feeBps: sale.feeBps - sale.b2bFeeBps, b2bFeeBps: 0, b2bRole: null, updatedAt: new Date() })
        .where(eq(schema.deals.id, sale.id));
      await this.chainAuditInTx(tx, sale.id, 'system', { b2bFeeBps: 0, feeBps: sale.feeBps - sale.b2bFeeBps }, 'B2B_FEE_REMOVED');
    }
  }

  /**
   * The trader (or SettlX) cancels a purchase on its own (spec §2 "Before activation"): only while the sale is DRAFT
   * or PROPOSED, and the purchase cancellable. Throws 'B2B_PAIR_LOCKED' or 'DEAL_NOT_CANCELLABLE'.
   */
  async cancelPurchase(purchaseId: string, actor: string): Promise<void> {
    await db.transaction(async (tx) => {
      // Sale first (the order of every pair lock): the sale's accept holds the same row, so a cancel cannot slip in
      // after the trader accepted a sale whose fee carries the back-to-back part. A link's sale never changes.
      const [found] = await tx.select().from(schema.dealLinks).where(eq(schema.dealLinks.purchaseDealId, purchaseId)).limit(1);
      const sale = found ? (await tx.select().from(schema.deals).where(eq(schema.deals.id, found.saleDealId)).for('update'))[0] : undefined;
      const [link] = found ? await tx.select().from(schema.dealLinks).where(eq(schema.dealLinks.id, found.id)).for('update') : [];
      const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, purchaseId)).for('update');
      if (!purchase) throw new Error(`Deal ${purchaseId} not found`);
      if (link && link.state !== 'CANCELLED' && sale && purchaseCancelRefusal(sale.state)) throw new Error('B2B_PAIR_LOCKED');
      if (!['DRAFT', 'PROPOSED', 'ACCEPTED'].includes(purchase.state)) throw new Error('DEAL_NOT_CANCELLABLE');
      await this.transitionInTx(tx, purchase, 'CANCEL', actor, {});
      if (link && link.state !== 'CANCELLED') await this.unlinkInTx(tx, link);
    });
  }

  /**
   * The sale went back to DRAFT (the trader rejected it) or was cancelled: its purchase is cancelled with it and the
   * link undone. Answers the purchase it cancelled, or null when the sale had no live link. Idempotent.
   */
  async cancelPurchaseOfSale(saleId: string, actor: string): Promise<string | null> {
    return db.transaction(async (tx) => {
      await tx.select({ id: schema.deals.id }).from(schema.deals).where(eq(schema.deals.id, saleId)).for('update');
      return this.cancelLinkedPurchaseInTx(tx, saleId, actor);
    });
  }

  /** The body of cancelPurchaseOfSale, in a transaction that already holds the sale row. */
  private async cancelLinkedPurchaseInTx(tx: any, saleId: string, actor: string): Promise<string | null> {
    const [link] = await tx.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, saleId), eq(schema.dealLinks.state, 'LINKED'))).for('update').limit(1);
    if (!link) return null;
    const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
    if (purchase && ['DRAFT', 'PROPOSED', 'ACCEPTED'].includes(purchase.state)) {
      await this.transitionInTx(tx, purchase, 'CANCEL', actor, {});
    }
    await this.unlinkInTx(tx, link);
    return link.purchaseDealId;
  }

  /**
   * The trader sends a sale back to the buyer (SELLER_REJECT) and, if it is linked, its purchase is cancelled and the
   * link undone in the same transaction: a failure between the two cannot leave a DRAFT sale with a live link and the
   * raised fee. Answers the purchase it cancelled, or null.
   */
  async rejectSale(saleId: string): Promise<string | null> {
    return db.transaction(async (tx) => {
      const [sale] = await tx.select().from(schema.deals).where(eq(schema.deals.id, saleId)).for('update');
      if (!sale) throw new Error(`Deal ${saleId} not found`);
      const context = { ...(sale.context as DealContext), sellerAccepted: false };
      await this.transitionInTx(tx, sale, 'SELLER_REJECT', 'seller', { context, proposedAt: null });
      return sale.b2bRole === 'SALE' ? this.cancelLinkedPurchaseInTx(tx, saleId, 'seller') : null;
    });
  }

  // --- handshake ---
  async submitProposal(dealId: string) {
    await db.update(schema.deals).set({ proposedAt: new Date(), updatedAt: new Date() }).where(eq(schema.deals.id, dealId));
    return this.apply(dealId, 'SUBMIT_PROPOSAL', 'buyer');
  }
  /**
   * The seller accepts a proposed deal, with what they are paid to (platform
   * modes): the stamp, the acceptance and the transition are written together,
   * on a locked row, and only from PROPOSED. A deal already accepted cannot
   * have its payout account or wallet rewritten by accepting again.
   */
  async sellerAccept(dealId: string, stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string } = {}) {
    return db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, dealId)).for('update');
      if (!deal) throw new Error(`Deal ${dealId} not found`);
      if (deal.state !== 'PROPOSED') throw new Error('deal not in PROPOSED state');
      // A linked sale: the purchase must still be accepted, checked here under the sale's lock (the route's read
      // is outside any lock, and a purchase cancel locks the sale first, so one of the two wins whole).
      if (deal.b2bRole === 'SALE') {
        const [link] = await tx.select().from(schema.dealLinks)
          .where(and(eq(schema.dealLinks.saleDealId, dealId), eq(schema.dealLinks.state, 'LINKED'))).for('update').limit(1);
        const [purchase] = link ? await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update') : [];
        if (saleAcceptRefusal(link ?? null, purchase?.state ?? null)) throw new Error('B2B_PURCHASE_NOT_ACCEPTED');
      }
      const context = { ...(deal.context as DealContext), sellerAccepted: true };
      return this.transitionInTx(tx, deal, 'SELLER_ACCEPT', 'seller', {
        context, sellerAcceptedAt: new Date(), ...acceptStampColumns(stamp),
      });
    });
  }
  /**
   * Cancel a deal before it is funded (deal-cancel.ts): on the locked row,
   * only from a cancellable state with the escrow not funded, and only while
   * its finalisation has not met its quorum. An open finalisation is
   * cancelled with it, in the same transaction, so a co-signature arriving
   * after this cannot fund the escrow of a cancelled deal (addApproval
   * refuses a proposal that is no longer PROPOSED). Throws
   * 'DEAL_NOT_CANCELLABLE' otherwise.
   */
  async cancelDeal(dealId: string, actor: string) {
    return db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, dealId)).for('update');
      if (!deal) throw new Error(`Deal ${dealId} not found`);
      const [p] = await tx.select().from(schema.releaseProposals)
        .where(and(eq(schema.releaseProposals.dealId, dealId), eq(schema.releaseProposals.kind, 'FINALISE'),
          isNull(schema.releaseProposals.milestoneId)))
        .for('update')
        .limit(1);
      const proposal = p ? await openRow(keys(), 'release_proposals', p as any) : null;
      // The on-chain escrow was read by the route; here, the row and the finalisation.
      if (!stillUnfunded({ state: deal.state, context: deal.context as any }, null, finaliseUnderWay(proposal as any))) {
        throw new Error('DEAL_NOT_CANCELLABLE');
      }
      if (p && p.status === 'PROPOSED') {
        await tx.update(schema.releaseProposals)
          .set({ status: 'CANCELLED', updatedAt: new Date() })
          .where(eq(schema.releaseProposals.id, p.id));
      }
      return this.transitionInTx(tx, deal, 'CANCEL', actor, {});
    });
  }
  /**
   * Claim the funding of a deal, under the deal row lock: only an ACCEPTED
   * deal, not funded, whose funding nobody claimed (deal-cancel.ts
   * fundingClaimRefusal). Called before provisioning or funding its escrow
   * (the finalisation that met its quorum, an operator confirming the fiat
   * wire). While claimed the deal cannot be cancelled (cancelDeal), and a
   * second claimant is refused. Throws the refusal otherwise.
   */
  async claimFunding(dealId: string) {
    await db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, dealId)).for('update');
      if (!deal) throw new Error(`Deal ${dealId} not found`);
      const refusal = fundingClaimRefusal({ state: deal.state, context: deal.context as any });
      if (refusal) throw new FundingClaimRefused(refusal);
      // Its own key only, merged: never a write-back of the context read above.
      await tx.update(schema.deals)
        .set({ context: mergeContext({ fundingClaimed: true }), updatedAt: new Date() })
        .where(eq(schema.deals.id, dealId));
    });
  }

  /**
   * Give a funding claim back when the funding stopped before any money
   * moved (provisioning failed, the fund call threw, or the fiat path only
   * provisioned and now waits for its wire): the deal can then be funded
   * again, or cancelled. Only while it is still ACCEPTED and not funded.
   */
  async releaseFundingClaim(dealId: string) {
    await db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, dealId)).for('update');
      const ctx = (deal?.context ?? {}) as any;
      if (!deal || deal.state !== 'ACCEPTED' || ctx.escrowFunded || !ctx.fundingClaimed) return;
      await tx.update(schema.deals)
        .set({ context: mergeContext({ fundingClaimed: false }), updatedAt: new Date() })
        .where(eq(schema.deals.id, dealId));
    });
  }

  // Timestamps for the deal lifecycle tracker — set right before the
  // corresponding apply() call, same pattern as proposedAt/sellerAcceptedAt.
  async markActivated(dealId: string) {
    await db.update(schema.deals).set({ activatedAt: new Date() }).where(eq(schema.deals.id, dealId));
  }
  async markCompleted(dealId: string) {
    await db.update(schema.deals).set({ completedAt: new Date() }).where(eq(schema.deals.id, dealId));
  }
  // Snapshot of the deadline as of funding — display-only (documents, "refund by"
  // field). The contract's rolling timelock is the actual source of truth for
  // enforcement, since each validated milestone pushes it forward on-chain.
  async setRefundDeadline(dealId: string, deadline: Date) {
    await db.update(schema.deals).set({ refundDeadline: deadline }).where(eq(schema.deals.id, dealId));
  }

  // Ancillary-cost buffer bookkeeping — tracked purely in the DB (never
  // actually held in the escrow contract, see release.orchestrator.ts).
  //
  // Because the buffer lives in ONE pooled account shared by every active deal,
  // the DB is the only thing that says which deal owns what. An overspend here
  // is not a per-deal error — it silently drains another deal's reserve. So the
  // ceiling check and the debit MUST be one atomic step, taken BEFORE the money
  // moves. `reserveBufferSpend` locks the deal row (`SELECT ... FOR UPDATE`,
  // the same pattern addApproval uses to close the double-release race), so two
  // concurrent callers serialize instead of both reading a stale `bufferUsed`.
  async reserveBufferSpend(input: {
    dealId: string;
    missionId: string | null;
    amountUsdc: string;
    /** Ceiling in USDC for this deal, computed from the LOCKED deal row. */
    ceilingUsdcFor: (deal: any) => string;
    kind?: 'THIRD_PARTY' | 'PLATFORM_FEE';
  }): Promise<{ reservationId: string; payoutRef: number; remainingAfter: string }> {
    const amount = toStroops(input.amountUsdc);
    if (amount <= 0n) throw new Error('buffer spend must be a positive amount');

    return db.transaction(async (tx) => {
      const [deal] = await tx
        .select()
        .from(schema.deals)
        .where(eq(schema.deals.id, input.dealId))
        .for('update')
        .limit(1);
      if (!deal) throw new Error('deal not found');

      // Integer stroop arithmetic throughout — comparing floats here would let
      // a rounding error decide whether a payment is within its ceiling.
      const ceiling = toStroops(input.ceilingUsdcFor(deal));
      const used = toStroops((deal as any).bufferUsed ?? '0');
      const remaining = ceiling - used;

      if (amount > remaining) {
        throw new Error(
          `insufficient buffer remaining for this deal (${fromStroops(remaining)} USDC available, ${input.amountUsdc} requested)`,
        );
      }

      // The partial unique index on (mission_id) WHERE status <> 'VOID' makes
      // this insert the real duplicate guard: a retry of an already-paid
      // mission fails here, in the database, rather than passing an
      // application-level check that raced.
      let reservationId: string;
      let payoutRef: number;
      try {
        const [row] = await tx
          .insert(schema.bufferLedger)
          .values({
            dealId: input.dealId,
            missionId: input.missionId,
            amount: input.amountUsdc,
            status: 'RESERVED',
            kind: input.kind ?? 'THIRD_PARTY',
          })
          .returning({ id: schema.bufferLedger.id, payoutRef: schema.bufferLedger.payoutRef });
        reservationId = row.id;
        // Returned rather than derived later: the contract deduplicates on this
        // value, so a retry MUST reuse the ref the first attempt claimed.
        payoutRef = Number(row.payoutRef);
      } catch (e: any) {
        if (pgErrorCode(e) === '23505' || /buffer_ledger_mission_live_uniq/.test(String((e as any)?.cause?.message ?? e?.message))) {
          throw new Error('this mission has already been paid from the buffer');
        }
        throw e;
      }

      await tx
        .update(schema.deals)
        .set({ bufferUsed: sql`${schema.deals.bufferUsed} + ${input.amountUsdc}` })
        .where(eq(schema.deals.id, input.dealId));

      return { reservationId, payoutRef, remainingAfter: fromStroops(remaining - amount) };
    });
  }

  async settleBufferSpend(reservationId: string, txHash: string) {
    await db
      .update(schema.bufferLedger)
      .set({ status: 'SETTLED', txHash, settledAt: new Date() })
      .where(eq(schema.bufferLedger.id, reservationId));
  }

  /**
   * The transfer errored and we CANNOT prove it did not land (an RPC timeout
   * looks identical to a rejection from here). The reservation is deliberately
   * left consuming the ceiling: releasing it would let a retry pay a second
   * time if the first transfer actually settled. Conservative by design —
   * these rows need reconciliation against the chain.
   */
  async markBufferSpendUnconfirmed(reservationId: string, reason: string) {
    await db
      .update(schema.bufferLedger)
      .set({ status: 'UNCONFIRMED', failureReason: reason.slice(0, 500) })
      .where(eq(schema.bufferLedger.id, reservationId));
  }

  /**
   * Only for failures proven to have occurred BEFORE submission. Returns the
   * ceiling to the deal so the payment can be retried.
   */
  async voidBufferSpend(reservationId: string, reason: string) {
    await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(schema.bufferLedger)
        .where(eq(schema.bufferLedger.id, reservationId))
        .for('update')
        .limit(1);
      if (!row || row.status === 'VOID') return;

      await tx
        .update(schema.bufferLedger)
        .set({ status: 'VOID', failureReason: reason.slice(0, 500) })
        .where(eq(schema.bufferLedger.id, reservationId));

      await tx
        .update(schema.deals)
        .set({ bufferUsed: sql`${schema.deals.bufferUsed} - ${row.amount}` })
        .where(eq(schema.deals.id, row.dealId));
    });
  }

  /** Every buffer movement for a deal, for reconciliation and display. */
  async listBufferLedger(dealId: string) {
    return db
      .select()
      .from(schema.bufferLedger)
      .where(eq(schema.bufferLedger.dealId, dealId))
      .orderBy(schema.bufferLedger.createdAt);
  }

  async recordBufferRefund(dealId: string, amount: string, txHash: string) {
    await this.writeAudit(dealId, 'settlement', 'BUFFER_REFUNDED', {
      amount, txHash, recipient: 'BUYER',
      explorer: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
    });
  }

  /** Re-resolve a subject by id when completing the second factor. */
  async findOperatorById(id: string) {
    const [op] = await db.select().from(schema.operators)
      .where(eq(schema.operators.id, id)).limit(1);
    return openRow(keys(), 'operators', op);
  }

  async findCustomerById(id: string) {
    const [c] = await db.select().from(schema.customers)
      .where(eq(schema.customers.id, id)).limit(1);
    return openRow(keys(), 'customers', c);
  }

  /** Transparent pepper upgrade on successful legacy login — see crypto/password.ts. */
  /**
   * @param opts.clearMustChange also lifts the temporary-password lock, in
   *        the SAME statement. Two writes would leave a window where the
   *        password is already new and the account is still refused
   *        everywhere -- a user who hit it would reasonably conclude the
   *        change had failed and try again.
   */
  async updateOperatorPasswordHash(
    id: string, passwordHash: string, opts: { clearMustChange?: boolean } = {},
  ) {
    await db.update(schema.operators)
      .set(opts.clearMustChange
        ? { passwordHash, mustChangePassword: false }
        : { passwordHash })
      .where(eq(schema.operators.id, id));
  }

  async updateCustomerPasswordHash(
    id: string, passwordHash: string, opts: { clearMustChange?: boolean } = {},
  ) {
    await db.update(schema.customers)
      .set(opts.clearMustChange
        ? { passwordHash, mustChangePassword: false }
        : { passwordHash })
      .where(eq(schema.customers.id, id));
  }

  // ---- outbound email (mail/outbox.ts): sealed, global scope ----

  /** Queues a sealed email and returns its id; a repeated `dedupeKey` returns the existing row's id. */
  async queueOutboundEmail(m: NewEmail): Promise<string> {
    return (await this.queueOutboundEmailOnce(m)).id;
  }

  /** queueOutboundEmail, also saying whether this call inserted the row (false: the dedupe key already had one). */
  async queueOutboundEmailOnce(m: NewEmail): Promise<{ id: string; inserted: boolean }> {
    if (m.dedupeKey) {
      const [hit] = await db.select({ id: schema.outboundEmails.id }).from(schema.outboundEmails)
        .where(eq(schema.outboundEmails.dedupeKey, m.dedupeKey));
      if (hit) return { id: hit.id, inserted: false };
    }
    const sealed = await sealRow(keys(), 'outbound_emails', {
      toEmail: m.to, subject: m.subject, textBody: m.text, htmlBody: m.html,
    });
    const [row] = await db.insert(schema.outboundEmails).values({
      ...sealed, kind: m.kind, dedupeKey: m.dedupeKey ?? null,
    } as any).onConflictDoNothing().returning({ id: schema.outboundEmails.id });
    if (row) return { id: row.id, inserted: true };
    // Lost a race on the dedupe key: the winner's row is the one.
    const [won] = await db.select({ id: schema.outboundEmails.id }).from(schema.outboundEmails)
      .where(eq(schema.outboundEmails.dedupeKey, m.dedupeKey!));
    if (!won) throw new Error('outbound email could not be queued');
    return { id: won.id, inserted: false };
  }

  /** Due rows, opened one by one: a row that cannot be opened is marked DEAD and does not block the others. */
  async dueOutboundEmails(now: Date, limit: number): Promise<OutboundEmail[]> {
    const rows = await db.select().from(schema.outboundEmails)
      .where(and(
        inArray(schema.outboundEmails.status, ['PENDING', 'FAILED', 'SENDING']),
        lte(schema.outboundEmails.nextAttemptAt, now),
      ))
      .orderBy(asc(schema.outboundEmails.createdAt))
      .limit(limit);
    const out: OutboundEmail[] = [];
    for (const row of rows) {
      try { out.push((await openRow(keys(), 'outbound_emails', row)) as unknown as OutboundEmail); }
      catch {
        await db.update(schema.outboundEmails)
          .set({ status: 'DEAD', lastError: 'unreadable' }).where(eq(schema.outboundEmails.id, row.id));
      }
    }
    return out;
  }

  /** One statement: only a row still due is taken, so of two passes exactly one wins it. */
  async claimOutboundEmail(id: string, now: Date, leaseMs: number): Promise<number | null> {
    const rows = await db.update(schema.outboundEmails)
      .set({ status: 'SENDING', attempts: sql`${schema.outboundEmails.attempts} + 1`, nextAttemptAt: new Date(now.getTime() + leaseMs) })
      .where(and(
        eq(schema.outboundEmails.id, id),
        inArray(schema.outboundEmails.status, ['PENDING', 'FAILED', 'SENDING']),
        lte(schema.outboundEmails.nextAttemptAt, now),
      ))
      .returning({ attempts: schema.outboundEmails.attempts });
    return rows[0]?.attempts ?? null;
  }

  async updateOutboundEmail(id: string, patch: Parameters<OutboxStore['updateOutboundEmail']>[1]): Promise<void> {
    const { toEmail, subject, textBody, htmlBody, ...plain } = patch;
    const sealed = await sealRow(keys(), 'outbound_emails', {
      id, ...(toEmail !== undefined ? { toEmail } : {}), ...(subject !== undefined ? { subject } : {}),
      ...(textBody !== undefined ? { textBody } : {}), ...(htmlBody !== undefined ? { htmlBody } : {}),
    });
    const { id: _id, ...sealedFields } = sealed;
    await db.update(schema.outboundEmails).set({ ...plain, ...sealedFields }).where(eq(schema.outboundEmails.id, id));
  }

  async outboundEmails(kind?: string): Promise<OutboundEmail[]> {
    const q = db.select().from(schema.outboundEmails);
    const rows = await (kind ? q.where(eq(schema.outboundEmails.kind, kind)) : q).orderBy(asc(schema.outboundEmails.createdAt));
    return openRows(keys(), 'outbound_emails', rows) as Promise<OutboundEmail[]>;
  }

  /**
   * Invite a counterparty by email (docs/superpowers/specs/2026-11-26-invite-by-email-design.md, D3, D7, D8): a wallet
   * and a contact of `role` now, so the inviter can name them in a deal at once, and a single-use 7-day token whose
   * holder opens the account. The route has already checked that the inviter may invite `role`.
   *
   * In order, so a refusal tells the caller no more than it must:
   *  1. The cap, first: at most INVITE_CAP invitations created per inviter in a rolling 24 hours. A capped inviter
   *     learns nothing about the address. It is counted under a per-inviter advisory lock in the transaction that
   *     inserts, so concurrent invitations cannot all pass at INVITE_CAP - 1.
   *  2. An address that is an account (both tables are read, whatever the first answers), or that another inviter has
   *     invited, or that has been accepted, is refused with the one NOT_INVITABLE error, whichever it is.
   *  3. The inviter's own earlier invitation of the address (the email_bidx is unique) is a resend: the same rules and
   *     the same code path as resendInvite (reissueInvite), never a silent rotation.
   * The email: a BUYER or a secure inviter's invitation is emailed here, without a reference (no deal can name them
   * yet, emailedAtInvite); a plain seller's goes out with the first deal naming them; a re-invite's at once.
   */
  async inviteCounterparty(input: {
    email: string; name: string; role: InviteRole; invitedBy: string; productTypes?: string[]; forMode?: Mode;
  }) {
    const email = normaliseInviteEmail(input.email);
    if (!email) throw new Error('that does not look like an email address');
    const name = input.name.trim();
    const role = input.role;
    const emailBidx = await blindIndex(keys(), email, 'ci');

    const out = await db.transaction(async (tx) => {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'invites:' + input.invitedBy}))`);
      const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(schema.sellerInvites).where(and(
        eq(schema.sellerInvites.invitedBy, input.invitedBy),
        gte(schema.sellerInvites.createdAt, new Date(Date.now() - INVITE_CAP_WINDOW_MS)),
      ));
      if (inviteCapReached(Number(count?.n ?? 0))) throw new InviteError(INVITE_RATE_LIMITED);

      const operator = await this.findOperatorByEmail(email);
      const customer = await this.findCustomerByEmail(email);
      if (operator || customer) throw new InviteError(NOT_INVITABLE);

      const [existing] = await tx.select().from(schema.sellerInvites).where(eq(schema.sellerInvites.emailBidx, emailBidx)).limit(1);
      if (existing) {
        const refusal = existingInviteRefusal({ invitedBy: existing.invitedBy, status: existing.status }, input.invitedBy);
        if (refusal) throw new InviteError(refusal);
        const again = await this.reissueInvite(existing, { role }, tx);
        return { kind: 'reissued' as const, again };
      }

      // The future account's wallet, provisioned now (idempotent per user id).
      const userId = randomUUID();
      const publicKey = await this.provisionWalletForUser(userId);
      // Only a one-way digest of the token is stored. The token is a bearer credential that lets its holder claim this
      // account and set its password, so the plaintext exists only in the returned value and the emailed link.
      const token = randomBytes(24).toString('base64url');
      const expiresAt = new Date(Date.now() + INVITE_TTL_MS);
      // The token, sealed, until its email is queued (queueInviteEmail). sealRow gives the row its id.
      const sealedInvite = await sealRow(keys(), 'seller_invites', { userId, email, name, mailToken: token });
      const inviteId = String(sealedInvite.id);
      try {
        await tx.insert(schema.sellerInvites).values({
          ...sealedInvite,
          tokenDigest: await tokenDigest(keys(), token),
          emailBidx,
          invitedBy: input.invitedBy, forMode: input.forMode ?? null, role, expiresAt,
        } as any);
      } catch (e) {
        if (pgErrorCode(e) === '23505') throw new InviteError(NOT_INVITABLE);
        throw e;
      }
      // The contact, so the inviter can select them at once. Names are not unique (0043): two invitees of the same
      // name each get their own contact, and nothing tells an inviter that another contact bears that name.
      const [contact] = await tx.insert(schema.contacts).values({
        ...(await sealRow(keys(), 'contacts', { userId, name })),
        nameBidx: await blindIndex(keys(), name, 'ci'),
        role, publicKey,
        productTypes: input.productTypes ?? [],
      } as any).returning({ id: schema.contacts.id });
      if (!contact) throw new Error('the invitee contact was not created');
      return { kind: 'created' as const, inviteId, created: { token, userId, name, email, role, expiresAt } };
    });

    if (out.kind === 'reissued') {
      const a = out.again;
      await this.recordAudit(null, input.invitedBy, 'COUNTERPARTY_INVITE_RESENT', {
        inviter: input.invitedBy, invitee: a.userId, emailDigest: emailBidx, resendCount: a.resendCount, reinvite: true,
      }).catch(() => undefined);
      // A re-invite is a resend: its email goes out at once (naming the latest live deal, else no reference).
      const emailQueued = await this.queueReissuedInviteEmail(input.invitedBy, a);
      return { token: a.token, userId: a.userId, name: a.name, email, role: a.role, expiresAt: a.expiresAt, reused: true, emailQueued };
    }
    const c = out.created;
    await this.recordAudit(null, input.invitedBy, 'COUNTERPARTY_INVITED', {
      inviter: input.invitedBy, invitee: c.userId, emailDigest: emailBidx, role,
    }).catch(() => undefined);
    // No deal can name a trader's end buyer, nor a secure inviter's seller (refused as SECURE_PENDING_FOR_SELLER),
    // before they register: their email goes out now, without a reference. A plain seller's waits for the deal.
    let emailQueued = false;
    if (emailedAtInvite(role, input.forMode)) {
      emailQueued = await this.queueInviteEmailNow({
        inviteId: out.inviteId, userId: c.userId, invitedBy: input.invitedBy, email, role, expiresAt: c.expiresAt, resendCount: 0, token: c.token,
      }, null);
    }
    return { ...c, reused: false, emailQueued };
  }

  /**
   * Reissue an invitation row: a resend (resendInvite) or a re-invite of the same address by the same inviter
   * (inviteCounterparty), one rule for both (D7): at most once per 24 hours and MAX_RESENDS times, from PENDING,
   * EXPIRED or REVOKED, never ACCEPTED. A new token (the old link void), the expiry 7 days from now, the resend
   * counted, and `email_queued_at` cleared so the new link is mailed. The update is keyed on the count and the
   * statuses read, so a concurrent resend, re-invite or accept leaves it nothing to update (RESEND_TOO_SOON).
   */
  private async reissueInvite(row: any, opts: { role?: InviteRole }, q: typeof db | LedgerTx = db) {
    const now = new Date();
    const refusal = resendRefusal({
      resendCount: row.resendCount ?? 0, lastSentAt: row.lastSentAt ?? null, emailQueuedAt: row.emailQueuedAt ?? null,
      status: inviteStatus(row, now),
    }, now);
    if (refusal) throw new InviteError(refusal);

    const token = randomBytes(24).toString('base64url');
    const expiresAt = new Date(now.getTime() + INVITE_TTL_MS);
    const resendCount = (row.resendCount ?? 0) + 1;
    const role = opts.role ?? ((row.role ?? 'SELLER') as InviteRole);
    // The new token is kept sealed in the row until its email is queued (queueInviteEmail), as at the first invite.
    const { mailToken } = await sealRow(keys(), 'seller_invites', { id: row.id, userId: row.userId, mailToken: token });
    const won = await q.update(schema.sellerInvites)
      .set({
        tokenDigest: await tokenDigest(keys(), token), expiresAt, status: 'PENDING', resendCount, lastSentAt: now,
        emailQueuedAt: null, mailToken, ...(opts.role ? { role } : {}),
      })
      .where(and(
        eq(schema.sellerInvites.id, row.id),
        eq(schema.sellerInvites.resendCount, row.resendCount ?? 0),
        inArray(schema.sellerInvites.status, [...REISSUABLE]),
      ))
      .returning({ id: schema.sellerInvites.id });
    if (!won.length) throw new InviteError(RESEND_TOO_SOON);
    if (opts.role && (row.role ?? 'SELLER') !== opts.role) {
      // Not registered yet, so nothing but the contact book reads the role; the account opens with this one.
      await q.update(schema.contacts).set({ role }).where(eq(schema.contacts.userId, row.userId));
    }
    const opened: any = await openInvite(row);
    return {
      token, inviteId: row.id as string, userId: row.userId as string, email: String(opened.email), name: String(opened.name),
      role, dealRef: (opened.dealRef ?? null) as string | null, expiresAt, resendCount,
    };
  }

  /**
   * What typing `email` in the counterparty picker answers `viewer` (D2): the contact when it is one the viewer sees
   * by the contact book's own rule (visibleContacts), `invitable` when no account or invitation holds the address,
   * else `refused`. See counterparties/invites.ts classifyLookup.
   *
   * Every branch does the same reads in the same order (the book, the operators, the customers, the invitation), so
   * how long the answer takes does not tell an operator from a customer the viewer cannot see.
   */
  async lookupCounterparty(viewer: string, email: string): Promise<LookupResult<any>> {
    const e = normaliseInviteEmail(email) ?? String(email ?? '').trim().toLowerCase();
    const book = await this.visibleContacts(viewer, true);
    const operator = await this.findOperatorByEmail(e);
    const customer: any = await this.findCustomerByEmail(e);
    const [row] = await db.select({
      userId: schema.sellerInvites.userId, invitedBy: schema.sellerInvites.invitedBy,
      status: schema.sellerInvites.status, expiresAt: schema.sellerInvites.expiresAt,
    }).from(schema.sellerInvites).where(eq(schema.sellerInvites.emailBidx, await blindIndex(keys(), e, 'ci'))).limit(1);
    if (!normaliseInviteEmail(email)) return { kind: 'refused' };
    const invite = !customer && row ? { userId: row.userId, invitedBy: row.invitedBy, status: inviteStatus(row) } : null;
    const target: string | null = customer?.userId ?? invite?.userId ?? null;
    const visible = target ? book.find((c: any) => c.userId === target) : undefined;
    return classifyLookup({ viewer, operator: !!operator, customerUserId: customer?.userId ?? null, invite, visible });
  }

  /**
   * Resend `inviter`'s invitation of `invitee` (D7), through reissueInvite: a new token, the old one void, the expiry
   * 7 days from now, at most once per 24 hours and MAX_RESENDS times. An expired or revoked invitation is resent the
   * same way; an accepted one, or one not the inviter's, is INVITE_NOT_FOUND. The caller queues the email.
   */
  async resendInvite(inviter: string, invitee: string) {
    const [row] = await db.select().from(schema.sellerInvites)
      .where(and(eq(schema.sellerInvites.userId, invitee), eq(schema.sellerInvites.invitedBy, inviter)))
      .orderBy(desc(schema.sellerInvites.createdAt)).limit(1);
    if (!row) throw new InviteError(INVITE_NOT_FOUND);
    const out = await this.reissueInvite(row, {});
    await this.recordAudit(null, inviter, 'COUNTERPARTY_INVITE_RESENT', {
      inviter, invitee, emailDigest: row.emailBidx, resendCount: out.resendCount, reinvite: false,
    }).catch(() => undefined);
    const emailQueued = await this.queueReissuedInviteEmail(inviter, out);
    return { ...out, emailQueued };
  }

  /**
   * The email of a reissued invitation (a resend or a re-invite), queued at once (D7): naming the stored deal
   * reference, else the most recent deal between the inviter and the invitee, else no reference at all. Never throws.
   */
  private async queueReissuedInviteEmail(inviter: string, a: {
    token: string; inviteId: string; userId: string; email: string; role: InviteRole; dealRef: string | null; expiresAt: Date; resendCount: number;
  }): Promise<boolean> {
    let dealRef: string | null = a.dealRef;
    try {
      dealRef = dealRef ?? await this.latestDealReference(inviter, a.userId);
    } catch (e) {
      this.inviteMail.log('invitation deal reference not read', { inviteId: a.inviteId, kind: errorKind(e) });
    }
    return this.queueInviteEmailNow({
      inviteId: a.inviteId, userId: a.userId, invitedBy: inviter, email: a.email, role: a.role,
      expiresAt: a.expiresAt, resendCount: a.resendCount, token: a.token,
    }, dealRef);
  }

  /**
   * queueInviteEmail that never throws: true when the email is queued, false when it could not be. A failure leaves
   * the invitation unmailed for the next deal or resend, and is logged without the address or the token.
   */
  private async queueInviteEmailNow(inv: Parameters<DealRepository['queueInviteEmail']>[0], dealRef: string | null): Promise<boolean> {
    try {
      await this.queueInviteEmail(inv, dealRef);
      return true;
    } catch (e) {
      this.inviteMail.log('invitation email not queued', { inviteId: inv.inviteId, kind: errorKind(e) });
      return false;
    }
  }

  /** The reference of the most recent deal between the two, or null. An erased deal has none to read. */
  private async latestDealReference(a: string, b: string): Promise<string | null> {
    const deals = await db.select().from(schema.deals)
      .where(and(
        or(and(eq(schema.deals.buyerId, a), eq(schema.deals.sellerId, b)), and(eq(schema.deals.buyerId, b), eq(schema.deals.sellerId, a))),
        isNull(schema.deals.erasedAt),
      ))
      .orderBy(desc(schema.deals.createdAt)).limit(20);
    const deal = (deals as any[]).find(liveDealForInvite);
    if (!deal) return null;
    return ((await openRow(keys(), 'deals', deal)) as any)?.reference ?? null;
  }

  /**
   * The invitation email of each party of a deal just created who is a pending invitee of the other party and has
   * not been mailed yet (D4): one email, naming this deal's reference. A later deal finds the invitation mailed and
   * queues nothing. Called by create, or by a route that opted out of that, after its last step that can fail. Never
   * throws: each invitation is tried on its own, and a failure is logged (ids and the error's kind only) and leaves
   * it unmailed, so the next deal or a resend tries again.
   */
  async queueInviteEmailsForDeal(deal: { id: string; reference: string; buyerId: string | null; sellerId: string | null }): Promise<void> {
    try {
      await this.queueInviteEmailsForDealOrThrow(deal);
    } catch (e) {
      this.inviteMail.log('invitation email not queued', { dealId: deal.id, kind: errorKind(e) });
    }
  }

  private async queueInviteEmailsForDealOrThrow(deal: { id: string; reference: string; buyerId: string | null; sellerId: string | null }): Promise<void> {
    const parties = [deal.buyerId, deal.sellerId].filter((x): x is string => !!x);
    if (parties.length !== 2 || parties[0] === parties[1]) return;
    const rows = await db.select().from(schema.sellerInvites).where(and(
      inArray(schema.sellerInvites.userId, parties),
      eq(schema.sellerInvites.status, 'PENDING'),
      isNull(schema.sellerInvites.emailQueuedAt),
      isNotNull(schema.sellerInvites.mailToken),
      gt(schema.sellerInvites.expiresAt, new Date()),
    ));
    const now = new Date();
    for (const row of rows as any[]) {
      const other = row.userId === deal.buyerId ? deal.sellerId : row.userId === deal.sellerId ? deal.buyerId : null;
      // Only the inviter's own deal mails their invitee, and only an invitation still waiting for its email.
      if (!other || row.invitedBy !== other) continue;
      if (row.emailQueuedAt || !row.mailToken || inviteStatus(row, now) !== 'PENDING') continue;
      try {
        const opened: any = await openRow(keys(), 'seller_invites', row);
        if (!opened?.mailToken) continue;
        await this.queueInviteEmail({
          inviteId: row.id, userId: row.userId, invitedBy: row.invitedBy, email: String(opened.email),
          role: (row.role ?? 'SELLER') as InviteRole, expiresAt: row.expiresAt, resendCount: row.resendCount ?? 0,
          token: String(opened.mailToken),
        }, deal.reference);
      } catch (e) {
        this.inviteMail.log('invitation email not queued', { inviteId: row.id, dealId: deal.id, kind: errorKind(e) });
      }
    }
  }

  /**
   * Queue the invitation email for the invitation's current token (D4), naming `dealRef` when there is one, then mark
   * it: the time, the sealed token blanked, and the reference (sealed) when this call's email is the one queued. The
   * outbox dedupes on `invite:<id>:<resendCount>`, so two deals created at once, or a retry after the mark failed,
   * queue one email; the reference is then the first email's, and is not overwritten with one it does not name. The
   * mark is keyed on the resend count and on no email queued yet, so it never marks a token a resend has replaced.
   */
  private async queueInviteEmail(inv: {
    inviteId: string; userId: string; invitedBy: string; email: string; role: InviteRole; expiresAt: Date | string;
    resendCount: number; token: string;
  }, dealRef: string | null): Promise<void> {
    const mail = inviteEmail({
      inviterName: await this.inviterDisplayName(inv.invitedBy), role: inv.role, dealRef,
      link: inviteLink(this.inviteMail.appOrigin, inv.token), expiresAt: inv.expiresAt,
    });
    const queued = await this.queueOutboundEmailOnce({ kind: 'invite', to: inv.email, ...mail, dedupeKey: `invite:${inv.inviteId}:${inv.resendCount}` });
    const ref = queued.inserted && dealRef
      ? { dealRef: (await sealRow(keys(), 'seller_invites', { id: inv.inviteId, userId: inv.userId, dealRef })).dealRef }
      : {};
    await db.update(schema.sellerInvites)
      .set({ ...ref, emailQueuedAt: new Date(), mailToken: null })
      .where(and(
        eq(schema.sellerInvites.id, inv.inviteId),
        eq(schema.sellerInvites.resendCount, inv.resendCount),
        isNull(schema.sellerInvites.emailQueuedAt),
      ));
  }

  /** The inviter as the invitation names them: their display name, else their contact name, else NO_INVITER_NAME. */
  private async inviterDisplayName(inviter: string | null): Promise<string> {
    if (!inviter) return NO_INVITER_NAME;
    const cu: any = await this.findCustomerByUserId(inviter).catch(() => null);
    if (cu?.displayName) return String(cu.displayName);
    const contact: any = await this.findContactByUserId(inviter).catch(() => null);
    return contact?.name ? String(contact.name) : NO_INVITER_NAME;
  }

  /**
   * Blank the sealed token of every invitation that will never be mailed now: accepted, revoked, or expired (an
   * expired token opens nothing; a resend seals a new one). Run with the outbox pass.
   */
  async sweepInviteMailTokens(): Promise<void> {
    await db.update(schema.sellerInvites)
      .set({ mailToken: null })
      .where(and(
        isNotNull(schema.sellerInvites.mailToken),
        or(sql`${schema.sellerInvites.status} <> 'PENDING'`, lt(schema.sellerInvites.expiresAt, sql`now()`)),
      ));
  }

  /**
   * What the deal view shows `viewer` of the deal's other party while that party is still the viewer's invitee
   * (D7): the invitation's status (PENDING or EXPIRED), how many resends are left, and when the next may be sent.
   * Null for anyone but the inviter, and once the invitation is accepted or revoked. Only a customer party of the
   * deal is read for; an operator or an inspector gets nothing.
   */
  async counterpartyInviteFor(deal: { buyerId: string | null; sellerId: string | null }, viewer: any): Promise<WaitingInvite | null> {
    if (viewer?.role !== 'CUSTOMER' || !viewer.userId) return null;
    const me = String(viewer.userId);
    const other = me === deal.buyerId ? deal.sellerId : me === deal.sellerId ? deal.buyerId : null;
    if (!other || other === me) return null;
    const [row] = await db.select({
      userId: schema.sellerInvites.userId, invitedBy: schema.sellerInvites.invitedBy, status: schema.sellerInvites.status,
      expiresAt: schema.sellerInvites.expiresAt, resendCount: schema.sellerInvites.resendCount,
      lastSentAt: schema.sellerInvites.lastSentAt, emailQueuedAt: schema.sellerInvites.emailQueuedAt,
    }).from(schema.sellerInvites)
      .where(and(eq(schema.sellerInvites.userId, other), eq(schema.sellerInvites.invitedBy, me)))
      .orderBy(desc(schema.sellerInvites.createdAt)).limit(1);
    if (!row || row.userId !== other) return null;
    return waitingInviteView(row, me);
  }

  /** Looks up by digest — the plaintext token is never stored, so never compared. */
  async getInvite(token: string) {
    const digest = await tokenDigest(keys(), token);
    const [row] = await db.select().from(schema.sellerInvites)
      .where(eq(schema.sellerInvites.tokenDigest, digest));
    return openInvite(row);
  }

  /**
   * The invitation a token may still open, or null when it is unknown, used, revoked or expired. The accept routes
   * ask this before hashing a password, so a dead token costs no bcrypt; acceptInvite checks again atomically.
   */
  async inviteForAccept(token: string): Promise<any | null> {
    const inv: any = await this.getInvite(token);
    return inv && inviteStatus(inv) === 'PENDING' ? inv : null;
  }

  /**
   * What the register page shows the holder of a valid token (D6, D9): their own email and name, who invited them
   * (the inviter's display name, else their contact name), the role and the deal reference. Null when the token is
   * unknown, used or expired.
   */
  async inviteView(token: string) {
    const inv: any = await this.inviteForAccept(token);
    if (!inv) return null;
    // The same name the invitation email gave them.
    const inviterName = await this.inviterDisplayName(inv.invitedBy ?? null);
    return {
      email: String(inv.email), name: String(inv.name), inviterName,
      role: (inv.role ?? 'SELLER') as InviteRole, dealRef: (inv.dealRef ?? null) as string | null,
      // An invitation for secure dealing opens a crypto-only account (acceptRails): the page greys out the other rails.
      // A boolean, never the mode itself.
      cryptoOnly: inv.forMode === 'SECURE',
    };
  }

  /**
   * Open the invited account (D6): a public customer whose party is the invitation's role, on the rails chosen
   * (crypto by default; crypto only for an invitation for secure dealing, which SettlX still has to make secure).
   *
   * One transaction claims the invitation (keyed on the token's digest, PENDING and unexpired, so a token a resend
   * voided or that expired meanwhile is not honoured) and writes the customer. Any failure rolls both back, so the
   * invitation stays PENDING and can still be accepted or resent. An unknown, used or expired token, a lost claim, and
   * an account created meanwhile for the address are all the one AcceptRefused(INVALID_INVITE_MESSAGE).
   * Returns what the session needs, and the latest deal naming the invitee so the app can land them on it.
   */
  async acceptInvite(token: string, passwordHash: string, railsIn: Rails = 'CRYPTO') {
    const inv: any = await this.inviteForAccept(token);
    if (!inv) throw new AcceptRefused(INVALID_INVITE_MESSAGE);
    const chosen = acceptRails(railsIn, inv.forMode);
    if ('error' in chosen) throw new AcceptRefused(chosen.error);
    const rails = chosen.rails;
    const party = (inv.role ?? 'SELLER') as InviteRole;
    const digest = await tokenDigest(keys(), token);

    const customer: any = await db.transaction(async (tx) => {
      // Accepted: the sealed token has nothing left to be mailed for.
      const claimed = await tx.update(schema.sellerInvites)
        .set({ status: 'ACCEPTED', mailToken: null })
        .where(and(
          eq(schema.sellerInvites.tokenDigest, digest),
          eq(schema.sellerInvites.status, 'PENDING'),
          gt(schema.sellerInvites.expiresAt, sql`now()`),
        ))
        .returning({ id: schema.sellerInvites.id });
      if (!claimed.length) throw new AcceptRefused(INVALID_INVITE_MESSAGE);
      // `inv` came back decrypted, so these are plaintext values re-sealed under the customer row's own scope.
      const c = await this.createCustomer({
        email: inv.email, passwordHash, userId: inv.userId, party, displayName: inv.name, mode: 'PUBLIC', rails,
      }, tx);
      if (!c) throw new AcceptRefused(INVALID_INVITE_MESSAGE);
      return c;
    });

    const [deal] = await db.select({ id: schema.deals.id }).from(schema.deals)
      .where(or(eq(schema.deals.buyerId, inv.userId), eq(schema.deals.sellerId, inv.userId)))
      .orderBy(desc(schema.deals.createdAt)).limit(1);

    await this.recordAudit(null, inv.userId, 'COUNTERPARTY_REGISTERED', {
      inviter: inv.invitedBy ?? null, invitee: inv.userId, emailDigest: inv.emailBidx, party, rails,
    }).catch(() => undefined);

    return {
      email: String(inv.email), userId: String(inv.userId), party, customerId: String(customer.id),
      displayName: String(inv.name), ...(deal?.id ? { dealId: String(deal.id) } : {}),
    };
  }

  /**
   * Point a deal row at the SecureX escrow it now lives in.
   *
   * `escrowContractId` held a Soroban contract id, one per deal. SecureX has
   * ONE escrow holding many deals, so the identifier that answers "which
   * on-chain thing is this row" is the deal id within it. Same column, same
   * question, different chain -- which beats a second column that means
   * almost the same thing and has to be kept in step.
   */
  async attachSecurexEscrow(dealRowId: string, escrowAddress: string, chainDealId: string) {
    await db.update(schema.deals)
      .set({ escrowAddress, escrowContractId: chainDealId, updatedAt: new Date() })
      .where(eq(schema.deals.id, dealRowId));
  }

  /**
   * Move a SecureX deal row to a new state, found by its on-chain id.
   *
   * Returns the row id so the caller can attach an audit entry to the deal
   * rather than to nothing -- an audit trail whose entries are not attached
   * to the thing they describe is a log, not a trail.
   *
   * Silently does nothing when no row matches, and that is deliberate: a
   * chain deal created before this persistence existed, or by a different
   * deployment against the same escrow, is not this database's to invent a
   * row for.
   */
  async setSecurexDealState(chainDealId: string, state: string): Promise<string | null> {
    const [row] = await db.update(schema.deals)
      .set({ state, updatedAt: new Date() })
      .where(eq(schema.deals.escrowContractId, chainDealId))
      .returning({ id: schema.deals.id });
    return row?.id ?? null;
  }

  /** The deal row a SecureX deal id points at (attachSecurexEscrow), or null when this database has none. */
  async idBySecurexDealId(chainDealId: string): Promise<string | null> {
    const [row] = await db.select({ id: schema.deals.id }).from(schema.deals)
      .where(eq(schema.deals.escrowContractId, chainDealId)).limit(1);
    return row?.id ?? null;
  }

  async registerSigningKey(input: {
    subjectId: string; subjectKind: string; dealId?: string | null;
    publicKeyJwk: unknown; label?: string;
  }) {
    const [row] = await db.insert(schema.signingKeys)
      .values({
        subjectId: input.subjectId,
        subjectKind: input.subjectKind,
        dealId: input.dealId ?? null,
        publicKeyJwk: input.publicKeyJwk as any,
        label: input.label,
      })
      .onConflictDoUpdate({
        target: [schema.signingKeys.subjectId, schema.signingKeys.dealId],
        set: { publicKeyJwk: input.publicKeyJwk as any, label: input.label },
      })
      .returning();

    // RECONCILE user_wallets WITH WHAT THE CLIENT ACTUALLY HOLDS.
    //
    // On SecureX a party's address IS its registered key: the client derives
    // it in the browser from a passphrase the platform never sees, so until
    // this call the platform could not know it. `user_wallets` meanwhile holds
    // a placeholder minted at contact creation -- an address NOBODY can sign
    // with, on purpose, so it fails closed (see chain-wallets.ts).
    //
    // Leaving the two tables disagreeing is the dangerous state: the escrow
    // would be handed the placeholder as the party address, the counterparty
    // would sign with the key they actually hold, `ECDSA.recover` would return
    // a third thing, and the deal would be unreleasable with nothing in the
    // error to say why. So the registration that teaches the platform the real
    // address writes it to both places, in one call, and the placeholder stops
    // being anything's answer.
    //
    // Stellar is untouched: there an address is provisioned, funded and
    // trustlined by the platform, and the client's signing key is a separate
    // credential that says nothing about where funds go.
    if (activeChain() === 'securex') {
      await this.adoptRegisteredAddress(input.subjectId, input.dealId ?? null, input.publicKeyJwk);
    }
    return row;
  }

  /**
   * Point this user's wallet row for a deal at the address they registered.
   *
   * Idempotent, and deliberately tolerant: a malformed key is the registration
   * endpoint's problem to refuse, not this method's to guess at. If the key
   * does not parse, the wallet row is left on its unsignable placeholder --
   * which fails closed, which is the outcome to prefer over adopting an
   * address nobody validated.
   */
  private async adoptRegisteredAddress(
    subjectId: string, dealId: string | null, key: unknown,
  ): Promise<void> {
    let address: string;
    try {
      address = assertRegisteredKey(key).address;
    } catch {
      return;
    }

    const scope = dealId === null
      ? and(eq(schema.userWallets.userId, subjectId), isNull(schema.userWallets.dealId))
      : and(eq(schema.userWallets.userId, subjectId), eq(schema.userWallets.dealId, dealId));

    const [current] = await db.select().from(schema.userWallets).where(scope).limit(1);
    if (current?.publicKey === address) return;

    if (current) {
      await db.update(schema.userWallets)
        .set({ publicKey: address, status: 'ACTIVE', updatedAt: new Date() })
        .where(eq(schema.userWallets.id, current.id));
      return;
    }
    // No row yet -- a per-deal address registered before anything asked for
    // one. Insert rather than leave the deal to mint a placeholder later.
    await db.insert(schema.userWallets)
      .values({ userId: subjectId, dealId, publicKey: address, status: 'ACTIVE' })
      .onConflictDoNothing();
  }

  /**
   * The user's vault, or null if they have never set a passphrase.
   *
   * Returned whole, because every field is needed together and none of it is
   * secret without a key this service does not hold.
   */
  async getVault(userId: string) {
    const [row] = await db.select().from(schema.userVaults)
      .where(eq(schema.userVaults.userId, userId)).limit(1);
    return row ?? null;
  }

  /**
   * Create a user's vault. **Refuses to replace one.**
   *
   * Overwriting is the single most destructive thing this table supports:
   * every deal key derives from the vault secret, so a second vault silently
   * orphans every address the user has ever registered and every deal already
   * on chain. A passphrase change goes through `rewrapVault`, which keeps the
   * secret and replaces only its wrapping.
   */
  async createVault(input: {
    userId: string; wrapped: unknown; shares: unknown; commitments: unknown; accountAddress: string;
  }) {
    const existing = await this.getVault(input.userId);
    if (existing) {
      throw new Error(
        `a vault already exists for this user. Replacing it would orphan every ` +
          `deal key derived from the current secret; change the passphrase instead.`,
      );
    }
    const [row] = await db.insert(schema.userVaults).values({
      userId: input.userId,
      wrapped: input.wrapped as any,
      shares: input.shares as any,
      commitments: input.commitments as any,
      accountAddress: input.accountAddress,
    }).returning();
    return row;
  }

  /**
   * Replace only the passphrase wrapping.
   *
   * The shares are untouched: they protect the vault SECRET, which has not
   * changed, so re-splitting would invalidate every holder's copy for no
   * reason and leave recovery broken until all three were redistributed.
   */
  async rewrapVault(userId: string, wrapped: unknown) {
    const [row] = await db.update(schema.userVaults)
      .set({
        wrapped: wrapped as any,
        version: sql`${schema.userVaults.version} + 1`,
        updatedAt: new Date(),
      })
      .where(eq(schema.userVaults.userId, userId))
      .returning();
    if (!row) throw new Error('no vault to rewrap for this user');
    return row;
  }

  /**
   * Keep a party's signature for one step of a SecureX deal. Already checked
   * against their registered key by the caller; signing a step again
   * replaces the earlier signature rather than adding a second.
   */
  async savePartySignature(input: {
    dealId: string; action: string; party: 'BUYER' | 'SELLER'; signature: string; meta?: Record<string, unknown>;
  }) {
    await db.insert(schema.securexSignatures)
      .values({ dealId: input.dealId, action: input.action, party: input.party, signature: input.signature, meta: input.meta ?? null })
      .onConflictDoUpdate({
        target: [schema.securexSignatures.dealId, schema.securexSignatures.action, schema.securexSignatures.party],
        set: { signature: input.signature, meta: input.meta ?? null, createdAt: new Date() },
      });
  }

  /** A deal's guaranty-fund top-ups, oldest first (securex/top-up.ts): their count is the next top-up's number. */
  async fundTopUps(dealId: string) {
    return db.select().from(schema.fundTopUps).where(eq(schema.fundTopUps.dealId, dealId)).orderBy(asc(schema.fundTopUps.seq));
  }

  /** Null when another top-up took this number first, or one is already pending: the unique indexes decide. */
  async insertFundTopUp(i: {
    dealId: string; seq: number; amountBase: string; permitDeadline: number; permitSignature: string; topUpSignature: string;
  }) {
    try {
      return await db.transaction(async (tx) => {
        await holdDealAgainstErase(tx, i.dealId);
        const [row] = await tx.insert(schema.fundTopUps).values(i).returning();
        return row;
      });
    } catch (e) {
      if (pgErrorCode(e) === '23505') return null;
      throw e;
    }
  }

  /**
   * Claim a pending top-up -- UNCONFIRMED, or SIGNED since before
   * `signedBefore` (its relayer gone, securex/top-up.ts STALE_SIGNED_SECS) --
   * for a retry under the same number and nonce, with the signatures the
   * retry carries, or to reconcile it (no signatures). A new claim token is
   * written with it (securex/settlement.ts TopUpHold), so an earlier holder
   * stalled past the bound can write nothing more. Null when it is not
   * pending, or another caller claimed it first: two never act on it at once.
   */
  async claimFundTopUp(id: string, signedBefore: Date, sigs?: { permitDeadline: number; permitSignature: string; topUpSignature: string }) {
    const t = schema.fundTopUps;
    const [row] = await db.update(t).set({ ...(sigs ?? {}), status: 'SIGNED', claim: randomUUID(), updatedAt: new Date() })
      .where(and(eq(t.id, id), or(eq(t.status, 'UNCONFIRMED'), and(eq(t.status, 'SIGNED'), lt(t.updatedAt, signedBefore)))))
      .returning();
    return row ?? null;
  }

  /** Every pending top-up that is free to reconcile, oldest first (the operators' reconcile). */
  async reconcilableFundTopUps(signedBefore: Date) {
    const t = schema.fundTopUps;
    return db.select().from(t)
      .where(or(eq(t.status, 'UNCONFIRMED'), and(eq(t.status, 'SIGNED'), lt(t.updatedAt, signedBefore))))
      .orderBy(asc(t.updatedAt));
  }

  /** A top-up of this deal is being sent or awaits its retry: the account sweep leaves the buyer's address alone (accounts/sweep.ts). */
  async hasPendingTopUp(dealId: string): Promise<boolean> {
    const [row] = await db.select({ id: schema.fundTopUps.id }).from(schema.fundTopUps)
      .where(and(eq(schema.fundTopUps.dealId, dealId), inArray(schema.fundTopUps.status, ['SIGNED', 'UNCONFIRMED']))).limit(1);
    return !!row;
  }

  /**
   * Record how a top-up stands, only while `hold` still holds it (SIGNED,
   * under its claim token): false when it no longer does. A hash or a source
   * already known is never written over with nothing, and ALREADY_LANDED --
   * the top-up found landed by a later look -- keeps the source it had.
   */
  async setFundTopUpResult(hold: { id: string; claim: string }, r: {
    status: 'DONE' | 'UNCONFIRMED' | 'FAILED' | 'VOID'; txHash?: string | null; source?: string; error?: string;
  }): Promise<boolean> {
    const t = schema.fundTopUps;
    const source = r.source === 'ALREADY_LANDED' ? sql`coalesce(${t.source}, 'ALREADY_LANDED')` : r.source ? r.source : sql`${t.source}`;
    const rows = await db.update(t).set({
      status: r.status, txHash: sql`coalesce(${r.txHash ?? null}, ${t.txHash})`, source, error: r.error ?? null, updatedAt: new Date(),
    }).where(and(eq(t.id, hold.id), eq(t.claim, hold.claim), eq(t.status, 'SIGNED'))).returning({ id: t.id });
    return rows.length > 0;
  }

  /**
   * A ledger guard (accounts/ledger.ts): the top-up's row, locked for the
   * movement's transaction, still held by `hold`; TopUpClaimLostError if not.
   * Held until the movement commits, so no claim can take the row over midway.
   */
  async lockFundTopUpHold(tx: LedgerTx, hold: { id: string; claim: string }): Promise<void> {
    const t = schema.fundTopUps;
    const [row] = await tx.select({ id: t.id }).from(t)
      .where(and(eq(t.id, hold.id), eq(t.claim, hold.claim), eq(t.status, 'SIGNED'))).for('update');
    if (!row) throw new TopUpClaimLostError();
  }

  /** The hot-wallet transfers sent for a top-up, as written before each was broadcast. */
  async fundTopUpTransfers(dealId: string, seq: number): Promise<Array<{ tx: string; nonce: number; amount: string }>> {
    const t = schema.fundTopUps;
    const [row] = await db.select({ sent: t.hotTransfers }).from(t).where(and(eq(t.dealId, dealId), eq(t.seq, seq))).limit(1);
    if (!row) throw new Error(`top-up ${seq} of deal ${dealId} does not exist`);
    return row.sent as Array<{ tx: string; nonce: number; amount: string }>;
  }

  /**
   * Write down a hot-wallet transfer for a top-up before it is broadcast, only
   * while `hold` holds it: TopUpClaimLostError otherwise, and the transfer is
   * then never broadcast (accounts/hot-wallet.ts transferFromHotRecorded).
   */
  async recordFundTopUpTransfer(hold: { id: string; claim: string }, s: { tx: string; nonce: number; amount: string }): Promise<void> {
    const t = schema.fundTopUps;
    const rows = await db.update(t).set({ hotTransfers: sql`${t.hotTransfers} || ${JSON.stringify([s])}::jsonb`, updatedAt: new Date() })
      .where(and(eq(t.id, hold.id), eq(t.claim, hold.claim), eq(t.status, 'SIGNED'))).returning({ id: t.id });
    if (rows.length === 0) throw new TopUpClaimLostError();
  }

  /** The signatures given for one step of a deal, by party. */
  async partySignatures(dealId: string, action: string): Promise<Partial<Record<'BUYER' | 'SELLER', { signature: string; meta: any }>>> {
    const rows = await db.select().from(schema.securexSignatures)
      .where(and(eq(schema.securexSignatures.dealId, dealId), eq(schema.securexSignatures.action, action)));
    const out: Partial<Record<'BUYER' | 'SELLER', { signature: string; meta: any }>> = {};
    for (const r of rows) out[r.party as 'BUYER' | 'SELLER'] = { signature: r.signature, meta: r.meta };
    return out;
  }

  /**
   * The key a party registered for THIS deal, and only for this deal.
   *
   * No fallback to an account-level key, unlike `getSigningKey`. A SecureX
   * escrow refuses an address it has seen in another deal (`partyUsed`), so
   * an account key would make a party's second deal impossible to create --
   * and would tie their deals together on a public record, which is what one
   * address per deal exists to prevent.
   */
  async dealSigningKey(subjectId: string, dealId: string) {
    const [row] = await db.select().from(schema.signingKeys)
      .where(and(eq(schema.signingKeys.subjectId, subjectId), eq(schema.signingKeys.dealId, dealId)))
      .limit(1);
    return row ?? null;
  }

  /** Every signing key a subject registered, account-level and per deal: what `vault-recover` checks a vault against. */
  async signingKeysOf(subjectId: string) {
    return db.select({ dealId: schema.signingKeys.dealId, publicKeyJwk: schema.signingKeys.publicKeyJwk })
      .from(schema.signingKeys)
      .where(eq(schema.signingKeys.subjectId, subjectId));
  }

  async getSigningKey(subjectId: string, dealId?: string | null) {
    if (dealId) {
      const [perDeal] = await db.select().from(schema.signingKeys)
        .where(and(
          eq(schema.signingKeys.subjectId, subjectId),
          eq(schema.signingKeys.dealId, dealId),
        )).limit(1);
      if (perDeal) return perDeal;
    }
    const [acct] = await db.select().from(schema.signingKeys)
      .where(and(
        eq(schema.signingKeys.subjectId, subjectId),
        isNull(schema.signingKeys.dealId),
      )).limit(1);
    return acct ?? null;
  }

  /** `id` is chosen by the caller: the file was sealed with it (doc-crypto.ts). */
  async addPresentedDocument(input: {
    id: string; presentationId: string; dealId: string; requiredDocumentId?: string | null;
    filename: string; docType: string;
    storageRef: string; iv: string; authTag: string; wrappedKey: string; sha256: string;
    signature?: string | null; signerSubjectId?: string | null;
  }) {
    const sealed = await sealRow(keys(), 'lc_presented_documents', {
      id: input.id,
      dealId: input.dealId,
      filename: input.filename,
      docType: input.docType,
    });
    const [row] = await db.insert(schema.lcPresentedDocuments)
      .values({
        id: sealed.id,
        presentationId: input.presentationId,
        dealId: input.dealId,
        requiredDocumentId: input.requiredDocumentId ?? null,
        filename: sealed.filename,
        docType: sealed.docType,
        storageRef: input.storageRef, iv: input.iv, authTag: input.authTag, wrappedKey: input.wrappedKey, sha256: input.sha256,
        signature: input.signature ?? null,
        signerSubjectId: input.signerSubjectId ?? null,
      })
      .returning();
    return row;
  }

  async getPresentedDocument(id: string) {
    const [row] = await db.select().from(schema.lcPresentedDocuments)
      .where(eq(schema.lcPresentedDocuments.id, id)).limit(1);
    return openRow(keys(), 'lc_presented_documents', row);
  }

  async listPresentedDocuments(presentationId: string) {
    const rows = await db.select().from(schema.lcPresentedDocuments)
      .where(eq(schema.lcPresentedDocuments.presentationId, presentationId));
    return openRows(keys(), 'lc_presented_documents', rows);
  }

  /**
   * `dealId` is nullable so platform-level events — a signup, a removed
   * authenticator — can be recorded. Those derive the global scope; deal events
   * still derive their own deal's key (see schema-map.ts `dealOrGlobal`).
   */
  async recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown) {
    return this.writeAudit(dealId, actor, eventType, payload);
  }

  /** A money event about `party` on `dealId`, where b2b/view.ts moneyAuditTarget puts it: a sale's trader's on the platform log. */
  async recordPartyMoneyAudit(dealId: string, party: string, actor: string, eventType: string, payload: Record<string, unknown>) {
    const [d] = await db.select({ b2bRole: schema.deals.b2bRole }).from(schema.deals).where(eq(schema.deals.id, dealId));
    const t = moneyAuditTarget(dealId, d?.b2bRole, party);
    return this.recordAudit(t.dealId, actor, eventType, { ...payload, ...t.extra });
  }

  /** An audit event written in the caller's transaction `tx`: it commits with the movement it records, or not at all. */
  async recordAuditWithin(tx: LedgerTx, dealId: string | null, actor: string, eventType: string, payload: unknown) {
    return this.writeAudit(dealId, actor, eventType, payload, tx);
  }

  /**
   * Whether the platform log (dealId null) already holds an `eventType` event whose payload has every field of
   * `match`, compared strictly (a number matches a number only). The payload is sealed, so the rows of that type are
   * opened and compared here: an alarm type is rare.
   */
  async platformAuditHas(eventType: string, match: Record<string, string | number>): Promise<boolean> {
    const rows = await db.select().from(schema.auditEvents)
      .where(and(isNull(schema.auditEvents.dealId), eq(schema.auditEvents.eventType, eventType)));
    for (const row of rows) {
      const open: any = await openRow(keys(), 'audit_events', row);
      if (Object.entries(match).every(([k, v]) => open?.payload?.[k] === v)) return true;
    }
    return false;
  }

  // --- officially generated documents (contract, LC, deposit certificate) ---
  async addGeneratedDocument(input: {
    id: string; dealId: string; docType: string; lang: string; filename: string; sha256: string; generatedBy: string;
  }) {
    const [row] = await db.insert(schema.generatedDocuments).values(input).returning();
    await this.writeAudit(input.dealId, input.generatedBy, 'OFFICIAL_DOCUMENT_GENERATED', {
      docType: input.docType, lang: input.lang, filename: input.filename, sha256: input.sha256,
    });
    return row;
  }

  async listGeneratedDocuments(dealId: string) {
    return db.select().from(schema.generatedDocuments)
      .where(eq(schema.generatedDocuments.dealId, dealId))
      .orderBy(desc(schema.generatedDocuments.createdAt));
  }

  async getGeneratedDocument(id: string) {
    const [row] = await db.select().from(schema.generatedDocuments)
      .where(eq(schema.generatedDocuments.id, id)).limit(1);
    return row ?? null;
  }

  // --- bilateral contract amendments ---
  async proposeAmendment(dealId: string, proposedBy: 'BUYER' | 'SELLER', description: string, actorUserId: string) {
    const existing = await db.select().from(schema.dealAmendments).where(eq(schema.dealAmendments.dealId, dealId));
    const seq = existing.reduce((max, a) => Math.max(max, a.seq), 0) + 1;
    // `description` is the encrypted column here (proposedBy/status are
    // deliberately not, see ENCRYPTED_COLUMNS' notes on party/enum columns) —
    // this insert wrote it straight through instead.
    const sealed = await sealRow(keys(), 'deal_amendments', { dealId, description });
    const [row] = await db.insert(schema.dealAmendments)
      .values({ id: sealed.id, dealId, seq, description: sealed.description, proposedBy, status: 'PROPOSED' })
      .returning();
    await this.writeAudit(dealId, actorUserId, 'AMENDMENT_PROPOSED', { amendmentId: row.id, seq, proposedBy, description });
    return openRow(keys(), 'deal_amendments', row);
  }

  async listAmendments(dealId: string) {
    const rows = await db.select().from(schema.dealAmendments)
      .where(eq(schema.dealAmendments.dealId, dealId))
      .orderBy(desc(schema.dealAmendments.seq));
    return openRows(keys(), 'deal_amendments', rows);
  }

  async getAmendment(dealId: string, amendmentId: string) {
    const [row] = await db.select().from(schema.dealAmendments)
      .where(and(eq(schema.dealAmendments.dealId, dealId), eq(schema.dealAmendments.id, amendmentId))).limit(1);
    // `description` is encrypted — this sibling of listAmendments() (which
    // already opens the row) returned it raw. Fed straight into the
    // CONTRACT_AMENDMENT document template as `amendmentDescription`, so the
    // generated PDF embedded ciphertext instead of the actual amendment text.
    return openRow(keys(), 'deal_amendments', row);
  }

  async respondAmendment(dealId: string, amendmentId: string, status: 'ACCEPTED' | 'REJECTED', actorUserId: string) {
    const [row] = await db.update(schema.dealAmendments)
      .set({ status, respondedAt: new Date() })
      .where(and(eq(schema.dealAmendments.dealId, dealId), eq(schema.dealAmendments.id, amendmentId)))
      .returning();
    await this.writeAudit(dealId, actorUserId, status === 'ACCEPTED' ? 'AMENDMENT_ACCEPTED' : 'AMENDMENT_REJECTED', { amendmentId });
    return row;
  }

  // --- document templates (SettlX-maintained, per docType + optional country) ---
  async getTemplateByDocTypeCountry(docType: string, countryCode: string | null) {
    const conds = countryCode
      ? and(eq(schema.documentTemplates.docType, docType), eq(schema.documentTemplates.countryCode, countryCode))
      : and(eq(schema.documentTemplates.docType, docType), isNull(schema.documentTemplates.countryCode));
    const [row] = await db.select().from(schema.documentTemplates).where(conds).limit(1);
    return row ?? null;
  }

  /** Resolves a country-specific override first, else the docType-wide default (countryCode = null). */
  async resolveTemplate(docType: string, countryCode?: string | null) {
    if (countryCode) {
      const specific = await this.getTemplateByDocTypeCountry(docType, countryCode);
      if (specific) return specific;
    }
    return this.getTemplateByDocTypeCountry(docType, null);
  }

  async upsertTemplate(input: {
    docType: string; countryCode: string | null; label: string;
    extraClauseText?: string | null; extraFields?: Array<{ label: string; value: string }>;
    actorId: string;
  }) {
    const existing = await this.getTemplateByDocTypeCountry(input.docType, input.countryCode);
    if (existing) {
      const [row] = await db.update(schema.documentTemplates).set({
        label: input.label,
        extraClauseText: input.extraClauseText ?? null,
        extraFields: input.extraFields ?? [],
        updatedBy: input.actorId,
        updatedAt: new Date(),
      }).where(eq(schema.documentTemplates.id, existing.id)).returning();
      return row;
    }
    const [row] = await db.insert(schema.documentTemplates).values({
      docType: input.docType, countryCode: input.countryCode, label: input.label,
      extraClauseText: input.extraClauseText ?? null, extraFields: input.extraFields ?? [],
      createdBy: input.actorId,
    }).returning();
    return row;
  }

  async listTemplates() {
    return db.select().from(schema.documentTemplates).orderBy(asc(schema.documentTemplates.docType), asc(schema.documentTemplates.countryCode));
  }

  async getTemplate(id: string) {
    const [row] = await db.select().from(schema.documentTemplates).where(eq(schema.documentTemplates.id, id)).limit(1);
    return row ?? null;
  }

  async deleteTemplate(id: string) {
    await db.delete(schema.documentTemplates).where(eq(schema.documentTemplates.id, id));
  }

  async setTemplateReferenceFile(id: string, filename: string, sha256: string, actorId: string, textPreview: string | null) {
    const [row] = await db.update(schema.documentTemplates)
      .set({
        referenceFilename: filename, referenceSha256: sha256, referenceTextPreview: textPreview,
        updatedBy: actorId, updatedAt: new Date(),
      })
      .where(eq(schema.documentTemplates.id, id)).returning();
    return row;
  }

  // =========================================================================
  // DEPOSIT INTENTS
  //
  // A declared intention to bring value onto SecureX, and the only thing that
  // maps an on-chain accountRef back to an account. See deposit-intent.ts for
  // why the reference is random and why expiry does not refuse money.
  // =========================================================================

  async createDepositIntent(input: {
    userId: string; accountRef: string; origin: string; currency: string;
    declaredAmount: string; quotedFee: string; quotedNet: string; expiresAt: Date;
  }) {
    const [row] = await db.insert(schema.depositIntents).values({
      userId: input.userId,
      accountRef: input.accountRef,
      origin: input.origin,
      currency: input.currency,
      declaredAmount: input.declaredAmount,
      quotedFee: input.quotedFee,
      quotedNet: input.quotedNet,
      expiresAt: input.expiresAt,
    }).returning();
    return row;
  }

  /** The watcher's lookup: whose deposit is this? */
  async findDepositIntentByAccountRef(accountRef: string) {
    const [row] = await db.select().from(schema.depositIntents)
      .where(eq(schema.depositIntents.accountRef, accountRef)).limit(1);
    return row ?? null;
  }

  async listDepositIntents(userId: string) {
    return db.select().from(schema.depositIntents)
      .where(eq(schema.depositIntents.userId, userId))
      .orderBy(desc(schema.depositIntents.createdAt));
  }

  /**
   * Record that an arriving deposit credited this intent.
   *
   * Conditional on the row still being uncredited, and that condition is the
   * point: two watcher runs racing the same deposit both reach here, and the
   * second must change nothing. The chain refuses the second mint regardless
   * -- this keeps the database from disagreeing with it.
   *
   * Returns null when it had already been credited, so the caller can tell
   * "I credited it" from "somebody else did".
   */
  async creditDepositIntent(input: {
    accountRef: string; creditedAmount: string; depositRef: string;
  }) {
    const [row] = await db.update(schema.depositIntents)
      .set({
        status: 'CREDITED',
        creditedAmount: input.creditedAmount,
        depositRef: input.depositRef,
        creditedAt: new Date(),
      })
      .where(and(
        eq(schema.depositIntents.accountRef, input.accountRef),
        sql`${schema.depositIntents.status} <> 'CREDITED'`,
      ))
      .returning();
    return row ?? null;
  }

  /**
   * Close the quote on intents nobody acted on.
   *
   * Marks them EXPIRED, which stops them being offered as live quotes. It
   * does NOT close the reference: a payment arriving afterwards is still that
   * user's money and is still credited, which is why `creditDepositIntent`
   * excludes only CREDITED and not EXPIRED.
   */
  async expireStaleDepositIntents(now = new Date()) {
    const rows = await db.update(schema.depositIntents)
      .set({ status: 'EXPIRED' })
      .where(and(
        eq(schema.depositIntents.status, 'AWAITING'),
        sql`${schema.depositIntents.expiresAt} < ${now}`,
      ))
      .returning({ id: schema.depositIntents.id });
    return rows.length;
  }

  // =========================================================================
  // RAILS: deposits that fund a SecureX deal, and withdrawals from one
  // =========================================================================

  /** Open a deposit, in its rail's currency. `id` is chosen by the caller: it names the deposit account's key. */
  async createDealDeposit(input: {
    id: string; userId: string; dealId: string | null; recipient: string; network: string;
    account: string; origin: string; gross: string; fee: string; net: string; expiresAt: Date; loanId?: string | null;
  }, q: Pick<typeof db, 'insert'> = db) {
    const [row] = await q.insert(schema.depositIntents).values({
      id: input.id, userId: input.userId, dealId: input.dealId, loanId: input.loanId ?? null, recipient: input.recipient,
      network: input.network, accountRef: input.account, origin: input.origin,
      currency: bitcoinNetwork(input.network) ? BTC.code : 'USDC',
      declaredAmount: input.gross, quotedFee: input.fee, quotedNet: input.net, expiresAt: input.expiresAt,
    }).returning();
    return row;
  }

  /**
   * Open a Bitcoin deposit on a BTC deal, unless its buyer's address was closed: what the deposit mints there nothing would
   * collect. The key's row is locked first, as closeBtcBuyerDealKey locks it, so one of the two always sees the other:
   * opened first, the address stays open; closed first, this answers null and nothing is written.
   */
  async createBtcDealDeposit(input: Parameters<DealRepository['createDealDeposit']>[0] & { dealId: string }) {
    return db.transaction(async (q) => {
      const k = schema.signingKeys;
      const keys = await q.select({ closedAt: k.closedAt }).from(k)
        .where(and(eq(k.dealId, input.dealId), eq(k.subjectId, input.userId), eq(k.subjectKind, 'CUSTOMER'))).for('update');
      if (!keys.some((x) => x.closedAt === null)) return null;
      return this.createDealDeposit(input, q);
    });
  }

  /**
   * SecureX deal addresses not closed yet: what the account pass collects
   * from (secure deals) and the public payout passes pay out of (public ones,
   * with the deal's chain, stamped wallets and latest released milestone; a
   * fiat one's currency, bank and stamped bank accounts), and the deal's
   * back-to-back role: a sale's seller money events go to the platform log,
   * never to the sale's history (b2b/view.ts moneyAuditTarget).
   */
  async openSecurexDealKeys() {
    const rows = await db.execute(sql`
      SELECT sk.id, sk.subject_id, sk.deal_id, sk.public_key_jwk, d.state, d.buyer_id, d.seller_id, d.escrow_contract_id, d.privacy,
        d.rail, d.chain, d.seller_payout_wallet, d.buyer_refund_wallet, d.b2b_role,
        d.currency, d.bank_id, d.seller_bank_account_id, d.buyer_bank_account_id,
        (SELECT max(m.seq) FROM milestones m WHERE m.deal_id = d.id AND m.released_at IS NOT NULL) AS released_seq
      FROM signing_keys sk JOIN deals d ON d.id = sk.deal_id
      WHERE sk.deal_id IS NOT NULL AND sk.closed_at IS NULL AND sk.subject_kind = 'CUSTOMER'
        AND d.settlement_chain = 'securex'`);
    return rows as unknown as Array<{
      id: string; subject_id: string; deal_id: string; public_key_jwk: unknown;
      state: string; buyer_id: string | null; seller_id: string | null; escrow_contract_id: string | null; privacy: string;
      rail: string | null; chain: string | null; seller_payout_wallet: string | null; buyer_refund_wallet: string | null;
      currency: string | null; bank_id: string | null; seller_bank_account_id: string | null; buyer_bank_account_id: string | null;
      released_seq: number | null;
      b2b_role: string | null;
    }>;
  }

  async closeDealKey(id: string) {
    await db.update(schema.signingKeys).set({ closedAt: new Date() }).where(eq(schema.signingKeys.id, id));
  }

  /**
   * Closes a BTC deal's buyer address, unless a deposit of the deal can still be minted to it (bitcoinMoneyMoving). Asked
   * again here, with the key's row locked: a deposit being opened holds the same lock (createBtcDealDeposit), so it is
   * either seen, or finds the address closed. True if closed.
   */
  async closeBtcBuyerDealKey(id: string, dealId: string): Promise<boolean> {
    return db.transaction(async (q) => {
      const k = schema.signingKeys;
      const [key] = await q.select({ closedAt: k.closedAt }).from(k).where(eq(k.id, id)).for('update');
      if (!key || key.closedAt !== null) return false;
      // A statement of its own, after the lock: it sees what a deposit that held it wrote.
      if ((await this.bitcoinMoneyMoving(dealId, q)).deposits > 0) return false;
      await q.update(k).set({ closedAt: new Date() }).where(eq(k.id, id));
      return true;
    });
  }

  /** A public fiat deal's confirmed arrivals, counted (fiat/payouts.ts ArrivalReading). */
  async arrivalReading(dealId: string): Promise<{ unissued: number; issued: number }> {
    const [r] = await db.select({
      unissued: sql<number>`count(*) FILTER (WHERE ${schema.fiatArrivals.issuedAt} IS NULL)::int`,
      issued: sql<number>`count(*) FILTER (WHERE ${schema.fiatArrivals.issuedAt} IS NOT NULL)::int`,
    }).from(schema.fiatArrivals)
      .where(and(eq(schema.fiatArrivals.dealId, dealId), eq(schema.fiatArrivals.status, 'CONFIRMED')));
    return { unissued: Number(r?.unissued ?? 0), issued: Number(r?.issued ?? 0) };
  }

  /**
   * Closes a public fiat deal's buyer address only if buyerKeyMayClose
   * (fiat/payouts.ts) still holds as it closes: no confirmed arrival of the
   * deal is waiting to be issued, and as many are issued as the pass counted
   * before it read the balance. Decided in this one statement, so an arrival
   * recorded or issued meanwhile keeps the address open (and one recorded
   * after it, fiat/runtime.ts opens again before issuing). True if closed.
   */
  async closeBuyerDealKey(id: string, dealId: string, issuedSeen: number): Promise<boolean> {
    const confirmed = sql`a.deal_id = ${dealId} AND a.status = 'CONFIRMED'`;
    const rows = await db.update(schema.signingKeys).set({ closedAt: new Date() })
      .where(and(
        eq(schema.signingKeys.id, id),
        isNull(schema.signingKeys.closedAt),
        sql`NOT EXISTS (SELECT 1 FROM fiat_arrivals a WHERE ${confirmed} AND a.issued_at IS NULL)`,
        sql`(SELECT count(*)::int FROM fiat_arrivals a WHERE ${confirmed} AND a.issued_at IS NOT NULL) = ${issuedSeen}`,
      ))
      .returning({ id: schema.signingKeys.id });
    return rows.length > 0;
  }

  /**
   * Opens the buyer's deal address of this deal again if it was closed, so
   * the payout pass (fiat/payouts.ts, which walks open addresses only) refunds
   * what is issued to it and closes it again. The key's id when it was closed,
   * null when it was open or there is none. Only ever for a public fiat deal,
   * which is never erased (closedUnerasedSecurexDeals takes SECURE deals only),
   * so its key is still there to open.
   */
  async reopenDealKey(dealId: string): Promise<string | null> {
    const rows = await db.execute(sql`
      UPDATE signing_keys sk SET closed_at = NULL
      FROM deals d
      WHERE d.id = ${dealId} AND sk.deal_id = d.id AND sk.subject_id = d.buyer_id
        AND sk.subject_kind = 'CUSTOMER' AND sk.closed_at IS NOT NULL
      RETURNING sk.id`);
    const [row] = rows as unknown as Array<{ id: string }>;
    return row?.id ?? null;
  }

  /** Deposits into a company's SecureX account (no deal). */
  async accountDeposits(userId: string) {
    return db.select().from(schema.depositIntents)
      .where(and(eq(schema.depositIntents.userId, userId), sql`${schema.depositIntents.dealId} IS NULL`,
        sql`${schema.depositIntents.loanId} IS NULL`, sql`${schema.depositIntents.recipient} IS NOT NULL`))
      .orderBy(desc(schema.depositIntents.createdAt));
  }

  /**
   * Credited account deposits the ledger has not credited yet (crash-safe crediting).
   * Never a Bitcoin credit: the account ledger is one USDC balance, and a Bitcoin deposit mints mBTC (D1), so its
   * net would read 1 BTC as about 1.00 USDC. Every reference the Bitcoin rail recorded (bitcoin_deposit_credits) is
   * left out until BTC has a ledger of its own (rails/bitcoin/deposits.ts, "NOT THE USDC LEDGER").
   */
  async uncreditedAccountDeposits() {
    const rows = await db.execute(sql`
      SELECT c.deposit_ref, c.net, c.mint_tx, i.user_id, i.network
      FROM rail_deposit_credits c JOIN deposit_intents i ON i.id = c.intent_id
      WHERE i.deal_id IS NULL AND i.loan_id IS NULL AND i.recipient IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM account_entries e WHERE e.kind = 'DEPOSIT' AND e.ref = c.deposit_ref)
        AND NOT EXISTS (SELECT 1 FROM bitcoin_deposit_credits b WHERE b.deposit_ref = c.deposit_ref)`);
    return rows as unknown as Array<{ deposit_ref: string; net: string; mint_tx: string | null; user_id: string; network: string }>;
  }

  async accountWithdrawals(userId: string) {
    return db.select().from(schema.securexWithdrawals)
      .where(and(eq(schema.securexWithdrawals.userId, userId), sql`${schema.securexWithdrawals.dealId} IS NULL`))
      .orderBy(desc(schema.securexWithdrawals.createdAt)).limit(50);
  }

  /** Account withdrawals refused before anything was burned: their debit is owed back. */
  async failedUnburnedAccountWithdrawals() {
    return db.select().from(schema.securexWithdrawals).where(and(
      sql`${schema.securexWithdrawals.dealId} IS NULL`, eq(schema.securexWithdrawals.status, 'FAILED'),
      sql`${schema.securexWithdrawals.burnTx} IS NULL`));
  }

  /** Deal references for display, decrypted; erased or unknown deals are left out. */
  async dealRefsFor(ids: string[]): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const id of [...new Set(ids)]) {
      const d: any = await this.get(id).catch(() => null);
      if (d && !d.erasedAt) out[id] = d.reference;
    }
    return out;
  }

  async dealDeposits(dealId: string) {
    return db.select().from(schema.depositIntents)
      .where(eq(schema.depositIntents.dealId, dealId))
      .orderBy(desc(schema.depositIntents.createdAt));
  }

  /** Deposits opened to repay a loan (minted to the lender wallet). */
  async loanDeposits(loanId: string) {
    return db.select().from(schema.depositIntents)
      .where(eq(schema.depositIntents.loanId, loanId))
      .orderBy(desc(schema.depositIntents.createdAt));
  }

  /**
   * Deposits still worth watching: opened in the last 30 days, with a SecureX
   * recipient (the platform hot wallet for a company account; a deal address
   * for deposits opened from a deal before accounts existed).
   */
  async watchedDealDeposits(network: string) {
    return db.select().from(schema.depositIntents).where(and(
      eq(schema.depositIntents.network, network),
      depositWatched(),
    ));
  }

  async saveDepositCursor(id: string, cursor: string) {
    await db.update(schema.depositIntents).set({ cursor }).where(eq(schema.depositIntents.id, id));
  }

  /** Record a credited payment. Once per payment; marks the deposit CREDITED. */
  async recordDepositCredit(c: {
    intentId: string; depositRef: string; gross: string; fee: string; net: string; mintTx: string | null;
  }) {
    await db.insert(schema.railDepositCredits).values(c).onConflictDoNothing();
    await db.update(schema.depositIntents)
      .set({ status: 'CREDITED', creditedAt: new Date(), depositRef: c.depositRef })
      .where(and(eq(schema.depositIntents.id, c.intentId), sql`${schema.depositIntents.status} <> 'CREDITED'`));
  }

  async depositCredits(intentIds: string[]) {
    if (!intentIds.length) return [];
    return db.select().from(schema.railDepositCredits)
      .where(sql`${schema.railDepositCredits.intentId} IN (${sql.join(intentIds.map((i) => sql`${i}`), sql`, `)})`);
  }

  async unsweptDepositCredits(network: string) {
    return db.select({
      credit: schema.railDepositCredits,
      account: schema.depositIntents.accountRef,
    }).from(schema.railDepositCredits)
      .innerJoin(schema.depositIntents, eq(schema.depositIntents.id, schema.railDepositCredits.intentId))
      .where(and(
        sql`${schema.railDepositCredits.sweepTx} IS NULL`,
        eq(schema.depositIntents.network, network),
      ));
  }

  /** An EVM escrow is swept as a whole: every credit on that network waiting for it is now swept. */
  async markNetworkCreditsSwept(network: string, sweepTx: string) {
    await db.update(schema.railDepositCredits).set({ sweepTx })
      .where(and(
        sql`${schema.railDepositCredits.sweepTx} IS NULL`,
        sql`${schema.railDepositCredits.intentId} IN (SELECT id FROM deposit_intents WHERE network = ${network})`,
      ));
  }

  async railCursor(name: string) {
    const [row] = await db.select().from(schema.railCursors).where(eq(schema.railCursors.name, name)).limit(1);
    return row ? { block: row.block, hash: row.hash } : null;
  }

  async saveRailCursor(name: string, cp: { block: number; hash: string }) {
    await db.insert(schema.railCursors).values({ name, ...cp })
      .onConflictDoUpdate({ target: schema.railCursors.name, set: { ...cp, updatedAt: new Date() } });
  }

  async markDepositSwept(id: string, sweepTx: string) {
    await db.update(schema.railDepositCredits).set({ sweepTx }).where(eq(schema.railDepositCredits.id, id));
  }

  async createWithdrawal(input: typeof schema.securexWithdrawals.$inferInsert) {
    const [row] = await db.insert(schema.securexWithdrawals).values(input).returning();
    return row;
  }

  async dealWithdrawals(dealId: string) {
    return db.select().from(schema.securexWithdrawals)
      .where(eq(schema.securexWithdrawals.dealId, dealId))
      .orderBy(desc(schema.securexWithdrawals.createdAt));
  }

  /** What the payer runs: requested, burned, and public payouts HELD (retried every pass). */
  async pendingWithdrawals(network: string) {
    return db.select().from(schema.securexWithdrawals)
      .where(and(
        sql`${schema.securexWithdrawals.status} IN ('REQUESTED', 'BURNED', 'HELD')`,
        eq(schema.securexWithdrawals.network, network),
      ))
      .orderBy(schema.securexWithdrawals.createdAt);
  }

  /** What operators must look at: STUCK payouts, and public payouts HELD (retried every pass). */
  async stuckWithdrawals() {
    return db.select().from(schema.securexWithdrawals)
      .where(sql`${schema.securexWithdrawals.status} IN ('STUCK', 'HELD')`)
      .orderBy(schema.securexWithdrawals.createdAt);
  }

  /**
   * Record a public deal's payout or refund (rails/public-payouts.ts), once
   * per collecting transfer: the unique collect reference makes a second
   * insert of the same collection a no-op. True when this call inserted it.
   */
  async recordPublicPayout(input: {
    dealId: string; userId: string; party: string; holder: string; network: string; destination: string;
    gross: string; fee: string; net: string; redemptionRef: string; payoutNonce: string | null;
    permitDeadline: string; permitSignature: string; intentSignature: string;
    purpose: string; milestoneSeq: number | null; reason: string | null; collectRef: string;
  }): Promise<boolean> {
    const rows = await db.insert(schema.securexWithdrawals).values(input)
      .onConflictDoNothing({ target: schema.securexWithdrawals.collectRef })
      .returning({ id: schema.securexWithdrawals.id });
    return rows.length > 0;
  }

  /**
   * Which deal holds this collect reference, and in what: its public payout row (PUBLIC_PAYOUT), else the repayment
   * of its loan that a public buyer's collection under it made (LOAN_REPAYMENT: loan_repayments PUBLIC_RETURN, ref
   * loan:<collect ref>; one repaid in full has no payout row). Null when none: a collection is only ever one deal's.
   */
  async collectRefOwner(ref: string): Promise<{ dealId: string; heldBy: 'PUBLIC_PAYOUT' | 'LOAN_REPAYMENT' } | null> {
    const [row] = await db.select({ dealId: schema.securexWithdrawals.dealId }).from(schema.securexWithdrawals)
      .where(eq(schema.securexWithdrawals.collectRef, ref)).limit(1);
    if (row?.dealId) return { dealId: row.dealId, heldBy: 'PUBLIC_PAYOUT' };
    const loans = await db.execute(sql`
      SELECT l.deal_id FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
      WHERE r.ref = ${`loan:${ref}`} AND r.source = 'PUBLIC_RETURN' LIMIT 1`);
    const dealId = (loans as unknown as Array<{ deal_id: string }>)[0]?.deal_id;
    return dealId ? { dealId, heldBy: 'LOAN_REPAYMENT' } : null;
  }

  /**
   * Which of these transfer refs are already a public deal's: a payout's collect reference, or a public buyer's
   * collection that repaid a deal loan (in full it has no payout row). The secure sweep never credits them.
   */
  async publicCollectRefsAmong(refs: string[]): Promise<Set<string>> {
    if (!refs.length) return new Set();
    const rows = await db.select({ ref: schema.securexWithdrawals.collectRef }).from(schema.securexWithdrawals)
      .where(inArray(schema.securexWithdrawals.collectRef, refs));
    const repaid = await db.select({ ref: schema.loanRepayments.ref }).from(schema.loanRepayments)
      .where(and(eq(schema.loanRepayments.source, 'PUBLIC_RETURN'), inArray(schema.loanRepayments.ref, refs.map((r) => `loan:${r}`))));
    return new Set([...rows.map((r) => r.ref!), ...repaid.map((r) => r.ref.slice('loan:'.length))]);
  }

  /** Which of these transfer refs the account ledger already holds as DEAL_RETURN credits. */
  async dealReturnRefsAmong(refs: string[]): Promise<Set<string>> {
    if (!refs.length) return new Set();
    const rows = await db.select({ ref: schema.accountEntries.ref }).from(schema.accountEntries)
      .where(and(eq(schema.accountEntries.kind, 'DEAL_RETURN'), inArray(schema.accountEntries.ref, refs)));
    return new Set(rows.map((r) => r.ref));
  }

  /**
   * Is `address` already some other deal key (another deal, or another
   * person on this deal)? A deal address belongs to one party of one deal:
   * two keys on it would let one release be collected for both.
   */
  /** A deposit was credited to this deal address (its intent's recipient), on any rail. */
  async addressHasCreditedDeposit(address: string): Promise<boolean> {
    const rows = await db.execute(sql`
      SELECT 1 FROM deposit_intents i JOIN rail_deposit_credits c ON c.intent_id = i.id
      WHERE lower(i.recipient) = lower(${address})
      LIMIT 1`);
    return (rows as unknown as unknown[]).length > 0;
  }

  async dealKeyAddressTaken(address: string, dealId: string, subjectId: string): Promise<boolean> {
    const rows = await db.execute(sql`
      SELECT 1 FROM signing_keys
      WHERE deal_id IS NOT NULL AND lower(public_key_jwk->>'address') = lower(${address})
        AND NOT (deal_id = ${dealId} AND subject_id = ${subjectId})
      LIMIT 1`);
    return (rows as unknown as unknown[]).length > 0;
  }

  /** The latest milestone of a deal recorded as released, now; null when none is. */
  async latestReleasedSeq(dealId: string): Promise<number | null> {
    const [r] = await db.select({ seq: sql<number | null>`max(${schema.milestones.seq})` }).from(schema.milestones)
      .where(and(eq(schema.milestones.dealId, dealId), sql`${schema.milestones.releasedAt} IS NOT NULL`));
    return r?.seq ?? null;
  }

  /** The collect references a deal's public payouts carry. */
  async publicCollectRefs(dealId: string): Promise<string[]> {
    const rows = await db.select({ ref: schema.securexWithdrawals.collectRef }).from(schema.securexWithdrawals)
      .where(and(eq(schema.securexWithdrawals.dealId, dealId), sql`${schema.securexWithdrawals.collectRef} IS NOT NULL`));
    return rows.map((r) => r.ref!);
  }

  /** A deal's public payouts and refunds, oldest first. */
  async listPublicPayouts(dealId: string) {
    return db.select().from(schema.securexWithdrawals)
      .where(and(
        eq(schema.securexWithdrawals.dealId, dealId),
        sql`${schema.securexWithdrawals.purpose} IN ('PUBLIC_PAYOUT', 'PUBLIC_REFUND')`,
      ))
      .orderBy(schema.securexWithdrawals.createdAt);
  }

  /**
   * Public payouts, and back-to-back supplier payouts, collected into the hot wallet and not burned yet: there, but no
   * account's. In one mirror only: the USD one, or (`BTC`) mBTC, whose rows are those on a Bitcoin network.
   */
  async publicPayoutsInHotWallet(currency: MirrorCurrency = 'USD'): Promise<bigint> {
    const rows = await db.select({ gross: schema.securexWithdrawals.gross }).from(schema.securexWithdrawals)
      .where(and(
        inArray(schema.securexWithdrawals.purpose, ['PUBLIC_PAYOUT', 'PUBLIC_REFUND', 'B2B_SUPPLIER']),
        sql`(${schema.securexWithdrawals.status} = 'REQUESTED' OR (${schema.securexWithdrawals.status} = 'HELD' AND ${schema.securexWithdrawals.burnTx} IS NULL))`,
        (currency === 'BTC' ? inArray : notInArray)(schema.securexWithdrawals.network, BITCOIN_NETWORK_NAMES),
      ));
    return rows.reduce((t, r) => t + BigInt(r.gross), 0n);
  }

  /**
   * What each public crypto deal holds on its chain: one row per deal, which
   * `reservedByChain` (rails/reserve.ts) adds up. A deal is in one of two
   * phases (publicReserveRow), never both:
   *
   * - `funded` is what its deposits brought (the credited net of its
   *   deposit intents on its chain), less the deal fee once its escrow is
   *   funded (the escrow pays the fee to SettlX at activation);
   * - `paidOut` is every PUBLIC_* withdrawal row of the deal that is not
   *   FAILED, whatever its reason. A row exists from the moment the money
   *   is collected into the hot wallet, after which `queued` / `railOwed`
   *   carry it. So an over-payment still on the buyer's deal address, or a
   *   deposit that pays after the funding, stays reserved until its refund
   *   row exists. A back-to-back sale's supplier payouts (b2b/) sit on the
   *   purchase deal but come out of this deal's funding: counted here
   *   through their payout rows, a wallet payout by its withdrawal (not
   *   FAILED) and a payout into a SecureX account once PAID. A carve-out in
   *   the hot wallet whose supplier row is still DUE stays reserved: it is
   *   still owed out of this deal.
   *
   * A SettlX loan paid into the deal counts as funding, and what its buyer's
   * returns repaid to the lender as paid out (deal loans, loans/repay.ts):
   * the chain keeps what the deal will pay out there.
   *
   * A deal counts while it runs, and once it is over for as long as a party's
   * deal key is still open: money released or returned to a deal address and
   * not collected yet (a wallet that cannot receive) is still owed there.
   * Closing the last key ends it.
   *
   * Only the deals of one currency: the USD ones, or (`BTC`) those in BTC on
   * a Bitcoin network, their amounts in mBTC units. A deal whose currency and
   * chain do not go together is in neither.
   */
  async publicReserveRows(decimals: number, currency: MirrorCurrency = 'USD'): Promise<Array<{ chain: string; funded: bigint; paidOut: bigint }>> {
    const inCurrency = currency === 'BTC'
      ? sql`d.currency = 'BTC' AND d.chain IN (${bitcoinNetworksSql()})`
      : sql`d.currency IS DISTINCT FROM 'BTC' AND d.chain NOT IN (${bitcoinNetworksSql()})`;
    const terminal = sql.join(TERMINAL_DEAL_STATES.map((s) => sql`${s}`), sql`, `);
    const rows = await db.execute(sql`
      SELECT d.chain, d.total_amount, d.fee_bps, (d.context->>'escrowFunded' = 'true') AS escrow_funded,
        (COALESCE((SELECT SUM(c.net::numeric) FROM rail_deposit_credits c JOIN deposit_intents i ON i.id = c.intent_id
          WHERE i.deal_id = d.id AND i.network = d.chain), 0)
         + COALESCE((SELECT SUM(l.principal::numeric) FROM deal_loans l
          WHERE l.deal_id = d.id AND l.disburse_tx IS NOT NULL
            AND l.status IN ('DISBURSED', 'OVERDUE', 'REPAID', 'WRITTEN_OFF')), 0))::text AS credited,
        (COALESCE((SELECT SUM(w.gross::numeric) FROM securex_withdrawals w
          WHERE w.deal_id = d.id AND w.purpose IN ('PUBLIC_PAYOUT', 'PUBLIC_REFUND')
            AND w.status <> 'FAILED'), 0)
         + COALESCE((SELECT SUM(r.amount::numeric) FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
          WHERE l.deal_id = d.id AND r.source = 'PUBLIC_RETURN'), 0)
         + COALESCE((SELECT SUM(w.gross::numeric) FROM securex_withdrawals w
          JOIN b2b_supplier_payouts p ON p.ref = w.id::text
          WHERE p.sale_deal_id = d.id AND w.purpose = 'B2B_SUPPLIER' AND w.status <> 'FAILED'), 0)
         + COALESCE((SELECT SUM(p.amount::numeric) FROM b2b_supplier_payouts p
          WHERE p.sale_deal_id = d.id AND p.channel = 'ACCOUNT' AND p.status = 'PAID'), 0))::text AS public_rows
      FROM deals d
      WHERE d.privacy = 'PUBLIC' AND d.rail = 'CRYPTO' AND d.chain IS NOT NULL AND d.settlement_chain = 'securex'
        AND d.erased_at IS NULL
        AND ${inCurrency}
        AND (d.context->>'escrowFunded' = 'true'
          OR EXISTS (SELECT 1 FROM deposit_intents i JOIN rail_deposit_credits c ON c.intent_id = i.id WHERE i.deal_id = d.id))
        AND (d.state NOT IN (${terminal})
          OR EXISTS (SELECT 1 FROM signing_keys sk WHERE sk.deal_id = d.id AND sk.closed_at IS NULL AND sk.subject_kind = 'CUSTOMER'))`);
    const whole = (v: string) => BigInt(v.split('.')[0]);
    return (rows as unknown as Array<{
      chain: string; total_amount: string; fee_bps: number; escrow_funded: boolean | null;
      credited: string; public_rows: string;
    }>).map((r) => publicReserveRow({
      chain: r.chain,
      escrowFunded: r.escrow_funded === true,
      fee: publicDealFee({ totalAmount: r.total_amount, feeBps: Number(r.fee_bps) }, decimals),
      credited: whole(r.credited), publicRows: whole(r.public_rows),
    }));
  }

  async withdrawalById(id: string) {
    const [row] = await db.select().from(schema.securexWithdrawals).where(eq(schema.securexWithdrawals.id, id)).limit(1);
    return row ?? null;
  }

  /** The withdrawal a burn's redemption reference belongs to (unique): how a rail's payment record finds its row. */
  async withdrawalByRedemptionRef(ref: string) {
    const [row] = await db.select().from(schema.securexWithdrawals).where(eq(schema.securexWithdrawals.redemptionRef, ref)).limit(1);
    return row ?? null;
  }

  async updateWithdrawal(id: string, patch: Partial<typeof schema.securexWithdrawals.$inferInsert>) {
    await db.update(schema.securexWithdrawals).set({ ...patch, updatedAt: new Date() })
      .where(eq(schema.securexWithdrawals.id, id));
  }

  // =========================================================================
  // ERASURE: a closed deal leaves no readable history behind
  // =========================================================================

  /**
   * Erase a closed deal for good.
   *
   * What goes, in order:
   *   - every record that exists only because of the deal: deposits and
   *     their credits, withdrawals, signatures and the deal keys parties
   *     registered, proposals, amendments, documents (and stored files),
   *     inspection missions, buffer movements, bank transfer requests, and a
   *     back-to-back pair's link and supplier payouts, from either side;
   *   - every amount and free-text field on the deal and its milestones,
   *     overwritten -- which is what erases a deal created before deals had
   *     their own secret;
   *   - the deal's secret, so its key can never be derived again and anything
   *     still encrypted under it (audit payloads, stored files, any copy in a
   *     backup) is unreadable from here on.
   *
   * What stays: the deal's id, state and dates -- not who its parties were,
   * nor any amount. Its milestones and its audit chain are deleted (the chain
   * is per deal); the platform log records only that the deal id was erased.
   * Also its loan (deal_loans, loan_repayments): SettlX's receivable, kept
   * pointing at the blanked row (deal loans §4).
   *
   * Not reversible, by anyone. That is the point, and it is also why this
   * runs only on a deal that is closed and owes nobody anything.
   */
  async eraseDeal(dealId: string): Promise<void> {
    // A public deal keeps everything (platform modes, part A). The sweep only
    // offers secure deals; this is the second lock, on the door itself.
    const [stamp] = await db.select({ privacy: schema.deals.privacy }).from(schema.deals)
      .where(eq(schema.deals.id, dealId)).limit(1);
    if (stamp?.privacy === 'PUBLIC') throw new Error(`a public deal is never erased: ${dealId} keeps its history`);
    const intents = await db.select({ id: schema.depositIntents.id }).from(schema.depositIntents)
      .where(eq(schema.depositIntents.dealId, dealId));
    const lcDocs = await db.select({ ref: schema.lcPresentedDocuments.storageRef }).from(schema.lcPresentedDocuments)
      .where(eq(schema.lcPresentedDocuments.dealId, dealId));
    const inspectionFiles = await db.select({ ref: schema.inspectionFiles.storageRef }).from(schema.inspectionFiles)
      .where(eq(schema.inspectionFiles.dealId, dealId));
    await db.transaction(async (tx) => {
      // What the deal owes, read again on its locked row: the eraser checked
      // before its chain steps (rails/eraser.ts), and a top-up or an order
      // that came in since would go with the deal. Their inserts take the
      // same row (insertFundTopUp, the inspection store's insertOrder), so one
      // waits for the other: a row inserted first is seen here, and one
      // inserted after finds the deal erased.
      const [locked] = await tx.select({ id: schema.deals.id }).from(schema.deals)
        .where(eq(schema.deals.id, dealId)).for('update');
      if (!locked) throw new Error(`deal ${dealId} not found: not erasing`);
      const o = schema.inspectionOrders;
      const orders = await tx.select({ status: o.status, refundDue: o.refundDue, refundPaidAt: o.refundPaidAt }).from(o)
        .where(eq(o.dealId, dealId));
      const topUps = await tx.select({ status: schema.fundTopUps.status }).from(schema.fundTopUps)
        .where(eq(schema.fundTopUps.dealId, dealId));
      // A back-to-back pair, from either side: its links locked as a supplier payment locks them (paySupplierRow), so a
      // payment made meanwhile is seen in its payouts.
      const links = await this.pairLinksForErase(tx, dealId, true);
      const sp = schema.b2bSupplierPayouts;
      const supplierPayouts = await tx.select({ status: sp.status }).from(sp)
        .where(or(eq(sp.saleDealId, dealId), eq(sp.purchaseDealId, dealId)));
      const loans = await tx.select({ status: schema.dealLoans.status }).from(schema.dealLoans).where(eq(schema.dealLoans.dealId, dealId));
      const owed = owedBeforeErase({ orders, topUps, supplierPayouts, links, loans });
      if (owed) throw new Error(`not erasing deal ${dealId}: ${owed}`);
      if (intents.length) {
        await tx.delete(schema.railDepositCredits).where(inArray(schema.railDepositCredits.intentId, intents.map((i) => i.id)));
      }
      await tx.delete(schema.depositIntents).where(eq(schema.depositIntents.dealId, dealId));
      await tx.delete(schema.securexWithdrawals).where(eq(schema.securexWithdrawals.dealId, dealId));
      await tx.delete(schema.securexSignatures).where(eq(schema.securexSignatures.dealId, dealId));
      await tx.delete(schema.signingKeys).where(eq(schema.signingKeys.dealId, dealId));
      await tx.delete(schema.releaseProposals).where(eq(schema.releaseProposals.dealId, dealId));
      await tx.delete(schema.dealAmendments).where(eq(schema.dealAmendments.dealId, dealId));
      await tx.delete(schema.dealDocuments).where(eq(schema.dealDocuments.dealId, dealId));
      await tx.delete(schema.generatedDocuments).where(eq(schema.generatedDocuments.dealId, dealId));
      await tx.delete(schema.lcPresentedDocuments).where(eq(schema.lcPresentedDocuments.dealId, dealId));
      await tx.delete(schema.inspectionMissions).where(eq(schema.inspectionMissions.dealId, dealId));
      // An inspection's offers, results and files go before the orders they reference.
      await tx.delete(schema.inspectionOffers).where(eq(schema.inspectionOffers.dealId, dealId));
      await tx.delete(schema.inspectionResults).where(eq(schema.inspectionResults.dealId, dealId));
      await tx.delete(schema.inspectionFiles).where(eq(schema.inspectionFiles.dealId, dealId));
      await tx.delete(schema.inspectionOrders).where(eq(schema.inspectionOrders.dealId, dealId));
      await tx.delete(schema.fundTopUps).where(eq(schema.fundTopUps.dealId, dealId));
      await tx.delete(schema.bufferLedger).where(eq(schema.bufferLedger.dealId, dealId));
      await tx.delete(schema.bankTransferRequests).where(eq(schema.bankTransferRequests.dealId, dealId));
      // The deal's own audit chain goes too: event names, actors and times
      // are history. The chain is per deal, so no other chain is broken.
      await tx.delete(schema.auditEvents).where(eq(schema.auditEvents.dealId, dealId));
      // The pair goes with its purchase, which is erased first: a secure sale waits for it (owedBeforeErase), so
      // the purchase's compliance record still reads the pair. A kept public sale keeps its b2b_fee_bps and its role,
      // and loses its link once the purchase is erased (spec §5).
      await tx.delete(sp).where(or(eq(sp.saleDealId, dealId), eq(sp.purchaseDealId, dealId)));
      await tx.delete(schema.dealLinks).where(or(eq(schema.dealLinks.saleDealId, dealId), eq(schema.dealLinks.purchaseDealId, dealId)));
      await tx.delete(schema.milestones).where(eq(schema.milestones.dealId, dealId));
      await tx.update(schema.deals).set({
        // '0.00', as an erased deal has always read (deal-amount.ts).
        totalAmount: '0.00', feeAmount: null, fundedAmount: null, bufferAmount: null, bufferUsed: '0', partialPct: '0',
        assetDescription: null, corridor: null, destinationPort: null, incoterm: null, productType: null,
        buyerCountry: null, sellerCountry: null, governingLawCountry: null,
        // Kept in the compliance record (compliance/record.ts), not on the deal.
        hsCode: null, originCountry: null, destinationCountry: null,
        escrowAddress: null, escrowContractId: null, context: {} as any, erasedAt: new Date(),
        // Who traded with whom is history too. The deal leaves both parties' lists.
        buyerId: null, sellerId: null,
        // The reference goes too, in a form that needs no key: a deal created
        // before deals had their own secret could otherwise still be named.
        reference: `erased-${dealId}`, referenceBidx: randomBytes(32).toString('hex'),
      }).where(eq(schema.deals.id, dealId));
      await tx.insert(schema.dealSecrets).values({ dealId, secret: null, erasedAt: new Date() })
        .onConflictDoUpdate({ target: schema.dealSecrets.dealId, set: { secret: null, erasedAt: new Date() } });
    });
    secretCache.set(dealId, { v: 'erased', at: Date.now() });
    // Stored files go last. One that fails to go is unreadable: its key was wrapped under the deal's, gone just above
    // (doc-crypto.ts). Not so a file of before that, under the platform key: only its deletion removes it.
    for (const d of lcDocs) await deleteBlob(d.ref).catch(() => {});
    for (const f of inspectionFiles) await deleteBlob(f.ref).catch(() => {});
    // That it happened, and nothing else: the platform log keeps the id only.
    await this.writeAudit(null, 'system', 'DEAL_ERASED', { dealId });
  }

  // =========================================================================
  // RESERVE VAULTS: where each rail's reserves sit (rails/reserves/)
  // =========================================================================

  async railVaults(network: string) {
    return db.select().from(schema.railVaults).where(eq(schema.railVaults.network, network)).orderBy(schema.railVaults.createdAt);
  }

  async railVaultMoves(network: string, status?: string) {
    return db.select().from(schema.railVaultMoves).where(status
      ? and(eq(schema.railVaultMoves.network, network), eq(schema.railVaultMoves.status, status))
      : eq(schema.railVaultMoves.network, network)).orderBy(desc(schema.railVaultMoves.createdAt));
  }

  /**
   * The owner address of every key row the database holds for a vault, as
   * recorded in rail_vault_keys.owner (bound into each secret's encryption
   * context, so a row whose owner was rewritten no longer decrypts).
   * custody-check.ts expects exactly [owner 0] for a live vault, none for a retired one.
   */
  async railVaultKeyOwners(vaultId: string): Promise<string[]> {
    const rows = await db.select({ owner: schema.railVaultKeys.owner }).from(schema.railVaultKeys).where(eq(schema.railVaultKeys.vaultId, vaultId));
    return rows.map((r) => r.owner);
  }

  /** Delete every owner-key row of a vault: the runner, once a vault is retired, and migrate-custody-v2.ts. */
  async deleteRailVaultKeys(vaultId: string): Promise<void> {
    await db.delete(schema.railVaultKeys).where(eq(schema.railVaultKeys.vaultId, vaultId));
  }

  /** The deal-engine's own owner key of a vault (owner 0). The other two are never here. */
  async railVaultServerSecret(vaultId: string): Promise<string> {
    const vault = (await db.select().from(schema.railVaults).where(eq(schema.railVaults.id, vaultId)).limit(1))[0];
    const owner0 = (vault?.owners as string[] | undefined)?.[0];
    if (!owner0) throw new Error(`vault ${vaultId} has no owners`);
    const row = (await db.select().from(schema.railVaultKeys)
      .where(and(eq(schema.railVaultKeys.vaultId, vaultId), eq(schema.railVaultKeys.owner, owner0))).limit(1))[0];
    if (!row) throw new Error(`no server key for vault ${vaultId}`);
    return (await decryptField(keys(), { scope: { kind: 'global' }, table: 'rail_vault_keys', column: 'secret', rowId: `${vaultId}:${owner0}` }, row.secret))!;
  }

  /**
   * Custody v1 only: all three keys of a pre-v2 vault. Used by
   * migrate-custody-v2.ts and nothing else; deleted with those rows.
   */
  async legacyRailVaultSecrets(vaultId: string): Promise<string[]> {
    const rows = await db.select().from(schema.railVaultKeys).where(eq(schema.railVaultKeys.vaultId, vaultId)).orderBy(schema.railVaultKeys.owner);
    const vault = (await db.select().from(schema.railVaults).where(eq(schema.railVaults.id, vaultId)).limit(1))[0];
    const order = (vault?.owners as string[]) ?? [];
    const out: string[] = [];
    for (const owner of order) {
      const r = rows.find((x) => x.owner === owner);
      if (!r) continue;
      out.push((await decryptField(keys(), { scope: { kind: 'global' }, table: 'rail_vault_keys', column: 'secret', rowId: `${vaultId}:${owner}` }, r.secret))!);
    }
    return out;
  }

  /**
   * A new vault and its one server key (owner 0), stored together or not at
   * all: a vault on the chain whose key was never recorded could not be moved
   * without the cold key. The vault it `replaces`, if still ACTIVE or
   * ANNOUNCED, becomes ROTATING in the same transaction: written apart, a
   * failure between the two left the old vault ACTIVE beside a replacement,
   * so the planner neither drained it nor replaced it again (audit DE:L-1).
   * A RETIRED or already ROTATING one is left as it is (migrate-custody-v2.ts
   * replaces retired legacy vaults that still hold money). `status`
   * QUARANTINED records a vault whose stamped pair came back not SettlX's:
   * kept with its key, in no plan, and replacing nothing.
   */
  async addRailVault(v: { network: string; address: string; owners: string[]; serverSecret: string; activeAt: Date; replaces: string | null; status?: 'ANNOUNCED' | 'QUARANTINED' }) {
    if (v.status === 'QUARANTINED' && v.replaces) throw new Error('a quarantined vault replaces nothing');
    if (typeof v.serverSecret !== 'string' || !v.serverSecret) throw new Error('a vault is stored with exactly one server key');
    const owner0 = v.owners[0];
    if (!owner0) throw new Error('a vault needs its owners');
    const id = randomUUID();
    const secret = await encryptField(keys(), { scope: { kind: 'global' }, table: 'rail_vault_keys', column: 'secret', rowId: `${id}:${owner0}` }, v.serverSecret);
    await db.transaction(async (tx) => {
      await tx.insert(schema.railVaults).values({
        id, network: v.network, address: v.address, owners: v.owners, status: v.status ?? 'ANNOUNCED', activeAt: v.activeAt, replaces: v.replaces,
      });
      await tx.insert(schema.railVaultKeys).values({ vaultId: id, owner: owner0, secret: secret! });
      if (v.replaces) {
        await tx.update(schema.railVaults).set({ status: 'ROTATING' })
          .where(and(eq(schema.railVaults.id, v.replaces), inArray(schema.railVaults.status, ['ACTIVE', 'ANNOUNCED'])));
      }
    });
    return id;
  }

  async setRailVaultStatus(id: string, status: string) {
    await db.update(schema.railVaults).set({ status, ...(status === 'RETIRED' ? { retiredAt: new Date() } : {}) })
      .where(eq(schema.railVaults.id, id));
  }

  async addRailVaultMove(m: typeof schema.railVaultMoves.$inferInsert) {
    await db.insert(schema.railVaultMoves).values(m);
  }

  async setRailVaultMove(id: string, patch: Partial<typeof schema.railVaultMoves.$inferInsert>) {
    await db.update(schema.railVaultMoves).set(patch).where(eq(schema.railVaultMoves.id, id));
  }

  /** Withdrawals burned on a rail and not yet paid: what its hot wallet owes. */
  /** Burned and not paid yet, stuck and held-after-burn included: what the chain still owes. */
  async railOwed(network: string): Promise<bigint> {
    const rows = await db.select({ gross: schema.securexWithdrawals.gross }).from(schema.securexWithdrawals)
      .where(and(eq(schema.securexWithdrawals.network, network), sql`(${schema.securexWithdrawals.status} IN ('BURNED', 'STUCK')
        OR (${schema.securexWithdrawals.status} = 'HELD' AND ${schema.securexWithdrawals.burnTx} IS NOT NULL))`));
    return rows.reduce((s, r) => s + BigInt(r.gross), 0n);
  }

  /** The SecureX deals a customer is a party to. */
  async securexDealIdsFor(userId: string): Promise<string[]> {
    const rows = await db.select({ id: schema.deals.id }).from(schema.deals).where(and(
      eq(schema.deals.settlementChain, 'securex'),
      or(eq(schema.deals.buyerId, userId), eq(schema.deals.sellerId, userId)),
    ));
    return rows.map((r) => r.id);
  }

  /** What is already queued to leave on a rail and not yet burned (a held public payout too): it is spoken for. */
  async queuedWithdrawalTotal(network: string): Promise<bigint> {
    const rows = await db.select({ gross: schema.securexWithdrawals.gross }).from(schema.securexWithdrawals)
      .where(and(eq(schema.securexWithdrawals.network, network), sql`(${schema.securexWithdrawals.status} = 'REQUESTED'
        OR (${schema.securexWithdrawals.status} = 'HELD' AND ${schema.securexWithdrawals.burnTx} IS NULL))`));
    return rows.reduce((s, r) => s + BigInt(r.gross), 0n);
  }

  /**
   * A deal's withdrawals not over yet. A Bitcoin row is PAID at its broadcast and can still be replaced, or never
   * confirm (rails/bitcoin/payments.ts): it counts until its payment is CONFIRMED, N deep.
   */
  async pendingWithdrawalCount(dealId: string): Promise<number> {
    const rows = await db.select({ id: schema.securexWithdrawals.id }).from(schema.securexWithdrawals)
      .where(and(
        eq(schema.securexWithdrawals.dealId, dealId),
        or(
          sql`${schema.securexWithdrawals.status} IN ('REQUESTED', 'BURNED', 'STUCK', 'HELD')`,
          and(
            eq(schema.securexWithdrawals.status, 'PAID'),
            inArray(schema.securexWithdrawals.network, BITCOIN_NETWORK_NAMES),
            sql`NOT EXISTS (SELECT 1 FROM bitcoin_payments bp WHERE bp.redemption_ref = securex_withdrawals.redemption_ref AND bp.state = 'CONFIRMED')`,
          ),
        ),
      ));
    return rows.length;
  }

  /**
   * What of a BTC deal's money is still on its way (rails/public-payouts.ts keeps its addresses open meanwhile):
   *
   * - `payouts`: its payouts and refunds not over, one PAID at its broadcast included until its payment is CONFIRMED;
   * - `deposits`: its Bitcoin deposits that can still mint to the buyer's address, that is one opened inside the
   *   crediting window (with a day to spare: the window is judged at the payment's first sighting), or one with a
   *   payment seen and not final.
   */
  async bitcoinMoneyMoving(dealId: string, q: Pick<typeof db, 'execute'> = db): Promise<{ payouts: number; deposits: number }> {
    const rows = await q.execute(sql`
      SELECT
        (SELECT count(*)::int FROM securex_withdrawals w
          WHERE w.deal_id = ${dealId} AND (w.status NOT IN ('PAID', 'FAILED', 'RETURNED')
            OR (w.status = 'PAID' AND NOT EXISTS (SELECT 1 FROM bitcoin_payments bp
              WHERE bp.redemption_ref = w.redemption_ref AND bp.state = 'CONFIRMED')))) AS payouts,
        (SELECT count(*)::int FROM deposit_intents i
          WHERE i.deal_id = ${dealId} AND i.network IN (${bitcoinNetworksSql()})
            AND (i.created_at > now() - ${sql.raw(`interval '${DEPOSIT_WATCH_DAYS + 1} days'`)}
              OR EXISTS (SELECT 1 FROM bitcoin_deposit_credits c
                WHERE (c.intent_id = i.id OR c.deposit_id = i.id) AND c.state IN ('PENDING', 'HELD', 'MINTING')))) AS deposits`);
    const [r] = rows as unknown as Array<{ payouts: number; deposits: number }>;
    // No answer is no proof that nothing moves.
    if (!r) throw new Error('could not read what of a BTC deal is still on its way');
    return { payouts: Number(r.payouts), deposits: Number(r.deposits) };
  }

  /**
   * What the erasers wait on (rails/eraser.ts owedBeforeErase): inspection orders, top-ups, and the back-to-back
   * pair seen from either side, its supplier payouts and its links, and the deal's loans. None is sealed.
   */
  async owedBeforeEraseOf(dealId: string) {
    const o = schema.inspectionOrders;
    const p = schema.b2bSupplierPayouts;
    const [orders, topUps, supplierPayouts, links, loans] = await Promise.all([
      db.select({ status: o.status, refundDue: o.refundDue, refundPaidAt: o.refundPaidAt }).from(o).where(eq(o.dealId, dealId)),
      db.select({ status: schema.fundTopUps.status }).from(schema.fundTopUps).where(eq(schema.fundTopUps.dealId, dealId)),
      db.select({ status: p.status }).from(p).where(or(eq(p.saleDealId, dealId), eq(p.purchaseDealId, dealId))),
      this.pairLinksForErase(db, dealId, false),
      db.select({ status: schema.dealLoans.status }).from(schema.dealLoans).where(eq(schema.dealLoans.dealId, dealId)),
    ]);
    return { orders, topUps, supplierPayouts, links, loans };
  }

  /**
   * A deal's back-to-back links, every state, from either side, as owedBeforeErase reads them: which side the deal is
   * and each link's state. `lock` holds them as a supplier payment does (paySupplierRow), for eraseDeal's transaction.
   */
  private async pairLinksForErase(q: any, dealId: string, lock: boolean) {
    const rows = await q.execute(sql`
      SELECT CASE WHEN l.sale_deal_id = ${dealId} THEN 'SALE' ELSE 'PURCHASE' END AS side, l.state
      FROM deal_links l
      WHERE l.sale_deal_id = ${dealId} OR l.purchase_deal_id = ${dealId}
      ${lock ? sql`FOR UPDATE` : sql``}`);
    return rows as unknown as Array<{ side: 'SALE' | 'PURCHASE'; state: string }>;
  }

  /**
   * b2b/unrecorded.ts: sales of pairs not erased yet, their escrow id, their milestones not recorded as released, and
   * whether the sale has ended (`terminal`), after which its escrow releases nothing more and it is read once more only.
   */
  async salesToWatchForReleases(): Promise<Array<{ saleDealId: string; escrowDealId: string; seqs: number[]; terminal: boolean }>> {
    const rows = await db.execute(sql`
      SELECT s.id AS sale, s.escrow_contract_id AS escrow, array_agg(m.seq ORDER BY m.seq) AS seqs,
        (s.state IN ('REFUNDED', 'COMPLETED', 'CANCELLED')) AS terminal
      FROM deal_links l JOIN deals s ON s.id = l.sale_deal_id JOIN milestones m ON m.deal_id = s.id
      WHERE l.state IN ('ACTIVE', 'CLOSED') AND s.escrow_contract_id IS NOT NULL AND m.state <> 'RELEASED'
      GROUP BY s.id, s.escrow_contract_id, s.state`);
    return (rows as unknown as Array<{ sale: string; escrow: string; seqs: number[]; terminal: boolean }>)
      .map((r) => ({ saleDealId: r.sale, escrowDealId: r.escrow, seqs: r.seqs.map(Number), terminal: r.terminal === true }));
  }

  /** The purchase eraser's check (b2b/eraser.ts): its sale's escrow and milestones not recorded as released, or null. */
  async saleReleasesOfPurchase(purchaseId: string): Promise<{ escrowDealId: string; seqs: number[] } | null> {
    const rows = await db.execute(sql`
      SELECT s.escrow_contract_id AS escrow, coalesce(array_agg(m.seq) FILTER (WHERE m.state <> 'RELEASED'), '{}') AS seqs
      FROM deal_links l JOIN deals s ON s.id = l.sale_deal_id LEFT JOIN milestones m ON m.deal_id = s.id
      WHERE l.purchase_deal_id = ${purchaseId} AND l.state <> 'CANCELLED' AND s.escrow_contract_id IS NOT NULL
      GROUP BY s.escrow_contract_id`);
    const [r] = rows as unknown as Array<{ escrow: string; seqs: number[] }>;
    return r ? { escrowDealId: r.escrow, seqs: r.seqs.map(Number) } : null;
  }

  /**
   * COMPLETED sales whose link is still ACTIVE: the purchase completes once its supplier is paid for every milestone,
   * and the sale's own completion asks only best effort (b2b/eraser.ts completePurchasesOfCompletedSales asks again).
   */
  async completedSalesWithActivePurchase(): Promise<string[]> {
    const rows = await db.select({ saleDealId: schema.dealLinks.saleDealId }).from(schema.dealLinks)
      .innerJoin(schema.deals, eq(schema.deals.id, schema.dealLinks.saleDealId))
      .where(and(eq(schema.dealLinks.state, 'ACTIVE'), eq(schema.deals.state, 'COMPLETED')));
    return rows.map((r) => r.saleDealId);
  }

  /**
   * REFUNDED sales whose link is still ACTIVE: the refund route records the refund, then closes the purchase, and a
   * crash between the two leaves it open (b2b/eraser.ts closePurchasesOfRefundedSales closes it again).
   */
  async refundedSalesWithActivePurchase(): Promise<string[]> {
    const rows = await db.select({ saleDealId: schema.dealLinks.saleDealId }).from(schema.dealLinks)
      .innerJoin(schema.deals, eq(schema.deals.id, schema.dealLinks.saleDealId))
      .where(and(eq(schema.dealLinks.state, 'ACTIVE'), eq(schema.deals.state, 'REFUNDED')));
    return rows.map((r) => r.saleDealId);
  }

  /**
   * Sales CANCELLED or back in DRAFT whose link is still LINKED: the cancel route cancels the sale, then its purchase,
   * and a crash between the two leaves it live (b2b/eraser.ts cancelPurchasesOfEndedSales cancels it again).
   */
  async endedSalesWithLivePurchase(): Promise<string[]> {
    const rows = await db.select({ saleDealId: schema.dealLinks.saleDealId }).from(schema.dealLinks)
      .innerJoin(schema.deals, eq(schema.deals.id, schema.dealLinks.saleDealId))
      .where(and(eq(schema.dealLinks.state, 'LINKED'), inArray(schema.deals.state, ['CANCELLED', 'DRAFT'])));
    return rows.map((r) => r.saleDealId);
  }

  /** Closed SecureX deals not yet erased: candidates for the eraser. */
  async closedUnerasedSecurexDeals() {
    return db.select({
      id: schema.deals.id, state: schema.deals.state, updatedAt: schema.deals.updatedAt, privacy: schema.deals.privacy,
      // What its token is told from (rails/runtime.ts eraseTick).
      rail: schema.deals.rail, currency: schema.deals.currency, chain: schema.deals.chain,
    })
      .from(schema.deals)
      .where(and(
        // a public deal keeps everything: it is never shredded (platform modes, part A)
        eq(schema.deals.privacy, 'SECURE'),
        eq(schema.deals.settlementChain, 'securex'),
        isNull(schema.deals.erasedAt),
        inArray(schema.deals.state, ['COMPLETED', 'RELEASED', 'REFUNDED']),
        // A purchase deal has no escrow to read: b2b/eraser.ts erases it on its own path.
        sql`${schema.deals.b2bRole} IS DISTINCT FROM 'PURCHASE'`,
      ));
  }

  /** Closed purchase deals not yet erased (b2b/eraser.ts): completed, refunded or cancelled. */
  async closedUnerasedPurchaseDeals() {
    return db.select({ id: schema.deals.id, updatedAt: schema.deals.updatedAt }).from(schema.deals)
      .where(and(
        eq(schema.deals.b2bRole, 'PURCHASE'),
        isNull(schema.deals.erasedAt),
        inArray(schema.deals.state, ['COMPLETED', 'REFUNDED', 'CANCELLED']),
      ));
  }

  /** A deal's wire orders the bank has not sent yet (queued, held or returned). */
  async unsentWireOrderCount(dealId: string): Promise<number> {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.fiatWireOrders)
      .where(and(eq(schema.fiatWireOrders.dealId, dealId), sql`${schema.fiatWireOrders.status} <> 'SENT'`));
    return n;
  }

}
