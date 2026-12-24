import { ethers } from 'ethers';
import { INSPECTION_FILE_KINDS, INSPECTION_ORDER_ENDED, INSPECTION_ORDER_STATUSES, INSPECTION_VERDICTS, isIsoDate } from '@settlx/shared';
import type { InspectionCriterion, InspectionFileKind, InspectionOrderStatus, InspectionVerdict } from '@settlx/shared';
import { MAX_CHARGE_SLOT } from '../securex/nonces';
import { InspectionRefused } from './refusals';
import { DEFAULT_PROVIDER, providerFor } from './provider';
import type {
  InspectionFileRow, InspectionOffer, InspectionOrder, InspectionStore, MilestoneInspection, NewOffer, NewResult, OrderPatch,
} from './types';

/**
 * The inspection order state machine: the only code that changes an order's
 * status, one function per transition
 * (docs/superpowers/specs/2026-11-16-inspections-outspection-design.md).
 *
 *   REQUESTED -> QUOTING -> QUOTED -> ACCEPTED -> SCHEDULED -> REPORTED -> CLOSED
 *   any status before REPORTED -> CANCELLED (ACCEPTED only once its charge is recorded,
 *   or settleForeignCharge once the chain shows its charge nonce paid someone else)
 *
 * The operator console's routes call it now; an Outspection webhook handler
 * will call the same functions. Each transition writes an audit event on the
 * deal's chain, and each status move is a compare-and-set on the stored
 * status (InspectionStore.updateOrder): two racing requests cannot both move
 * an order, so in particular the fund is charged for one acceptance only.
 */

export interface MachineCtx {
  store: InspectionStore;
  /** Appends to the deal's hash-chained audit log (repo.recordAudit). */
  audit: (dealId: string, actor: string, eventType: string, payload: Record<string, unknown>) => Promise<void>;
  now: () => Date;
  /** The server logger's error line: where a failure's detail goes instead of the audit log and the reply. */
  logError?: (detail: Record<string, unknown>, message: string) => void;
}

/** The buyer's guaranty fund, which pays the accepted offer. */
export interface FundPort {
  /** The fund token's decimals: an offer's price becomes base units with them. */
  decimals: number;
  /** What is left in the fund, in base units (on SecureX: buffer less bufferSpent, read from the escrow). */
  remaining: () => Promise<bigint>;
  /**
   * Pays the fee the buyer signed for (kept as charge-<seq>[-<slot>]) from the
   * fund. The escrow takes each charge nonce once, so a retry after a lost
   * confirmation cannot pay twice.
   */
  charge: (seq: number, slot: number) => Promise<{ txHash: string }>;
  /**
   * Whether the escrow has taken that charge's nonce (on SecureX: nonceUsed of
   * NONCE.charge(seq, slot) in the ChargeBuffer domain, never another
   * operation's). A charge that errored may still have been mined,
   * and then every retry reverts: this is how the machine tells the two apart.
   */
  chargeExecuted: (seq: number, slot: number) => Promise<boolean>;
  /**
   * What the slot's charge took from the fund, in the fee's two decimals, and
   * the transaction that took it, read from the chain (on SecureX: the
   * chargeBuffer call carrying NONCE.charge(seq, slot), found through the
   * deal's BufferCharged logs, whose events carry no amount); null when it
   * cannot be found or is not a whole number of cents. Asked once the nonce
   * reads used: the slot has one nonce, so one charge, whichever acceptance
   * sent it, and the offer at hand need not be the one it paid. A charge that
   * paid anyone but the SettlX seat (the escrow takes any payee the buyer
   * co-signs) paid no inspection fee: it comes back as `foreignPayee`, never
   * with a fee, and never with its payee's address.
   */
  chargedFee: (seq: number, slot: number) => Promise<ChargeOnChain | null>;
  /** What became of a charge transaction the port broadcast (its ChargeFailure carried the hash). */
  txState: (txHash: string) => Promise<TxState>;
}

export type TxState = 'mined-ok' | 'mined-reverted' | 'pending' | 'unknown-or-dropped';

/** The slot's charge as the chain shows it (FundPort.chargedFee): the fee it paid the SettlX seat, or that it paid someone else. */
export type ChargeOnChain = { fee: string; txHash: string } | { foreignPayee: true; txHash: string };

/**
 * How a charge failed, decided by the port that sent it (not by reading error
 * messages here): 'not-sent' failed before the transaction was broadcast,
 * 'reverted' was mined and reverted: in both the fund was not debited.
 * 'unknown' (a receipt timeout, an RPC error after broadcast, anything else)
 * may still mine, so it proves nothing. Any other error counts as 'unknown'.
 */
export class ChargeFailure extends Error {
  constructor(readonly kind: 'not-sent' | 'reverted' | 'unknown', message: string, readonly txHash?: string) {
    super(message);
    this.name = 'ChargeFailure';
  }
}

/**
 * How long an unconfirmed charge is left to settle before it is taken as
 * lost. SecureX is a private chain SettlX runs: a transaction neither mined
 * nor known to the node after this long has been dropped.
 */
export const CHARGE_SETTLE_MS = 15 * 60 * 1000;

const MONEY_RE = /^\d{1,14}(\.\d{1,2})?$/;

const bad = (message: string) => new InspectionRefused({ status: 400, message });

function wrongStatus(o: InspectionOrder, doing: string): never {
  throw new InspectionRefused({
    status: 409, code: 'INSPECTION_WRONG_STATUS', message: `the inspection order is ${o.status}: it cannot ${doing} now`,
  });
}

async function orderOr404(ctx: MachineCtx, id: string): Promise<InspectionOrder> {
  const o = await ctx.store.order(id);
  if (!o) throw new InspectionRefused({ status: 404, message: 'inspection order not found' });
  return o;
}

/** Moves `o` from the status it was read in, when that status allows it; refused if it moved meanwhile. */
async function move(
  ctx: MachineCtx, o: InspectionOrder, allowed: readonly InspectionOrderStatus[], patch: OrderPatch, doing: string,
): Promise<InspectionOrder> {
  if (!allowed.includes(o.status)) wrongStatus(o, doing);
  const next = await ctx.store.updateOrder(o.id, [o.status], patch);
  if (!next) wrongStatus((await ctx.store.order(o.id)) ?? o, doing);
  return next;
}

