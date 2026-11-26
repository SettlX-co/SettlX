import { ESCROW_ABI } from '@settlx/securex';
import { ethers } from 'ethers';

/**
 * Whether a transaction is one milestone's release of one sale: the proof an operator's hash must carry before SettlX
 * records a release its bookkeeping missed (b2b/routes.ts record-release). The hash goes into the milestone, the
 * release proposal, the settlement record and the compliance record's tranches, so it must be that release, not any
 * transaction: mined and not reverted, sent to the escrow, calling `release` for this deal with this milestone's
 * release nonce (securex/nonces.ts NONCE.release), and logging the escrow's `Released` for this deal.
 */
export interface ReleaseTx { to: string | null; data: string }
export interface ReleaseReceipt { status: number | null; to: string | null; logs: ReadonlyArray<{ address: string; topics: readonly string[] }> }

const ESCROW = new ethers.Interface(ESCROW_ABI as unknown as string[]);
const RELEASED_TOPIC = ethers.id('Released(bytes32)');
const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** Why the transaction is not that release, or null when it is. `tx` and `receipt` are null when the node has none. */
export function releaseTxRefusal(
  tx: ReleaseTx | null, receipt: ReleaseReceipt | null, i: { escrow: string; dealId: string; nonce: bigint },
): string | null {
  if (!tx || !receipt) return 'this transaction is not mined on the SecureX chain';
  if (receipt.status !== 1) return 'this transaction reverted: it released nothing';
  if (!same(receipt.to ?? tx.to, i.escrow) || !same(tx.to, i.escrow)) return 'this transaction was not sent to the escrow';
  let call: ethers.TransactionDescription | null;
  try { call = ESCROW.parseTransaction({ data: tx.data }); } catch { call = null; }
  if (!call || call.name !== 'release' || !same(String(call.args[0]), i.dealId) || BigInt(call.args[3]) !== i.nonce) {
    return "this transaction is not this milestone's release of this sale";
  }
  const logged = receipt.logs.some((l) => same(l.address, i.escrow) && same(l.topics[0], RELEASED_TOPIC) && same(l.topics[1], i.dealId));
  return logged ? null : 'this transaction logged no Released of this sale from the escrow';
}
