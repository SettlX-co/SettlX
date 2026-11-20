import { ethers } from 'ethers';
import type { DealRepository } from '../deal.repository';
import { dealToken, securexEnv, securexSettlement } from './runtime';
import type { SecurexSettlement, TopUpHold } from './settlement';
import { STALE_SIGNED_SECS, pendingState, reconcileTopUp, type TopUpBook } from './top-up';

/**
 * The live wiring around a guaranty-fund top-up's row (securex/top-up.ts):
 * how runTopUp and reconcileTopUp record and audit it, and the settling of a
 * deal's pending top-ups that nobody is relaying -- from a read of the deal,
 * the operators' reconcile and the account sweep (accounts/sweep.ts).
 */

export type TopUpLog = (message: string, detail: Record<string, unknown>) => void;

/** SIGNED rows last written before this have lost their relayer (STALE_SIGNED_SECS). */
export const staleSignedBefore = (): Date => new Date(Date.now() - STALE_SIGNED_SECS * 1000);

/** How a top-up row of `deal`, held under `hold`, is recorded, audited as `actor`, and settled through `s`. */
export function topUpBook(
  repo: DealRepository, deal: any, row: { seq: number; amountBase: string }, hold: TopUpHold, actor: string,
  decimals: number, s: SecurexSettlement, log: TopUpLog, extra: Record<string, unknown> = {},
): TopUpBook {
  const money = (v: bigint) => ethers.formatUnits(v, decimals);
  return {
    result: (r) => repo.setFundTopUpResult(hold, r),
    movedNothing: () => s.topUpMovedNothing(deal, row.seq),
    resolve: () => s.resolveTopUp(deal, row.seq, hold),
    audit: (event, d) => repo.recordAudit(deal.id, actor, event, {
      seq: row.seq, amount: money(BigInt(row.amountBase)), ...extra,
      ...(d.txHash !== undefined ? { txHash: d.txHash } : {}),
      ...(d.source ? { source: d.source } : {}),
      ...(d.returned !== undefined ? { returned: money(d.returned) } : {}),
      ...(d.delivered !== undefined ? { delivered: money(d.delivered) } : {}),
    }),
    log: (message, err) => log(message, { dealId: deal.id, seq: row.seq, err: (err as Error)?.message ?? String(err) }),
  };
}

/**
 * Settle a deal's pending top-ups that no one is relaying (reconcileTopUp):
 * DONE when one landed, VOID -- what it took given back -- when the escrow
 * closed before it could. Never throws: what cannot be settled now stays
 * pending for the next look.
 */
export async function reconcileDealTopUps(
  repo: DealRepository, deal: any, log: TopUpLog,
  rows?: Array<{ id: string; seq: number; amountBase: string; status: string; updatedAt: Date }>,
): Promise<Array<{ id: string; seq: number; outcome: string }>> {
  try {
    const pending = (rows ?? await repo.fundTopUps(deal.id)).filter((r) => pendingState(r) === 'retryable');
    if (pending.length === 0) return [];
    const token = await dealToken(repo, deal);
    const env = await securexEnv(token);
    const s = securexSettlement(repo, token);
    const out: Array<{ id: string; seq: number; outcome: string }> = [];
    for (const r of pending) {
      try {
        const o = await reconcileTopUp(
          async () => {
            const held = await repo.claimFundTopUp(r.id, staleSignedBefore());
            return held ? { id: held.id, claim: held.claim } : null;
          },
          (hold) => topUpBook(repo, deal, r, hold, 'system', env.decimals, s, log, { settledBy: 'reconcile' }),
        );
        out.push({ id: r.id, seq: r.seq, outcome: o?.kind ?? 'held' });
      } catch (e: any) {
        log('could not reconcile a pending top-up', { dealId: deal.id, seq: r.seq, err: e?.message });
        out.push({ id: r.id, seq: r.seq, outcome: 'error' });
      }
    }
    return out;
  } catch (e: any) {
    log('could not reconcile the pending top-ups of a deal', { dealId: deal.id, err: e?.message });
    return [];
  }
}

/** For the account sweep: settle the pending top-ups of a deal whose escrow it found closed. */
export async function settleClosedDealTopUps(repo: DealRepository, dealId: string, log: TopUpLog): Promise<void> {
  const deal = await repo.get(dealId);
  if (deal?.escrowContractId) await reconcileDealTopUps(repo, deal, log);
}