const slotsUsed = (seq: number, n: number) => new InspectionRefused({
  status: 409, message: `milestone ${seq} has had ${n} inspection orders, the most one milestone can be charged for`,
});

/** A new REQUESTED order on a milestone in its next charge slot, handed to its provider. */
async function insertOrder(
  ctx: MachineCtx, dealId: string, m: MilestoneInspection, actor: string, reinspectionOf: string | null,
): Promise<InspectionOrder> {
  const slot = (await ctx.store.ordersOf(dealId, m.seq)).length;
  if (slot > MAX_CHARGE_SLOT) throw slotsUsed(m.seq, slot);
  const o = await ctx.store.insertOrder({ dealId, milestoneSeq: m.seq, provider: DEFAULT_PROVIDER, chargeSlot: slot, reinspectionOf });
  if (!o) throw new InspectionRefused({ status: 409, message: `milestone ${m.seq} already has an inspection order in progress` });
  await ctx.audit(dealId, actor, 'INSPECTION_REQUESTED', { orderId: o.id, seq: m.seq, provider: o.provider, reinspectionOf });
  await providerFor(o.provider).submit(o);
  return o;
}

/**
 * At validation: one order per inspected milestone not waived. A milestone
 * with any order already is skipped, so running this again creates nothing twice.
 */
export async function requestOrders(
  ctx: MachineCtx, dealId: string, milestones: readonly MilestoneInspection[], actor: string,
): Promise<InspectionOrder[]> {
  const created: InspectionOrder[] = [];
  for (const m of milestones) {
    if (!m.inspectionRequired || m.inspectionWaivedAt) continue;
    if ((await ctx.store.ordersOf(dealId, m.seq)).length > 0) continue;
    created.push(await insertOrder(ctx, dealId, m, actor, null));
  }
  return created;
}

/** The operator posted the request on outspection.com: its reference, which may be corrected while quotes come in. */
export async function markQuoting(ctx: MachineCtx, orderId: string, externalRef: string, actor: string): Promise<InspectionOrder> {
  const ref = externalRef.trim();
  if (!ref || ref.length > 100) throw bad("enter Outspection's request reference");
  const o = await orderOr404(ctx, orderId);
  const next = await move(ctx, o, ['REQUESTED', 'QUOTING', 'QUOTED'],
    { status: o.status === 'REQUESTED' ? 'QUOTING' : o.status, externalRef: ref }, 'take a request reference');
  await ctx.audit(o.dealId, actor, 'INSPECTION_QUOTING', { orderId, externalRef: ref });
  return next;
}

function optText(v: unknown, max: number, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > max) throw bad(`${field} is text of at most ${max} characters`);
  return v.trim() || null;
}

function optDate(v: unknown, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (!isIsoDate(v)) throw bad(`${field} is a date (YYYY-MM-DD)`);
  return v;
}

/** An offer as the operator entered it, checked field by field: the body comes straight from the console. */
function validOffer(input: Record<string, unknown>, dealCurrency: string): Omit<NewOffer, 'orderId' | 'dealId'> {
  const company = optText(input.company, 120, 'company');
  if (!company) throw bad('enter the inspection company');
  const price = typeof input.price === 'string' ? input.price.trim() : '';
  if (!MONEY_RE.test(price) || Number(price) <= 0) throw bad('the price is an amount above zero with at most two decimals');
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  // One currency per deal: the fee is charged from the fund in it, so an offer in another is converted before it is entered.
  if (currency !== dealCurrency.toUpperCase()) throw bad(`enter the price in ${dealCurrency}, the deal's currency: convert the offer first`);
  const rating = optText(input.rating, 4, 'rating');
  if (rating !== null && (!/^\d(\.\d{1,2})?$/.test(rating) || Number(rating) > 5)) throw bad('the rating is between 0 and 5');
  return {
    company, price, currency, rating,
    providerRef: optText(input.providerRef, 100, 'providerRef'),
    includes: optText(input.includes, 1000, 'includes'),
    excludes: optText(input.excludes, 1000, 'excludes'),
    accreditation: optText(input.accreditation, 200, 'accreditation'),
    proposedDate: optDate(input.proposedDate, 'proposedDate'),
    validUntil: optDate(input.validUntil, 'validUntil'),
  };
}

/** An offer received; the first moves the order to QUOTED, which is when the buyer can choose. */
export async function addOffer(
  ctx: MachineCtx, orderId: string, input: Record<string, unknown>, dealCurrency: string, actor: string,
): Promise<InspectionOffer> {
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'QUOTING' && o.status !== 'QUOTED') wrongStatus(o, 'take offers');
  const offer = await ctx.store.insertOffer({ ...validOffer(input, dealCurrency), orderId: o.id, dealId: o.dealId });
  // Null when a racing offer already moved it: QUOTED either way.
  if (o.status === 'QUOTING') await ctx.store.updateOrder(o.id, ['QUOTING'], { status: 'QUOTED' });
  await ctx.audit(o.dealId, actor, 'INSPECTION_QUOTED', {
    orderId, offerId: offer.id, company: offer.company, price: offer.price, currency: offer.currency, validUntil: offer.validUntil,
  });
  return offer;
}

/** The order's offers, those past their validity marked EXPIRED first: an offer is good through its validUntil date. */
export async function currentOffers(ctx: MachineCtx, orderId: string): Promise<InspectionOffer[]> {
  const offers = await ctx.store.offers(orderId);
  const today = ctx.now().toISOString().slice(0, 10);
  const stale = offers.filter((x) => x.status === 'OPEN' && x.validUntil !== null && x.validUntil < today).map((x) => x.id);
  if (stale.length) await ctx.store.setOfferStatus(stale, 'EXPIRED');
  return offers.map((x) => (stale.includes(x.id) ? { ...x, status: 'EXPIRED' as const } : x));
}

