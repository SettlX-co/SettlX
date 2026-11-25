import { ethers } from 'ethers';
import { readReleasedToSeller, releasedToSeller, type LogReader } from './released';

// The passes hand it the chain's own provider.
const providerFits: ethers.JsonRpcProvider extends LogReader ? true : never = true;
void providerFits;

const ESCROW = '0x00000000000000000000000000000000000000E5';
const TOKEN = '0x00000000000000000000000000000000000000A1';
const SELLER = '0x00000000000000000000000000000000000000B2';
const BUYER = '0x00000000000000000000000000000000000000C3';
const DEAL = ethers.id('sale-deal');
const OTHER_DEAL = ethers.id('another-deal');

describe('what the escrow released to the seller', () => {
  it("counts each Released of the deal by the token transfer that comes just before it in the same transaction", () => {
    const transfers = [
      { tx: '0xr1', index: 4, amount: 400n },
      { tx: '0xr2', index: 7, amount: 600n },
    ];
    const releases = [{ tx: '0xr1', index: 5 }, { tx: '0xr2', index: 8 }];
    expect(releasedToSeller(transfers, releases)).toBe(1000n);
  });

  it('a refunded sale: only what was released to the seller before the refund, not the total the escrow reads as released', () => {
    // M2 (400) released to the seller, then the deal refunded: the escrow's `released` reads the total, 1000, but the
    // refund's 600 went to the buyer, so no transfer to the seller backs it.
    const transfers = [{ tx: '0xr1', index: 4, amount: 400n }];
    const releases = [{ tx: '0xr1', index: 5 }];
    expect(releasedToSeller(transfers, releases)).toBe(400n);
  });

  it('leaves out transfers to the seller that no release of this deal made (a buffer charge, a stray payment)', () => {
    const transfers = [{ tx: '0xr1', index: 4, amount: 400n }, { tx: '0xcharge', index: 2, amount: 50n }, { tx: '0xr1', index: 9, amount: 1n }];
    const releases = [{ tx: '0xr1', index: 5 }];
    expect(releasedToSeller(transfers, releases)).toBe(400n);
  });
});

describe('reading it from the chain', () => {
  it("asks for the token's transfers from the escrow to the seller and the escrow's Released events of the deal", async () => {
    const pad = (a: string) => ethers.zeroPadValue(a, 32).toLowerCase();
    const TRANSFER = ethers.id('Transfer(address,address,uint256)');
    const RELEASED = ethers.id('Released(bytes32)');
    const logs = [
      { address: TOKEN, topics: [TRANSFER, pad(ESCROW), pad(SELLER)], data: ethers.toBeHex(400n, 32), transactionHash: '0xr1', index: 4 },
      { address: ESCROW, topics: [RELEASED, DEAL], data: '0x', transactionHash: '0xr1', index: 5 },
      // The refund: to the buyer, and a Released of another deal in another transaction.
      { address: TOKEN, topics: [TRANSFER, pad(ESCROW), pad(BUYER)], data: ethers.toBeHex(600n, 32), transactionHash: '0xrefund', index: 1 },
      { address: TOKEN, topics: [TRANSFER, pad(ESCROW), pad(SELLER)], data: ethers.toBeHex(900n, 32), transactionHash: '0xo', index: 1 },
      { address: ESCROW, topics: [RELEASED, OTHER_DEAL], data: '0x', transactionHash: '0xo', index: 2 },
    ];
    const asked: unknown[] = [];
    const provider = {
      getLogs: async (f: { address: string; topics: Array<string | null> }) => {
        asked.push(f);
        return logs.filter((l) => l.address.toLowerCase() === f.address.toLowerCase()
          && f.topics.every((t, i) => t === null || t.toLowerCase() === l.topics[i]?.toLowerCase()));
      },
    };
    expect(await readReleasedToSeller(provider, { token: TOKEN, escrow: ESCROW, dealId: DEAL, seller: SELLER })).toBe(400n);
    expect(asked).toHaveLength(2);
  });
});
