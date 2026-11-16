/**
 * Inspections ordered through Outspection: the terms a buyer attaches to a
 * milestone, the site a seller names for it, and the few rules the
 * deal-engine and the app must read the same way, so a form never accepts
 * what the server then refuses (docs/superpowers/specs/2026-11-16-inspections-outspection-design.md).
 */

export const INSPECTION_SCOPES = ['quantity', 'sampling', 'lab', 'loading', 'documents', 'condition', 'arrival'] as const;
export type InspectionScope = (typeof INSPECTION_SCOPES)[number];

export const INSPECTION_SITE_TYPES = ['port', 'warehouse', 'factory', 'yard'] as const;
export type InspectionSiteType = (typeof INSPECTION_SITE_TYPES)[number];

export const INSPECTION_ORDER_STATUSES = [
  'REQUESTED', 'QUOTING', 'QUOTED', 'ACCEPTED', 'SCHEDULED', 'REPORTED', 'CLOSED', 'CANCELLED',
] as const;
export type InspectionOrderStatus = (typeof INSPECTION_ORDER_STATUSES)[number];
/** An order in one of these is over: only then may a new order be opened on its milestone. */
export const INSPECTION_ORDER_ENDED: readonly InspectionOrderStatus[] = ['CLOSED', 'CANCELLED'];

export const INSPECTION_VERDICTS = ['PASS', 'CONDITIONAL', 'FAIL'] as const;
export type InspectionVerdict = (typeof INSPECTION_VERDICTS)[number];

export type InspectionOfferStatus = 'OPEN' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED';

export const INSPECTION_FILE_KINDS = ['REPORT_PDF', 'PHOTO', 'LAB_CERT', 'OTHER'] as const;
export type InspectionFileKind = (typeof INSPECTION_FILE_KINDS)[number];

export const INSPECTION_QUANTITY_UNITS = ['t', 'bags', 'containers', 'units'] as const;
export type InspectionQuantityUnit = (typeof INSPECTION_QUANTITY_UNITS)[number];

export const INSPECTION_PACKING_TYPES = ['bulk', 'bags', 'containers'] as const;
export type InspectionPackingType = (typeof INSPECTION_PACKING_TYPES)[number];

export interface InspectionCriterion { name: string; target: string; limit: string; unit: string }
/** What is to be inspected: Outspection's request form asks for the total quantity, its unit and the packing. */
export interface InspectionGoods {
  quantity: string; unit: InspectionQuantityUnit; packing: InspectionPackingType; packingDetail: string;
}
export interface InspectionTerms { scopes: InspectionScope[]; criteria: InspectionCriterion[]; goods: InspectionGoods }
export interface InspectionSite {
  country: string; city: string; siteType: InspectionSiteType; address: string; contactName: string; contactPhone: string;
}
export interface InspectionWindow { from: string; to: string }

export type InspectionParse<T> = { ok: true; value: T } | { ok: false; error: string };

/** Who an order waits on. The seller never does: their part (the site) is a deal term, before any order. */
export type InspectionActor = 'OPERATOR' | 'BUYER';

const MAX_CRITERIA = 20;

/** Trimmed text of at most `max` characters; null when not text or too long. */
function text(v: unknown, max = 200): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length <= max ? s : null;
}

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  // Round-tripping rejects dates Date would silently roll over (2026-02-30 is March 2nd).
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function parseInspectionTerms(raw: unknown): InspectionParse<InspectionTerms> {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'inspection terms must be an object' };
  const r = raw as { scopes?: unknown; criteria?: unknown };
  if (!Array.isArray(r.scopes) || r.scopes.length === 0) return { ok: false, error: 'pick at least one inspection scope' };
  const scopes: InspectionScope[] = [];
  for (const s of r.scopes) {
    if (!(INSPECTION_SCOPES as readonly unknown[]).includes(s)) {
      return { ok: false, error: `unknown inspection scope ${JSON.stringify(s)}` };
    }
    if (!scopes.includes(s as InspectionScope)) scopes.push(s as InspectionScope);
  }
  const given = r.criteria ?? [];
  if (!Array.isArray(given)) return { ok: false, error: 'criteria must be a list' };
  if (given.length > MAX_CRITERIA) return { ok: false, error: `at most ${MAX_CRITERIA} criteria` };
  const criteria: InspectionCriterion[] = [];
  for (const c of given) {
    const o = (c ?? {}) as Record<string, unknown>;
    const name = text(o.name);
    if (!name) return { ok: false, error: 'every criterion needs a name' };
    const target = text(o.target ?? '');
    const limit = text(o.limit ?? '');
    const unit = text(o.unit ?? '', 20);
    if (target === null || limit === null || unit === null) return { ok: false, error: `criterion "${name}" has a field that is too long` };
    if (!target && !limit) return { ok: false, error: `criterion "${name}" needs a target or a limit` };
    // Results are recorded against the criterion's name, so two of one name could not be told apart.
    if (criteria.some((x) => x.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `criterion "${name}" is listed twice` };
    }
    criteria.push({ name, target, limit, unit });
  }
  const goods = parseInspectionGoods((raw as { goods?: unknown }).goods);
  if (!goods.ok) return goods;
  return { ok: true, value: { scopes, criteria, goods: goods.value } };
}

