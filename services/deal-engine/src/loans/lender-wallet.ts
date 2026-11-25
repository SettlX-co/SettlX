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

/** Everything the lender wallet ever sent to `to`: what a disbursement to a buyer deal address delivered. */
export async function lenderTransfersTo(lw: HotWallet, to: string): Promise<bigint> {
  const logs = await lw.token.queryFilter(lw.token.filters.Transfer(lw.address, to), 0, 'latest');
  return logs.reduce((s, l) => s + ((l as ethers.EventLog).args[2] as bigint), 0n);
}
