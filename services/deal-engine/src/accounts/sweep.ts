import { ethers } from 'ethers';
import { splitLinkedSaleAccount, type AccountSplitDeps } from '../b2b/account-split';
import type { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { keyAddress } from '../securex/seats';
import { canCollect, collect, collectedFrom, hotWallet } from './hot-wallet';
import { credit } from './ledger';
import { sweptToAccount } from '../modes-guards';
import { creditReturnRepayingLoan, loanDeliveredTo } from '../loans/repay';

/**
 * Keeps company accounts true, every pass of the rails loop.
 *
 * 1. A deposit into an account, once minted to the hot wallet, is credited to
 *    the company (the credit row is the proof; the ledger entry follows it).
 * 2. An account withdrawal refused before anything was burned is credited back.
 * 3. Money a deal paid to a party's deal address (a tranche, a refund, the
 *    unused fund) is collected into the hot wallet and credited to that party,
 *    except a back-to-back sale's tranche, which is split with its supplier
 *    (b2b/account-split.ts). The credit is read from the chain -- every
 *    Transfer from the deal address into the hot wallet -- so a crash
 *    between collecting and crediting loses nothing: the next pass finds the
 *    transfer and credits it. A buyer's credit from a deal SettlX financed
 *    repays the loan first (LOAN_REPAY), in the same transaction
 *    (loans/repay.ts); it waits, uncredited and the address kept open, while
 *    the loan's own transfer is not seen on that address.
 *
 * A buyer's deal address is only collected from once the escrow has pulled
 * what it needs (or the deal was cancelled before): before that, what is
 * there is the funding the platform just sent. The same holds while a
 * guaranty-fund top-up of the deal is being sent or awaits its retry. A seller's address only ever
 * receives payouts. A deal address is closed once its deal is over and it is
 * empty, and for a buyer, no top-up of the deal is pending.
 *
 * Only the deal's own buyer and seller are swept; any other key on a deal is
 * ignored. A transfer already recorded as a public deal's payout
 * (rails/public-payouts.ts) is never credited to an account as well: that is
 * an alarm, logged and audited.
 */

const CLOSED_ON_CHAIN = new Set(['Settled', 'Refunded', 'Shredded']);
const warned = new Set<string>();

/**
 * `settleTopUps` settles the pending guaranty-fund top-ups of a deal whose
 * escrow the sweep finds closed (securex/top-up-reconcile.ts): one nobody
 * looks at again still becomes VOID, and its buyer's address is swept.
 * `b2b` splits a secure back-to-back sale's tranches with its supplier (b2b/account-split.ts).
 */
export async function accountsTick(
  repo: DealRepository, decimals: number, log: (m: string, x?: unknown) => void,
  settleTopUps?: (dealId: string) => Promise<void>,
  b2b?: AccountSplitDeps,
) {
  const hw = hotWallet();
  const sx = securex()?.sx;
  if (!hw || !sx) return { credited: 0, collected: 0, closed: 0 };
  const money = (v: bigint | string) => ethers.formatUnits(BigInt(v), decimals);
  let credited = 0, collected = 0, closed = 0;

  for (const d of await repo.uncreditedAccountDeposits()) {
    if (await credit({ userId: d.user_id, kind: 'DEPOSIT', amount: money(d.net), ref: d.deposit_ref, network: d.network, tx: d.mint_tx })) credited++;
  }
  for (const w of await repo.failedUnburnedAccountWithdrawals()) {
    if (await credit({ userId: w.userId, kind: 'WITHDRAW_REVERSED', amount: money(w.gross), ref: w.id, network: w.network })) credited++;
  }

  for (const k of await repo.openSecurexDealKeys()) {
    // A public deal's money is paid on to the party's own wallet, never
    // credited to an account (platform modes part B): not swept here.
    if (!sweptToAccount(k)) continue;
    if (k.subject_id !== k.buyer_id && k.subject_id !== k.seller_id) {
      if (!warned.has(`stranger:${k.id}`)) {
        warned.add(`stranger:${k.id}`);
        log('a key on a deal belongs to neither party of the deal; not swept', { dealId: k.deal_id, keyId: k.id });
      }
      continue;
    }
    const address = keyAddress(k.public_key_jwk as any);
    if (!address) continue;
    try {
      // A back-to-back sale (b2b/): the trader's tranches are split with the supplier, never credited whole. Its
      // address never reaches the plain crediting below, with the split wired or not, and by its role, not its
      // link: the link row goes with the purchase's erasure, and the plain crediting would then pay every past
      // split transfer to the trader again.
      if (k.b2b_role === 'SALE' && k.subject_id === k.seller_id) {
        if (!b2b) {
          if (!warned.has(`b2b:${k.id}`)) {
            warned.add(`b2b:${k.id}`);
            log("a back-to-back sale's seller address is not swept: the pass has no split", { dealId: k.deal_id });
          }
          continue;
        }
        const r = await splitLinkedSaleAccount(b2b, {
          dealId: k.deal_id, traderId: k.subject_id, escrowDealId: k.escrow_contract_id, state: k.state,
        }, address);
        credited += r.credited;
        collected += r.collected;
        // A collected transfer not split yet (waiting on its guard, or a split that failed) keeps the address open.
        if (r.balance === 0n && !r.waiting) {
          const onChain = k.escrow_contract_id ? (await sx.readDeal(k.escrow_contract_id)).state : null;
          if (k.state === 'CANCELLED' || (onChain !== null && CLOSED_ON_CHAIN.has(onChain))) {
            await repo.closeDealKey(k.id);
            closed++;
          }
        }
        continue;
      }
      // A buyer's return whose loan is not seen on the address yet: not credited, and the address is not closed.
      let loanWaiting = false;
      const creditReturns = async () => {
        const transfers = await collectedFrom(hw, address);
        const paidPublicly = await repo.publicCollectRefsAmong(transfers.map((t) => t.ref));
        for (const t of transfers) {
          if (paidPublicly.has(t.ref)) {
            if (!warned.has(`conflict:${t.ref}`)) {
              warned.add(`conflict:${t.ref}`);
              log('ALARM: a collection from a deal address is already a public payout; not credited to an account', { dealId: k.deal_id, ref: t.ref });
              await repo.recordAudit(k.deal_id, 'system', 'DEAL_RETURN_CONFLICT', { ref: t.ref, amount: t.amount.toString(), heldBy: 'PUBLIC_PAYOUT' });
            }
            continue;
          }
          const entry = { userId: k.subject_id, kind: 'DEAL_RETURN' as const, amount: money(t.amount), ref: t.ref, dealId: k.deal_id, tx: t.tx };
          // The buyer's money coming back from a deal SettlX financed repays the loan first, in the same
          // transaction (loans/repay.ts). Only the borrower's credits from that deal count; the seller's never do,
          // nor a back-to-back sale's trader split above.
          if (k.subject_id !== k.buyer_id) {
            if (await credit(entry)) credited++;
            continue;
          }
          const r = await creditReturnRepayingLoan(entry, decimals, loanDeliveredTo(address));
          if (r.waiting) {
            loanWaiting = true;
            if (!warned.has(`loan-wait:${t.ref}`)) {
              warned.add(`loan-wait:${t.ref}`);
              log("a buyer's return waits: the deal's loan is not seen on their deal address; not credited, retried every pass", { dealId: k.deal_id, ref: t.ref });
            }
            continue;
          }
          if (r.credited) credited++;
          if (r.repaid) {
            // Platform-level: the loan outlives the deal's erasure. The repayment is already recorded; a lost audit is only logged.
            await repo.recordAudit(null, 'system', 'LOAN_REPAID', {
              loanId: r.repaid.loanId, dealId: k.deal_id, source: 'DEAL_RETURN', amount: r.repaid.amount.toString(), ref: `loan:${t.ref}`,
            }).catch((e: unknown) => log('LOAN_REPAID audit not written', { loanId: r.repaid!.loanId, error: String(e) }));
          }
        }
      };
      await creditReturns();

      const onChain = k.escrow_contract_id ? (await sx.readDeal(k.escrow_contract_id)).state : null;
      const isBuyer = k.subject_id === k.buyer_id;
      const cancelled = k.state === 'CANCELLED';
      // A top-up being sent, or awaiting its retry, owns what the buyer's address holds (securex/top-up.ts):
      // collected, the top-up could not land until it was brought again. Asked here and again just before the
      // collect is sent; a top-up that starts in between can still see its money collected, and then waits,
      // pending, rather than being paid twice: no more is ever sent for one top-up than was debited for it
      // (SecurexSettlement.topUpFromAccount), and it is given back if the deal closes first (resolveTopUp).
      let toppingUp = isBuyer && await repo.hasPendingTopUp(k.deal_id);
      if (toppingUp && settleTopUps && onChain !== null && CLOSED_ON_CHAIN.has(onChain)) {
        await settleTopUps(k.deal_id);
        toppingUp = await repo.hasPendingTopUp(k.deal_id);
      }
      const mayCollect = !toppingUp && (!isBuyer || cancelled || (onChain !== null && onChain !== 'Created' && onChain !== 'None'));
      let balance = await sx.tokenBalance(address);
      if (balance > 0n && mayCollect) {
        if (!(await canCollect(hw, address))) {
          // Said once per address per process, not every pass.
          if (!warned.has(address)) {
            warned.add(address);
            log('deal address holds money but its owner has not let the account collect it', { dealId: k.deal_id });
          }
        } else if (isBuyer && await repo.hasPendingTopUp(k.deal_id)) {
          // A top-up began since the first look: its money is not ours to collect.
        } else {
          await collect(hw, address, balance);
          collected++;
          await creditReturns();
          balance = await sx.tokenBalance(address);
        }
      }
      const over = cancelled || (onChain !== null && CLOSED_ON_CHAIN.has(onChain));
      // Never while a top-up of the deal is pending: a hot-wallet transfer of it may still land on this
      // address, and a closed key is never swept again (repo.openSecurexDealKeys).
      // Nor while a return waits on the deal's loan: a closed key's transfers are never read again.
      if (over && balance === 0n && !loanWaiting && !(isBuyer && await repo.hasPendingTopUp(k.deal_id))) {
        await repo.closeDealKey(k.id);
        closed++;
      }
    } catch (e) {
      log('account sweep failed for a deal address', { dealId: k.deal_id, error: String(e) });
    }
  }
  if (credited || collected || closed) log('accounts pass', { credited, collected, closed });
  return { credited, collected, closed };
}