/**
 * The buyer accepts an offer. Accepting is signing the fee: the route has
 * already checked and kept the buyer's signature over a charge of exactly
 * this price, and the fund is charged here, at once.
 */
export async function acceptOffer(
  ctx: MachineCtx, orderId: string, offerId: string, fund: FundPort, actor: string,
): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'QUOTED') wrongStatus(o, 'accept an offer');
  const offer = (await currentOffers(ctx, orderId)).find((x) => x.id === offerId);
  if (!offer) throw new InspectionRefused({ status: 404, message: 'offer not found on this order' });
  if (offer.status === 'EXPIRED') {
    throw new InspectionRefused({ status: 409, code: 'OFFER_EXPIRED', message: `this offer was valid until ${offer.validUntil}: ask for a new one` });
  }
  if (offer.status !== 'OPEN') {
    throw new InspectionRefused({ status: 409, code: 'INSPECTION_WRONG_STATUS', message: `this offer is ${offer.status}` });
  }
  const price = ethers.parseUnits(offer.price, fund.decimals);
  const left = await fund.remaining();
  if (price > left) {
    throw new InspectionRefused({
      status: 409, code: 'FUND_SHORT',
      message: `the guaranty fund holds ${ethers.formatUnits(left, fund.decimals)} and this offer costs ${offer.price} ${offer.currency}: top the fund up first`,
    });
  }
  // Claimed before the charge, so a racing acceptance is refused here and the fund is charged once.
  // chargeTx cleared: an earlier attempt's charge that landed after the order was handed back is
  // written on it (recordCharge, INSPECTION_CHARGE_LATE), and kept, it would read as this acceptance's.
  await move(ctx, o, ['QUOTED'], {
    status: 'ACCEPTED', acceptedOfferId: offer.id, feeAmount: offer.price, chargeTx: null, chargeAttemptAt: ctx.now(), chargePendingTx: null,
  }, 'accept an offer');
  let txHash: string;
  try {
    ({ txHash } = await fund.charge(o.milestoneSeq, o.chargeSlot));
  } catch (e) {
    ctx.logError?.({ err: (e as Error).message, orderId, offerId }, 'the guaranty fund charge errored');
    return settleFailedCharge(ctx, o, offer, fund, e, actor);
  }
  // This acceptance's own charge: the port paid exactly the fee it signed for, this offer's price.
  return recordCharge(ctx, o, offer, { txHash, fee: centsText(cents(offer.price)) }, actor, null);
}

const refused = (status: number, code: string, message: string) => new InspectionRefused({ status, code, message });

/** An ACCEPTED order whose fund charge is not recorded: the fee may or may not have been paid, so nothing may build on it yet. */
const chargeNotConfirmed = () => refused(409, 'INSPECTION_CHARGE_UNCONFIRMED',
  'the fee is not yet confirmed as charged to the guaranty fund: check the charge first');
const awaitsCharge = (o: InspectionOrder) => o.status === 'ACCEPTED' && o.chargeTx === null;

const unconfirmed = () => refused(502, 'INSPECTION_CHARGE_UNCONFIRMED',
  'we could not yet confirm whether the fee was charged to the guaranty fund: it is being checked, and the order stays as it is until then');

const settling = () => refused(409, 'INSPECTION_CHARGE_SETTLING',
  'the fee charge to the guaranty fund is still settling: try again in a few minutes');

/**
 * The charge errored. Only a failure the port classified as never sent or
 * mined-and-reverted proves that attempt did not debit the fund, and only
 * then, with the nonce still unused (an earlier attempt may have landed, and
 * then every retry reverts), does the order go back to QUOTED. Anything else
 * may still mine, so the order stays ACCEPTED, uncharged, with the pending
 * hash and attempt time kept for
 * reconcileCharge; the one thing that settles it at once is the nonce being
 * seen consumed (the escrow takes each charge nonce once), which proves the
 * charge happened, recorded at what the chain says it took. A nonce seen
 * unused proves nothing: the transaction can still be mined.
 */
async function settleFailedCharge(
  ctx: MachineCtx, o: InspectionOrder, offer: InspectionOffer, fund: FundPort, error: unknown, actor: string,
): Promise<InspectionOrder> {
  const failure = error instanceof ChargeFailure ? error : null;
  const definite = failure !== null && failure.kind !== 'unknown';
  const hash = failure?.txHash ?? null;
  if (!definite && hash) await ctx.store.updateOrder(o.id, ['ACCEPTED'], { chargePendingTx: hash });
  let executed: boolean | null = null;
  try {
    executed = await fund.chargeExecuted(o.milestoneSeq, o.chargeSlot);
  } catch (e) {
    ctx.logError?.({ err: (e as Error).message, orderId: o.id }, 'could not tell whether the guaranty fund charge happened');
  }
  // A consumed nonce means an earlier attempt landed, which is why this one reverted: the charge happened, whatever this attempt says.
  // That attempt may have been for another offer, so what it took, and its hash, are read from the chain; unread, the order waits.
  if (executed) {
    const charge = await chargeOnChain(ctx, o, fund, actor);
    if (!charge) throw unconfirmed();
    return recordCharge(ctx, o, offer, charge, actor, 'nonce');
  }
  if (definite && executed === false) {
    if (!(await handBack(ctx, o, offer.id, actor))) return (await ctx.store.order(o.id)) ?? o;
    throw refused(502, 'INSPECTION_CHARGE_FAILED', 'the fee could not be charged to the guaranty fund: nothing was charged, you can accept again');
  }
  await ctx.audit(o.dealId, actor, 'INSPECTION_CHARGE_UNCONFIRMED', {
    orderId: o.id, offerId: offer.id, pendingTx: definite ? null : hash,
  });
  throw unconfirmed();
}

/** A charge as the order records it: the transaction that took the fee, and the fee it took. */
interface Charge { txHash: string; fee: string }

