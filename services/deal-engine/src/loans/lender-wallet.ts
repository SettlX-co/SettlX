import { hotWallet, securexWalletFromKey, walletPaidIn, type HotWallet } from '../accounts/hot-wallet';
import { secretOrUndefined } from '../secrets';

/**
 * SettlX's lender wallet: its own capital, which deal loans are paid from and
 * repaid to. Its own key (SECUREX_LENDER_KEY), never the hot wallet's: the hot
 * wallet holds client balances and must equal them, so it is never lent. A key
 * equal to the hot wallet's turns lending off, loudly. Sends go through the
 * hot wallet module's one-at-a-time queue (transferFromHotRecorded), each
 * wallet with its own nonce counter.
 *
 * What a disbursement did is read back from one node (SECUREX_RPC): it must
 * be a single, consistent node, not a load-balanced set whose backends can
 * lag one another (a lagging one could show a nonce taken and no receipt, and
 * a mined transfer would read as never sent).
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
 * What one lender transaction paid `to` (accounts/hot-wallet.ts walletPaidIn):
 * read from that transaction's own receipt. A loan asks this of the transfer
 * written down on it (loans/disburse.ts), so another loan's money on the same
 * deal address never counts as paying it, and no log range is scanned.
 */
export const lenderPaidIn = (lw: HotWallet, tx: string, to: string): Promise<bigint> => walletPaidIn(lw, tx, to);
