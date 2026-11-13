import { checkPayout, type EvmNames, type Page, type PayoutView } from './monitor';
import { Misconfigured, RPC_TIMEOUT_MS, timed } from './timeout';

export { Misconfigured };

/**
 * Every chain read made while the co-signer starts is bounded like every
 * other RPC call it makes (RPC_TIMEOUT_MS, 15 s): an endpoint that never
 * answers fails that start instead of leaving it hung with nothing listening
 * and nothing watched (runbook §2.6, §9.12). On an EVM chain the failure
 * leaves only that chain out (chainStart); on Stellar the service exits and
 * systemd restarts it.
 */
export function startRead<T>(p: Promise<T>, what: string, ms = RPC_TIMEOUT_MS): Promise<T> {
  return timed(p, ms, what);
}

/**
 * The token's decimals as the chain has them (ERC-20 `decimals()`, SAC
 * `decimals`), against the SEPOLIA_DECIMALS / STELLAR_DECIMALS that every
 * limit and PAYOUT_ALERT_ABOVE were converted with. A mismatch silently
 * scales them all by a power of ten (18 for a 6-decimal token: 10^12, and
 * the ceilings stop meaning anything), so it fails the start (Misconfigured),
 * as does a read that fails or times out (that one thrown as it came).
 */
export async function checkDecimals(
  where: string, variable: string, read: () => Promise<unknown>, expected: number, ms = RPC_TIMEOUT_MS,
): Promise<void> {
  const raw = await startRead(read(), `${where} decimals`, ms);
  const onChain = typeof raw === 'bigint' || typeof raw === 'number' ? Number(raw) : Number.NaN;
  if (onChain !== expected) throw new Misconfigured(`${where} has ${String(raw)} decimals on chain, but ${variable} is ${expected}: fix ${variable}`);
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

/** What one EVM chain's start-up checks read (ethers Contracts fit; main.ts builds them). */
export interface EvmStartReads {
  chainId(): Promise<bigint>;
  /** The token's ERC-20 decimals(). */
  decimals(): Promise<bigint>;
  /** The chain's RedemptionPayout. */
  payout: PayoutView;
  /** The pair the chain's factory stamps into new vaults [cosigner, cold]: read only where this co-signer signs. */
  stamped(): Promise<[string, string]>;
}

/**
 * One EVM chain's start-up checks, as Sepolia's always were, each against its
 * own chain id and token: the RPC serves that chain, the token has the
 * decimals every limit was converted with, the payout pays out that token
 * (Misconfigured otherwise), and where this co-signer signs (`signs`, its
 * address), the factory stamps it and the cold key (paged, not refused).
 * Returns the payout's feeBps and the start-up warnings to page on the
 * chain's first pass. A read that fails or times out is thrown as it came.
 */
export async function checkEvmChain(
  e: { chainId: bigint; names: EvmNames; token: string; decimals: number; payoutAlertAbove: bigint; cold: string; signs?: string },
  reads: EvmStartReads, page: Page, ms = RPC_TIMEOUT_MS,
): Promise<{ payoutFeeBps: bigint; notices: string[] }> {
  const chainId = await startRead(reads.chainId(), `${e.names.label} getNetwork`, ms);
  if (chainId !== e.chainId) throw new Misconfigured(`${e.names.prefix}_RPC is chain ${chainId}, not ${e.names.label}`);
  // Every limit and the alert threshold were converted with <PREFIX>_DECIMALS: it must be the token's.
  await checkDecimals(`${e.names.prefix}_TOKEN`, `${e.names.prefix}_DECIMALS`, () => reads.decimals(), e.decimals, ms);
  const checked = await checkPayout(reads.payout, e.token, e.payoutAlertAbove, e.names);
  const notices: string[] = [];
  // Not fatal: the co-signer keeps signing; the chain's first pass pages it URGENT.
  if (checked.problem) { console.error(checked.problem); notices.push(checked.problem); }
  if (e.signs) await checkStamp(`${e.names.label} factory`, () => reads.stamped(), e.signs, e.cold, page, ms);
  return { payoutFeeBps: checked.feeBps, notices };
}

const why = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * One EVM chain, started apart from the others, so one chain's RPC outage at
 * start never keeps Sepolia, Stellar or any other chain from signing.
 *
 * `attempt` runs the chain's start-up checks (`check`). Passed: `begin` puts
 * the chain to work -- its signer into the listener's table, its watch built
 * -- and returns its monitor tick. Misconfigured: thrown, and the service
 * exits. Anything else: the chain is left out -- the listener has no signer
 * for it, so its refills are refused (404), and nothing is watched there --
 * and that is paged URGENT, once delivered, naming the chain.
 *
 * `tick` is the chain's place in every monitor pass: its watch once started,
 * until then another attempt, unhealthy while it fails (so the heartbeat
 * stops: the chain is not watched). A misconfiguration found on a later pass
 * goes to `fatal` (main.ts: the service exits, as it would have at start).
 */
export function chainStart<T>(
  label: string, check: () => Promise<T>, page: Page, begin: (checked: T) => () => Promise<boolean>, fatal: (e: unknown) => void,
) {
  let watch: (() => Promise<boolean>) | null = null;
  let failing: string | null = null;
  let paged = false;
  const tell = async (text: string) => {
    try { await page(text, true); return true; } catch (e) {
      console.error(`${label} start-up page not delivered:`, why(e));
      return false;
    }
  };
  const attempt = async (): Promise<boolean> => {
    let checked: T;
    try {
      checked = await check();
    } catch (e) {
      if (e instanceof Misconfigured) throw e;
      failing = why(e);
      console.error(`${label}: start-up checks failed (${failing}); left out, tried again every monitor pass`);
      if (!paged) {
        paged = await tell(`${label}: start-up checks failed (${failing}): nothing is signed or watched on ${label} `
          + 'until they pass; they are tried again every monitor pass');
      }
      return false;
    }
    watch = begin(checked);
    if (failing !== null) {
      console.error(`${label}: start-up checks passed; signing and watching`);
      if (paged) await tell(`${label}: start-up checks passed; signing and watching it from now on`);
      failing = null;
    }
    return true;
  };
  return {
    attempt,
    tick: async (): Promise<boolean> => {
      if (!watch) {
        try {
          if (!(await attempt())) return false;
        } catch (e) {
          fatal(e);
          return false;
        }
      }
      return watch!();
    },
    started: () => watch !== null,
  };
}
