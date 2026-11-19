import { ethers } from 'ethers';
import { ESCROW_ABI } from './abi';
import { connect } from './escrow';
import { ESCROW_OP } from './typed-data';

const iface = new ethers.Interface(ESCROW_ABI as unknown as string[]);
const at = (n: number) => ethers.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const dealId = ethers.id('deal');

/** An escrow that keeps its used nonces per (deal, operation tag), as DealEscrow does. */
class FakeNode extends ethers.JsonRpcProvider {
  used = new Set<string>();
  asked: unknown[][] = [];
  async send(method: string, params: any[]): Promise<any> {
    switch (method) {
      case 'eth_chainId': return '0x160c2';
      case 'eth_blockNumber': return '0x10';
      case 'eth_call': {
        const f = iface.parseTransaction({ data: params[0].data })!;
        if (f.name !== 'nonceUsed') throw new Error(`unexpected call ${f.name}`);
        const [deal, op, nonce] = f.args;
        this.asked.push([deal, op, nonce]);
        return iface.encodeFunctionResult(f.fragment, [this.used.has(`${deal}:${op}:${nonce}`)]);
      }
      default: throw new Error(`unexpected ${method}`);
    }
  }
}

let node: FakeNode;
beforeEach(() => { node = new FakeNode('http://127.0.0.1:9', 90210, { staticNetwork: true }); });
afterEach(() => node.destroy());

const client = () => connect({
  rpcUrl: '', escrow: at(1), token: at(2), registrarKey: ethers.Wallet.createRandom().privateKey, chainId: 90210, provider: node,
});

describe('whether the escrow took a nonce', () => {
  it("asks the operation's own domain, by its tag", async () => {
    await client().nonceUsed(dealId, 'ChargeBuffer', 1203n);
    await client().nonceUsed(dealId, 'TopUpBuffer', 2003n);
    expect(node.asked).toEqual([[dealId, ESCROW_OP.ChargeBuffer, 1203n], [dealId, ESCROW_OP.TopUpBuffer, 2003n]]);
  });

  it('reads a number another operation spent as unused', async () => {
    node.used.add(`${dealId}:${ESCROW_OP.Release}:1203`);
    expect(await client().nonceUsed(dealId, 'Release', 1203n)).toBe(true);
    expect(await client().nonceUsed(dealId, 'ChargeBuffer', 1203n)).toBe(false);
    node.used.add(`${dealId}:${ESCROW_OP.ChargeBuffer}:1203`);
    expect(await client().nonceUsed(dealId, 'ChargeBuffer', 1203n)).toBe(true);
  });

  it('refuses an operation it has no tag for rather than read a domain nothing spends', async () => {
    await expect(client().nonceUsed(dealId, 'Dispute' as any, 800n)).rejects.toThrow(/no nonce domain/);
    expect(node.asked).toEqual([]);
  });
});
