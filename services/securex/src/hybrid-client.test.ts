import { ethers } from 'ethers';
import { connect } from './escrow';
import { ESCROW_ABI } from './abi';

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
const ecdsa = '0x' + '11'.repeat(65);
const hybrid = ecdsa + 'ab'.repeat(5300);   // longer than 65 bytes: a hybrid signature
const commitments: [string, string, string] = [ethers.id('b'), ethers.id('s'), ethers.id('p')];
const create = {
  dealId, buyer: at(3), seller: at(4), platform: at(5), total: 10n, buffer: 1n, fee: 0n, deadline: 2_000_000_000n,
  contentHash: ethers.keccak256('0x'), commitments: [ethers.ZeroHash, ethers.ZeroHash, ethers.ZeroHash] as [string, string, string],
  content: new Uint8Array(),
};
const sentTx = () => ethers.Transaction.from(node.sent[node.sent.length - 1]);

describe('hybrid deals through the client', () => {
  it('create a deal with pq through createHybrid, scheme 2, the commitments in seat order, and the create-hybrid gas', async () => {
    await client().createDeal({ ...create, pq: { scheme: 2, commitments } });
    const tx = sentTx();
    const call = iface.parseTransaction({ data: tx.data })!;
    expect(call.name).toBe('createHybrid');
    expect(call.args[12]).toBe(2n);
    expect([...call.args[13]]).toEqual(commitments);
    expect(tx.gasLimit).toBe(1_200_000n);
  });

  it('create a deal without pq exactly as before', async () => {
    await client().createDeal(create);
    expect(iface.parseTransaction({ data: sentTx().data })!.name).toBe('create');
    expect(sentTx().gasLimit).toBe(900_000n);
  });

  it('send 12M gas when a signature is hybrid, and the call gas when none is', async () => {
    await client().activateDeal(dealId, 1n, [hybrid, ecdsa]);
    expect(sentTx().gasLimit).toBe(12_000_000n);
    await client().releaseTo(dealId, at(4), 5n, 2n, [ecdsa, ecdsa]);
    expect(sentTx().gasLimit).toBe(250_000n);
    await client().refundDeal(dealId, 3n, [ecdsa, hybrid]);
    expect(sentTx().gasLimit).toBe(12_000_000n);
    await client().chargeBuffer(dealId, at(5), 1n, 4n, [hybrid, hybrid]);
    expect(sentTx().gasLimit).toBe(12_000_000n);
    await client().attestShareDestroyed(dealId, 5n, hybrid);
    expect(sentTx().gasLimit).toBe(12_000_000n);
  });

  it('give a hybrid rider its entries plus one post-quantum verify', async () => {
    await client().setRider(dealId, at(7), [101n, 102n], [5n, 7n], 1n, hybrid);
    expect(sentTx().gasLimit).toBe(BigInt(200_000 + 60_000 * 2 + 5_000_000));
  });

  it('read the binding', async () => {
    node.answer = () => iface.encodeFunctionResult('pqBindingOf', [at(9), commitments]);
    expect(await client().pqBindingOf(dealId)).toEqual({ verifier: at(9), commitments });
  });
});
