import { ethers } from 'ethers';
import type { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { securexEnv } from '../securex/runtime';
import { knownRail, originOf, railCurrency, railFor } from '../rails/rail-of';
import { USD_RAIL_CURRENCY } from '../rails/rail';
import { hotWallet } from './hot-wallet';
import { credit } from './ledger';
import { isPublicPurpose } from '../rails/public-payouts';

export class PublicPayoutNotReturnableError extends Error {
  constructor() { super("a public deal's payout goes to the wallet stamped on the deal, never to an account: it is held and retried until that wallet can receive"); }
}

/**
 * A payout on a rail whose money is not the USD mirror (Bitcoin: mBTC). A
 * return re-mints the payout in the USD mirror and credits the USDC account
 * ledger: for BTC that would turn bitcoin into dollars. There is no BTC
 * ledger to give it back to, so it is refused until one exists; it is retried
 * instead, and a payment that does confirm moves it to PAID by itself.
 */
export class PayoutNotReturnableError extends Error {
  constructor(network: string, currency: string) {
    super(`a ${network} payout is in ${currency}: a return re-mints in the USD mirror and credits the USDC account ledger, and there is no ${currency} ledger, so it is never returned; retry it (an operator can first abandon its Bitcoin payment where the chain allows)`);
    this.name = 'PayoutNotReturnableError';
  }
}

/**
 * Give a STUCK payout back to the account it came from (rails/withdrawals.ts).
 *
 * Proven unpaid on its chain first -- a payout that went through after all
 * is marked PAID and nothing is returned. Then the leg is closed (RETURNED,
 * so the payout runner can never pick it up), the amount is minted again on
 * SecureX into the platform hot wallet under the same chain's origin -- the
 * collateral that backed it never left that chain -- and the company's
 * account is credited back.
 */
export async function returnStuckPayout(repo: DealRepository, withdrawalId: string, actor: string)
  : Promise<{ alreadyPaid: boolean; txHash: string | null }> {
  const w = await repo.withdrawalById(withdrawalId);
  // A public deal's payout or refund belongs to the wallet stamped on the
  // deal: there is no account to give it to. It is HELD and retried instead.
  if (w && isPublicPurpose(w.purpose)) throw new PublicPayoutNotReturnableError();
  if (!w || w.status !== 'STUCK') throw new Error('only a stuck payout can be returned');
  // Before anything is read, minted or credited: only a USD-mirror payout can go back to the USDC ledger.
  // (A network no kind answers to is left to railFor below, which refuses it as before.)
  const rail = knownRail(w.network);
  if (rail && railCurrency(rail) !== USD_RAIL_CURRENCY) throw new PayoutNotReturnableError(w.network, railCurrency(rail));
  const hw = hotWallet();
  const sx = securex()?.sx;
  if (!hw || !sx) throw new Error('this deployment has no SecureX accounts');
  const gross = BigInt(w.gross);
  const paidTx = await railFor(w.network).findPayment({
    destination: w.destination, gross, redemptionRef: w.redemptionRef, payoutNonce: w.payoutNonce ?? null,
  });
  if (paidTx) {
    await repo.updateWithdrawal(w.id, { status: 'PAID', payTx: paidTx, error: null });
    return { alreadyPaid: true, txHash: null };
  }
  const origin = originOf(w.network);
  await repo.updateWithdrawal(w.id, { status: 'RETURNED', error: 'returned to the account by an operator' });
  const env = await securexEnv();
  const minted = await sx.issueDeposit(hw.address, gross, origin, ethers.id(`returned:${w.redemptionRef}`));
  await credit({ userId: w.userId, kind: 'WITHDRAW_REVERSED', amount: ethers.formatUnits(gross, env.decimals), ref: w.id, network: w.network, tx: minted.txHash });
  // A deal's withdrawal is written for its party: a back-to-back sale's trader's would go to the platform log (b2b/view.ts moneyAuditTarget).
  const payload = { withdrawalId: w.id, network: w.network, amount: ethers.formatUnits(gross, env.decimals) };
  if (w.dealId) await repo.recordPartyMoneyAudit(w.dealId, w.party, actor, 'PAYOUT_RETURNED', payload);
  else await repo.recordAudit(null, actor, 'PAYOUT_RETURNED', payload);
  return { alreadyPaid: false, txHash: minted.txHash };
}
