import { horizonPaymentSource } from '@securex/core';
import type { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { creditStellarDeposits } from './deposits';
import { runWithdrawals, type WithdrawalRow, type WithdrawalStatus } from './withdrawals';
import { stellarOriginId } from './fees';
import {
  assetBalance, depositKeypair, payWithdrawal, stellarRail, sweepCredit, type StellarRail,
} from './stellar';

/** How often the rails look for deposits and run withdrawals. */
export const RAILS_EVERY_MS = 15_000;

export function stellarOrigin(rail: StellarRail): string {
  return stellarOriginId(rail.passphrase);
}

/** One pass: credit and sweep deposits, then burn and pay withdrawals. */
export async function railsTick(repo: DealRepository, log: (msg: string, detail?: unknown) => void) {
  const rail = stellarRail();
  const sx = securex()?.sx;
  if (!rail || !sx) return;
  const decimals = await sx.tokenDecimals();

  const deposits = await creditStellarDeposits({
    open: async () => (await repo.watchedDealDeposits(rail.network)).map((d) => ({
      id: d.id, account: d.accountRef, recipient: d.recipient!, origin: d.origin, cursor: d.cursor,
    })),
    saveCursor: (id, c) => repo.saveDepositCursor(id, c),
    source: (account) => horizonPaymentSource({ baseUrl: rail.horizonUrl, account }),
    issueDeposit: (to, amount, origin, ref) => sx.issueDeposit(to, amount, origin, ref),
    recordCredit: (c) => repo.recordDepositCredit({
      intentId: c.intentId, depositRef: c.depositRef,
      gross: c.gross.toString(), fee: c.fee.toString(), net: c.net.toString(), mintTx: c.mintTx,
    }),
    unswept: async () => (await repo.unsweptDepositCredits()).map(({ credit, account }) => ({
      id: credit.id, intentId: credit.intentId, depositRef: credit.depositRef, account,
      gross: BigInt(credit.gross), fee: BigInt(credit.fee), net: BigInt(credit.net), mintTx: credit.mintTx,
    })),
    sweep: (c) => sweepCredit(rail, depositKeypair(rail, c.intentId), c.net, c.fee, c.depositRef),
    markSwept: (id, tx) => repo.markDepositSwept(id, tx),
    asset: { code: rail.asset.code, issuer: rail.asset.issuer! },
    networkId: rail.passphrase,
    decimals,
    log,
  });

  const origin = stellarOrigin(rail);
  const withdrawals = await runWithdrawals({
    pending: async () => (await repo.pendingWithdrawals()).map((w): WithdrawalRow => ({
      id: w.id, status: w.status as WithdrawalStatus, holder: w.holder, destination: w.destination,
      gross: BigInt(w.gross), net: BigInt(w.net), fee: BigInt(w.fee), redemptionRef: w.redemptionRef,
      permitDeadline: BigInt(w.permitDeadline), permitSignature: w.permitSignature,
    })),
    burn: (w) => sx.redeemWithPermit(w.holder, w.gross, origin, w.redemptionRef, w.permitDeadline, w.permitSignature),
    pay: (w) => payWithdrawal(rail, w.destination, w.net, w.fee, w.redemptionRef),
    treasuryBalance: () => assetBalance(rail, rail.treasury.publicKey(), decimals),
    update: (id, patch) => repo.updateWithdrawal(id, patch),
    log,
  });

  if (deposits.minted || deposits.swept || withdrawals.burned || withdrawals.paid || withdrawals.failed) {
    log('rails pass', { ...deposits, ...withdrawals });
  }
}

/** Run the rails every RAILS_EVERY_MS, one pass at a time. */
export function startRails(repo: DealRepository, log: (msg: string, detail?: unknown) => void): boolean {
  if (!stellarRail() || !securex()) return false;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await railsTick(repo, log); }
    catch (e) { log('rails pass failed', String(e)); }
    finally { running = false; }
  };
  setInterval(() => { void tick(); }, RAILS_EVERY_MS).unref();
  void tick();
  return true;
}
