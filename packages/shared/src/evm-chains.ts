/**
 * The EVM chains SecureX takes money in from and pays it out to: one entry
 * per chain, read by the deal-engine, the co-signer and the web app, so a
 * chain is added here once and nowhere else.
 *
 * A chain is ON where its environment is complete (the deal-engine's
 * RAILS_<envPrefix>_KEY, _RPC, _ESCROW, _PAYOUT and _TOKEN; the co-signer's
 * <envPrefix>_RPC and the rest of its block): an entry with no environment
 * is simply not offered. The token and its decimals are not here: the token
 * comes from each chain's environment and its decimals from the token itself.
 *
 * `network` is stored in the database (deposits, withdrawals, vaults, rail
 * cursors): never rename one. Ethereum Sepolia keeps the id and the env
 * prefix it had before this registry existed, and stays first: it is the
 * default chain wherever one is picked.
 */
export interface EvmChainEntry {
  /** The rail id, stable, stored in the database. */
  network: string;
  /** What the app shows. */
  label: string;
  /** EIP-155 chain id. */
  chainId: number;
  /** The env prefix: the deal-engine reads RAILS_<envPrefix>_*, the co-signer <envPrefix>_*. */
  envPrefix: string;
  /** A test network: short devnet delays, faucet and test-token helpers are allowed. */
  testnet: boolean;
  /** Blocks before a deposit is credited (the deal-engine's RAILS_<envPrefix>_CONFIRMATIONS overrides it). */
  confirmations: number;
  /** The widest eth_getLogs window asked for: public RPCs refuse wider ones. */
  maxRange: number;
  /** Average block time in seconds, for the deposit and withdrawal ETAs users see. */
  blockSeconds: number;
  /**
   * Native token sent to a per-deposit receiving address before it forwards
   * the deposit, as a decimal string of the chain's native token (18 places);
   * sent when the address holds less than half of it.
   */
  gasTopUp: string;
  /** Block-explorer URL of a transaction; `{tx}` is replaced by its hash. */
  explorerTx: string;
  /** The chain's native token: ETH, BNB, AVAX, POL. */
  nativeSymbol: string;
  /** A public RPC, offered to a user's wallet that does not know the chain (wallet_addEthereumChain). The services never use it. */
  publicRpc: string;
}

export const EVM_CHAINS = [
  {
    network: 'ethereum-sepolia', label: 'Ethereum Sepolia', chainId: 11155111, envPrefix: 'SEPOLIA', testnet: true,
    confirmations: 3, maxRange: 1000, blockSeconds: 12, gasTopUp: '0.006',
    explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://ethereum-sepolia-rpc.publicnode.com',
  },
  {
    network: 'base-sepolia', label: 'Base Sepolia', chainId: 84532, envPrefix: 'BASE_SEPOLIA', testnet: true,
    confirmations: 10, maxRange: 1000, blockSeconds: 2, gasTopUp: '0.0004',
    explorerTx: 'https://sepolia.basescan.org/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://sepolia.base.org',
  },
  {
    network: 'arbitrum-sepolia', label: 'Arbitrum Sepolia', chainId: 421614, envPrefix: 'ARBITRUM_SEPOLIA', testnet: true,
    confirmations: 20, maxRange: 2000, blockSeconds: 0.25, gasTopUp: '0.0004',
    explorerTx: 'https://sepolia.arbiscan.io/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://sepolia-rollup.arbitrum.io/rpc',
  },
  {
    network: 'optimism-sepolia', label: 'OP Sepolia', chainId: 11155420, envPrefix: 'OPTIMISM_SEPOLIA', testnet: true,
    confirmations: 10, maxRange: 1000, blockSeconds: 2, gasTopUp: '0.0004',
    explorerTx: 'https://sepolia-optimism.etherscan.io/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://sepolia.optimism.io',
  },
  {
    // The public C-Chain RPC caps eth_getLogs at 2048 blocks.
    network: 'avalanche-fuji', label: 'Avalanche Fuji', chainId: 43113, envPrefix: 'AVALANCHE_FUJI', testnet: true,
    confirmations: 3, maxRange: 2000, blockSeconds: 2, gasTopUp: '0.05',
    explorerTx: 'https://testnet.snowtrace.io/tx/{tx}', nativeSymbol: 'AVAX',
    publicRpc: 'https://api.avax-test.network/ext/bc/C/rpc',
  },
  {
    // Amoy reorganises more often than the others: deeper confirmations.
    network: 'polygon-amoy', label: 'Polygon Amoy', chainId: 80002, envPrefix: 'POLYGON_AMOY', testnet: true,
    confirmations: 32, maxRange: 1000, blockSeconds: 2, gasTopUp: '0.05',
    explorerTx: 'https://amoy.polygonscan.com/tx/{tx}', nativeSymbol: 'POL',
    publicRpc: 'https://rpc-amoy.polygon.technology',
  },
  {
    // No Circle USDC here: SettlX's own test token, given 18 decimals on purpose, as Binance-Peg USDC has on mainnet.
    network: 'bnb-testnet', label: 'BNB Smart Chain Testnet', chainId: 97, envPrefix: 'BNB_TESTNET', testnet: true,
    confirmations: 15, maxRange: 1000, blockSeconds: 1, gasTopUp: '0.002',
    explorerTx: 'https://testnet.bscscan.com/tx/{tx}', nativeSymbol: 'BNB',
    publicRpc: 'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  },
] as const satisfies readonly EvmChainEntry[];

/** The network id of an EVM chain in the registry. */
export type EvmNetwork = (typeof EVM_CHAINS)[number]['network'];

export function evmChain(network: string): EvmChainEntry | undefined {
  return EVM_CHAINS.find((c) => c.network === network);
}

/** The chain with this EIP-155 id (a number, a bigint, or its decimal string, as payloads carry it). */
export function evmChainById(chainId: number | bigint | string): EvmChainEntry | undefined {
  const id = Number(chainId);
  return EVM_CHAINS.find((c) => c.chainId === id);
}

export function isEvmNetwork(network: string): network is EvmNetwork {
  return evmChain(network) !== undefined;
}

/** The explorer page of transaction `tx` on `network`; undefined off the registry. */
export function evmTxUrl(network: string, tx: string): string | undefined {
  return evmChain(network)?.explorerTx.replace('{tx}', tx);
}
