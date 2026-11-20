import { parseInspectionTerms } from '@settlx/shared';
import type {
  InspectionCriterion, InspectionGoods, InspectionParse, InspectionScope, InspectionSite, InspectionWindow,
} from '@settlx/shared';
import type { MilestoneInspection } from './types';

export interface MilestoneInspectionColumns {
  inspectionRequired: boolean;
  inspectionScopes: InspectionScope[];
  inspectionCriteria: InspectionCriterion[] | null;
  inspectionGoods: InspectionGoods | null;
  inspectionSite: InspectionSite | null;
  inspectionWindow: InspectionWindow | null;
}

const NOT_INSPECTED: MilestoneInspectionColumns = {
  inspectionRequired: false, inspectionScopes: [], inspectionCriteria: null, inspectionGoods: null,
  inspectionSite: null, inspectionWindow: null,
};

/**
 * The inspection columns of a milestone the buyer writes (PUT
 * /v1/deals/:id/milestones replaces them all), from the request's
 * `inspection` (absent, null or false: not inspected) and the row it
 * replaces. The site and window are the seller's: a milestone (same seq)
 * that stays inspected keeps them, so retitling it does not erase them.
 */
export function inspectionColumns(
  input: unknown,
  before?: { inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown } | null,
): InspectionParse<MilestoneInspectionColumns> {
  if (input === undefined || input === null || input === false) return { ok: true, value: { ...NOT_INSPECTED } };
  const terms = parseInspectionTerms(input);
  if (!terms.ok) return terms;
  const keep = before?.inspectionRequired === true;
  return {
    ok: true,
    value: {
      inspectionRequired: true,
      inspectionScopes: terms.value.scopes,
      inspectionCriteria: terms.value.criteria,
      inspectionGoods: terms.value.goods,
      inspectionSite: keep ? ((before?.inspectionSite as InspectionSite | null | undefined) ?? null) : null,
      inspectionWindow: keep ? ((before?.inspectionWindow as InspectionWindow | null | undefined) ?? null) : null,
    },
  };
}

/** A decrypted milestone row (repo.listMilestones, getMilestone) as the order machine and the release gate read it. */
export function toMilestoneInspection(row: any): MilestoneInspection {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    title: String(row.title ?? ''),
    inspectionRequired: row.inspectionRequired === true,
    inspectionScopes: Array.isArray(row.inspectionScopes) ? row.inspectionScopes : [],
    inspectionCriteria: Array.isArray(row.inspectionCriteria) ? row.inspectionCriteria : null,
    inspectionGoods: row.inspectionGoods && typeof row.inspectionGoods === 'object' ? row.inspectionGoods : null,
    inspectionWaivedAt: row.inspectionWaivedAt ?? null,
  };
}
