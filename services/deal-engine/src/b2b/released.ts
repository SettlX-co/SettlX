import { ERC20_ABI, ESCROW_ABI } from '@settlx/securex';
import { ethers } from 'ethers';

/**
 * What the escrow released to a sale's seller: the chain side of the split's guard (b2b/split.ts collectDecision).
 *
 * Not the escrow's `released`: `DealEscrow.refund` sets it to the total (private blockchain contracts/DealEscrow.sol
 * refund), and `release` may also pay the buyer. Fed that, the guard would read a refunded sale as ahead of its
 * bookkeeping for good, and the supplier rows released before the refund would never be paid (spec §4 "Sale
 * refunded"). `Released` carries only the deal id (services/securex/src/abi.ts), so each one is matched to the token
 * transfer its `release` made just before emitting it: `safeTransfer` on the ERC-20 mirror token logs one `Transfer`,
 * then the escrow logs `Released`, in the same transaction at consecutive log indexes. A transfer to the seller that no
 * release of this deal made (a buffer charge, a payment from elsewhere) is not counted.
 */
export interface TransferLog { tx: string; index: number; amount: bigint }
export interface ReleasedLog { tx: string; index: number }

export function releasedToSeller(transfers: TransferLog[], releases: ReleasedLog[]): bigint {
  const byPosition = new Map(transfers.map((t) => [`${t.tx.toLowerCase()}:${t.index}`, t.amount]));
  return releases.reduce((s, r) => s + (byPosition.get(`${r.tx.toLowerCase()}:${r.index - 1}`) ?? 0n), 0n);
}

const TRANSFER_TOPIC = ethers.id('Transfer(address,address,uint256)');
const RELEASED_TOPIC = ethers.id('Released(bytes32)');

interface ChainLog { data: string; transactionHash: string; index: number; blockNumber: number }
export interface LogReader {
  getLogs(f: { address: string; topics: Array<string | null>; fromBlock: number; toBlock: number | string }): Promise<readonly ChainLog[]>;
}

/** A sale on chain: its escrow and deal id, the deal's token, and the seller's deal address. */
export interface SaleOnChain { token: string; escrow: string; dealId: string; seller: string }

/** Both sides of a block range, each log with its block. */
async function readLogs(provider: LogReader, i: SaleOnChain, fromBlock: number, toBlock: number | string) {
  // A malformed id reads no Released at all: 0 released, which would let the guard pass. Refused instead.
  if (!ethers.isHexString(i.dealId, 32)) throw new Error(`not a 32-byte deal id: ${i.dealId}`);
  const pad = (a: string) => ethers.zeroPadValue(ethers.getAddress(a), 32);
  const [transfers, releases] = await Promise.all([
    provider.getLogs({ address: i.token, topics: [TRANSFER_TOPIC, pad(i.escrow), pad(i.seller)], fromBlock, toBlock }),
    provider.getLogs({ address: i.escrow, topics: [RELEASED_TOPIC, i.dealId], fromBlock, toBlock }),
  ]);
  return {
    transfers: transfers.map((l) => ({ tx: l.transactionHash, index: l.index, amount: BigInt(l.data), block: l.blockNumber })),
    releases: releases.map((l) => ({ tx: l.transactionHash, index: l.index, block: l.blockNumber })),
  };
}

/** Reads both sides from the chain: the deal token's transfers from the escrow to `seller`, and the deal's `Released`. */
export async function readReleasedToSeller(provider: LogReader, i: SaleOnChain): Promise<bigint> {
  const { transfers, releases } = await readLogs(provider, i, 0, 'latest');
  return releasedToSeller(transfers, releases);
}

/**
 * Blocks a cursor stays behind the block it read at. They are read again every time, so a release a short reorg
 * took away is not kept in the sum.
 */
export const REORG_MARGIN = 64;

export type ReleasedReader = (provider: LogReader, i: SaleOnChain, atBlock: number) => Promise<bigint>;

