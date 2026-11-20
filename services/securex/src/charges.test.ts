import { ethers } from 'ethers';
import { ESCROW_ABI } from './abi';
import { findCharge, type ChargeReader } from './charges';

const escrow = ethers.getAddress('0x' + 'ee'.repeat(20));
const other = ethers.getAddress('0x' + 'dd'.repeat(20));
const seat = ethers.getAddress('0x' + 'aa'.repeat(20));
const dealId = ethers.id('deal');
const iface = new ethers.Interface(ESCROW_ABI as unknown as string[]);
const charge = (deal: string, amount: bigint, nonce: bigint) => iface.encodeFunctionData('chargeBuffer', [deal, seat, amount, nonce, ['0x', '0x']]);

/** A node holding these transactions, each behind a BufferCharged(dealId) log unless `logged` says otherwise. */
function node(txs: Array<{ hash: string; to: string | null; data: string; logged?: boolean; removed?: boolean }>, known = true) {
  const asked: unknown[] = [];
  const chain: ChargeReader = {
    getLogs: async (filter) => {
      asked.push(filter);
      return txs.filter((t) => t.logged !== false).map((t) => ({ transactionHash: t.hash, removed: !!t.removed })) as any;
    },
    getTransaction: async (hash) => {
      const t = txs.find((x) => x.hash === hash);
      return known && t ? ({ hash, to: t.to, data: t.data } as any) : null;
    },
  };
  return { chain, asked };
}

describe('the charge of a nonce, read from the chain', () => {
  it("asks for the deal's BufferCharged logs on the escrow and decodes the call carrying the nonce", async () => {
    const n = node([
      { hash: '0x01', to: escrow, data: charge(dealId, 450_000_000n, 1002n) },
      { hash: '0x02', to: escrow, data: charge(dealId, 600_000_000n, 1102n) },
    ]);
    expect(await findCharge(n.chain, escrow, dealId, 1102n)).toEqual({ to: seat, amount: 600_000_000n, txHash: '0x02' });
    expect(await findCharge(n.chain, escrow, dealId, 1002n)).toEqual({ to: seat, amount: 450_000_000n, txHash: '0x01' });
    expect(n.asked[0]).toEqual({
      address: escrow, topics: [iface.getEvent('BufferCharged')!.topicHash, dealId], fromBlock: 0, toBlock: 'latest',
    });
  });

  it('is null when no charge carries the nonce, never another nonce\'s or another deal\'s amount', async () => {
    const n = node([
      { hash: '0x01', to: escrow, data: charge(dealId, 450_000_000n, 1002n) },
      { hash: '0x02', to: escrow, data: charge(ethers.id('other deal'), 600_000_000n, 1102n) },
    ]);
    expect(await findCharge(n.chain, escrow, dealId, 1102n)).toBeNull();
    expect(await findCharge(node([]).chain, escrow, dealId, 1002n)).toBeNull();
  });

  it('does not attribute a charge sent through another contract, nor calldata that is not a chargeBuffer, nor a removed log', async () => {
    const n = node([
      { hash: '0x01', to: other, data: charge(dealId, 450_000_000n, 1002n) },
      { hash: '0x02', to: escrow, data: iface.encodeFunctionData('release', [dealId, seat, 1n, 1002n, []]) },
      { hash: '0x03', to: escrow, data: '0xdeadbeef' },
      { hash: '0x04', to: escrow, data: charge(dealId, 450_000_000n, 1002n), removed: true },
    ]);
    expect(await findCharge(n.chain, escrow, dealId, 1002n)).toBeNull();
  });

  it('throws when the node does not know a transaction behind a log', async () => {
    const n = node([{ hash: '0x01', to: escrow, data: charge(dealId, 450_000_000n, 1002n) }], false);
    await expect(findCharge(n.chain, escrow, dealId, 1002n)).rejects.toThrow(/not known/);
  });
});
