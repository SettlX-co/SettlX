import { pg } from '../../db/client';
import type { DealRepository } from '../../deal.repository';
import { withPassLock, type PassLockSql } from '../reserves';
import { Alarms, stepFailed, stepKey } from './alarms';
import { bitcoinRailConfig, type BitcoinRailConfig } from './config';
import { BTC_MIRROR_TOKEN_ENV, recordedBtcMirror } from './mirror';
import { secretOrUndefined } from '../../secrets';
import {
  creditBitcoinDeposits, verifiedChain, type BitcoinChain, type BitcoinCreditResult, type BitcoinCreditStore, type Log, type VerifiedChain,
} from './deposits';
import { Esplora } from './esplora';
import { bitcoinCreditStore, bitcoinSweepStore } from './store';
import { sweepBitcoinDeposits, treasuryAddress, type SweepResult, type SweepStore } from './sweep';

/**
 * One pass of the Bitcoin rail's deposits: check every Esplora URL is on the
 * configured chain, then credit (deposits.ts) and sweep (sweep.ts), under a
 * Postgres session advisory lock of its own so two processes never run it at
 * once (the runtime's `running` flag covers one process). The withdrawals and
 * the payment watch run in the same pass, under the same lock (`payouts`,
 * wired by runtime.ts), and so do the operator's abandons (bitcoin/operator.ts):
 * one lock per network for everything that moves this rail's bitcoin.
 */

/** The advisory lock namespace of the Bitcoin deposit pass (withPassLock). */
export const BITCOIN_PASS_LOCK_NAMESPACE = 'rails-bitcoin-deposits:';

/** The Bitcoin rail as the engine runs it: its configuration and the mBTC mirror it mints (D1: BTC stays BTC). */
export interface BitcoinRuntime { cfg: BitcoinRailConfig; mirrorToken: string }

/**
 * The Bitcoin rail its settings describe: null when it is not configured (off,
 * like the other rails, and SECUREX_BTC_TOKEN is not needed), or a throw that
 * keeps it off (boot.ts; mainnet in this phase stops the engine): a wrong
 * value, or a configured rail with no mBTC mirror recorded. Without SECUREX_BTC_TOKEN a deposit would be
 * minted through the deployment's default client, in the USD mirror.
 */
export function bitcoinRuntime(
  env: Record<string, string | undefined> = process.env,
  secret: (name: string) => string | undefined = secretOrUndefined,
): BitcoinRuntime | null {
  const cfg = bitcoinRailConfig(env, secret);
  if (!cfg) return null;
  const how = `deploy the mBTC mirror with \`npm run btc:token\` and set ${BTC_MIRROR_TOKEN_ENV} to its address; a Bitcoin deposit must never mint the USD mirror`;
  let mirrorToken: string | null;
  try {
    mirrorToken = recordedBtcMirror(env);
  } catch (e) {
    throw new Error(`the Bitcoin rail is configured but ${(e as Error).message}: ${how} (btc:token)`);
  }
  if (!mirrorToken) throw new Error(`the Bitcoin rail is configured but ${BTC_MIRROR_TOKEN_ENV} is not set: ${how} (btc:token)`);
  return { cfg, mirrorToken };
}

/** Alarm rate limits and failure counts per network, for the life of the process. */
const alarmsByNetwork = new Map<string, Alarms>();
/** The network's long-lived alarms: shared by the deposit, sweep, withdrawal and payment passes, so rate limits survive passes. */
export function bitcoinAlarms(network: string): Alarms { return alarmsOf(network); }
function alarmsOf(network: string): Alarms {
  let a = alarmsByNetwork.get(network);
  if (!a) { a = new Alarms(); alarmsByNetwork.set(network, a); }
  return a;
}

/** The relay bound to the mBTC mirror (runtime.ts: `sx.withToken(mirrorToken)`). */
type Sx = { issueDeposit(to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }> };