/**
 * Orders already flagged INSPECTION_CHARGE_AMOUNT_UNKNOWN, by store (one per
 * process in the server, one per test), so a read that keeps failing flags
 * the order once, not on every reconcile or cancel. Keyed by why, so a
 * foreign payee found after a failed read is still said. In memory: a restart
 * flags it once more.
 */
const flagged = new WeakMap<InspectionStore, Set<string>>();

/**
 * The slot's charge as the chain shows it (FundPort.chargedFee), once its
 * nonce reads used, when it paid the SettlX seat a fee; null otherwise. The
 * order is then left as it is, flagged for the operator
 * (INSPECTION_CHARGE_AMOUNT_UNKNOWN): what is owed back is worked out from
 * this fee, so it is never guessed, and a charge that paid someone else (the
 * nonce spent outside SettlX's own charge) is never booked as the fee. The
 * nonce is spent either way, so the callers never hand such an order back as
 * not charged.
 *
 * A charge that paid someone else also takes the offer's price off an
 * accepted order (written when the acceptance was claimed, for the port to
 * charge): the slot's one nonce is spent, so no fee to SettlX can ever be
 * charged or recorded on it, and the price shown would read as one SettlX
 * took. SettlX settles such an order with settleForeignCharge.
 */
async function chargeOnChain(ctx: MachineCtx, o: InspectionOrder, fund: Pick<FundPort, 'chargedFee'>, actor: string): Promise<Charge | null> {
  let found: ChargeOnChain | null = null;
  try {
    found = await fund.chargedFee(o.milestoneSeq, o.chargeSlot);
  } catch (e) {
    ctx.logError?.({ err: (e as Error).message, orderId: o.id }, 'could not read what the guaranty fund charge took');
  }
  if (found && 'fee' in found && MONEY_RE.test(found.fee) && cents(found.fee) > 0n) {
    return { txHash: found.txHash, fee: centsText(cents(found.fee)) };
  }
  const foreign = !!found && 'foreignPayee' in found;
  // A compare-and-set on ACCEPTED rather than a test of `o`: an acceptance passes the order as it read it, QUOTED, before claiming it.
  if (foreign) await ctx.store.updateOrder(o.id, ['ACCEPTED'], { feeAmount: null });
  const seen = flagged.get(ctx.store) ?? new Set<string>();
  flagged.set(ctx.store, seen);
  const key = `${o.id}:${foreign ? 'foreign' : 'unread'}`;
  if (!seen.has(key)) {
    seen.add(key);
    await ctx.audit(o.dealId, actor, 'INSPECTION_CHARGE_AMOUNT_UNKNOWN', {
      orderId: o.id, chargeSlot: o.chargeSlot, ...(foreign ? { foreignPayee: true, chargeTx: found!.txHash } : {}),
    });
  }
  return null;
}

/**
 * Back to QUOTED with the offers open, so the buyer can accept again; only
 * called once the charge is proven not to have happened. False when the order
 * moved meanwhile (the compare-and-set lost): then nothing is said about the
 * charge, and the caller answers with the order as it is.
 */
async function handBack(ctx: MachineCtx, o: InspectionOrder, offerId: string, actor: string): Promise<boolean> {
  const back = await ctx.store.updateOrder(o.id, ['ACCEPTED'], {
    status: 'QUOTED', acceptedOfferId: null, feeAmount: null, chargeAttemptAt: null, chargePendingTx: null,
  });
  if (!back) return false;
  await ctx.audit(o.dealId, actor, 'INSPECTION_CHARGE_FAILED', { orderId: o.id, offerId });
  return true;
}

/**
 * The fund was charged `charge.fee`. The record is always written, whatever
 * became of the order meanwhile; the offers settle and the acceptance is
 * audited only when the order is still ACCEPTED on this offer, otherwise a
 * debit has landed on a moved order and INSPECTION_CHARGE_LATE puts it in
 * front of an operator. An accepted order's fee becomes what the fund paid
 * (the slot's one charge may be an earlier acceptance's, at another price),
 * before the charge is recorded: until then nothing builds on the fee.
 */
async function recordCharge(
  ctx: MachineCtx, o: InspectionOrder, offer: InspectionOffer, charge: Charge, actor: string, confirmedBy: 'nonce' | null,
): Promise<InspectionOrder> {
  const now = await ctx.store.order(o.id);
  if (now?.status === 'ACCEPTED' && (now.feeAmount === null || cents(now.feeAmount) !== cents(charge.fee))) {
    await ctx.store.updateOrder(o.id, ['ACCEPTED'], { feeAmount: charge.fee });
  }
  const done = await ctx.store.updateOrder(o.id, INSPECTION_ORDER_STATUSES, { chargeTx: charge.txHash });
  if (!done) throw new InspectionRefused({ status: 404, message: 'inspection order not found' });
  if (done.status !== 'ACCEPTED' || done.acceptedOfferId !== offer.id) {
    const kept = await keepLateFee(ctx, done, charge.fee);
    await ctx.audit(o.dealId, actor, 'INSPECTION_CHARGE_LATE', {
      orderId: o.id, offerId: offer.id, chargeTx: charge.txHash, status: kept.status,
      ...(kept.refundDue !== done.refundDue ? { refundDue: kept.refundDue } : {}),
    });
    return kept;
  }
  await ctx.store.setOfferStatus([offer.id], 'ACCEPTED');
  const others = (await ctx.store.offers(o.id)).filter((x) => x.id !== offer.id && x.status === 'OPEN').map((x) => x.id);
  if (others.length) await ctx.store.setOfferStatus(others, 'DECLINED');
  await ctx.audit(o.dealId, actor, 'INSPECTION_ACCEPTED', {
    orderId: o.id, offerId: offer.id, company: offer.company, fee: charge.fee, currency: offer.currency, chargeTx: charge.txHash,
    chargeSlot: o.chargeSlot, ...(confirmedBy ? { confirmedBy } : {}),
    // The fund paid another amount than this offer's price: an earlier acceptance's charge took the slot's nonce.
    ...(cents(charge.fee) !== cents(offer.price) ? { offerPrice: offer.price } : {}),
  });
  return done;
}

