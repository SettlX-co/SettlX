import { pg } from '../../db/client';
import type { DealRepository } from '../../deal.repository';
import { withPassLock, type PassLockSql } from '../reserves';
import type { BitcoinRailConfig } from './config';
import { creditBitcoinDeposits, verifiedChain, type BitcoinChain, type BitcoinCreditResult, type BitcoinCreditStore, type Log } from './deposits';
import { Esplora } from './esplora';
import { bitcoinCreditStore, bitcoinSweepStore } from './store';
import { sweepBitcoinDeposits, treasuryAddress, type SweepResult, type SweepStore } from './sweep';

/**
 * One pass of the Bitcoin rail's deposits: check every Esplora URL is on the
 * configured chain, then credit (deposits.ts) and sweep (sweep.ts), under a
 * Postgres session advisory lock of its own so two processes never run it at
 * once (the runtime's `running` flag covers one process). No adapter is
 * registered here (Task 6); withdrawals are Task 5.
 */

/** The advisory lock namespace of the Bitcoin deposit pass (withPassLock). */
export const BITCOIN_PASS_LOCK_NAMESPACE = 'rails-bitcoin-deposits:';

type Sx = { issueDeposit(to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }> };

export interface BitcoinTickDeps {
  sql?: PassLockSql;
  chainOf?: (urls: readonly string[]) => BitcoinChain;
  credits?: BitcoinCreditStore;
  sweeps?: SweepStore;
}

export interface BitcoinTickResult { refused: boolean; busy: boolean; deposits: BitcoinCreditResult | null; sweep: SweepResult | null }

export async function bitcoinTick(
  repo: Pick<DealRepository, 'recordDepositCredit'>, sx: Sx, cfg: BitcoinRailConfig, log: Log, alert: Log, deps: BitcoinTickDeps = {},
): Promise<BitcoinTickResult> {
  const net = cfg.network;
  const v = await verifiedChain(net, cfg.esploraUrls, deps.chainOf ?? ((urls) => new Esplora(urls)));
  for (const r of v.refused) alert(`bitcoin ${net}: Esplora ${r.host} is not used this pass: ${r.reason}`);
  if (!v.chain) {
    alert(`bitcoin ${net}: no Esplora URL answered the ${net} genesis block; nothing is credited or swept this pass`);
    return { refused: true, busy: false, deposits: null, sweep: null };
  }
  const chain = v.chain;
  const treasury = treasuryAddress(cfg);
  const ran = await withPassLock(deps.sql ?? pg, net, async () => {
    const deposits = await creditBitcoinDeposits({
      network: net, confirmations: cfg.confirmations, maxTreasury: cfg.maxTreasury, treasuryAddress: treasury,
      chain, store: deps.credits ?? bitcoinCreditStore(net),
      issueDeposit: (to, amount, origin, ref) => sx.issueDeposit(to, amount, origin, ref),
      recordCredit: (c) => repo.recordDepositCredit({
        intentId: c.intentId, depositRef: c.depositRef,
        gross: c.gross.toString(), fee: c.fee.toString(), net: c.net.toString(), mintTx: c.mintTx,
      }),
      log, alert,
    });
    let sweep: SweepResult | null = null;
    if (!deposits.behind) {
      try {
        sweep = await sweepBitcoinDeposits({
          network: net, confirmations: cfg.confirmations, depositSeed: cfg.depositSeed, treasuryAddress: treasury,
          chain, store: deps.sweeps ?? bitcoinSweepStore(net), log, alert,
        });
      } catch (e) {
        log(`bitcoin ${net}: sweep failed, will retry`, String(e));
      }
    }
    return { deposits, sweep };
  }, BITCOIN_PASS_LOCK_NAMESPACE);
  if (!ran.ran) {
    log(`bitcoin ${net}: another process holds the deposit pass; skipped`);
    return { refused: false, busy: true, deposits: null, sweep: null };
  }
  return { refused: false, busy: false, ...ran.value };
}
