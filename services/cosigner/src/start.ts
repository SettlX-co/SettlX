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
 * The token's decimals as the chain has them (ERC-20 `decimals()`, SAC
 * `decimals`), against the SEPOLIA_DECIMALS / STELLAR_DECIMALS that every
 * limit and PAYOUT_ALERT_ABOVE were converted with. A mismatch silently
 * scales them all by a power of ten (18 for a 6-decimal token: 10^12, and
 * the ceilings stop meaning anything), so it fails the start, as does a read
 * that fails or times out.
 */
export async function checkDecimals(
  where: string, variable: string, read: () => Promise<unknown>, expected: number, ms = RPC_TIMEOUT_MS,
): Promise<void> {
  const raw = await startRead(read(), `${where} decimals`, ms);
  const onChain = typeof raw === 'bigint' || typeof raw === 'number' ? Number(raw) : Number.NaN;
  if (onChain !== expected) throw new Error(`${where} has ${String(raw)} decimals on chain, but ${variable} is ${expected}: fix ${variable}`);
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
