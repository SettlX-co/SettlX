/**
 * Amounts between an EVM chain's token and SecureX's mirror token.
 *
 * Mirror tokens have 6 decimals. A token with more (BNB Chain's USDC has 18)
 * is converted at the rail's edge: what comes in is rounded DOWN to mirror
 * units, the remainder staying on the chain in the escrow, like the fee; what
 * goes out is exact, mirror units times 10^(d-6). A token with fewer than 6
 * decimals cannot carry every mirror amount and is refused.
 */
export const MIRROR_DECIMALS = 6;

export interface TokenUnits {
  /** The token's own decimals. */
  readonly decimals: number;
  /** Token base units to mirror base units, rounded down. */
  toMirror(tokenUnits: bigint): bigint;
  /** Mirror base units to token base units, exactly. */
  toToken(mirrorUnits: bigint): bigint;
}

/** A token SecureX cannot mirror: fewer than 6 decimals, or no decimals count at all. */
export class TokenDecimalsRefused extends Error {}

export function tokenUnits(decimals: number): TokenUnits {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new TokenDecimalsRefused(`${decimals} is not a token's decimals`);
  }
  if (decimals < MIRROR_DECIMALS) {
    throw new TokenDecimalsRefused(`a token with ${decimals} decimals cannot carry ${MIRROR_DECIMALS}-decimal mirror amounts: refused`);
  }
  const scale = 10n ** BigInt(decimals - MIRROR_DECIMALS);
  const notNegative = (v: bigint) => {
    if (v < 0n) throw new Error('an amount cannot be negative');
    return v;
  };
  return {
    decimals,
    toMirror: (v) => notNegative(v) / scale,
    toToken: (v) => notNegative(v) * scale,
  };
}

/** A 6-decimal token: the identity both ways. Stellar amounts use it too (their 7th place is the deal-engine's fees.ts business). */
export const MIRROR_UNITS: TokenUnits = tokenUnits(MIRROR_DECIMALS);
