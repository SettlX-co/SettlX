import { ethers } from 'ethers';
import { connect, ERC20_ABI, ESCROW_ABI } from '@settlx/securex';
import { SecurexSettlement, TopUpRefusedError, type SettlementDeal } from './settlement';
import { chainDealId, type SecurexEnv } from './actions';
import { NONCE } from './nonces';
import { topUpPayloads, topUpSignedBy } from './top-up';

/**
 * A top-up relayed through the real SecureX client (@settlx/securex
 * permitAndTopUp) against a node that answers as told: what goes on the wire,
 * in what order, and what never does.
 */

const at = (n: number) => ethers.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const ESCROW = at(1);
const TOKEN = at(2);
const escrowIface = new ethers.Interface(ESCROW_ABI as unknown as string[]);
const tokenIface = new ethers.Interface(ERC20_ABI as unknown as string[]);

const buyer = ethers.Wallet.createRandom();
const deal: SettlementDeal = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', totalAmount: '1000.00', feeBps: 200,
  buyerId: 'b', sellerId: 's', rail: 'CRYPTO', escrowContractId: chainDealId('6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90'),
};
const env: SecurexEnv = {
  chainId: 90210n, escrow: ESCROW, decimals: 6, platform: at(5),
  permitPayload: async (owner, value, deadline) => ({
    domain: { name: 'USDCs', version: '1', chainId: 90210n, verifyingContract: TOKEN },
    types: { Permit: [
      { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
    ] },
    value: { owner, spender: ESCROW, value, nonce: 0n, deadline },
  }),
};

class FakeNode extends ethers.JsonRpcProvider {
  /** The buyer the escrow has on record for the deal. */
  onChainBuyer = buyer.address;
  sent: ethers.Transaction[] = [];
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
      case 'eth_call': return this.call(params[0]);
      case 'eth_sendRawTransaction': {
        this.sent.push(ethers.Transaction.from(params[0]));
        return ethers.keccak256(params[0]);
      }
      case 'eth_getTransactionReceipt': return {
        transactionHash: params[0], transactionIndex: '0x0', blockHash: ethers.id('block'), blockNumber: '0x11',
        from: at(9), to: ESCROW, contractAddress: null, cumulativeGasUsed: '0x1', gasUsed: '0x1', effectiveGasPrice: '0x0',
        logs: [], logsBloom: `0x${'00'.repeat(256)}`, type: '0x0', status: '0x1',
      };
      default: throw new Error(`unexpected ${method}`);
    }
  }
  private call(c: { to: string; data: string }): string {
    if (ethers.getAddress(c.to) === TOKEN) {
      const f = tokenIface.parseTransaction({ data: c.data })!;
      if (f.name === 'balanceOf') return tokenIface.encodeFunctionResult(f.fragment, [50_000_000n]);
    } else {
      const f = escrowIface.parseTransaction({ data: c.data })!;
      if (f.name === 'nonceUsed') return escrowIface.encodeFunctionResult(f.fragment, [false]);
      if (f.name === 'getDeal') {
        return escrowIface.encodeFunctionResult(f.fragment, [[
          this.onChainBuyer, at(6), at(5), TOKEN, 1_000_000_000n, 0n, 100_000_000n, 20_000_000n, 0n, 9_999_999_999n,
          3 /* Active */, ethers.ZeroHash,
        ]]);
      }
    }
    throw new Error(`unexpected call to ${c.to}`);
  }
}

let node: FakeNode;
beforeEach(() => { node = new FakeNode('http://127.0.0.1:9', 90210, { staticNetwork: true }); });
afterEach(() => node.destroy());

function client() {
  return connect({
    rpcUrl: '', escrow: ESCROW, token: TOKEN, registrarKey: ethers.Wallet.createRandom().privateKey, chainId: 90210,
    provider: node, receiptTimeoutMs: 1000,
  });
}

function settlement() {
  return new SecurexSettlement({
    sx: client(), env: async () => env, dealKey: async (u) => (u === 'b' ? buyer.address : null),
    signatures: async () => ({}), platform: () => ethers.Wallet.createRandom(), milestones: async () => [],
    dealPq: async () => null, partyKey: async () => null, platformSign: async () => { throw new Error('unused'); },
    platformPqPublicKey: () => new Uint8Array(1952), platformPqCommitments: () => [], pqVerifier: () => null, pqBindingMismatch: async () => undefined,
  });
}

async function signed(amount: bigint, seq: number) {
  const p = await topUpPayloads(env, deal.id, buyer.address, amount, seq, 9_999n);
  return {
    seq, amount, permitDeadline: 9_999n, hold: { id: 'row', claim: 'c1' },
    permitSignature: await buyer.signTypedData(p.permit.domain, p.permit.types as any, p.permit.value),
    topUpSignature: await buyer.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value),
  };
}

describe('a top-up on the wire', () => {
  it("sends the buyer's permit to the token first, then topUpBuffer to the escrow, for the same amount", async () => {
    const t = await signed(40_000_000n, 3);
    await settlement().topUp(deal, t);
    expect(node.sent.map((tx) => tx.to)).toEqual([TOKEN, ESCROW]);
    const permit = tokenIface.parseTransaction({ data: node.sent[0].data })!;
    expect(permit.name).toBe('permit');
    const sig = ethers.Signature.from(t.permitSignature);
    expect([...permit.args]).toEqual([buyer.address, ESCROW, 40_000_000n, 9_999n, BigInt(sig.v), sig.r, sig.s]);
    const topUp = escrowIface.parseTransaction({ data: node.sent[1].data })!;
    expect(topUp.name).toBe('topUpBuffer');
    expect([...topUp.args]).toEqual([deal.escrowContractId, 40_000_000n, NONCE.topUp(3), t.topUpSignature]);
  });

  // The top-up route relays only what passes topUpSignedBy against the buyer's deal key.
  it('is never reached with a permit or a top-up signed by anyone but the buyer', async () => {
    const p = await topUpPayloads(env, deal.id, buyer.address, 40_000_000n, 0, 9_999n);
    const own = await signed(40_000_000n, 0);
    const stranger = ethers.Wallet.createRandom();
    const theirs = {
      permit: await stranger.signTypedData(p.permit.domain, p.permit.types as any, p.permit.value),
      topUp: await stranger.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value),
    };
    expect(topUpSignedBy(p, { permit: own.permitSignature, topUp: own.topUpSignature }, { address: buyer.address, pqPublicKey: null }, false)).toBe(true);
    expect(topUpSignedBy(p, { permit: theirs.permit, topUp: own.topUpSignature }, { address: buyer.address, pqPublicKey: null }, false)).toBe(false);
    expect(topUpSignedBy(p, { permit: own.permitSignature, topUp: theirs.topUp }, { address: buyer.address, pqPublicKey: null }, false)).toBe(false);
  });

  it("sends nothing when the deal's key is not the buyer the escrow has on record", async () => {
    node.onChainBuyer = at(7);
    // Refused by the settlement's own look at the escrow, before any money moves...
    await expect(settlement().topUp(deal, await signed(40_000_000n, 0))).rejects.toBeInstanceOf(TopUpRefusedError);
    expect(node.sent).toEqual([]);
    // ...and by the client itself, were it ever reached.
    const t = await signed(40_000_000n, 0);
    await expect(client().permitAndTopUp(
      deal.escrowContractId!, buyer.address, t.amount, t.permitDeadline, t.permitSignature, NONCE.topUp(0), t.topUpSignature,
    )).rejects.toThrow(/the deal's buyer address/);
    expect(node.sent).toEqual([]);
  });
});
