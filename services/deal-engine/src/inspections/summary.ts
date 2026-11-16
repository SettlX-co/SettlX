import type {
  InspectionCriterion, InspectionGoods, InspectionPackingType, InspectionQuantityUnit, InspectionScope, InspectionSite,
  InspectionWindow,
} from '@settlx/shared';

/** For a field a milestone does not hold (one written before it was asked for): the operator takes it from the contract. */
export const NOT_HELD = 'not held by SettlX: take it from the contract';

// Same codes as deals.product_type.
const PRODUCT: Record<string, string> = {
  AGRI: 'Agricultural products', METALS: 'Metals', MACHINERY: 'Machinery', TEXTILE: 'Textiles',
  CHEMICALS: 'Chemicals', ENERGY: 'Energy', OTHER: 'Other goods',
};
const JOB: Record<InspectionScope, string> = {
  quantity: 'Quantity check', sampling: 'Sampling', lab: 'Laboratory analysis', loading: 'Loading supervision',
  documents: 'Document check', condition: 'Condition and quality check', arrival: 'Arrival inspection',
};
const SITE: Record<string, string> = { port: 'Port', warehouse: 'Warehouse', factory: 'Factory', yard: 'Yard' };
const UNIT: Record<InspectionQuantityUnit, string> = { t: 't', bags: 'bags', containers: 'containers', units: 'units' };
const PACKING: Record<InspectionPackingType, string> = { bulk: 'Bulk', bags: 'Bags', containers: 'Containers' };

export interface SummaryInput {
  deal: {
    reference: string; productType: string | null; assetDescription: string | null; hsCode: string | null;
    incoterm: string | null; originCountry: string | null; destinationCountry: string | null;
  };
  milestone: {
    seq: number; title: string; description: string | null; scopes: InspectionScope[]; criteria: InspectionCriterion[];
    goods: InspectionGoods | null; site: InspectionSite | null; window: InspectionWindow | null;
  };
  today: string;
}

export interface SummaryField { label: string; value: string }

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** When quotes are due: three days before the goods can first be inspected, so an offer can still be chosen and paid; never before tomorrow. */
export function quoteDeadline(today: string, window: InspectionWindow | null): string {
  const tomorrow = addDays(today, 1);
  if (!window) return tomorrow;
  const wanted = addDays(window.from, -3);
  return wanted > tomorrow ? wanted : tomorrow;
}

export function criterionLine(c: InspectionCriterion): string {
  const bound = [c.target && `target ${c.target}`, c.limit && `limit ${c.limit}`].filter(Boolean).join(', ');
  return `${c.name}: ${bound}${c.unit ? ` ${c.unit}` : ''}`;
}

/**
 * The request as Outspection's form asks for it, field by field in its
 * order -- title, product category, total quantity and unit, packing,
 * description, what the inspector should look out for, reporting format, job
 * type, quote deadline, then the site and the window -- so the operator
 * copies each value across. `text` is the same, one field a line.
 */
export function outspectionRequest(i: SummaryInput): { fields: SummaryField[]; text: string } {
  const { deal, milestone: m } = i;
  const description = [
    deal.assetDescription, m.description, deal.incoterm && `Incoterm ${deal.incoterm}`,
    deal.originCountry && deal.destinationCountry && `From ${deal.originCountry} to ${deal.destinationCountry}`,
  ].filter(Boolean).join('. ');
  const fields: SummaryField[] = [
    { label: 'Title', value: `${deal.reference} · milestone ${m.seq}: ${m.title}` },
    { label: 'Product category', value: `${PRODUCT[deal.productType ?? ''] ?? PRODUCT.OTHER}${deal.hsCode ? ` (HS ${deal.hsCode})` : ''}` },
    { label: 'Total quantity and unit', value: m.goods ? `${m.goods.quantity} ${UNIT[m.goods.unit]}` : NOT_HELD },
    { label: 'Packing', value: m.goods ? `${PACKING[m.goods.packing]}${m.goods.packingDetail ? ` (${m.goods.packingDetail})` : ''}` : NOT_HELD },
    { label: 'Description', value: description || NOT_HELD },
    { label: 'What the inspector should look out for', value: m.criteria.length ? m.criteria.map(criterionLine).join('; ') : 'No contract criteria listed' },
    { label: 'Reporting format', value: `PDF report with photos${m.scopes.includes('lab') ? ' and the laboratory certificate' : ''}, with a result for each criterion above` },
    { label: 'Job type', value: m.scopes.map((s) => JOB[s]).join(', ') },
    { label: 'Quote deadline', value: quoteDeadline(i.today, m.window) },
    { label: 'Site', value: m.site ? `${SITE[m.site.siteType] ?? m.site.siteType}, ${m.site.address}, ${m.site.city}, ${m.site.country}` : NOT_HELD },
    { label: 'Window', value: m.window ? `${m.window.from} to ${m.window.to}` : NOT_HELD },
    { label: 'Site contact', value: m.site ? `${m.site.contactName}, ${m.site.contactPhone}` : NOT_HELD },
  ];
  return { fields, text: fields.map((f) => `${f.label}: ${f.value}`).join('\n') };
}
