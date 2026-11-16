import { ethers } from 'ethers';
import { isIsoDate } from '@settlx/shared';
import type { InspectionOrderStatus } from '@settlx/shared';
import { MAX_CHARGE_SLOT } from '../securex/nonces';
import { InspectionRefused } from './refusals';
import { DEFAULT_PROVIDER, providerFor } from './provider';
import type { InspectionOffer, InspectionOrder, InspectionStore, MilestoneInspection, NewOffer, OrderPatch } from './types';

/**
 * The inspection order state machine: the only code that changes an order's
 * status, one function per transition
 * (docs/superpowers/specs/2026-11-16-inspections-outspection-design.md).
 *
 *   REQUESTED -> QUOTING -> QUOTED -> ACCEPTED -> SCHEDULED -> REPORTED -> CLOSED
 *   any status before REPORTED -> CANCELLED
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
}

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

/** A new REQUESTED order on a milestone in its next charge slot, handed to its provider. */
async function insertOrder(
  ctx: MachineCtx, dealId: string, m: MilestoneInspection, actor: string, reinspectionOf: string | null,
): Promise<InspectionOrder> {
  const slot = (await ctx.store.ordersOf(dealId, m.seq)).length;
  if (slot > MAX_CHARGE_SLOT) {
    throw new InspectionRefused({ status: 409, message: `milestone ${m.seq} has had ${slot} inspection orders, the most one milestone can be charged for` });
  }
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
  const claimed = await move(ctx, o, ['QUOTED'], { status: 'ACCEPTED', acceptedOfferId: offer.id, feeAmount: offer.price }, 'accept an offer');
  let txHash: string;
  try {
    ({ txHash } = await fund.charge(o.milestoneSeq, o.chargeSlot));
  } catch (e) {
    // Handed back so the buyer can accept again. A charge whose confirmation
    // was lost cannot land twice: the retry reuses the same nonce.
    await ctx.store.updateOrder(o.id, ['ACCEPTED'], { status: 'QUOTED', acceptedOfferId: null, feeAmount: null });
    await ctx.audit(o.dealId, actor, 'INSPECTION_CHARGE_FAILED', { orderId, offerId, error: (e as Error).message });
    throw new InspectionRefused({
      status: 502, code: 'INSPECTION_CHARGE_FAILED', message: `the fee could not be charged to the guaranty fund: ${(e as Error).message}`,
    });
  }
  await ctx.store.setOfferStatus([offer.id], 'ACCEPTED');
  const others = (await ctx.store.offers(orderId)).filter((x) => x.id !== offer.id && x.status === 'OPEN').map((x) => x.id);
  if (others.length) await ctx.store.setOfferStatus(others, 'DECLINED');
  const done = (await ctx.store.updateOrder(o.id, ['ACCEPTED'], { chargeTx: txHash })) ?? { ...claimed, chargeTx: txHash };
  await ctx.audit(o.dealId, actor, 'INSPECTION_ACCEPTED', {
    orderId, offerId, company: offer.company, fee: offer.price, currency: offer.currency, chargeTx: txHash, chargeSlot: o.chargeSlot,
  });
  return done;
}

/** The operator paid Outspection and has the inspection date; it can be moved while the order is SCHEDULED. */
export async function schedule(ctx: MachineCtx, orderId: string, date: string, actor: string): Promise<InspectionOrder> {
  if (!isIsoDate(date)) throw bad('the inspection date is a date (YYYY-MM-DD)');
  const o = await orderOr404(ctx, orderId);
  const next = await move(ctx, o, ['ACCEPTED', 'SCHEDULED'], { status: 'SCHEDULED', scheduledFor: date }, 'be scheduled');
  await ctx.audit(o.dealId, actor, 'INSPECTION_SCHEDULED', { orderId, scheduledFor: date, rescheduled: o.status === 'SCHEDULED' });
  return next;
}