/**
 * A late charge's fee (what the fund paid), written on an order no acceptance
 * holds any more: handed back (QUOTED, with no fee of its own until
 * it is accepted again), so that a cancellation owes it back (cancelOrder); or
 * already cancelled from there, owing nothing until now, so that it owes the
 * whole fee: Outspection never took that order on. An order with a fee of its
 * own (an acceptance, or a cancellation that worked out what it owes) is left
 * as it is.
 */
async function keepLateFee(ctx: MachineCtx, o: InspectionOrder, fee: string): Promise<InspectionOrder> {
  if (o.feeAmount !== null || (o.status !== 'QUOTED' && o.status !== 'CANCELLED')) return o;
  const patch = o.status === 'QUOTED' ? { feeAmount: fee } : { feeAmount: fee, refundDue: fee };
  return (await ctx.store.updateOrder(o.id, [o.status], patch)) ?? (await ctx.store.order(o.id)) ?? o;
}

/**
 * An ACCEPTED order whose charge is not recorded: looks again, never charging.
 * A consumed nonce, or a pending transaction found mined, records the charge.
 * It goes back to QUOTED only when the charge is proven not to have happened
 * (the transaction was mined and reverted), or when nothing is known of it and
 * the attempt is older than CHARGE_SETTLE_MS. Otherwise it is refused as
 * still settling, or unconfirmed when the chain cannot be asked.
 */
export async function reconcileCharge(ctx: MachineCtx, orderId: string, fund: FundPort, actor: string): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'ACCEPTED' || o.chargeTx !== null || !o.acceptedOfferId) wrongStatus(o, 'have its charge checked');
  const offer = (await ctx.store.offers(orderId)).find((x) => x.id === o.acceptedOfferId);
  if (!offer) throw new InspectionRefused({ status: 404, message: 'offer not found on this order' });
  // Handed back, or (the compare-and-set lost) the order as it now is.
  const back = async () => { await handBack(ctx, o, offer.id, actor); return (await ctx.store.order(orderId)) ?? o; };
  try {
    if (await fund.chargeExecuted(o.milestoneSeq, o.chargeSlot)) {
      // Which acceptance's charge took the nonce, and so how much, the chain says: unread, the order waits as it is.
      const charge = await chargeOnChain(ctx, o, fund, actor);
      if (!charge) throw unconfirmed();
      return recordCharge(ctx, o, offer, charge, actor, 'nonce');
    }
    if (o.chargePendingTx) {
      const state = await fund.txState(o.chargePendingTx);
      // This acceptance's own transaction: it paid the fee signed for this offer.
      if (state === 'mined-ok') return recordCharge(ctx, o, offer, { txHash: o.chargePendingTx, fee: centsText(cents(offer.price)) }, actor, null);
      if (state === 'mined-reverted') return await back();
      if (state === 'pending') throw settling();
    }
  } catch (e) {
    if (e instanceof InspectionRefused) throw e;
    ctx.logError?.({ err: (e as Error).message, orderId }, 'could not tell whether the guaranty fund charge happened');
    throw unconfirmed();
  }
  const settled = o.chargeAttemptAt !== null && ctx.now().getTime() - o.chargeAttemptAt.getTime() >= CHARGE_SETTLE_MS;
  if (!settled) throw settling();
  return back();
}

/** The operator paid Outspection and has the inspection date; it can be moved while the order is SCHEDULED. */
export async function schedule(ctx: MachineCtx, orderId: string, date: string, actor: string): Promise<InspectionOrder> {
  if (!isIsoDate(date)) throw bad('the inspection date is a date (YYYY-MM-DD)');
  const o = await orderOr404(ctx, orderId);
  if (o.status === 'ACCEPTED' && o.chargeTx === null) {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_CHARGE_UNCONFIRMED',
      message: 'the fee is not yet confirmed as charged to the guaranty fund: check the charge first',
    });
  }
  const next = await move(ctx, o, ['ACCEPTED', 'SCHEDULED'], { status: 'SCHEDULED', scheduledFor: date }, 'be scheduled');
  await ctx.audit(o.dealId, actor, 'INSPECTION_SCHEDULED', { orderId, scheduledFor: date, rescheduled: o.status === 'SCHEDULED' });
  return next;
}

/** An order takes files once an offer is accepted, and after its report: a revised report is a new version. */
export const FILE_STATUSES: readonly InspectionOrderStatus[] = ['ACCEPTED', 'SCHEDULED', 'REPORTED'];

export interface FileInput {
  id: string;
  kind: InspectionFileKind;
  filename: string;
  storageRef: string;
  iv: string;
  authTag: string;
  wrappedKey: string;
  sha256: string;
  uploadedBy: string;
}

/** A stored file of the order, its SHA-256 anchored in the deal's audit chain so the report can be checked later. */
export async function addFile(ctx: MachineCtx, orderId: string, f: FileInput, actor: string): Promise<InspectionFileRow> {
  if (!(INSPECTION_FILE_KINDS as readonly string[]).includes(f.kind)) throw bad('the file kind is REPORT_PDF, PHOTO, LAB_CERT or OTHER');
  if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw bad('the file has no SHA-256');
  const o = await orderOr404(ctx, orderId);
  if (!FILE_STATUSES.includes(o.status)) wrongStatus(o, 'take files');
  if (awaitsCharge(o)) throw chargeNotConfirmed();
  const row = await ctx.store.insertFile({ ...f, orderId: o.id, dealId: o.dealId });
  await ctx.audit(o.dealId, actor, 'INSPECTION_FILE_ANCHORED', {
    orderId, fileId: row.id, kind: row.kind, version: row.version, sha256: row.sha256,
  });
  return row;
}

export interface ReportInput { verdict: string; results: readonly unknown[] }