export interface BitcoinTickDeps {
  /**
   * The withdrawal side, run in the same pass under the same lock, after the
   * sweep, on the same verified chain (runtime.ts: runWithdrawals and the
   * payment watch). Skipped, like the sweep, while the explorer is behind.
   */
  payouts?: (chain: VerifiedChain, alarms: Alarms) => Promise<unknown>;
  sql?: PassLockSql;
  chainOf?: (urls: readonly string[]) => BitcoinChain;
  credits?: BitcoinCreditStore;
  sweeps?: SweepStore;
  alarms?: Alarms;
}

export interface BitcoinTickResult {
  refused: boolean; busy: boolean; deposits: BitcoinCreditResult | null; sweep: SweepResult | null; payouts?: unknown;
}

export async function bitcoinTick(
  repo: Pick<DealRepository, 'recordDepositCredit'>, sx: Sx, cfg: BitcoinRailConfig, log: Log, alert: Log, deps: BitcoinTickDeps = {},
): Promise<BitcoinTickResult> {
  const net = cfg.network;
  const alarms = deps.alarms ?? alarmsOf(net);
  const v = await verifiedChain(net, cfg.esploraUrls, deps.chainOf ?? ((urls) => new Esplora(urls)));
  for (const r of v.refused) {
    if (alarms.should(`backend:${r.host}`)) alert(`bitcoin ${net}: Esplora ${r.host} is not used this pass: ${r.reason}`);
  }
  if (!v.chain) {
    if (alarms.should('no-backend')) alert(`bitcoin ${net}: no Esplora URL answered the ${net} genesis block; nothing is credited or swept this pass`);
    return { refused: true, busy: false, deposits: null, sweep: null };
  }
  const chain = v.chain;
  const treasury = treasuryAddress(cfg);
  /** One step: its failure is said (stepFailed) and leaves the next to run. */
  const step = async <T>(name: string, run: () => Promise<T>): Promise<T | null> => {
    try {
      const r = await run();
      alarms.cleared(stepKey(name));
      return r;
    } catch (e) {
      stepFailed(alarms, net, name, e, log, alert);
      return null;
    }
  };
  const ran = await withPassLock(deps.sql ?? pg, net, async () => {
    const deposits = await step('deposits', () => creditBitcoinDeposits({
      network: net, confirmations: cfg.confirmations, maxTreasury: cfg.maxTreasury, treasuryAddress: treasury,
      chain, store: deps.credits ?? bitcoinCreditStore(net),
      issueDeposit: (to, amount, origin, ref) => sx.issueDeposit(to, amount, origin, ref),
      recordCredit: (c) => repo.recordDepositCredit({
        intentId: c.intentId, depositRef: c.depositRef,
        gross: c.gross.toString(), fee: c.fee.toString(), net: c.net.toString(), mintTx: c.mintTx,
      }),
      log, alert, alarms,
    }));
    // Whether the explorer is behind the last pass is the deposit step's to say: unsaid, nothing is swept or paid on it.
    if (!deposits || deposits.behind) return { deposits, sweep: null, payouts: undefined };
    const sweep = await step('sweep', () => sweepBitcoinDeposits({
      network: net, confirmations: cfg.confirmations, depositSeed: cfg.depositSeed, treasuryAddress: treasury,
      chain, store: deps.sweeps ?? bitcoinSweepStore(net), log, alert, alarms,
    }));
    // A name of its own: the withdrawals and the payment watch each keep their count (runtime.ts bitcoinPayouts), and a
    // success here, which is only that neither threw out of there, must not clear them.
    const payouts = deps.payouts ? await step('payouts', () => deps.payouts!(chain, alarms)) ?? undefined : undefined;
    return { deposits, sweep, payouts };
  }, BITCOIN_PASS_LOCK_NAMESPACE);
  if (!ran.ran) {
    log(`bitcoin ${net}: another process holds the deposit pass; skipped`);
    return { refused: false, busy: true, deposits: null, sweep: null };
  }
  return { refused: false, busy: false, ...ran.value };
}