/** The quantity and packing to inspect. Part of the terms the seller accepts, so checked as strictly as they are. */
export function parseInspectionGoods(raw: unknown): InspectionParse<InspectionGoods> {
  const g = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const quantity = typeof g.quantity === 'string' ? g.quantity.trim() : typeof g.quantity === 'number' ? String(g.quantity) : '';
  if (!/^\d{1,12}(\.\d{1,3})?$/.test(quantity) || Number(quantity) <= 0) {
    return { ok: false, error: 'enter the quantity to inspect, a number above zero' };
  }
  if (!(INSPECTION_QUANTITY_UNITS as readonly unknown[]).includes(g.unit)) {
    return { ok: false, error: 'the quantity unit is t, bags, containers or units' };
  }
  if (!(INSPECTION_PACKING_TYPES as readonly unknown[]).includes(g.packing)) {
    return { ok: false, error: 'the packing is bulk, bags or containers' };
  }
  const packingDetail = text(g.packingDetail ?? '');
  if (packingDetail === null) return { ok: false, error: 'the packing detail is at most 200 characters' };
  return {
    ok: true,
    value: { quantity, unit: g.unit as InspectionQuantityUnit, packing: g.packing as InspectionPackingType, packingDetail },
  };
}

export function parseInspectionSite(raw: unknown): InspectionParse<InspectionSite> {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'the inspection site is missing' };
  const r = raw as Record<string, unknown>;
  const country = typeof r.country === 'string' ? r.country.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(country)) return { ok: false, error: 'the site country is an ISO-3166 alpha-2 code' };
  if (!(INSPECTION_SITE_TYPES as readonly unknown[]).includes(r.siteType)) {
    return { ok: false, error: 'the site type is port, warehouse, factory or yard' };
  }
  const city = text(r.city);
  const address = text(r.address, 300);
  const contactName = text(r.contactName);
  const contactPhone = text(r.contactPhone, 30);
  if (!city) return { ok: false, error: 'enter the city' };
  if (!address) return { ok: false, error: 'enter the address' };
  if (!contactName) return { ok: false, error: 'enter who to contact on site' };
  if (!contactPhone || !/^\+?[0-9 ().-]{5,29}$/.test(contactPhone)) return { ok: false, error: "enter the on-site contact's phone number" };
  return { ok: true, value: { country, city, siteType: r.siteType as InspectionSiteType, address, contactName, contactPhone } };
}

/** The dates the goods can be inspected. `today` is passed in so the rule is testable and the same on both sides. */
export function parseInspectionWindow(raw: unknown, today: string): InspectionParse<InspectionWindow> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const from = r.from;
  const to = r.to;
  if (!isIsoDate(from) || !isIsoDate(to)) return { ok: false, error: 'the window is two dates (YYYY-MM-DD)' };
  if (from > to) return { ok: false, error: 'the window ends before it starts' };
  if (from < today) return { ok: false, error: 'the window cannot start in the past' };
  return { ok: true, value: { from, to } };
}

/** An inspected milestone the seller cannot accept yet: its site or its window is still missing. */
export function inspectionSiteMissing(m: { inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown }): boolean {
  return m.inspectionRequired === true && (!m.inspectionSite || !m.inspectionWindow);
}

/** The order the buyer sees offers in: cheapest first, then the earliest proposed date, undated last. */
export function rankOffers<T extends { price: string; proposedDate: string | null }>(offers: readonly T[]): T[] {
  return [...offers].sort((a, b) => Number(a.price) - Number(b.price)
    || (a.proposedDate ?? '9999-12-31').localeCompare(b.proposedDate ?? '9999-12-31'));
}

export function nextInspectionActor(o: {
  status: InspectionOrderStatus; verdict: InspectionVerdict | null; conditionalAcceptedAt?: unknown;
  /** What a cancellation after acceptance left owing the buyer, and when SettlX paid it back. */
  refundDue?: string | null; refundPaidAt?: unknown;
}): InspectionActor | null {
  switch (o.status) {
    case 'CANCELLED':
      return o.refundDue && Number(o.refundDue) > 0 && !o.refundPaidAt ? 'OPERATOR' : null;
    case 'REQUESTED': case 'QUOTING': case 'ACCEPTED': case 'SCHEDULED':
      return 'OPERATOR';
    case 'QUOTED':
      return 'BUYER';
    case 'REPORTED':
      // A pass needs nobody: the release signers act as on any milestone.
      if (o.verdict === 'FAIL') return 'BUYER';
      if (o.verdict === 'CONDITIONAL' && !o.conditionalAcceptedAt) return 'BUYER';
      return null;
    default:
      return null;
  }
}
