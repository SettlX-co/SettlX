import { hotWallet, securexWalletFromKey, transferStanding, walletPaidIn, type HotWallet } from '../accounts/hot-wallet';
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
 *
 * Runbook: SECUREX_LENDER_KEY is never rotated while any loan is DISBURSED or
 * OVERDUE and not seen delivered (SELECT id FROM deal_loans WHERE status IN
 * ('DISBURSED', 'OVERDUE') AND delivered_at IS NULL must return nothing).
 * A loan's transfer is judged by its nonce against the lender address's own
 * count: read with another key, a transfer the old key signed that a node
 * still holds would read FAILED, be sent afresh by the funding or cancelled
 * by the loans pass, and could then land as well. lenderStanding refuses a
 * transfer the node shows signed by another key, but a node that has dropped
 * it from its pool cannot tell. Rotate only once every such loan is delivered
 * or closed.
 */
let cached: HotWallet | null | undefined;

export function lenderWallet(): HotWallet | null {
  if (cached !== undefined) return cached;
  let lw: HotWallet | null;
  try {
    lw = securexWalletFromKey(secretOrUndefined('SECUREX_LENDER_KEY'));
  } catch {
    // Every secure funding asks for the lender (loans/live.ts, loan or not): a key that is not one turns lending off,
    // once and loudly, rather than failing them all. The error is not logged: ethers quotes the value it refused.
    console.error('SECUREX_LENDER_KEY is not a usable key: lending is off');
    return (cached = null);
  }
  const hw = hotWallet();
  if (lw && hw && lw.address.toLowerCase() === hw.address.toLowerCase()) {
    console.error('SECUREX_LENDER_KEY is the hot wallet key: lending is off, client money is never lent');
    return (cached = null);
  }
  return (cached = lw);
}

/**
 * What one lender transaction paid `to` (accounts/hot-wallet.ts walletPaidIn):
 * read from that transaction's own receipt. A loan asks this of the transfer
 * written down on it (loans/disburse.ts), so another loan's money on the same
 * deal address never counts as paying it, and no log range is scanned.
 */
export const lenderPaidIn = (lw: HotWallet, tx: string, to: string): Promise<bigint> => walletPaidIn(lw, tx, to);

/**
 * How a loan's written-down transfer stands (accounts/hot-wallet.ts
 * transferStanding), once the node shows it signed by this lender key: one
 * signed by another (a rotated SECUREX_LENDER_KEY) throws, since this key's
 * nonce count says nothing of it and FAILED could be read wrongly. One the
 * node no longer holds is read as before (see the runbook note above).
 */
export async function lenderStanding(lw: HotWallet, s: { tx: string; nonce: number }): Promise<'MINED' | 'PENDING' | 'FAILED'> {
  const sent = await lw.provider.getTransaction(s.tx);
  if (sent && sent.from.toLowerCase() !== lw.address.toLowerCase()) {
    throw new Error(
      `the loan transfer ${s.tx} was signed by another lender key (${sent.from}): its standing cannot be read with this one; SettlX must look at it`,
    );
  }
  return transferStanding(lw, s);
}
