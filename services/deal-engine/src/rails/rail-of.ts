import { BITCOIN_NETWORKS, EVM_CHAINS, type EvmNetwork, type TokenUnits } from '@settlx/shared';
import { stellarRail, type StellarRail } from './stellar';
import { evmRail, type EvmRail } from './evm';
import { EvmAdapter } from './evm-adapter';
import { STELLAR_BLOCK_SECONDS, StellarAdapter } from './stellar-adapter';
import { BitcoinAdapter, currentBitcoinRuntime, type FeeSource } from './bitcoin/adapter';
import type { BitcoinMinimum } from './bitcoin/minimum';
import { availableRailAdapters, configuredRail, knownRail, railFor, registerRail, type Network, type RailDescription } from './rail';

export { availableRailAdapters, configuredRail, knownRail, railAdaptersOf, railCurrency, railFor, registerRail } from './rail';
export type { KnownNetwork, Network, RailAdapter, RailDescription, RailKind } from './rail';

/**
 * Which rail a network is. Every place that asked "Stellar, or else Sepolia?"
 * asks the rail's adapter (rail.ts) instead, so a chain added to the registry
 * (@settlx/shared evm-chains.ts) is handled everywhere at once. The adapters
 * of the kinds that exist today are registered here: the EVM chains in
 * registry order, Ethereum Sepolia first (it is the default chain wherever one
 * is picked), then Stellar, then the Bitcoin networks (rails/bitcoin/adapter.ts:
 * each configured only while RAILS_BITCOIN_* and SECUREX_BTC_TOKEN name it; a
 * BTC rail, offered to a deal in BTC only, see rail.ts railAdaptersOf).
 */
for (const chain of EVM_CHAINS) {
  const adapter = new EvmAdapter(chain);
  registerRail(adapter, () => adapter.configured());
}
{
  const stellar = new StellarAdapter();
  registerRail(stellar, () => stellar.configured());
}
for (const entry of BITCOIN_NETWORKS) {
  const adapter = new BitcoinAdapter(entry, { runtime: () => currentBitcoinRuntime() });
  registerRail(adapter, () => adapter.configured());
}

export type RailRef =
  | { kind: 'stellar'; network: 'stellar-testnet'; rail: StellarRail }
  | { kind: 'evm'; network: EvmNetwork; rail: EvmRail };

/**
 * The configured rail of `network`, typed by kind, for code that needs the
 * rail's own objects. Found through the registry: throws, naming it, when this
 * deployment has none, and names a kind that has no `RailRef` variant.
 */
export function railOf(network: string): RailRef {
  const adapter = railFor(network);
  if (adapter.kind === 'stellar') return { kind: 'stellar', network: 'stellar-testnet', rail: stellarRail()! };
  if (adapter.kind === 'evm') {
    const rail = evmRail(network)!;
    return { kind: 'evm', network: rail.network, rail };
  }
  throw new Error(`${network} is a ${adapter.kind} rail, which has no typed rail reference`);
}

/** The Issuer's bucket for the rail's chain: the Stellar passphrase's, or the EVM chain id's. */
export function originOf(network: string): string {
  return railFor(network).originId();
}

/** The Issuer's backing reads of a relay: the default (USD) mirror's, and another token's through `withToken`. */
export interface BackingReader { backing(origin: string): Promise<bigint>; withToken(token: string): { backing(origin: string): Promise<bigint> } }

/**
 * The Issuer's backing of a rail's origin, in the token the rail mints: the
 * USD mirror for Stellar and the EVM chains, mBTC for Bitcoin. The Issuer
 * keeps backing per (token, origin): read in the USD mirror, a Bitcoin origin
 * would always say 0, and a rail limit or a reserve check would read nothing
 * minted on it.
 */
export function railBackingOf(sx: BackingReader, network: string): Promise<bigint> {
  const token = railFor(network).mirrorToken?.();
  return (token ? sx.withToken(token) : sx).backing(originOf(network));
}

/** The Bitcoin rail of `network` as this deployment runs it, or null. */
function bitcoinRail(network: string): BitcoinAdapter | null {
  const a = configuredRail(network);
  return a instanceof BitcoinAdapter ? a : null;
}

/** The mBTC mirror (SECUREX_BTC_TOKEN, bitcoin/mirror.ts recordedBtcMirror) of the Bitcoin rail of `network`; null while that rail does not run here. */
export function btcMirrorOn(network: string | null): string | null {
  return network ? bitcoinRail(network)?.mirrorToken() ?? null : null;
}

/** The mBTC mirror of whichever Bitcoin rail runs here (one at most); null with none. For the overviews: a deal's own comes from its chain (btcMirrorOn). */
export function runningBtcMirror(): string | null {
  const rail = availableRailAdapters().find((a): a is BitcoinAdapter => a instanceof BitcoinAdapter);
  return rail?.mirrorToken() ?? null;
}

/** Why a wallet stamped on a deal can never be paid on a Bitcoin network (BitcoinAdapter.destinationRefusal); throws with no such rail here. */
export async function bitcoinWalletRefusal(network: string, address: string): Promise<string | null> {
  const rail = bitcoinRail(network);
  if (!rail) throw new Error(`this deployment has no ${network} rail`);
  return rail.destinationRefusal(address);
}

/**
 * The least a payout to an address can be on a Bitcoin network now (BitcoinAdapter.minimumPayout), for one request: the
 * explorer is verified once for all it asks. The answer throws with no such rail here, or no quote.
 */
export function bitcoinMinimumsOn(network: string): (address: string) => Promise<BitcoinMinimum> {
  const one = bitcoinRailForOnePass(network);
  return async (address) => {
    if (!one) throw new Error(`this deployment has no ${network} rail`);
    return one.rail.minimumPayout(address, one.fees);
  };
}

/** What publicWalletReceives asks of a Bitcoin network, for a payout of `gross`; null for any other network, or with no such rail here. */
export function bitcoinReceives(network: string, gross?: bigint, fees?: FeeSource): ((address: string) => Promise<boolean | null>) | null {
  const rail = bitcoinRail(network);
  return rail ? (address) => rail.canPay(address, gross, fees) : null;
}

/** The Bitcoin rail of `network` for one pass or request: every question it is asked shares one verified explorer view (adapter.ts feesForOnePass). Null with no such rail here. */
export function bitcoinRailForOnePass(network: string): { rail: BitcoinAdapter; fees: FeeSource } | null {
  const rail = bitcoinRail(network);
  return rail && { rail, fees: rail.feesForOnePass() };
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