/**
 * Released to the seller up to `atBlock`, read every pass without going back to block 0 each time: what was read up
 * to `REORG_MARGIN` blocks back is kept per sale, and only the blocks after it are read again. A transfer and its
 * Released are in one transaction, so in one block: the sums of two block ranges add up. The first read of a sale in
 * a process scans from block 0 (two filtered getLogs over the chain's whole history: no block is recorded where a
 * sale's escrow deal was created); a node behind the last read is read from block 0 too.
 */
export function releasedToSellerCursor(margin = REORG_MARGIN): ReleasedReader {
  const kept = new Map<string, { block: number; sum: bigint }>();
  return async (provider, i, atBlock) => {
    const key = [i.escrow, i.token, i.dealId, i.seller].join(':').toLowerCase();
    const before = kept.get(key);
    const resume = before && before.block <= atBlock ? before : null;
    const from = resume ? resume.block + 1 : 0;
    const base = resume?.sum ?? 0n;
    const { transfers, releases } = from <= atBlock ? await readLogs(provider, i, from, atBlock) : { transfers: [], releases: [] };
    const settled = atBlock - margin;
    // An older read (a transfer's own block, a node behind) never moves the kept sum back.
    if (settled >= from && settled > (before?.block ?? -1)) {
      const upTo = <T extends { block: number }>(xs: T[]) => xs.filter((x) => x.block <= settled);
      kept.set(key, { block: settled, sum: base + releasedToSeller(upTo(transfers), upTo(releases)) });
    }
    return base + releasedToSeller(transfers, releases);
  };
}

/** What the account sweep decides a sale's collection on (b2b/account-split.ts), read at one block, `block`. */
export interface SaleChainView { balance: bigint; releasedToSeller: bigint; block: number }

/** The chain as the view reads it, every read at a given block. */
export interface SaleChain extends LogReader {
  blockNumber(): Promise<number>;
  deal(escrow: string, dealId: string, blockTag: number): Promise<{ seller: string; token: string; released: bigint }>;
  balanceOf(token: string, who: string, blockTag: number): Promise<bigint>;
}

/**
 * The seller address's balance, then what the escrow released to it, both at the latest block, so the balance holds
 * no tranche the release count leaves out. Throws, and the sweep collects nothing, when the escrow does not name
 * this address as the deal's seller (a wrong id, a purged deal), the deal is in another token, or the count reads
 * above the escrow's own `released`: each would make the guard compare the database with the wrong number.
 */
export async function readSaleChainView(chain: SaleChain, i: SaleOnChain, released: ReleasedReader): Promise<SaleChainView> {
  const block = await chain.blockNumber();
  const deal = await chain.deal(i.escrow, i.dealId, block);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  if (!same(deal.seller, i.seller)) throw new Error(`the escrow does not name ${i.seller} as the seller of ${i.dealId}`);
  if (!same(deal.token, i.token)) throw new Error(`the escrow deal ${i.dealId} is in token ${deal.token}, not ${i.token}`);
  const balance = await chain.balanceOf(i.token, i.seller, block);
  const toSeller = await released(chain, i, block);
  if (toSeller > deal.released) {
    throw new Error(`released to the seller (${toSeller}) reads above what the escrow released (${deal.released}) on ${i.dealId}`);
  }
  return { balance, releasedToSeller: toSeller, block };
}

/** The live chain for the view, over a provider of the SecureX chain (rails/runtime.ts). */
export function liveSaleChain(provider: ethers.JsonRpcProvider): SaleChain {
  return {
    getLogs: (f) => provider.getLogs(f),
    blockNumber: () => provider.getBlockNumber(),
    deal: async (escrow, dealId, blockTag) => {
      const d = await new ethers.Contract(escrow, ESCROW_ABI as unknown as string[], provider).getDeal(dealId, { blockTag });
      return { seller: d.seller as string, token: d.token as string, released: d.released as bigint };
    },
    balanceOf: async (token, who, blockTag) =>
      (await new ethers.Contract(token, ERC20_ABI as unknown as string[], provider).balanceOf(who, { blockTag })) as bigint,
  };
}
