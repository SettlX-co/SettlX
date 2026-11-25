import { ethers } from 'ethers';
import { secretOrUndefined } from '../secrets';
import { hotWallet, securexWalletFromKey, type HotWallet } from '../accounts/hot-wallet';

/**
 * SettlX's lender wallet: its own capital, which deal loans are paid from and
 * repaid to. Its own key (SECUREX_LENDER_KEY), never the hot wallet's: the hot
 * wallet holds client balances and must equal them, so it is never lent. A key
 * equal to the hot wallet's turns lending off, loudly. Sends go through the
 * hot wallet module's one-at-a-time queue (transferFromHotRecorded), each
 * wallet with its own nonce counter.
 */
let cached: HotWallet | null | undefined;

export function lenderWallet(): HotWallet | null {
  if (cached !== undefined) return cached;
  const lw = securexWalletFromKey(secretOrUndefined('SECUREX_LENDER_KEY'));
  const hw = hotWallet();
  if (lw && hw && lw.address.toLowerCase() === hw.address.toLowerCase()) {
    console.error('SECUREX_LENDER_KEY is the hot wallet key: lending is off, client money is never lent');
    return (cached = null);
  }
  return (cached = lw);
}

export const lendingEnabled = (): boolean => lenderWallet() !== null;

/**
 * What one lender transaction paid `to`: the lender's Transfer logs to it, in
 * the lender's token, in that transaction's own receipt; 0n when it is not
 * mined or reverted. A loan asks this of the transfer written down on it
 * (loans/disburse.ts), so another loan's money on the same deal address never
 * counts as paying it, and no log range is scanned. Throws when the node
 * cannot be read.
 */
export async function lenderPaidIn(lw: HotWallet, tx: string, to: string): Promise<bigint> {
  const receipt = await lw.provider.getTransactionReceipt(tx);
  if (!receipt || receipt.status !== 1) return 0n;
  const token = (await lw.token.getAddress()).toLowerCase();
  const lender = lw.address.toLowerCase();
  let paid = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== token) continue;
    let parsed: ethers.LogDescription | null;
    try { parsed = lw.token.interface.parseLog({ topics: [...log.topics], data: log.data }); } catch { continue; }
    if (parsed?.name !== 'Transfer') continue;
    const [from, dest, value] = parsed.args as unknown as [string, string, bigint];
    if (from.toLowerCase() === lender && dest.toLowerCase() === to.toLowerCase()) paid += value;
  }
  return paid;
}
