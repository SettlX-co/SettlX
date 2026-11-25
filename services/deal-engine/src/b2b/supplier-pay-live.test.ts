// The live wiring's escrow reads are bounded: a hung RPC must not stall a release route or a rails pass.
const HOT = '0x' + 'ab'.repeat(20);
let riderOf: () => Promise<unknown> = async () => ({ payee: HOT, outstanding: 0n, nonces: [], amounts: [] });

jest.mock('../accounts/hot-wallet', () => ({ hotWallet: () => ({ address: HOT }) }));
jest.mock('../securex.service', () => ({
  securex: () => ({
    sx: {
      riderOf: () => riderOf(),
      nonceUsed: async () => true,
      carveOut: async () => 500n,
    },
  }),
}));

import { liveSupplierPayDeps } from './supplier-pay-live';

const repo = {} as any;
const redemption = async () => null;

describe("the live supplier payments' chain reads", () => {
  it('read the rider, the release nonce and the carve-out', async () => {
    const d = liveSupplierPayDeps(repo, () => {}, 6, redemption, 50)!;
    await expect(d.carveOut('0x' + '12'.repeat(32), 1)).resolves.toEqual({ payee: HOT, releaseNonceUsed: true, carveOut: 500n });
  });

  it('give up on a read that hangs, so nothing is paid and the caller goes on', async () => {
    riderOf = () => new Promise(() => {});
    const d = liveSupplierPayDeps(repo, () => {}, 6, redemption, 20)!;
    await expect(d.carveOut('0x' + '12'.repeat(32), 1)).rejects.toThrow('timed out');
  });

  it('give up on a redemption read that hangs', async () => {
    const d = liveSupplierPayDeps(repo, () => {}, 6, () => new Promise(() => {}), 20)!;
    await expect(d.redemption('ethereum-sepolia', HOT, 1n, 'r')).rejects.toThrow('timed out');
  });
});
