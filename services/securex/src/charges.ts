import { ethers } from 'ethers';
import { ESCROW_ABI } from './abi';

const escrowInterface = new ethers.Interface(ESCROW_ABI as unknown as string[]);
const BUFFER_CHARGED = escrowInterface.getEvent('BufferCharged')!.topicHash;

/** A charge of a deal's guaranty fund as the chain recorded it: who was paid, how much, by which transaction. */
export interface FoundCharge {
  to: string;
  amount: bigint;
  txHash: string;
}

export type ChargeReader = Pick<ethers.Provider, 'getLogs' | 'getTransaction'>;

/**
 * What the escrow's `chargeBuffer` with `nonce` took from `dealId`'s fund,
 * read from the chain, or null when no such call is found.
 *
 * The escrow's events carry the deal id and nothing else, by design (abi.ts),
 * so the amount is read from the call itself: each BufferCharged(dealId) log
 * names a transaction that charged the deal's fund, and the one whose calldata
 * is `chargeBuffer(dealId, to, amount, nonce, sigs)` sent to the escrow is the
 * charge of that nonce. A log has no reverted transaction behind it, so what
 * is found is a charge that happened. A charge sent through another contract
 * (its calldata is not a chargeBuffer to the escrow) is not attributed: null,
 * never a guess. A transaction the node no longer knows throws.
 */
export async function findCharge(chain: ChargeReader, escrow: string, dealId: string, nonce: bigint): Promise<FoundCharge | null> {
  const logs = await chain.getLogs({ address: escrow, topics: [BUFFER_CHARGED, dealId], fromBlock: 0, toBlock: 'latest' });
  const escrowAddress = ethers.getAddress(escrow);
  for (const hash of new Set(logs.filter((l) => !l.removed).map((l) => l.transactionHash))) {
    const tx = await chain.getTransaction(hash);
    if (!tx) throw new Error(`the transaction ${hash} behind a BufferCharged log is not known to the node`);
    if (!tx.to || ethers.getAddress(tx.to) !== escrowAddress) continue;
    let call: ethers.TransactionDescription | null;
    try {
      call = escrowInterface.parseTransaction({ data: tx.data });
    } catch {
      continue;
    }
    if (call?.name !== 'chargeBuffer') continue;
    if ((call.args.dealId as string).toLowerCase() !== dealId.toLowerCase() || (call.args.nonce as bigint) !== nonce) continue;
    return { to: ethers.getAddress(call.args.to as string), amount: call.args.amount as bigint, txHash: hash };
  }
  return null;
}
