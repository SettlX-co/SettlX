import { ethers } from 'ethers';
import { collectedFrom, hotWalletFor, hotWalletSendPending, transferFromHot, type HotWallet } from './hot-wallet';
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

describe('a hot-wallet send that fails before it is broadcast', () => {
  // As ethers' NonceManager: the counter moves on when the send starts, whether or not it is broadcast.
  function wallet(failures: number) {
    const events: string[] = [];
    let delta = 0;
    let left = failures;
    const runner = { reset: () => { delta = 0; events.push('reset'); } };
    const hw = {
      address: '0x' + 'a1'.repeat(20),
      chainId: 90210,
      token: {
        runner,
        transfer: async () => {
          const nonce = 7 + delta++;
          await new Promise((r) => setTimeout(r, 5));
          if (left-- > 0) { events.push(`refused ${nonce}`); throw new Error('estimate refused'); }
          events.push(`sent ${nonce}`);
          return { hash: `0x${nonce}` };
        },
      },
      provider: { getTransactionReceipt: async () => ({ status: 1 }) },
    } as unknown as HotWallet;
    return { hw, events };
  }

  it('gives its nonce back, so the next send takes it rather than leaving a gap', async () => {
    const { hw, events } = wallet(1);
    await expect(transferFromHot(hw, '0x' + 'b1'.repeat(20), 1n)).rejects.toThrow(/estimate refused/);
    expect(await transferFromHot(hw, '0x' + 'b1'.repeat(20), 1n)).toBe('0x7');
    expect(events).toEqual(['refused 7', 'reset', 'sent 7']);
  });

  it('gives it back inside the queue, before a send already waiting starts', async () => {
    const { hw, events } = wallet(1);
    const [a, b] = await Promise.allSettled([transferFromHot(hw, '0x' + 'b1'.repeat(20), 1n), transferFromHot(hw, '0x' + 'b2'.repeat(20), 2n)]);
    expect(a.status).toBe('rejected');
    expect(b).toEqual({ status: 'fulfilled', value: '0x7' });
    expect(events).toEqual(['refused 7', 'reset', 'sent 7']);
  });

  it('keeps the counter when the send goes through', async () => {
    const { hw, events } = wallet(0);
    await transferFromHot(hw, '0x' + 'b1'.repeat(20), 1n);
    expect(events).toEqual(['sent 7']);
  });
});

describe('what the back-to-back sweep asks of the hot wallet', () => {
  it('answers each collected transfer with the block it was mined in', async () => {
    const asked: unknown[][] = [];
    const hw = {
      address: '0x' + 'a1'.repeat(20),
      provider: { send: async (method: string) => { asked.push([method]); return '0x4e'; } },
      token: {
        filters: { Transfer: () => ({}) },
        queryFilter: async (_f: unknown, from: unknown, to: unknown) => { asked.push([from, to]); return [{ transactionHash: '0xt', index: 3, blockNumber: 77, args: ['0xa', '0xb', 5n] }]; },
      },
    } as unknown as HotWallet;
    expect(await collectedFrom(hw, '0xa')).toEqual([{ ref: '0xt:3', tx: '0xt', amount: 5n, block: 77 }]);
    // Up to the head the node says now, never 'latest': ethers would answer a repeated read from its cache.
    expect(asked).toEqual([['eth_blockNumber'], [0, 78]]);
  });

  it('a send is pending while the pending nonce is above the latest', async () => {
    const at = (pending: number, latest: number) => ({
      address: '0x' + 'a1'.repeat(20),
      provider: { getTransactionCount: async (_a: string, tag: string) => (tag === 'pending' ? pending : latest) },
    } as unknown as HotWallet);
    expect(await hotWalletSendPending(at(8, 7))).toBe(true);
    expect(await hotWalletSendPending(at(7, 7))).toBe(false);
  });
});
