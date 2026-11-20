import { blockSecondsOf, railDescription } from './rail-of';

const SEPOLIA_ENV = {
  RAILS_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_SEPOLIA_RPC: 'http://127.0.0.1:1',
  RAILS_SEPOLIA_ESCROW: '0x' + '22'.repeat(20), RAILS_SEPOLIA_PAYOUT: '0x' + '33'.repeat(20), RAILS_SEPOLIA_TOKEN: '0x' + '44'.repeat(20),
};

describe('what the app is told about a rail', () => {
  it('describes Sepolia from the registry, and Stellar as before', () => {
    expect(railDescription('ethereum-sepolia', 6)).toEqual({
      network: 'ethereum-sepolia', kind: 'evm', label: 'Ethereum Sepolia', testnet: true,
      explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', chainId: 11155111, decimals: 6,
    });
    expect(railDescription('stellar-testnet')).toEqual({
      network: 'stellar-testnet', kind: 'stellar', label: 'Stellar', testnet: true,
      explorerTx: 'https://stellar.expert/explorer/testnet/tx/{tx}',
    });
    expect(() => railDescription('base-mainnet')).toThrow('base-mainnet is not a rail');
  });

  it('gives Sepolia its 12 s blocks and Stellar its 5 s ledgers, whether the rail is configured or not', () => {
    expect(blockSecondsOf('ethereum-sepolia')).toBe(12);
    expect(blockSecondsOf('stellar-testnet')).toBe(5);
  });
});

describe('railOf', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  /** A fresh module registry, so the rails are built from the environment set by the test. */
  const fresh = () => {
    let mod!: typeof import('./rail-of');
    jest.isolateModules(() => { mod = require('./rail-of'); });
    return mod;
  };
  const clearRails = () => { for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_')) delete process.env[k]; };

  it('names a rail this deployment does not run', () => {
    clearRails();
    const { railOf } = fresh();
    expect(() => railOf('ethereum-sepolia')).toThrow('this deployment has no ethereum-sepolia rail');
    expect(() => railOf('stellar-testnet')).toThrow('this deployment has no stellar-testnet rail');
    expect(() => railOf('base-mainnet')).toThrow('this deployment has no base-mainnet rail');
  });

  it('finds a configured EVM rail by its network, and its origin is its chain id', () => {
    clearRails();
    Object.assign(process.env, SEPOLIA_ENV);
    const { railOf, originOf } = fresh();
    expect(railOf('ethereum-sepolia')).toMatchObject({ kind: 'evm', network: 'ethereum-sepolia' });
    expect(originOf('ethereum-sepolia')).toBe('0x' + '0'.repeat(58) + 'aa36a7');
  });
});
