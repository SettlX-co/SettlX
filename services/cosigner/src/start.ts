import type { Page } from './monitor';
import { RPC_TIMEOUT_MS, timed } from './timeout';

/**
 * Every chain read made while the co-signer starts is bounded like every
 * other RPC call it makes (RPC_TIMEOUT_MS, 15 s): an endpoint that never
 * answers fails the start -- the service exits and systemd restarts it --
 * instead of leaving it hung with nothing listening and nothing watched
 * (runbook §2.6, §9.12).
 */
export function startRead<T>(p: Promise<T>, what: string, ms = RPC_TIMEOUT_MS): Promise<T> {
  return timed(p, ms, what);
}

/**
 * The keys the Sepolia factory or the Stellar registry stamps into every new
 * vault (owner 1, owner 2), compared with this co-signer's key and its cold
 * key. A mismatch is paged URGENT and the service carries on; a read that
 * fails or times out throws.
 */
export async function checkStamp(
  where: string, read: () => Promise<[string, string]>, me: string, cold: string, page: Page, ms = RPC_TIMEOUT_MS,
): Promise<void> {
  const [onChainCosigner, onChainCold] = await startRead(read(), `${where} stamped keys`, ms);
  if (onChainCosigner !== me || onChainCold !== cold) {
    await page(`${where} stamps cosigner ${onChainCosigner} / cold ${onChainCold}, this co-signer is ${me} / cold ${cold}`, true);
  }
}
