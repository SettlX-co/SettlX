import { ethers } from 'ethers';
import { connect } from './escrow';

/**
 * A node that takes any transaction and then answers receipts as told: what a
 * caller learns from a send that failed after the transaction went out.
 */
class FakeNode extends ethers.JsonRpcProvider {
  receipt: (hash: string) => unknown = () => null;
  sendRaw: (raw: string) => string = (raw) => ethers.keccak256(raw);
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
      case 'eth_sendRawTransaction': return this.sendRaw(params[0]);
      case 'eth_getTransactionReceipt': return this.receipt(params[0]);
      default: throw new Error(`unexpected ${method}`);
    }
  }
}

const at = (n: number) => ethers.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
let node: FakeNode;
beforeEach(() => { node = new FakeNode('http://127.0.0.1:9', 90210, { staticNetwork: true }); });
afterEach(() => node.destroy());

const client = () => connect({
  rpcUrl: '', escrow: at(1), token: at(2), registrarKey: ethers.Wallet.createRandom().privateKey, chainId: 90210,
  provider: node, receiptTimeoutMs: 10,
});
const charge = () => client().chargeBuffer(ethers.id('deal'), at(3), 5n, 1000n, ['0x', '0x']);

function minedReceipt(hash: string, status: number) {
  return {
    transactionHash: hash, transactionIndex: '0x0', blockHash: ethers.id('block'), blockNumber: '0x11',
    from: at(9), to: at(1), contractAddress: null, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x0',
    logs: [], logsBloom: `0x${'00'.repeat(256)}`, type: '0x0', status: `0x${status}`,
  };
}

describe('a send that fails after the transaction went out', () => {
  it('carries the hash of the transaction when no receipt comes, with the message it always had', async () => {
    let sent = '';
    node.sendRaw = (raw) => (sent = ethers.keccak256(raw));
    const err: any = await charge().catch((e) => e);
    expect(err.message).toMatch(/^no receipt for 0x[0-9a-f]{64} within 10ms/);
    expect(err.txHash).toBe(sent);
  });

  it('carries the hash of a mined revert, as the same CALL_EXCEPTION with its receipt', async () => {
    node.receipt = (hash) => minedReceipt(hash, 0);
    const err: any = await charge().catch((e) => e);
    expect(err.code).toBe('CALL_EXCEPTION');
    expect(err.receipt.status).toBe(0);
    expect(err.txHash).toBe(err.receipt.hash);
  });
});

describe('a send the node refused', () => {
  it('carries no hash: none is known', async () => {
    node.sendRaw = () => { throw new Error('the node refused the transaction'); };
    const err: any = await charge().catch((e) => e);
    expect(err.txHash).toBeUndefined();
  });
});
