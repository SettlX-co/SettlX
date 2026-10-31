import { ethers } from 'ethers';
import { connect } from './escrow';

const at = (n: number) => ethers.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const provider = new ethers.JsonRpcProvider('http://127.0.0.1:9', 90210, { staticNetwork: true });
afterAll(() => provider.destroy());
const cfg = { rpcUrl: '', escrow: at(1), token: at(2), issuer: at(3), registrarKey: ethers.Wallet.createRandom().privateKey, chainId: 90210, provider };

it('a token view keeps the escrow and changes only the token', () => {
  const sx = connect(cfg);
  const eur = sx.withToken(at(4));
  expect(eur.tokenAddress).toBe(at(4));
  expect(eur.escrowAddress).toBe(at(1));
  expect(sx.tokenAddress).toBe(at(2));
});
it('a view of a view is a view of the client', () => {
  expect(connect(cfg).withToken(at(4)).withToken(at(2)).tokenAddress).toBe(at(2));
});
