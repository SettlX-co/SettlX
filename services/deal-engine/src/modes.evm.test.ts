import { ethers } from 'ethers';
import { EVM_CHAINS } from '@settlx/shared';
import { normaliseWallet, walletValidForChain } from './modes';

const EVM = ethers.Wallet.createRandom().address;
const G = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';

describe('wallets on every EVM chain of the registry', () => {
  it('accepts an EVM address and refuses a Stellar key on each, and stores the address checksummed', () => {
    for (const c of EVM_CHAINS) {
      expect(walletValidForChain(c.network, EVM)).toBe(true);
      expect(walletValidForChain(c.network, G)).toBe(false);
      expect(normaliseWallet(c.network, EVM.toLowerCase())).toBe(EVM);
    }
  });

  it('still reads the ethereum- and bnb- prefixes as EVM, for chains named before the registry', () => {
    expect(walletValidForChain('ethereum-mainnet', EVM)).toBe(true);
    expect(walletValidForChain('bnb-mainnet', EVM)).toBe(true);
    expect(walletValidForChain('unknown-chain', EVM)).toBe(false);
  });
});
