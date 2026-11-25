import { ethers } from 'ethers';
import {
  readReleasedToSeller, readSaleChainView, releasedToSeller, releasedToSellerCursor, type LogReader, type SaleChain,
} from './released';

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
      { address: TOKEN, topics: [TRANSFER, pad(ESCROW), pad(SELLER)], data: ethers.toBeHex(400n, 32), transactionHash: '0xr1', index: 4, blockNumber: 1 },
      { address: ESCROW, topics: [RELEASED, DEAL], data: '0x', transactionHash: '0xr1', index: 5, blockNumber: 1 },
      // The refund: to the buyer, and a Released of another deal in another transaction.
      { address: TOKEN, topics: [TRANSFER, pad(ESCROW), pad(BUYER)], data: ethers.toBeHex(600n, 32), transactionHash: '0xrefund', index: 1, blockNumber: 1 },
      { address: TOKEN, topics: [TRANSFER, pad(ESCROW), pad(SELLER)], data: ethers.toBeHex(900n, 32), transactionHash: '0xo', index: 1, blockNumber: 1 },
      { address: ESCROW, topics: [RELEASED, OTHER_DEAL], data: '0x', transactionHash: '0xo', index: 2, blockNumber: 1 },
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

describe('the deal id it reads', () => {
  it('refuses one that is not a 32-byte id, which would read nothing and pass the guard', async () => {
    const provider = { getLogs: async () => [] };
    await expect(readReleasedToSeller(provider, { token: TOKEN, escrow: ESCROW, dealId: 'sale', seller: SELLER })).rejects.toThrow(/deal id/);
  });
});

/** Logs by block: a Released at `index` 5 after its seller transfer at 4, one release per block. */
function chainOf(releases: Array<{ block: number; amount: bigint }>) {
  const pad = (a: string) => ethers.zeroPadValue(a, 32).toLowerCase();
  const TRANSFER = ethers.id('Transfer(address,address,uint256)');
  const RELEASED = ethers.id('Released(bytes32)');
  const logs = releases.flatMap((r) => [
    { address: TOKEN, topics: [TRANSFER, pad(ESCROW), pad(SELLER)], data: ethers.toBeHex(r.amount, 32), transactionHash: `0xr${r.block}`, index: 4, blockNumber: r.block },
    { address: ESCROW, topics: [RELEASED, DEAL], data: '0x', transactionHash: `0xr${r.block}`, index: 5, blockNumber: r.block },
  ]);
  const asked: Array<{ fromBlock: number; toBlock: number | string }> = [];
  const provider: LogReader = {
    getLogs: async (f) => {
      asked.push({ fromBlock: f.fromBlock, toBlock: f.toBlock });
      return logs.filter((l) => l.address.toLowerCase() === f.address.toLowerCase()
        && f.topics.every((t, i) => t === null || t.toLowerCase() === l.topics[i]?.toLowerCase())
        && l.blockNumber >= f.fromBlock && l.blockNumber <= Number(f.toBlock));
    },
  };
  return { logs, asked, provider };
}
const SALE_ON_CHAIN = { token: TOKEN, escrow: ESCROW, dealId: DEAL, seller: SELLER };

describe('reading it again every pass', () => {
  it('reads from the start once, then only from where it settled, and adds up the same', async () => {
    const c = chainOf([{ block: 10, amount: 400n }, { block: 150, amount: 100n }, { block: 290, amount: 50n }]);
    const read = releasedToSellerCursor(64);
    expect(await read(c.provider, SALE_ON_CHAIN, 200)).toBe(500n);
    expect(await read(c.provider, SALE_ON_CHAIN, 300)).toBe(550n);
    // Settled 64 blocks behind the block read: 136 after the first read.
    expect(c.asked.map((a) => [a.fromBlock, a.toBlock])).toEqual([[0, 200], [0, 200], [137, 300], [137, 300]]);
  });

  it('a release inside the margin that a reorg took away is not counted the next time', async () => {
    const c = chainOf([{ block: 10, amount: 400n }, { block: 190, amount: 100n }]);
    const read = releasedToSellerCursor(64);
    expect(await read(c.provider, SALE_ON_CHAIN, 200)).toBe(500n);
    c.logs.splice(2, 2);
    expect(await read(c.provider, SALE_ON_CHAIN, 210)).toBe(400n);
  });

  it('a node behind the last read is read from the start', async () => {
    const c = chainOf([{ block: 10, amount: 400n }, { block: 150, amount: 100n }]);
    const read = releasedToSellerCursor(64);
    await read(c.provider, SALE_ON_CHAIN, 300);
    expect(await read(c.provider, SALE_ON_CHAIN, 100)).toBe(400n);
    expect(c.asked.slice(-1)[0]).toEqual({ fromBlock: 0, toBlock: 100 });
    // The older read does not move the kept sum back: the next read resumes where it was.
    expect(await read(c.provider, SALE_ON_CHAIN, 310)).toBe(500n);
    expect(c.asked.slice(-1)[0]).toEqual({ fromBlock: 237, toBlock: 310 });
  });
});

describe("the sale's chain view the account sweep decides on", () => {
  function sale(over: Partial<{ seller: string; token: string; released: bigint; balance: bigint }> = {}) {
    const c = chainOf([{ block: 10, amount: 400n }]);
    const pinned: Array<[string, number]> = [];
    const chain: SaleChain = {
      getLogs: async (f) => { pinned.push(['logs', Number(f.toBlock)]); return c.provider.getLogs(f); },
      blockNumber: async () => 42,
      deal: async (_escrow, _id, block) => {
        pinned.push(['deal', block]);
        return { seller: over.seller ?? SELLER, token: over.token ?? TOKEN, released: over.released ?? 1000n };
      },
      balanceOf: async (_token, _who, block) => { pinned.push(['balance', block]); return over.balance ?? 600n; },
    };
    return { chain, pinned };
  }

  it("reads the balance and what the escrow released to the seller at one block", async () => {
    const s = sale();
    expect(await readSaleChainView(s.chain, SALE_ON_CHAIN, releasedToSellerCursor())).toEqual({ balance: 600n, releasedToSeller: 400n, block: 42 });
    expect(new Set(s.pinned.map(([, b]) => b))).toEqual(new Set([42]));
    expect(s.pinned.map(([w]) => w).indexOf('balance')).toBeLessThan(s.pinned.map(([w]) => w).indexOf('logs'));
  });

  it('refuses an escrow that names another seller (or none: a wrong id, a purged deal), or another token', async () => {
    await expect(readSaleChainView(sale({ seller: BUYER }).chain, SALE_ON_CHAIN, releasedToSellerCursor())).rejects.toThrow(/seller/);
    await expect(readSaleChainView(sale({ seller: ethers.ZeroAddress }).chain, SALE_ON_CHAIN, releasedToSellerCursor())).rejects.toThrow(/seller/);
    await expect(readSaleChainView(sale({ token: BUYER }).chain, SALE_ON_CHAIN, releasedToSellerCursor())).rejects.toThrow(/token/);
  });

  it('refuses a released-to-seller above what the escrow itself released', async () => {
    await expect(readSaleChainView(sale({ released: 300n }).chain, SALE_ON_CHAIN, releasedToSellerCursor())).rejects.toThrow(/above/);
  });
});
