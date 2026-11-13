import { evmChain, MIRROR_UNITS, type EvmNetwork, type TokenUnits } from '@settlx/shared';
import { assetBalance, stellarRail, type StellarRail } from './stellar';
import { evmOriginId, evmRail, maxPayoutOf, payoutFloat, tokenUnitsOf, type EvmRail } from './evm';
import { stellarOriginId } from './fees';

/**
 * Which rail a network is. Every place that asked "Stellar, or else Sepolia?"
 * asks this instead, so a chain added to the registry (@settlx/shared
 * evm-chains.ts) is handled everywhere at once.
 */
export type Network = 'stellar-testnet' | EvmNetwork;

export type RailRef =
  | { kind: 'stellar'; network: 'stellar-testnet'; rail: StellarRail }
  | { kind: 'evm'; network: EvmNetwork; rail: EvmRail };

const STELLAR_EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/{tx}';
/** A Stellar ledger closes about every 5 s. */
const STELLAR_BLOCK_SECONDS = 5;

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
  const r = railOf(network);
  return r.kind === 'stellar' ? stellarOriginId(r.rail.passphrase) : evmOriginId(r.rail.chainId);
}

/** What the rail's hot wallet can pay now, in mirror units: the Stellar treasury, or the payout contract's float. */
export async function hotBalanceOf(network: string, decimals: number): Promise<bigint> {
  const r = railOf(network);
  return r.kind === 'stellar' ? assetBalance(r.rail, r.rail.treasury.publicKey(), decimals) : payoutFloat(r.rail);
}

/** The most one payment may take on the rail, in mirror units; null where there is no cap (Stellar). */
export async function maxPerWithdrawalOf(network: string): Promise<bigint | null> {
  const r = railOf(network);
  return r.kind === 'evm' ? maxPayoutOf(r.rail) : null;
}

/** How mirror amounts map to the rail's token: its decimals on an EVM chain; the identity on Stellar. */
export async function railUnitsOf(network: string): Promise<TokenUnits> {
  const r = railOf(network);
  return r.kind === 'evm' ? tokenUnitsOf(r.rail) : MIRROR_UNITS;
}

/** Average block time, for ETAs. From the registry, so a row on a chain no longer configured still reads. */
export function blockSecondsOf(network: string): number {
  return evmChain(network)?.blockSeconds ?? STELLAR_BLOCK_SECONDS;
}

export interface RailDescription {
  network: string;
  kind: 'evm' | 'stellar';
  label: string;
  testnet: boolean;
  /** `{tx}` is replaced by a transaction hash. */
  explorerTx: string;
  chainId?: number;
  /** The token's decimals, where known. */
  decimals?: number;
}

/** What the app is told about a rail besides its contracts. */
export function railDescription(network: string, decimals?: number): RailDescription {
  if (network === 'stellar-testnet') {
    return { network, kind: 'stellar', label: 'Stellar', testnet: true, explorerTx: STELLAR_EXPLORER_TX };
  }
  const c = evmChain(network);
  if (!c) throw new Error(`${network} is not a rail`);
  return {
    network, kind: 'evm', label: c.label, testnet: c.testnet, explorerTx: c.explorerTx, chainId: c.chainId,
    ...(decimals === undefined ? {} : { decimals }),
  };
}
