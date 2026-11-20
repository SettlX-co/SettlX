import { inspectionSiteMissing } from '@settlx/shared';
import type { InspectionVerdict } from '@settlx/shared';
import type { InspectionOrder } from './types';

export type InboxKind = 'SITE_MISSING' | 'OFFERS_READY' | 'REPORT_PUBLISHED';

export interface InboxItem {
  dealId: string;
  reference: string;
  seq: number;
  kind: InboxKind;
  orderId: string | null;
  verdict: InspectionVerdict | null;
}

export interface InboxDeal {
  id: string;
  reference: string;
  state: string;
  buyerId: string | null;
  sellerId: string | null;
  milestones: Array<{ seq: number; inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown }>;
  orders: Array<Pick<InspectionOrder, 'id' | 'milestoneSeq' | 'status' | 'verdict'>>;
}

/**
 * What waits on one buyer or seller across their deals. The app has no push
 * channel (no e-mail, no websocket: screens poll), so this list, read by the
 * deals screen, is how an inspection step reaches whoever acts next: the
 * seller enters a missing site while the deal is negotiated, the buyer
 * chooses among offers, and both read a published report until it closes.
 */
export function inboxItems(userId: string, deals: readonly InboxDeal[]): InboxItem[] {
  const out: InboxItem[] = [];
  for (const d of deals) {
    const party = d.buyerId === userId ? 'BUYER' : d.sellerId === userId ? 'SELLER' : null;
    if (!party) continue;
    if (party === 'SELLER' && (d.state === 'DRAFT' || d.state === 'PROPOSED')) {
      for (const m of d.milestones) {
        if (inspectionSiteMissing(m)) out.push({ dealId: d.id, reference: d.reference, seq: m.seq, kind: 'SITE_MISSING', orderId: null, verdict: null });
      }
    }
    for (const o of d.orders) {
      if (o.status === 'QUOTED' && party === 'BUYER') {
        out.push({ dealId: d.id, reference: d.reference, seq: o.milestoneSeq, kind: 'OFFERS_READY', orderId: o.id, verdict: null });
      }
      if (o.status === 'REPORTED') {
        out.push({ dealId: d.id, reference: d.reference, seq: o.milestoneSeq, kind: 'REPORT_PUBLISHED', orderId: o.id, verdict: o.verdict });
      }
    }
  }
  return out;
}
