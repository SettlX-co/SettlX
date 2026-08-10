// Named real-world delays a scenario step can wait on before running,
// selectable per run via params.delayProfile. "fast" preserves the original
// interactive-dashboard feel (seconds); the "realistic-*" profiles genuinely
// block that scenario in the background for hours or days, matching how long
// each step would actually take a human counterparty.

export type DelayKey =
  | 'sellerReview'      // seller reviewing a proposed deal before accepting/rejecting
  | 'operatorAction'    // an operator (SettlX/Delubac) acting on a proposal
  | 'transit'           // goods physically in transit to the delivery point
  | 'inspectorAccept'   // field controller picking up an assigned mission
  | 'inspectorReport'   // field controller inspecting cargo and filing the report
  | 'buyerReview'       // buyer reviewing a claimed/submitted milestone
  | 'bankWire'          // a real bank wire clearing
  | 'amendmentReview';  // counterparty reviewing a proposed amendment

const SECOND = 1000;
const HOUR = 3600 * SECOND;
const DAY = 24 * HOUR;

export const DELAY_PROFILES: Record<string, Record<DelayKey, number>> = {
  fast: {
    sellerReview: 2 * SECOND, operatorAction: 0, transit: 3 * SECOND,
    inspectorAccept: 1 * SECOND, inspectorReport: 1 * SECOND, buyerReview: 1 * SECOND,
    bankWire: 2 * SECOND, amendmentReview: 1.5 * SECOND,
  },
  'realistic-hours': {
    sellerReview: 4 * HOUR, operatorAction: 15 * 60 * SECOND, transit: 12 * HOUR,
    inspectorAccept: 2 * HOUR, inspectorReport: 3 * HOUR, buyerReview: 6 * HOUR,
    bankWire: 6 * HOUR, amendmentReview: 3 * HOUR,
  },
  'realistic-days': {
    sellerReview: 1 * DAY, operatorAction: 4 * HOUR, transit: 7 * DAY,
    inspectorAccept: 1 * DAY, inspectorReport: 1 * DAY, buyerReview: 2 * DAY,
    bankWire: 1 * DAY, amendmentReview: 2 * DAY,
  },
};

export const DELAY_PROFILE_KEYS = Object.keys(DELAY_PROFILES);

export function delayMs(profile: string | undefined, key: DelayKey): number {
  const p = DELAY_PROFILES[profile ?? 'fast'] ?? DELAY_PROFILES.fast;
  return p[key];
}
