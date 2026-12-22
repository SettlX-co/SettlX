import { bitcoinNetwork, evmChain, evmTxUrl, isEvmNetwork } from '@settlx/shared';

/**
 * How the app names a rail and links its transactions: every EVM chain from
 * the chain registry (@settlx/shared evm-chains.ts), every Bitcoin network from
 * its own (bitcoin.ts), Stellar here. A chain's name is a proper name and is
 * not translated.
 */
const STELLAR_TX = 'https://stellar.expert/explorer/testnet/tx/';

/** The explorer page of a Bitcoin transaction, the one the engine names (rails/bitcoin/adapter.ts); a local regtest has none. */
const BITCOIN_TX: Record<string, string> = {
  bitcoin: 'https://mempool.space/tx/',
  'bitcoin-testnet': 'https://mempool.space/testnet/tx/',
};

export type RailKind = 'evm' | 'stellar' | 'bitcoin';

/** The kind of a rail by its network, as its description says it (RailInfo.kind): for a screen that has only the name. */
export function railKind(network: string): RailKind | null {
  if (isEvmNetwork(network)) return 'evm';
  if (network === 'stellar-testnet') return 'stellar';
  return bitcoinNetwork(network) ? 'bitcoin' : null;
}

export function isBitcoinNetwork(network: string): boolean {
  return !!bitcoinNetwork(network);
}

/** A Bitcoin network whose coins are worth nothing. The other rails say it in their name. */
export function isTestNetwork(network: string): boolean {
  return bitcoinNetwork(network)?.testnet ?? false;
}

export function railLabel(network: string): string {
  if (network === 'stellar-testnet') return 'Stellar';
  return evmChain(network)?.label ?? bitcoinNetwork(network)?.label ?? network;
}

/** The explorer page of a transaction on `network`; null on a network the app does not know, or that has none. */
export function txUrl(network: string, tx: string): string | null {
  if (network === 'stellar-testnet') return `${STELLAR_TX}${tx}`;
  if (BITCOIN_TX[network]) return `${BITCOIN_TX[network]}${tx}`;
  return evmTxUrl(network, tx) ?? null;
}

/** The key of the locale groups that differ by kind of chain: 'evm' for every EVM chain, 'bitcoin' for every Bitcoin network, the network itself otherwise. */
export function railKey(network: string): string {
  const kind = railKind(network);
  return kind === 'evm' || kind === 'bitcoin' ? kind : network;
}

export { isEvmNetwork };
