import { ethers } from 'ethers';
import { connect } from './escrow';
import { ESCROW_ABI } from './abi';
import { RiderTableError, riderTableHash } from './typed-data';

/**
 * The client's rider calls against a node that answers reads from a table and
 * records each raw transaction sent, so what reaches the chain (selector,
 * argument order, gas limit) is read back from the signed bytes.
 */
const iface = new ethers.Interface(ESCROW_ABI);
const at = (n: number) => ethers.getAddress(`0x${n.toString(16).padStart(40, '0')}`);

class FakeNode extends ethers.JsonRpcProvider {
  sent: string[] = [];
  calls: { to: string; data: string }[] = [];
  answer: (data: string) => string = () => '0x';
  async send(method: string, params: any[]): Promise<any> {
    switch (method) {
      case 'eth_chainId': return '0x160c2';
      case 'eth_blockNumber': return '0x10';
      case 'eth_getTransactionCount': return '0x0';
      case 'eth_gasPrice': return '0x0';
      case 'eth_maxPriorityFeePerGas': return '0x0';
      case 'eth_getBlockByNumber': return {
        hash: ethers.id('block'), parentHash: ethers.ZeroHash, number: '0x10', timestamp: '0x1', nonce: '0x0000000000000000',
        difficulty: '0x0', gasLimit: '0x1000000', gasUsed: '0x0', miner: at(9), extraData: '0x', baseFeePerGas: '0x0',
        transactions: [],
      };
      case 'eth_sendRawTransaction': this.sent.push(params[0]); return ethers.keccak256(params[0]);
      case 'eth_getTransactionReceipt': return {
        transactionHash: params[0], transactionIndex: '0x0', blockHash: ethers.id('block'), blockNumber: '0x11',
        from: at(9), to: at(1), contractAddress: null, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x0',
        logs: [], logsBloom: `0x${'00'.repeat(256)}`, type: '0x0', status: '0x1',
      };
      case 'eth_call': this.calls.push(params[0]); return this.answer(params[0].data);
      default: throw new Error(`unexpected ${method}`);
    }
  }
}

let node: FakeNode;
beforeEach(() => { node = new FakeNode('http://127.0.0.1:9', 90210, { staticNetwork: true }); });
afterEach(() => node.destroy());

const ESCROW = at(1);
const client = () => connect({
  rpcUrl: '', escrow: ESCROW, token: at(2), registrarKey: ethers.Wallet.createRandom().privateKey, chainId: 90210,
  provider: node, receiptTimeoutMs: 10,
});
const dealId = ethers.id('deal');
const payee = at(7);
const sig = '0x' + '11'.repeat(65);

describe('setRider', () => {
  it('sends the rider with its arguments in the contract order and gas for each entry', async () => {
    const out = await client().setRider(dealId, payee, [101n, 102n], [5n, 7n], 1n, sig);
    expect(node.sent).toHaveLength(1);
    const tx = ethers.Transaction.from(node.sent[0]);
    expect(tx.to).toBe(ESCROW);
    expect(tx.gasLimit).toBe(320_000n);
    const args = iface.decodeFunctionData('setRider', tx.data);
    expect(args[0]).toBe(dealId);
    expect(args[1]).toBe(payee);
    expect([...args[2]]).toEqual([101n, 102n]);
    expect([...args[3]]).toEqual([5n, 7n]);
    expect(args[4]).toBe(1n);
    expect(args[5]).toBe(sig);
    expect(out.txHash).toBe(ethers.keccak256(node.sent[0]));
  });

  it('refuses a bad table without sending anything', async () => {
    const c = client();
    await expect(c.setRider(dealId, payee, [], [], 1n, sig)).rejects.toBeInstanceOf(RiderTableError);
    await expect(c.setRider(dealId, payee, [101n], [5n, 6n], 1n, sig)).rejects.toBeInstanceOf(RiderTableError);
    await expect(c.setRider(dealId, payee, [101n], [0n], 1n, sig)).rejects.toBeInstanceOf(RiderTableError);
    await expect(c.setRider(dealId, payee, [101n, 101n], [5n, 6n], 1n, sig)).rejects.toBeInstanceOf(RiderTableError);
    await expect(c.setRider(dealId, ethers.ZeroAddress, [101n], [5n], 1n, sig)).rejects.toBeInstanceOf(RiderTableError);
    const many = Array.from({ length: 100 }, (_, i) => BigInt(i + 1));
    await expect(c.setRider(dealId, payee, many, many, 1n, sig)).rejects.toBeInstanceOf(RiderTableError);
    expect(node.sent).toHaveLength(0);
  });
});

describe('riderOf', () => {
  it('asks the escrow for the deal and returns the rider with bigints', async () => {
    node.answer = (data) => {
      expect(iface.parseTransaction({ data })!.name).toBe('riderOf');
      return iface.encodeFunctionResult('riderOf', [payee, 12n, [101n, 102n], [5n, 7n]]);
    };
    const r = await client().riderOf(dealId);
    expect(node.calls[0].to.toLowerCase()).toBe(ESCROW.toLowerCase());
    expect(iface.decodeFunctionData('riderOf', node.calls[0].data)[0]).toBe(dealId);
    expect(r).toEqual({ payee, outstanding: 12n, nonces: [101n, 102n], amounts: [5n, 7n] });
  });

  it('reads a deal with no rider as the zero payee and an empty table', async () => {
    node.answer = () => iface.encodeFunctionResult('riderOf', [ethers.ZeroAddress, 0n, [], []]);
    expect(await client().riderOf(dealId)).toEqual({ payee: ethers.ZeroAddress, outstanding: 0n, nonces: [], amounts: [] });
  });
});

describe('carveOut', () => {
  it('asks for the amount under the deal and the release nonce', async () => {
    node.answer = () => iface.encodeFunctionResult('carveOut', [2_000_000n]);
    expect(await client().carveOut(dealId, 101n)).toBe(2_000_000n);
    const args = iface.decodeFunctionData('carveOut', node.calls[0].data);
    expect(args[0]).toBe(dealId);
    expect(args[1]).toBe(101n);
  });
});

describe('riderDigest', () => {
  it('is the ApproveRider payload on the escrow domain, for the chain the client is on', async () => {
    const th = riderTableHash([101n], [5n]);
    const p = await client().riderDigest(dealId, payee, th, 3n);
    expect(p.domain).toEqual({ name: 'DealEscrow', version: '1', chainId: 90210n, verifyingContract: ESCROW });
    expect(Object.keys(p.types)).toEqual(['ApproveRider']);
    expect(p.value).toEqual({ dealId, payee, tableHash: th, nonce: 3n });
  });
});
