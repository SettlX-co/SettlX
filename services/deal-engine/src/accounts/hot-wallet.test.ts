import { ethers } from 'ethers';
import { hotWalletFor, type HotWallet } from './hot-wallet';
it('the hot wallet in another token keeps its address and its signer', async () => {
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:9', 90210, { staticNetwork: true });
  const signer = new ethers.NonceManager(new ethers.Wallet(ethers.Wallet.createRandom().privateKey, provider));
  const usdc = '0x0000000000000000000000000000000000000002';
  const eur = '0x0000000000000000000000000000000000000004';
  const hw: HotWallet = { address: await signer.getAddress(), token: new ethers.Contract(usdc, [], signer), provider, chainId: 90210 };
  const e = hotWalletFor(hw, eur);
  expect(await e.token.getAddress()).toBe(eur);
  expect(e.token.runner).toBe(signer);
  expect(e.address).toBe(hw.address);
  provider.destroy();
});
