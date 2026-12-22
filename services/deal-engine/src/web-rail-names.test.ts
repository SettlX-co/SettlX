import { BITCOIN_NETWORKS, EVM_CHAINS, bitcoinNetwork } from '@settlx/shared';
import { BitcoinAdapter } from './rails/bitcoin/adapter';
import { loadWeb } from './web-module.fixture';

const names = loadWeb<{
  railLabel: (n: string) => string; txUrl: (n: string, tx: string) => string | null; railKey: (n: string) => string;
  railKind: (n: string) => 'evm' | 'stellar' | 'bitcoin' | null; isBitcoinNetwork: (n: string) => boolean; isTestNetwork: (n: string) => boolean;
}>('rail-names.ts');

describe('the names of the rails', () => {
  const tx = 'ab'.repeat(32);

  it('names every Bitcoin network and links to the explorer the engine uses', () => {
    for (const n of BITCOIN_NETWORKS) {
      expect(names.railLabel(n.network)).toBe(n.label);
      expect(names.railKind(n.network)).toBe('bitcoin');
      expect(names.railKey(n.network)).toBe('bitcoin');
      expect(names.isTestNetwork(n.network)).toBe(n.testnet);
      const pattern = new BitcoinAdapter(bitcoinNetwork(n.network)!, { runtime: () => null }).explorerTx();
      expect(names.txUrl(n.network, tx)).toBe(pattern === '{tx}' ? null : pattern.replace('{tx}', tx));
    }
  });

  it('says which Bitcoin test network it is: the others share its addresses', () => {
    expect(names.railLabel('bitcoin-testnet')).toBe('Bitcoin Testnet3');
  });

  it('leaves the other rails as they were', () => {
    for (const c of EVM_CHAINS) {
      expect(names.railKind(c.network)).toBe('evm');
      expect(names.railKey(c.network)).toBe('evm');
      expect(names.railLabel(c.network)).toBe(c.label);
      expect(names.isBitcoinNetwork(c.network)).toBe(false);
    }
    expect(names.railKind('stellar-testnet')).toBe('stellar');
    expect(names.railKey('stellar-testnet')).toBe('stellar-testnet');
    expect(names.railLabel('stellar-testnet')).toBe('Stellar');
    expect(names.railKind('unknown')).toBeNull();
    expect(names.txUrl('unknown', tx)).toBeNull();
  });
});
