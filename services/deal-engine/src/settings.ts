/** Platform fee settings: set by SettlX operators, read when a deal is created (b2bFeeBps: when a purchase is linked to a sale). */
export type FeeKey = 'dealFeeSecureBps' | 'dealFeePublicBps' | 'b2bFeeBps';
export const FEE_DEFAULTS: Record<FeeKey, number> = { dealFeeSecureBps: 200, dealFeePublicBps: 100, b2bFeeBps: 100 };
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

/**
 * The deal fee a SecureX relay deal (POST /v1/securex/deals) is created with:
 * the secure fee setting, unless the caller may choose another -- a SettlX
 * operator, or anyone on the devnet (chain id 90210), as other devnet-only
 * inputs are gated. A customer's `feeBps` on a real network is ignored.
 * Whether the result is a valid fee is the route's to check.
 */
export function relayFeeBps(
  asked: unknown, caller: { role?: string; institution?: string }, devnet: boolean, setting: number,
): unknown {
  if (asked === undefined || asked === null) return setting;
  const settlx = caller.role === 'OPERATOR' && caller.institution === 'SETTLX';
  return settlx || devnet ? asked : setting;
}
