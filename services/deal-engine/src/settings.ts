/** Platform fee settings: set by SettlX operators, read when a deal is created. */
export type FeeKey = 'dealFeeSecureBps' | 'dealFeePublicBps';
export const FEE_DEFAULTS: Record<FeeKey, number> = { dealFeeSecureBps: 200, dealFeePublicBps: 100 };
export const FEE_KEYS = Object.keys(FEE_DEFAULTS) as FeeKey[];
export function validFeeBps(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 1000;
}
export function dealFeeFor(privacy: 'PUBLIC' | 'SECURE', s: Record<FeeKey, number>): number {
  return privacy === 'PUBLIC' ? s.dealFeePublicBps : s.dealFeeSecureBps;
}
