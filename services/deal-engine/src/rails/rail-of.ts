import { EVM_CHAINS, type EvmNetwork, type TokenUnits } from '@settlx/shared';
import { stellarRail, type StellarRail } from './stellar';
import { evmRail, type EvmRail } from './evm';
import { EvmAdapter } from './evm-adapter';
import { STELLAR_BLOCK_SECONDS, StellarAdapter } from './stellar-adapter';
import { availableRailAdapters, knownRail, railFor, registerRail, type Network, type RailDescription } from './rail';

export { availableRailAdapters, configuredRail, knownRail, railFor, registerRail } from './rail';
export type { KnownNetwork, Network, RailAdapter, RailDescription, RailKind } from './rail';

/**
 * Which rail a network is. Every place that asked "Stellar, or else Sepolia?"
 * asks the rail's adapter (rail.ts) instead, so a chain added to the registry
 * (@settlx/shared evm-chains.ts) is handled everywhere at once. The adapters
 * of the kinds that exist today are registered here: the EVM chains in
 * registry order, Ethereum Sepolia first (it is the default chain wherever one
 * is picked), then Stellar.
 */
for (const chain of EVM_CHAINS) {
  const adapter = new EvmAdapter(chain);
  registerRail(adapter, () => adapter.configured());
}
{
  const stellar = new StellarAdapter();
  registerRail(stellar, () => stellar.configured());
}

export type RailRef =
  | { kind: 'stellar'; network: 'stellar-testnet'; rail: StellarRail }
  | { kind: 'evm'; network: EvmNetwork; rail: EvmRail };

/** The configured rail of `network`; throws, naming it, when this deployment has none. */
export function railOf(network: string): RailRef {
  if (network === 'stellar-testnet') {
    const rail = stellarRail();
    if (rail) return { kind: 'stellar', network, rail };
  } else {
    const rail = evmRail(network);
    if (rail) return { kind: 'evm', network: rail.network, rail };
  }
  throw new Error(`this deployment has no ${network} rail`);
}

/** The Issuer's bucket for the rail's chain: the Stellar passphrase's, or the EVM chain id's. */
export function originOf(network: string): string {
  return railFor(network).originId();
}

/** What the rail's hot wallet can pay now, in mirror units: the Stellar treasury, or the payout contract's float. */
export async function hotBalanceOf(network: string, decimals: number): Promise<bigint> {
  return railFor(network).hotBalance(decimals);
}

/** The most one payment may take on the rail, in mirror units; null where there is no cap (Stellar). */
export async function maxPerWithdrawalOf(network: string): Promise<bigint | null> {
  return railFor(network).maxPerWithdrawal();
}

/** How mirror amounts map to the rail's token: its decimals on an EVM chain; the identity on Stellar. */
export async function railUnitsOf(network: string): Promise<TokenUnits> {
  return railFor(network).units();
}

/** Average block time, for ETAs. From the registry, so a row on a chain no longer configured still reads. */
export function blockSecondsOf(network: string): number {
  return knownRail(network)?.blockSeconds() ?? STELLAR_BLOCK_SECONDS;
}

/** What the app is told about a rail besides its contracts. */
export function railDescription(network: string, decimals?: number): RailDescription {
  const rail = knownRail(network);
  if (!rail) throw new Error(`${network} is not a rail`);
  return rail.describe(decimals);
}

/** The networks this deployment runs, in the adapters' registration order. */
export function runningNetworks(): Network[] {
  return availableRailAdapters().map((a) => a.network);
}
