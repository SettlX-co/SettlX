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

interface ChainLog { data: string; transactionHash: string; index: number }
export interface LogReader {
  getLogs(f: { address: string; topics: Array<string | null>; fromBlock: number; toBlock: string }): Promise<readonly ChainLog[]>;
}

/** Reads both sides from the chain: the deal token's transfers from the escrow to `seller`, and the deal's `Released`. */
export async function readReleasedToSeller(
  provider: LogReader, i: { token: string; escrow: string; dealId: string; seller: string },
): Promise<bigint> {
  const pad = (a: string) => ethers.zeroPadValue(ethers.getAddress(a), 32);
  const [transfers, releases] = await Promise.all([
    provider.getLogs({ address: i.token, topics: [TRANSFER_TOPIC, pad(i.escrow), pad(i.seller)], fromBlock: 0, toBlock: 'latest' }),
    provider.getLogs({ address: i.escrow, topics: [RELEASED_TOPIC, i.dealId], fromBlock: 0, toBlock: 'latest' }),
  ]);
  return releasedToSeller(
    transfers.map((l) => ({ tx: l.transactionHash, index: l.index, amount: BigInt(l.data) })),
    releases.map((l) => ({ tx: l.transactionHash, index: l.index })),
  );
}
