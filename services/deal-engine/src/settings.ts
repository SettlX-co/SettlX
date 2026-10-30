/** Platform fee settings: set by SettlX operators, read when a deal is created. */
export type FeeKey = 'dealFeeSecureBps' | 'dealFeePublicBps';
export const FEE_DEFAULTS: Record<FeeKey, number> = { dealFeeSecureBps: 200, dealFeePublicBps: 100 };
export const FEE_KEYS = Object.keys(FEE_DEFAULTS) as FeeKey[];
/** The bounds of a deal fee, in basis points (the Fees panel shows them too). */
export const FEE_BPS_MIN = 0;
export const FEE_BPS_MAX = 1000;
export function validFeeBps(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= FEE_BPS_MIN && n <= FEE_BPS_MAX;
}
export function dealFeeFor(privacy: 'PUBLIC' | 'SECURE', s: Record<FeeKey, number>): number {
  return privacy === 'PUBLIC' ? s.dealFeePublicBps : s.dealFeeSecureBps;
}