/** The results as rows in the milestone's criteria order: exactly one per criterion, nothing else. */
function reportRows(criteria: readonly InspectionCriterion[], given: readonly unknown[]): NewResult[] {
  const byName = new Map<string, { measured: string; ok: boolean; comment: string | null }>();
  for (const raw of given) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const name = typeof r.criterion === 'string' ? r.criterion.trim() : '';
    if (!criteria.some((c) => c.name === name)) throw bad(`"${name}" is not one of this milestone's criteria`);
    if (byName.has(name)) throw bad(`"${name}" has two results`);
    const measured = typeof r.measured === 'string' ? r.measured.trim() : '';
    if (!measured || measured.length > 200) throw bad(`enter what was measured for "${name}"`);
    if (typeof r.ok !== 'boolean') throw bad(`say whether "${name}" is within its limit`);
    byName.set(name, { measured, ok: r.ok, comment: optText(r.comment, 1000, 'comment') });
  }
  return criteria.map((c) => {
    const r = byName.get(c.name);
    if (!r) throw bad(`"${c.name}" has no result`);
    const bound = [c.target && `target ${c.target}`, c.limit].filter(Boolean).join(', ');
    return { criterion: c.name, measured: r.measured, limit: bound ? `${bound}${c.unit ? ` ${c.unit}` : ''}` : null, ok: r.ok, comment: r.comment };
  });
}

/** The operator publishes Outspection's report: a result per contract criterion and the overall verdict. Both parties see it at once. */
export async function publishReport(
  ctx: MachineCtx, orderId: string, criteria: readonly InspectionCriterion[], input: ReportInput, actor: string,
): Promise<InspectionOrder> {
  if (!(INSPECTION_VERDICTS as readonly string[]).includes(input.verdict)) throw bad('the verdict is PASS, CONDITIONAL or FAIL');
  const verdict = input.verdict as InspectionVerdict;
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'SCHEDULED') wrongStatus(o, 'publish a report');
  const reports = (await ctx.store.files(orderId)).filter((f) => f.kind === 'REPORT_PDF');
  if (reports.length === 0) throw new InspectionRefused({ status: 409, message: 'upload the report PDF before publishing' });
  const rows = reportRows(criteria, input.results);
  // One step: a lost status move leaves no results behind.
  const next = await ctx.store.publishResults(o.id, ['SCHEDULED'], rows, { status: 'REPORTED', verdict });
  if (!next) wrongStatus((await ctx.store.order(o.id)) ?? o, 'publish a report');
  const latest = reports.reduce((a, b) => (b.version > a.version ? b : a));
  await ctx.audit(o.dealId, actor, 'INSPECTION_REPORTED', {
    orderId, verdict,
    report: { fileId: latest.id, version: latest.version, sha256: latest.sha256 },
    results: rows.map((r) => ({ criterion: r.criterion, ok: r.ok })),
  });
  return next;
}

/** On a conditional result, the buyer lets the milestone be released with a reserve (release-gate.ts). */
export async function acceptWithReserve(ctx: MachineCtx, orderId: string, actor: string, note = ''): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'REPORTED' || o.verdict !== 'CONDITIONAL' || o.conditionalAcceptedAt) {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_WRONG_STATUS', message: 'only a conditional result not yet accepted can be accepted with reserve',
    });
  }
  const reserve = optText(note, 1000, 'the reserve note') ?? '';
  // Conditional on not yet accepted, which the status compare-and-set cannot say: a racing second accept applies and audits nothing.
  const next = await ctx.store.markConditionalAccepted(o.id, ctx.now());
  if (!next) wrongStatus((await ctx.store.order(o.id)) ?? o, 'be accepted with reserve');
  await ctx.audit(o.dealId, actor, 'INSPECTION_CONDITIONAL_ACCEPTED', { orderId, reserve });
  return next;
}

/** Why an order closed: its milestone was released, a re-inspection replaced it, or the operator closed it (a dispute or a refund settled it). */
export type CloseReason = 'RELEASED' | 'REINSPECTION' | 'OPERATOR';

/**
 * `milestoneWaived`: the buyer waived the milestone's inspection, which
 * answers a conditional result as accepting it with reserve does. Closed
 * unanswered, a conditional result could no longer be accepted (that needs
 * REPORTED) nor replaced (reopen needs a FAIL), and the milestone would stay
 * behind INSPECTION_CONDITIONAL_OPEN with a waiver its only way out. A
 * release closes it whatever the answer: the gate already let it through.
 * `dealOver`: the deal is no longer ACTIVE or DISPUTED (refunded, or settled
 * through its other milestones), so no release will ever come to close the
 * order, the answer no longer decides anything, and an order left open would
 * keep the eraser from the deal for ever (rails/eraser.ts).
 */
export async function closeOrder(
  ctx: MachineCtx, orderId: string, actor: string, reason: CloseReason,
  { milestoneWaived = false, dealOver = false }: { milestoneWaived?: boolean; dealOver?: boolean } = {},
): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  const answered = !!o.conditionalAcceptedAt || milestoneWaived || dealOver;
  if (reason !== 'RELEASED' && o.status === 'REPORTED' && o.verdict === 'CONDITIONAL' && !answered) {
    throw refused(409, 'INSPECTION_CONDITIONAL_UNANSWERED',
      'the buyer has not yet answered this conditional result (accepted it with reserve or waived the inspection): it cannot be closed before');
  }
  const next = await move(ctx, o, ['REPORTED'], { status: 'CLOSED' }, 'be closed');
  await ctx.audit(o.dealId, actor, 'INSPECTION_CLOSED', { orderId, reason, verdict: o.verdict });
  return next;
}

