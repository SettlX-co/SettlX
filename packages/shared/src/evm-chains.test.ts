import { EVM_CHAINS, evmChain, evmChainById, evmTxUrl, isEvmNetwork } from './evm-chains';

describe('the EVM chain registry', () => {
  it('names every chain once: network, chain id and env prefix are each unique', () => {
    for (const k of ['network', 'chainId', 'envPrefix'] as const) {
      const values = EVM_CHAINS.map((c) => c[k]);
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it('holds only well-formed entries', () => {
    for (const c of EVM_CHAINS) {
      expect(c.network).toMatch(/^[a-z0-9]+(-[a-z0-9]+)+$/);
      expect(c.network).not.toBe('stellar-testnet');
      expect(c.envPrefix).toMatch(/^[A-Z][A-Z0-9_]*[A-Z0-9]$/);
      expect(c.label.length).toBeGreaterThan(0);
      expect(Number.isSafeInteger(c.chainId) && c.chainId > 0).toBe(true);
      expect(Number.isSafeInteger(c.confirmations) && c.confirmations >= 1).toBe(true);
      expect(Number.isSafeInteger(c.maxRange) && c.maxRange >= 100).toBe(true);
      expect(c.blockSeconds).toBeGreaterThan(0);
      expect(c.gasTopUp).toMatch(/^\d+(\.\d{1,18})?$/);
      expect(Number(c.gasTopUp)).toBeGreaterThan(0);
      expect(c.explorerTx).toMatch(/^https:\/\/[^{}]+\{tx\}$/);
      expect(c.publicRpc).toMatch(/^https:\/\//);
      expect(c.nativeSymbol).toMatch(/^[A-Z]{2,5}$/);
    }
  });

  it('keeps Ethereum Sepolia first and exactly as the running devnet knows it', () => {
    expect(EVM_CHAINS[0].network).toBe('ethereum-sepolia');
    expect(evmChain('ethereum-sepolia')).toEqual({
      network: 'ethereum-sepolia', label: 'Ethereum Sepolia', chainId: 11155111, envPrefix: 'SEPOLIA', testnet: true,
      confirmations: 3, maxRange: 1000, blockSeconds: 12, gasTopUp: '0.006',
      explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', nativeSymbol: 'ETH',
      publicRpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    });
  });

  it('looks chains up by network and by chain id, and knows nothing else', () => {
    expect(evmChainById(11155111)?.network).toBe('ethereum-sepolia');
    expect(evmChainById(11155111n)?.network).toBe('ethereum-sepolia');
    expect(evmChainById('11155111')?.network).toBe('ethereum-sepolia');
    expect(evmChainById(1)).toBeUndefined();
    expect(evmChain('stellar-testnet')).toBeUndefined();
    expect(isEvmNetwork('ethereum-sepolia')).toBe(true);
    expect(isEvmNetwork('stellar-testnet')).toBe(false);
    expect(isEvmNetwork('ethereum-mainnet')).toBe(false);
  });

  it('links a transaction to its explorer', () => {
    expect(evmTxUrl('ethereum-sepolia', '0xabc')).toBe('https://sepolia.etherscan.io/tx/0xabc');
    expect(evmTxUrl('stellar-testnet', '0xabc')).toBeUndefined();
  });
});
