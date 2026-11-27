import { ethers } from 'ethers';

/**
 * Where the deployment records its BTC mirror (mBTC) token: SECUREX_BTC_TOKEN,
 * set from what `npm run btc:token` (deploy-mirror.ts) printed. The Bitcoin
 * rail mints in it and refuses to start without it (tick.ts bitcoinRuntime).
 * Apart from deploy-mirror.ts so the engine reads it without that script's
 * `dotenv/config` import.
 */
export const BTC_MIRROR_TOKEN_ENV = 'SECUREX_BTC_TOKEN';

/** The decimals the mBTC mirror carries: one unit is 100 sat (D4). */
export const BTC_MIRROR_DECIMALS = 6;

/**
 * The BTC mirror this deployment already has: null when none is recorded, a
 * throw when what is recorded is not strictly `0x` and 40 hex digits (no ICAP,
 * no bare hex), or is the deployment's USD mirror (SECUREX_TOKEN), which would
 * mint Bitcoin deposits as dollars.
 */
export function recordedBtcMirror(env: Record<string, string | undefined>): string | null {
  const v = env[BTC_MIRROR_TOKEN_ENV];
  if (!v) return null;
  if (!/^0x[0-9a-fA-F]{40}$/.test(v) || !ethers.isAddress(v)) throw new Error(`${BTC_MIRROR_TOKEN_ENV} ${v} is not an address (0x and 40 hex digits)`);
  const usd = env.SECUREX_TOKEN;
  if (usd && usd.toLowerCase() === v.toLowerCase()) {
    throw new Error(`${BTC_MIRROR_TOKEN_ENV} is the USD mirror (SECUREX_TOKEN): Bitcoin deposits would be minted as dollars`);
  }
  return v;
}
