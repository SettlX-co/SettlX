import { inspectionSiteMissing } from '@settlx/shared';
import type { InspectionOrderStatus, InspectionVerdict } from '@settlx/shared';

/**
 * The platform's rules on an inspected milestone. The gate lives here and
 * not in the escrow contract on purpose: the inspection protects the buyer,
 * who can always waive it (INSPECTION_WAIVED), so it is a refusal to build or
 * take a release signature, not a lock the buyer could not open.
 */

export interface GateRefusal { status: 409; code: string; error: string }

export interface GateOrder {
  status: InspectionOrderStatus;
  verdict: InspectionVerdict | null;
  conditionalAcceptedAt: Date | string | null;
}

/** The order that decides a milestone: its latest one not cancelled (orders oldest first, as InspectionStore.ordersOf gives them). */
export function decidingOrder<T extends GateOrder>(orders: readonly T[]): T | null {
  for (let i = orders.length - 1; i >= 0; i--) if (orders[i].status !== 'CANCELLED') return orders[i];
  return null;
}

/** Null when the milestone may be released as far as its inspection goes; otherwise why not. */
export function inspectionReleaseRefusal(
  m: { inspectionRequired: boolean; inspectionWaivedAt: Date | string | null },
  orders: readonly GateOrder[],
): GateRefusal | null {
  if (!m.inspectionRequired || m.inspectionWaivedAt) return null;
  const o = decidingOrder(orders);
  if (o?.verdict === 'PASS') return null;
  if (o?.verdict === 'CONDITIONAL') {
    return o.conditionalAcceptedAt ? null : {
      status: 409, code: 'INSPECTION_CONDITIONAL_OPEN',
      error: 'the inspection result is conditional: the buyer accepts it with reserve or disputes it before this milestone is released',
    };
  }
  if (o?.verdict === 'FAIL') {
    return {
      status: 409, code: 'INSPECTION_FAILED',
      error: 'this milestone failed its inspection: it cannot be released unless the buyer waives the inspection or a new inspection passes',
    };
  }
  return {
    status: 409, code: 'INSPECTION_OUTSTANDING',
    error: 'this milestone waits for its inspection result before it can be released',
  };
}

/** The seller's accept, refused while an inspected milestone has no site or window: the site is a deal term. */
export function siteRefusal(
  milestones: ReadonlyArray<{ inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown }>,
): GateRefusal | null {
  if (!milestones.some((m) => inspectionSiteMissing(m))) return null;
  return {
    status: 409, code: 'INSPECTION_SITE_REQUIRED',
    error: 'enter the inspection site and window for each inspected milestone before accepting',
  };
}
