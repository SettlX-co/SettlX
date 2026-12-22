import { BITCOIN_NETWORKS, BTC, bitcoinNetwork } from '@settlx/shared';

/**
 * Which SecureX mirror a rail row's amount is in, by the network it moves on:
 * mBTC on a Bitcoin network, the USD mirror on every other. Both have 6
 * decimals, so a sum over both looks like a figure and is none: every query
 * that adds base units across deals, deposits or withdrawals names one.
 */
export type MirrorCurrency = 'USD' | 'BTC';

/** Every Bitcoin network of the registry, whether this deployment runs it or not: a row on one is never in USD. */
export const BITCOIN_NETWORK_NAMES: string[] = BITCOIN_NETWORKS.map((n) => n.network);

/** The decimals of an amount that moves on `network`: mBTC's own on Bitcoin, else the USD mirror's (`usdDecimals`). */
export function mirrorDecimalsOn(network: string | null | undefined, usdDecimals: number): number {
  return network && bitcoinNetwork(network) ? BTC.mirrorDecimals : usdDecimals;
}