const CANCELLABLE: readonly InspectionOrderStatus[] = ['REQUESTED', 'QUOTING', 'QUOTED', 'ACCEPTED', 'SCHEDULED'];
const cents = (s: string): bigint => ethers.parseUnits(s, 2);
const centsText = (v: bigint): string => `${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;

/** Whether the fund paid an order's charge nonce, and what that charge took: null where the deal has no escrow to ask. */
export type ChargeCheck = Pick<FundPort, 'chargeExecuted' | 'chargedFee'> | null;

/**
 * Any order before its report can be cancelled, an ACCEPTED one once its
 * charge is recorded (otherwise what is owed back is not known). Free before the buyer
 * accepts an offer. After, the whole fee was charged at acceptance and
 * Outspection's cancellation terms decide what it keeps: the operator enters
 * that, and the rest is owed back to the buyer. The escrow cannot put money
 * back into the fund, so the order records it as refundDue and SettlX pays it
 * by an operator payment (recordRefundPaid).
 *
 * A QUOTED order can have been charged too: an acceptance handed back whose
 * charge landed after (INSPECTION_CHARGE_LATE, keepLateFee). What the fund
 * paid is then owed back whole. So a charge recorded on the order (chargeTx),
 * or its charge nonce seen used (`fund`), counts as charged whatever the
 * status. A used nonce with no charge recorded says a charge happened but not
 * how much it took: that is read from the chain and recorded as the late
 * charge it is (INSPECTION_CHARGE_LATE), and while it cannot be read the
 * cancellation is refused rather than owe nothing or a guess.
 */
export async function cancelOrder(
  ctx: MachineCtx, orderId: string, actor: string, cancellationFee: string | null, fund: ChargeCheck,
): Promise<InspectionOrder> {
  let o = await orderOr404(ctx, orderId);
  if (!CANCELLABLE.includes(o.status)) wrongStatus(o, 'be cancelled');
  // Without a recorded charge the fund may or may not have paid, so what is owed back cannot be worked out: check the charge first.
  if (awaitsCharge(o)) throw chargeNotConfirmed();
  // Outspection took the order on: its terms may keep part of the fee.
  const engaged = o.status === 'ACCEPTED' || o.status === 'SCHEDULED';
  // Only a QUOTED order can have been accepted before (and handed back): no charge nonce is used before that.
  if (!engaged && o.chargeTx === null && o.status === 'QUOTED' && fund && (await fund.chargeExecuted(o.milestoneSeq, o.chargeSlot))) {
    const charge = await chargeOnChain(ctx, o, fund, actor);
    if (!charge) {
      throw refused(409, 'INSPECTION_CHARGE_UNCONFIRMED',
        'the guaranty fund was charged for this order but what it took cannot be read yet: what is owed back is not known');
    }
    const late = await ctx.store.updateOrder(o.id, ['QUOTED'], { chargeTx: charge.txHash, feeAmount: charge.fee });
    if (!late) wrongStatus((await ctx.store.order(o.id)) ?? o, 'be cancelled');
    await ctx.audit(o.dealId, actor, 'INSPECTION_CHARGE_LATE', {
      orderId: o.id, chargeTx: charge.txHash, status: late.status, fee: charge.fee, confirmedBy: 'nonce',
    });
    o = late;
  }
  const charged = engaged || o.chargeTx !== null;
  if (charged && o.feeAmount === null) {
    throw refused(409, 'INSPECTION_CHARGE_UNCONFIRMED', 'a charge is recorded on this order without its fee: what is owed back is not known');
  }
  let kept: string | null = null;
  if (engaged) {
    if (cancellationFee === null || !MONEY_RE.test(cancellationFee)) throw bad('enter what Outspection kept for the cancellation (0 if nothing)');
    if (cents(cancellationFee) > cents(o.feeAmount ?? '0')) throw bad(`the cancellation fee cannot be more than the ${o.feeAmount} charged`);
    kept = cancellationFee;
  } else if (cancellationFee !== null && cancellationFee !== '' && Number(cancellationFee) !== 0) {
    throw bad('cancelling before an offer is accepted is free');
  }
  const owed = charged ? cents(o.feeAmount ?? '0') - cents(kept ?? '0') : 0n;
  const refundDue = owed > 0n ? centsText(owed) : null;
  const next = await move(ctx, o, CANCELLABLE, { status: 'CANCELLED', cancellationFee: kept, refundDue }, 'be cancelled');
  const open = (await ctx.store.offers(orderId)).filter((x) => x.status === 'OPEN').map((x) => x.id);
  if (open.length) await ctx.store.setOfferStatus(open, 'DECLINED');
  await providerFor(o.provider).cancel(next);
  await ctx.audit(o.dealId, actor, 'INSPECTION_CANCELLED', {
    orderId, from: o.status,
    feeCharged: charged ? o.feeAmount : null,
    cancellationFee: kept,
    refundDue,
  });
  return next;
}

/**
 * SettlX settles an order whose charge nonce paid someone else. The escrow
 * takes any payee the buyer co-signs, and the one quorum without SettlX is
 * the buyer and the seller: they spent the order's nonce on a charge of their
 * own (chargeOnChain flags it, foreignPayee). That charge paid SettlX no fee,
 * and Outspection was paid nothing (it is paid at schedule, which waits for a
 * recorded charge), so the order is cancelled owing nothing: no fee, no
 * cancellation fee, no refund. Left alone, an accepted one would stay
 * ACCEPTED and a handed-back one keep its cancellation refused, for good:
 * the milestone could be neither waived nor ordered again, and the eraser
 * would wait on the order for ever.
 *
 * Proven from the chain at the time, never from the flag alone: the slot's
 * nonce reads used and its charge reads paying anyone but the SettlX seat
 * (FundPort.chargedFee). A charge that paid the seat is a fee, cancelled the
 * usual way once it is recorded (reconcileCharge, cancelOrder); one that
 * cannot be read proves nothing. The audit names the charge's transaction,
 * never its payee.
 */
export async function settleForeignCharge(
  ctx: MachineCtx, orderId: string, fund: Pick<FundPort, 'chargeExecuted' | 'chargedFee'>, actor: string,
): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  const doing = 'be settled as charged to someone else';
  // An acceptance, or a handed-back one, is where the nonce gets spent; before, the order is cancelled free with no chain read.
  if (o.status !== 'ACCEPTED' && o.status !== 'QUOTED') wrongStatus(o, doing);
  const paidSettlx = () => new InspectionRefused({
    status: 409, code: 'INSPECTION_CHARGE_TO_SETTLX',
    message: "this order's charge paid SettlX: it is a fee, so check the charge and cancel the order the usual way, which works out what is owed back",
  });
  // Only a charge that paid the seat is ever recorded (chargeOnChain).
  if (o.chargeTx !== null) throw paidSettlx();
  let found: ChargeOnChain | null = null;
  try {
    if (await fund.chargeExecuted(o.milestoneSeq, o.chargeSlot)) found = await fund.chargedFee(o.milestoneSeq, o.chargeSlot);
  } catch (e) {
    ctx.logError?.({ err: (e as Error).message, orderId: o.id }, "could not read the order's charge to settle it");
  }
  if (found && 'fee' in found) throw paidSettlx();
  if (!found) {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_NOT_FOREIGN_PAYEE',
      message: "the chain does not show this order's charge paying anyone but SettlX, or could not be read just now: nothing was changed",
    });
  }
  const next = await move(ctx, o, [o.status], { status: 'CANCELLED', feeAmount: null, cancellationFee: null, refundDue: null }, doing);
  const open = (await ctx.store.offers(orderId)).filter((x) => x.status === 'OPEN').map((x) => x.id);
  if (open.length) await ctx.store.setOfferStatus(open, 'DECLINED');
  await providerFor(o.provider).cancel(next);
  await ctx.audit(o.dealId, actor, 'INSPECTION_FOREIGN_CHARGE_SETTLED', {
    orderId, from: o.status, chargeSlot: o.chargeSlot, chargeTx: found.txHash,
  });
  return next;
}

/**
 * SettlX paid the buyer back what a cancellation after acceptance left owing
 * (refundDue), by an operator payment outside the escrow, which cannot put
 * money back into the fund. The operator records the payment's reference
 * (a bank reference or a transaction hash), once.
 */
export async function recordRefundPaid(ctx: MachineCtx, orderId: string, reference: string, actor: string): Promise<InspectionOrder> {
  const ref = reference.trim();
  if (!ref || ref.length > 200) throw bad('enter the reference of the payment to the buyer');
  const o = await orderOr404(ctx, orderId);
  const owed = o.status === 'CANCELLED' && o.refundDue !== null && cents(o.refundDue) > 0n;
  if (!owed || o.refundPaidAt) {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_WRONG_STATUS',
      message: o.refundPaidAt ? 'this refund is already recorded as paid' : 'this order owes the buyer nothing',
    });
  }
  const next = await ctx.store.markRefundPaid(o.id, ctx.now(), ref);
  if (!next) throw new InspectionRefused({ status: 409, code: 'INSPECTION_WRONG_STATUS', message: 'this refund is already recorded as paid' });
  // The reference stays on the order, sealed, for the buyer and SettlX: both parties read the audit trail.
  await ctx.audit(o.dealId, actor, 'INSPECTION_REFUND_PAID', { orderId, amount: o.refundDue });
  return next;
}

/**
 * A new order on a milestone whose last order failed (the result is
 * contested, or the goods were replaced) or was cancelled, or that has none
 * (its order could not be opened at validation). Same flow, next charge slot.
 */
export async function reopen(ctx: MachineCtx, dealId: string, m: MilestoneInspection, actor: string): Promise<InspectionOrder> {
  if (!m.inspectionRequired) throw new InspectionRefused({ status: 409, message: 'this milestone has no inspection' });
  if (m.inspectionWaivedAt) throw new InspectionRefused({ status: 409, message: 'the buyer waived this inspection' });
  const orders = await ctx.store.ordersOf(dealId, m.seq);
  const last = orders[orders.length - 1] ?? null;
  const failed = last !== null && last.verdict === 'FAIL' && (last.status === 'REPORTED' || last.status === 'CLOSED');
  if (last && !failed && last.status !== 'CANCELLED') {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_REOPEN_REFUSED', message: 'a new inspection can be ordered only after a failed or cancelled one',
    });
  }
  // Everything that can refuse is checked before the failed order is closed, so a refused reopen leaves it as it was.
  if (orders.some((x) => x.id !== last?.id && !INSPECTION_ORDER_ENDED.includes(x.status))) {
    throw new InspectionRefused({ status: 409, message: `milestone ${m.seq} already has an inspection order in progress` });
  }
  if (orders.length > MAX_CHARGE_SLOT) throw slotsUsed(m.seq, orders.length);
  if (last && failed && last.status === 'REPORTED') await closeOrder(ctx, last.id, actor, 'REINSPECTION');
  return insertOrder(ctx, dealId, m, actor, last?.id ?? null);
}

/** Nothing is committed before an offer is accepted, so a waiver cancels such an order; one already paid for runs on, its report published. */
const UNCOMMITTED: readonly InspectionOrderStatus[] = ['REQUESTED', 'QUOTING', 'QUOTED'];

/** The buyer gives up the inspection on a milestone: an explicit, audited waiver that opens the release gate. */
export async function waive(ctx: MachineCtx, dealId: string, m: MilestoneInspection, actor: string, fund: ChargeCheck): Promise<void> {
  if (!m.inspectionRequired) throw new InspectionRefused({ status: 409, message: 'this milestone has no inspection to waive' });
  if (m.inspectionWaivedAt) return;
  const live = (await ctx.store.ordersOf(dealId, m.seq)).find((o) => !INSPECTION_ORDER_ENDED.includes(o.status));
  // Paid for or not is unknown: if the charge is later handed back, a live offer would sit on a waived milestone.
  if (live && awaitsCharge(live)) throw chargeNotConfirmed();
  // Only the request that sets the waiver audits it, and it is audited before anything else can fail.
  if (!(await ctx.store.setWaived(dealId, m.seq, ctx.now()))) return;
  await ctx.audit(dealId, actor, 'INSPECTION_WAIVED', { seq: m.seq });
  if (live && UNCOMMITTED.includes(live.status)) {
    try {
      await cancelOrder(ctx, live.id, actor, null, fund);
    } catch (e) {
      // The waiver stands; the order moved under us (a quote, an acceptance) and stays for an operator to settle.
      ctx.logError?.({ err: (e as Error).message, orderId: live.id }, 'the order could not be cancelled at the waiver');
      await ctx.audit(dealId, actor, 'INSPECTION_WAIVE_CANCEL_FAILED', { seq: m.seq, orderId: live.id });
    }
  }
}
