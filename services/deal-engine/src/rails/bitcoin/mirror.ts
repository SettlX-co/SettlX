import { ethers } from 'ethers';

/**
 * Where the deployment records its BTC mirror (mBTC) token: SECUREX_BTC_TOKEN,
 * set from what `npm run btc:token` (deploy-mirror.ts) printed. The Bitcoin
 * rail mints in it and refuses to start without it (tick.ts bitcoinRuntime).
 * Apart from deploy-mirror.ts so the engine reads it without that script's
 * `dotenv/config` import.
 */
export const BTC_MIRROR_TOKEN_ENV = 'SECUREX_BTC_TOKEN';

/** The BTC mirror this deployment already has: null when none is recorded, a throw when what is recorded is not an address. */
export function recordedBtcMirror(env: Record<string, string | undefined>): string | null {
  const v = env[BTC_MIRROR_TOKEN_ENV];
  if (!v) return null;
  if (!ethers.isAddress(v)) throw new Error(`${BTC_MIRROR_TOKEN_ENV} ${v} is not an address`);
  return v;
}
