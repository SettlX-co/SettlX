import { evmChain, evmTxUrl, isEvmNetwork } from '@settlx/shared';

/**
 * How the app names a rail and links its transactions: every EVM chain from
 * the chain registry (@settlx/shared evm-chains.ts), Stellar here. A chain's
 * name is a proper name and is not translated.
 */
const STELLAR_TX = 'https://stellar.expert/explorer/testnet/tx/';

export function railLabel(network: string): string {
  if (network === 'stellar-testnet') return 'Stellar';
  return evmChain(network)?.label ?? network;
}

/** The explorer page of a transaction on `network`; null on a network the app does not know. */
export function txUrl(network: string, tx: string): string | null {
  if (network === 'stellar-testnet') return `${STELLAR_TX}${tx}`;
  return evmTxUrl(network, tx) ?? null;
}

/** The key of the locale groups that differ by kind of chain: 'evm' for every EVM chain, the network itself otherwise. */
export function railKey(network: string): string {
  return isEvmNetwork(network) ? 'evm' : network;
}

export { isEvmNetwork };
