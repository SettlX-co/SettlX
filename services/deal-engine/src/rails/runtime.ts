import { complianceEnabled, recordCompliance } from '../compliance/record';
import { horizonPaymentSource } from '@securex/core';
import { BTC } from '@settlx/shared';
import { isBtcDeal } from '../modes-guards';
import type { DealRepository } from '../deal.repository';
import { securex } from '../securex.service';
import { creditStellarDeposits } from './deposits';
import { creditEvmDeposits } from './evm-deposits';
import { eraseClosedDeals } from './eraser';
import { evmVaultsOn, reserveNetworks, reservesPass } from './reserves';
import { accountsTick } from '../accounts/sweep';
import {
  cancelPurchasesOfEndedSales, closePurchasesOfRefundedSales, completePurchasesOfCompletedSales, eraseClosedPurchases,
} from '../b2b/eraser';
import { payDueSuppliers, withTimeout } from '../b2b/supplier-pay';
import { liveSupplierPayDeps, liveUnrecordedDeps } from '../b2b/supplier-pay-live';
import { RELEASE_READ_TIMEOUT_MS, unrecordedReleases, watchUnrecordedReleases } from '../b2b/unrecorded';
import { settleClosedDealTopUps } from '../securex/top-up-reconcile';
import { canCollect, collect, collectedFrom, ensureIssuerApproval, hotWallet, hotWalletFor, type HotWallet } from '../accounts/hot-wallet';
import { keyAddress } from '../securex/seats';
import {
  isPublicPurpose, publicPayoutNonce, publicPayoutsTick, publicRedemptionSeed, publicWalletReceives,
  type PayoutHotWallet, type PublicPayoutDeps,
} from './public-payouts';
import { forgetDeal } from '../accounts/ledger';
import { loanDeliveredTo, LoanReturnWaitingError, repayFromPublicReturn } from '../loans/repay';
import { collectRefsRepaid } from '../loans/store';
import { liveLoansTickDeps } from '../loans/live';
import { loansTick } from '../loans/tick';
import { fiatTick } from '../fiat/runtime';
import { chainDealId } from '../securex/actions';
import { NONCE } from '../securex/nonces';
import { platformSign } from '../securex/seats';
import { dealPqLive, dealToken, securexReader } from '../securex/runtime';
import { PERMANENT_PAYOUT_ERROR, runWithdrawals, type WithdrawalDeps, type WithdrawalRow, type WithdrawalStatus } from './withdrawals';
import { stellarOriginId } from './fees';
import {
  assetBalance, depositKeypair, payWithdrawal, receivesAsset, stellarRail, sweepCredit, type StellarRail,
} from './stellar';
import {
  depositEvent, evmOriginId, evmRails, forwardReceived, payEvmWithdrawal, payoutFloat, railVar,
  sweepEscrow, tokenUnitsOf, type EvmRail,
} from './evm';
import type { FeeSource } from './bitcoin/adapter';
import { availableRailAdapters, bitcoinRailForOnePass, bitcoinReceives, configuredRail, knownRail, railAdaptersOf, type Network } from './rail-of';
import { USD_RAIL_CURRENCY } from './rail';
import { bitcoinAlarms, bitcoinTick, type BitcoinRuntime } from './bitcoin/tick';
import { BitcoinGate, mirrorReads } from './bitcoin/boot';
import { refetchSecret } from '../secrets';
import { bitcoinWithdrawalDeps, watchBitcoinPayments, type PaymentWatchResult } from './bitcoin/payments';
import { bitcoinPaymentStore, newestDepositAddress } from './bitcoin/store';
import { bitcoinPayTxRecorder } from './bitcoin/operator';
import type { VerifiedChain } from './bitcoin/deposits';
import { BTC_MIRROR_DECIMALS, BTC_MIRROR_TOKEN_ENV } from './bitcoin/mirror';
import { Alarms, stepFailed, stepKey } from './bitcoin/alarms';

/** The BTC mirror tokens read on chain as carrying the mBTC decimals (checked once per process), and the alarm's rate limit. */
const mbtcChecked = new Set<string>();
const mbtcAlarms = new Alarms();

/** The relay in the recorded BTC mirror, once it is read carrying the mBTC decimals (once per process and token); a throw until then. */
async function mbtcClient(sx: Sx, token: string, alert: (msg: string) => void = () => {}): Promise<Sx> {
  const mbtc = sx.withToken(token);
  const key = token.toLowerCase();
  if (!mbtcChecked.has(key)) {
    const decimals = await mbtc.tokenDecimals();
    if (decimals !== BTC_MIRROR_DECIMALS) {
      if (mbtcAlarms.should(`decimals:${key}`)) {
        alert(`${BTC_MIRROR_TOKEN_ENV} ${token} carries ${decimals} decimals, not ${BTC_MIRROR_DECIMALS}: it is not the mBTC mirror`);
      }
      throw new Error('the recorded BTC mirror is not mBTC');
    }
    mbtcChecked.add(key);
  }
  return mbtc;
}

export type { Network };

/** RAILS_EVERY_MS: 15 s unless set, in whole milliseconds, from 1 s to 1 h. Set but wrong throws, and stops the engine. */
export function railsEveryMs(env: Record<string, string | undefined> = process.env): number {
  const raw = env.RAILS_EVERY_MS;
  if (raw === undefined || raw === '') return 15_000;
  const ms = /^[0-9]{1,9}$/.test(raw) ? Number(raw) : NaN;
  if (!(ms >= 1_000 && ms <= 3_600_000)) throw new Error(`RAILS_EVERY_MS must be a whole number of milliseconds from 1000 to 3600000, not ${JSON.stringify(raw)}`);
  return ms;
}

/** How often the rails look for deposits and run withdrawals. */
export const RAILS_EVERY_MS = railsEveryMs();

export function stellarOrigin(rail: StellarRail): string {
  return stellarOriginId(rail.passphrase);
}

export function evmOrigin(rail: EvmRail): string {
  return evmOriginId(rail.chainId);
}

/** Sepolia's origin by its old name (the e2e scripts). */
export const sepoliaOrigin = evmOrigin;

/**
 * The rails this deployment has for an amount in `currency`, by network: the
 * USD mirror's unless another is named (every account and loan amount is in
 * it). A BTC rail moves mBTC (rails/bitcoin/adapter.ts), so it is listed for
 * BTC alone.
 */
export function availableRails(currency: string = USD_RAIL_CURRENCY): Network[] {
  // The EVM chains in registry order, Ethereum Sepolia first (it is the default chain wherever one is picked), then Stellar.
  return railAdaptersOf(currency).map((a) => a.network);
}

/** The rails a deal's money may move on here, from its currency: Bitcoin for a BTC deal, never for any other. */
export function dealRails(deal: { rail?: string | null; currency?: string | null }): Network[] {
  return availableRails(isBtcDeal(deal) ? BTC.code : USD_RAIL_CURRENCY);
}

/** Every rail this deployment runs, whatever its currency (the reserve report, the rails map, the operator routes). */
export function runningRails(): Network[] {
  return availableRailAdapters().map((a) => a.network);
}

type Log = (msg: string, detail?: unknown) => void;
type Sx = NonNullable<ReturnType<typeof securex>>['sx'];

function pendingRows(repo: DealRepository, network: Network) {
  return async () => (await repo.pendingWithdrawals(network)).map((w): WithdrawalRow => ({
    id: w.id, status: w.status as WithdrawalStatus, holder: w.holder, destination: w.destination,
    gross: BigInt(w.gross), net: BigInt(w.net), fee: BigInt(w.fee), redemptionRef: w.redemptionRef,
    permitDeadline: BigInt(w.permitDeadline), permitSignature: w.permitSignature,
    payoutNonce: w.payoutNonce ? BigInt(w.payoutNonce) : undefined,
    permitValue: w.permitValue ? BigInt(w.permitValue) : undefined,
    attempts: w.attempts, purpose: w.purpose, burnTx: w.burnTx, updatedAt: new Date(w.updatedAt).getTime(),
  }));
}

/**
 * Can a public payout's wallet receive now (rails/public-payouts.ts)? On
 * Stellar the account must exist and trust the asset; only "no such
 * account" reads as no, an outage as "cannot tell" (null). On Bitcoin the
 * rail says it, for a payout of `gross` (BitcoinAdapter.canPay).
 */
function publicReceives(chain: string, address: string, gross?: bigint, fees?: FeeSource): Promise<boolean | null> {
  // No rail for the chain here: nothing could pay it, so nothing is collected.
  if (!configuredRail(chain)) return Promise.resolve(null);
  const stellar = stellarRail();
  return publicWalletReceives(chain, address, stellar ? (a) => receivesAsset(stellar, a) : null, bitcoinReceives(chain, gross, fees));
}

function withdrawalDeps(repo: DealRepository, sx: Sx, network: Network, origin: string, log: Log) {
  return {
    pending: pendingRows(repo, network),
    burn: async (w: WithdrawalRow) => {
      // A public payout burns from the hot wallet with no permit ('0x'): the
      // Issuer must be approved on it (the account route does the same).
      const hw = hotWallet();
      if (isPublicPurpose(w.purpose) && hw) await ensureIssuerApproval(hw, process.env.SECUREX_ISSUER!);
      return sx.redeemWithPermit(
        w.holder, w.gross, origin, w.redemptionRef, w.permitDeadline, w.permitSignature, w.permitValue ?? w.gross,
      );
    },
    update: (id: string, patch: Parameters<WithdrawalDeps['update']>[1]) => repo.updateWithdrawal(id, patch),
    permanentError: (message: string) => knownRail(network)?.permanentPayoutError(message) ?? PERMANENT_PAYOUT_ERROR.test(message),
    log,
  };
}

async function stellarTick(repo: DealRepository, sx: Sx, rail: StellarRail, decimals: number, log: Log) {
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
    unswept: async () => (await repo.unsweptDepositCredits(rail.network)).map(({ credit, account }) => ({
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
  const withdrawals = await runWithdrawals({
    ...withdrawalDeps(repo, sx, rail.network, stellarOrigin(rail), log),
    pay: (w) => payWithdrawal(rail, w.destination, w.net, w.fee, w.redemptionRef),
    treasuryBalance: () => assetBalance(rail, rail.treasury.publicKey(), decimals),
    canReceive: (w) => publicReceives(rail.network, w.destination),
  });
  return { deposits, withdrawals };
}

async function evmTick(repo: DealRepository, sx: Sx, rail: EvmRail, log: Log) {
  // Plain transfers to a deposit's own receiving address (from an exchange,
  // any wallet): forwarded into the deposit contract once confirmed, so the
  // watcher below credits them like any deposit.
  if (rail.depositSeed) {
    for (const i of await repo.watchedDealDeposits(rail.network)) {
      try {
        const tx = await forwardReceived(rail, i.id, i.accountRef);
        if (tx) log(`${rail.network}: forwarded a transfer to a receiving address into the deposit contract`, { depositId: i.id, tx });
      } catch (e) {
        log(`${rail.network}: could not forward a received transfer, will retry`, { depositId: i.id, error: String(e) });
      }
    }
  }
  const cursorName = `${rail.network}:${await rail.escrow.getAddress()}`;
  const toMirror = async (v: bigint) => (await tokenUnitsOf(rail)).toMirror(v);
  const deposits = await creditEvmDeposits({
    origin: rail.provider,
    escrow: rail.escrow,
    confirmations: rail.confirmations,
    startBlock: rail.startBlock,
    maxRange: rail.chain.maxRange,
    originId: evmOrigin(rail),
    cursor: { read: () => repo.railCursor(cursorName), write: (cp) => repo.saveRailCursor(cursorName, cp) },
    intentFor: async (accountRef) => {
      const i = await repo.findDepositIntentByAccountRef(accountRef.toLowerCase());
      return i && i.network === rail.network && i.recipient ? { id: i.id, recipient: i.recipient } : null;
    },
    deposit: (ref) => depositEvent(rail, ref),
    issueDeposit: (to, amount, origin, ref) => sx.issueDeposit(to, amount, origin, ref),
    recordCredit: (c) => repo.recordDepositCredit({
      intentId: c.intentId, depositRef: c.depositRef,
      gross: c.gross.toString(), fee: c.fee.toString(), net: c.net.toString(), mintTx: c.mintTx,
    }),
    toMirror,
    sweep: async () => {
      // With vaults (factory and registry both set) the reserve planner spreads
      // the escrow into them; it is not swept whole into one treasury.
      if (evmVaultsOn(rail.chain)) {
        // Less than one mirror unit left (a token with more decimals) counts as empty: nothing would ever sweep it.
        if ((await toMirror((await rail.token.balanceOf(await rail.escrow.getAddress())) as bigint)) === 0n) {
          await repo.markNetworkCreditsSwept(rail.network, 'swept-to-vaults');
        }
        return null;
      }
      // A deposit is credited only once it is confirmed, and by then an
      // earlier sweep may already have moved its money. So with nothing left
      // in the escrow, every credit is swept, whichever sweep took it.
      const tx = await sweepEscrow(rail);
      await repo.markNetworkCreditsSwept(rail.network, tx ?? 'swept-earlier');
      return tx;
    },
    log,
  });
  const withdrawals = await runWithdrawals({
    ...withdrawalDeps(repo, sx, rail.network, evmOrigin(rail), log),
    pay: (w) => payEvmWithdrawal(rail, w.destination, w.gross, w.payoutNonce!),
    treasuryBalance: () => payoutFloat(rail),
    canReceive: (w) => publicReceives(rail.network, w.destination),
  });
  return { deposits, withdrawals };
}

/**
 * A public payout burns from the hot wallet with no permit: the Issuer must be
 * approved on the token it burns. For Bitcoin that is the mBTC mirror, never
 * the USD one the hot wallet's default contract is.
 */
async function approveIssuerOn(token: string): Promise<void> {
  const hw = hotWallet();
  if (!hw) throw new Error('this deployment has no hot wallet: a public payout cannot be burned');
  await ensureIssuerApproval(hotWalletFor(hw, token), process.env.SECUREX_ISSUER!);
}

/** Null for a half that failed this pass (it said so). */
export interface BitcoinPayoutsResult { withdrawals: Awaited<ReturnType<typeof runWithdrawals>> | null; payments: PaymentWatchResult | null }

/**
 * The Bitcoin rail's withdrawal side, run by bitcoinTick under its pass lock
 * after the deposits and the sweep, on the pass's verified chain: burn in mBTC
 * and pay by the payment record (runWithdrawals with bitcoinWithdrawalDeps),
 * then carry every signed payment to CONFIRMED (watchBitcoinPayments), writing
 * the version that confirmed back to its withdrawal row. `alarms` is the
 * network's long-lived set (tick.ts bitcoinAlarms), so rate limits survive passes.
 */
export function bitcoinPayouts(repo: DealRepository, sx: Sx, bitcoin: BitcoinRuntime, log: Log, alert: Log = log) {
  const { cfg, mirrorToken } = bitcoin;
  const net = cfg.network;
  return async (chain: VerifiedChain, alarms: Alarms): Promise<BitcoinPayoutsResult> => {
    const store = bitcoinPaymentStore(net);
    // Each on its own: a withdrawal run that throws (a treasury the explorer cannot list) must not leave payments already
    // sent unwatched, nor the other way round.
    // `fault` is what went wrong in one that did not throw.
    const half = async <T>(name: string, run: () => Promise<T>, fault: (r: T) => string | undefined = () => undefined): Promise<T | null> => {
      try {
        const r = await run();
        const wrong = fault(r);
        if (wrong === undefined) alarms.cleared(stepKey(name));
        else stepFailed(alarms, net, name, wrong, log, alert);
        return r;
      } catch (e) {
        stepFailed(alarms, net, name, e, log, alert);
        return null;
      }
    };
    const withdrawals = await half('withdrawals', () => runWithdrawals(bitcoinWithdrawalDeps(cfg, {
      mirrorToken, sx, chain, store,
      rows: { pending: pendingRows(repo, net), update: (id, patch) => repo.updateWithdrawal(id, patch) },
      beforePublicBurn: () => approveIssuerOn(mirrorToken),
      log, alert, alarms,
    })), (r) => r.unasked && `${r.unasked.rows} payout(s) not started, the treasury could not be asked: ${r.unasked.error}`);
    const payments = await half('the payment watch', () => watchBitcoinPayments({
      network: net, confirmations: cfg.confirmations, treasuryKey: cfg.treasuryKey, chain, store, log, alert, alarms,
      recordPayTx: bitcoinPayTxRecorder({
        byRedemptionRef: (ref) => repo.withdrawalByRedemptionRef(ref),
        update: (id, patch) => repo.updateWithdrawal(id, patch),
      }, log, alert),
    }));
    return { withdrawals, payments };
  };
}

/** How long a closed deal stays readable before it is erased. */
const ERASE_AFTER_MS = Number(process.env.SECUREX_ERASE_AFTER_SECS ?? 300) * 1000;

/**
 * Erase SecureX deals that are closed and owe nobody anything (see eraser.ts),
 * then closed back-to-back purchases, which have no escrow (b2b/eraser.ts).
 * First, whether erasing is on or not, the purchase of a refunded sale the
 * refund route left open is closed (b2b/eraser.ts closePurchasesOfRefundedSales),
 * the purchase of a completed sale whose supplier was paid is completed
 * (completePurchasesOfCompletedSales), and the purchase of a sale cancelled or
 * sent back that its route left live is cancelled and unlinked
 * (cancelPurchasesOfEndedSales).
 *
 * OFF unless SECUREX_ERASE=on and compliance records are kept. Anti-money-
 * laundering rules require who, when and how much to be kept for the legal
 * retention period: each deal's compliance record is brought up to date just
 * before the deal goes, and a deal whose record cannot be kept is not erased.
 */
export async function eraseTick(repo: DealRepository, sx: Sx, log: Log) {
  const repaired = await closePurchasesOfRefundedSales({
    refundedSales: () => repo.refundedSalesWithActivePurchase(),
    closePurchase: (id) => repo.closePurchaseOnSaleRefund(id),
    log,
  });
  if (repaired.closed) log('refunded sales: purchases closed', repaired);
  const finished = await completePurchasesOfCompletedSales({
    completedSales: () => repo.completedSalesWithActivePurchase(),
    completePurchase: (id) => repo.completePurchaseOfSale(id),
    log,
  });
  if (finished.completed) log('completed sales: purchases completed', finished);
  const undone = await cancelPurchasesOfEndedSales({
    endedSales: () => repo.endedSalesWithLivePurchase(),
    cancelPurchase: (id) => repo.cancelPurchaseOfSale(id, 'system'),
    // As the cancel route records it: the platform log, which alone may name both deals.
    unlinked: (saleDealId, purchaseDealId) => repo.recordAudit(null, 'system', 'B2B_UNLINKED', { purchaseDealId, saleDealId, by: 'REPAIR' }),
    log,
  });
  if (undone.cancelled) log('cancelled sales: purchases cancelled', undone);
  if (process.env.SECUREX_ERASE !== 'on' || !complianceEnabled()) return;
  const closed = new Map<string, Awaited<ReturnType<DealRepository['closedUnerasedSecurexDeals']>>[number]>();
  const r = await eraseClosedDeals({
    candidates: async () => (await repo.closedUnerasedSecurexDeals())
      .map((d) => { closed.set(d.id, d); return { id: d.id, closedAt: d.updatedAt, privacy: d.privacy }; }),
    readDeal: async (id) => sx.readDeal(chainDealId(id)),
    // Candidates are secure deals, in the USD mirror. Were one in BTC, its USD balance would read empty over its mBTC: it
    // is read in its own token, and waits while that cannot be told (securex/runtime.ts dealToken refuses a secure one).
    balance: async (address, id) => {
      const d = closed.get(id)!;
      const token = isBtcDeal(d) ? await dealToken(repo, d) : null;
      return (token ? sx.withToken(token) : sx).tokenBalance(address);
    },
    pendingWithdrawals: (id) => repo.pendingWithdrawalCount(id),
    unissuedArrivals: (id) => repo.unissuedArrivalCount(id),
    owedBeforeErase: (id) => repo.owedBeforeEraseOf(id),
    partyAttestation: async (id) => {
      const sigs = await repo.partySignatures(id, 'destroy');
      const party = sigs.SELLER ? 'SELLER' : sigs.BUYER ? 'BUYER' : null;
      return party ? { nonce: NONCE.destroy[party], signature: sigs[party]!.signature } : null;
    },
    platformAttestation: async (id) => {
      const p = await sx.destroyDigest(chainDealId(id), NONCE.destroy.SETTLX);
      const hybrid = (await dealPqLive(repo)((await repo.get(id)) as any)) !== null;
      // A hybrid deal is signed with the key its escrow recorded for SettlX's seat (seats.ts, current and retired seeds).
      const seat = hybrid ? (await sx.pqBindingOf(chainDealId(id))).commitments[2] : null;
      return { nonce: NONCE.destroy.SETTLX, signature: await platformSign(p, seat) };
    },
    attest: async (id, nonce, sig) => { await sx.attestShareDestroyed(chainDealId(id), nonce, sig); },
    purge: async (id) => { await sx.purgeDeal(chainDealId(id)); },
    // The compliance record is kept apart before anything about the deal goes.
    erase: async (id) => {
      if (!(await recordCompliance(repo, id))) throw new Error('compliance record could not be kept: not erasing');
      await repo.eraseDeal(id);
      await forgetDeal(id);
    },
    graceMs: ERASE_AFTER_MS,
    log,
  });
  if (r.erased) log('erase pass', r);
  // A purchase deal of a back-to-back pair has no escrow: its own path, same compliance rule (b2b/eraser.ts).
  const p = await eraseClosedPurchases({
    candidates: async () => (await repo.closedUnerasedPurchaseDeals()).map((x) => ({ id: x.id, closedAt: x.updatedAt })),
    owedBeforeErase: (id) => repo.owedBeforeEraseOf(id),
    // Its sale's release nonces, read here, outside any transaction, each bounded: a chain read that fails or hangs
    // throws, and the purchase waits.
    saleReleaseUnrecorded: async (id) => {
      const s = await repo.saleReleasesOfPurchase(id);
      const releaseNonceUsed = (e: string, seq: number) =>
        withTimeout(sx.nonceUsed(e, 'Release', NONCE.release(seq)), RELEASE_READ_TIMEOUT_MS, 'nonceUsed');
      return !!s && (await unrecordedReleases({ releaseNonceUsed }, s.escrowDealId, s.seqs)).length > 0;
    },
    pendingWithdrawals: (id) => repo.pendingWithdrawalCount(id),
    unsentWireOrders: (id) => repo.unsentWireOrderCount(id),
    erase: async (id) => {
      if (!(await recordCompliance(repo, id))) throw new Error('compliance record could not be kept: not erasing');
      await repo.eraseDeal(id);
      await forgetDeal(id);
    },
    graceMs: ERASE_AFTER_MS,
    log,
  });
  if (p.erased) log('purchase erase pass', p);
}

/**
 * The public payout pass (rails/public-payouts.ts), wired to the live hot wallet, SecureX and rails: in the USD mirror,
 * and for a deal in BTC in the mBTC one (inDealToken), the hot wallet's same key and nonce counter in both.
 */
export function publicPayoutDeps(repo: DealRepository, sx: Sx, log: Log, alert: Log = log): PublicPayoutDeps {
  const hw = hotWallet();
  // One view of each Bitcoin explorer for the whole pass, which waits on this one: with several balances waiting and an
  // explorer that does not answer, one timeout and "no quote this pass", not one per balance.
  const bitcoin = new Map<string, ReturnType<typeof bitcoinRailForOnePass>>();
  const bitcoinOn = (network: string) => {
    if (!bitcoin.has(network)) bitcoin.set(network, bitcoinRailForOnePass(network));
    return bitcoin.get(network) ?? null;
  };
  const chainIn = (client: Sx) => ({ tokenBalance: (a: string) => client.tokenBalance(a), readDeal: (id: string) => client.readDeal(id) });
  const walletIn = (h: HotWallet): PayoutHotWallet => ({
    address: h.address,
    ensureIssuerApproval: () => ensureIssuerApproval(h, process.env.SECUREX_ISSUER!),
    canCollect: (owner) => canCollect(h, owner),
    collect: (from, amount) => collect(h, from, amount),
    collectedFrom: (from) => collectedFrom(h, from),
  });
  return {
    repo,
    sx: chainIn(sx),
    hotWallet: hw && walletIn(hw),
    inDealToken: async (deal) => {
      const token = await dealToken(repo, deal);
      if (!token) return null;
      if (!hw) throw new Error('this deployment has no hot wallet');
      // Nothing is collected in a token the Bitcoin pass would refuse to burn.
      return { token, sx: chainIn(await mbtcClient(sx, token, alert)), hotWallet: walletIn(hotWalletFor(hw, token)) };
    },
    addressOf: (jwk) => keyAddress(jwk as any),
    canReceive: (network, address, gross) => publicReceives(network, address, gross, bitcoinOn(network)?.fees),
    // Deterministic in the collecting transfer: a payout recorded twice
    // (it cannot be: collect_ref is unique) would still burn and pay once.
    redemption: async (network, destination, gross, collectRef) => {
      const btc = bitcoinOn(network);
      if (btc) return btc.rail.publicRedemption(destination, gross, publicRedemptionSeed(collectRef), undefined, btc.fees);
      const rail = configuredRail(network);
      return rail ? rail.publicRedemption(destination, gross, publicRedemptionSeed(collectRef), publicPayoutNonce(collectRef)) : null;
    },
    // Deal loans (loans/repay.ts): a financed deal's buyer repays SettlX first from what comes back. LOAN_REPAID is
    // written platform-level (the loan outlives the deal's erasure), in the repayment's own transaction.
    loans: {
      repayFromReturn: async (dealId, collectRef, amount, buyerAddress) => {
        try {
          const r = await repayFromPublicReturn(dealId, collectRef, amount, {
            delivered: loanDeliveredTo(buyerAddress),
            audit: (tx, payload) => repo.recordAuditWithin(tx, null, 'system', 'LOAN_REPAID', payload),
          });
          return r.amount;
        } catch (e) {
          if (e instanceof LoanReturnWaitingError) return 'waiting';
          throw e;
        }
      },
      collectRefsRepaid: (dealId) => collectRefsRepaid(dealId),
    },
    log,
    alert,
  };
}

/**
 * One pass over every rail: credit and sweep deposits, then burn and pay withdrawals.
 * `bitcoin` is the Bitcoin rail its checks let run (bitcoin/boot.ts; null: none, or kept off): its configuration and
 * the mBTC mirror its deposits are minted in;
 * `alert` is the error-level log its operator alarms go to (REORGED_AFTER_CREDIT and the like).
 */
export async function railsTick(repo: DealRepository, log: Log, bitcoin: BitcoinRuntime | null = null, alert: Log = log) {
  const sx = securex()?.sx;
  if (!sx) return;
  try { await eraseTick(repo, sx, log); } catch (e) { log('erase pass failed', String(e)); }
  const decimals = await sx.tokenDecimals();
  const stellar = stellarRail();
  const runs = [
    ['stellar-testnet', stellar ? () => stellarTick(repo, sx, stellar, decimals, log) : null] as const,
    ...evmRails().map((rail) => [rail.network, () => evmTick(repo, sx, rail, log)] as const),
  ];
  for (const [name, run] of runs) {
    if (!run) continue;
    try {
      const { deposits, withdrawals } = await run();
      if (deposits.minted || deposits.swept || withdrawals.burned || withdrawals.paid || withdrawals.failed) {
        log(`rails pass: ${name}`, { ...deposits, ...withdrawals });
      }
    } catch (e) {
      // One network being down does not stop the other.
      log(`rails pass failed: ${name}`, String(e));
    }
  }
  // Bitcoin: deposits credited at N confirmations and swept into the treasury, then withdrawals burned in mBTC and
  // paid, and signed payments watched to CONFIRMED (rails/bitcoin/tick.ts), all under the rail's one advisory lock.
  // Its adapter (rails/bitcoin/adapter.ts) is registered in rail-of.ts; only a deal in BTC is offered it (dealRails).
  if (bitcoin) {
    const net = bitcoin.cfg.network;
    try {
      // Minted in mBTC, never through the default client (the deployment's USD mirror): D1, BTC stays BTC.
      // The recorded mirror must carry the mBTC decimals (read on chain through the same relay); until it does, no pass.
      const passKey = stepKey('the Bitcoin pass');
      const mbtc = await mbtcClient(sx, bitcoin.mirrorToken, (m) => alert(`bitcoin ${net}: ${m}; the Bitcoin pass does not run`));
      const r = await bitcoinTick(repo, mbtc, bitcoin.cfg, log, alert, { payouts: bitcoinPayouts(repo, sx, bitcoin, log, alert) });
      bitcoinAlarms(net).cleared(passKey);
      const d = r.deposits;
      const p = r.payouts as BitcoinPayoutsResult | undefined;
      const paidOut = p && (p.withdrawals?.burned || p.withdrawals?.paid || p.withdrawals?.failed || p.payments?.confirmed || p.payments?.reorged);
      if (d && (d.credited || d.reorged || d.dust || d.held || d.flagged || d.budgetSpent || r.sweep?.planned || r.sweep?.confirmed || paidOut)) {
        log(`rails pass: ${net}`, { ...d, sweep: r.sweep, ...(p ? { withdrawals: p.withdrawals, payments: p.payments } : {}) });
      }
    } catch (e) {
      stepFailed(bitcoinAlarms(net), net, 'the Bitcoin pass', e, log, alert);
    }
  }
  // Back-to-back suppliers: pay each DUE row from the carve-out the escrow paid into the hot wallet (b2b/supplier-pay.ts).
  try {
    const pay = liveSupplierPayDeps(repo, log, decimals, publicPayoutDeps(repo, sx, log).redemption);
    if (pay) {
      const r = await payDueSuppliers(pay);
      if (r.paid) log('back-to-back suppliers paid', r);
    }
  } catch (e) { log('supplier payment pass failed', String(e)); }
  // A back-to-back release on chain whose bookkeeping failed: told to the operators (b2b/unrecorded.ts).
  try {
    const w = liveUnrecordedDeps(repo, log);
    if (w) await watchUnrecordedReleases(w);
  } catch (e) { log('release-unrecorded watch failed', String(e)); }
  // Company accounts: credit what arrived, collect what deals paid out, close finished deal addresses.
  // A pending guaranty-fund top-up of a deal it finds closed is settled there, so its buyer's address is swept.
  // A secure back-to-back sale's trader address is collected and credited there as any seller's.
  try {
    await accountsTick(repo, decimals, log, (dealId) => settleClosedDealTopUps(repo, dealId, (m, d) => log(m, d)));
  } catch (e) { log('accounts pass failed', String(e)); }
  // Public deals: what they released or returned goes to the parties' own
  // wallets on the deal's chain, queued for the payer above (next pass). A BTC deal's in mBTC, for the Bitcoin payer.
  try { await publicPayoutsTick(publicPayoutDeps(repo, sx, log, alert)); } catch (e) { log('public payouts pass failed', String(e)); }
  // Deal loans: overdue loans (hourly), loans their deal left behind or whose transfer never landed, deposits minted
  // to the lender wallet, repayments moved from the hot wallet to it.
  try { await loansTick(liveLoansTickDeps(repo, log)); } catch (e) { log('loans pass failed', String(e)); }
  // Public fiat deals: issue what the banks confirmed, wire out what the deals
  // released or returned, burn or re-issue what the banks sent or got back (fiat/runtime).
  try { await fiatTick(repo, log); } catch (e) { log('fiat pass failed', String(e)); }
  // Then where the reserves sit: spread, refilled, rotated (rails/reserves). The `running` flag
  // below covers this process only; the pass takes each rail's advisory lock, so it also skips a
  // rail while the rotate endpoint or another process runs a pass on it.
  await reservesPass(repo, decimals, log);
}

/** The Bitcoin rail's checks (bitcoin/boot.ts) on this process's settings, SecureX and database. */
export function bitcoinGate(log: Log, alert: Log = log): BitcoinGate {
  return new BitcoinGate({
    refetch: refetchSecret, mirror: mirrorReads(securexReader, () => process.env.SECUREX_ISSUER), newestAddress: newestDepositAddress, log, alert,
  });
}

/**
 * Run the rails every RAILS_EVERY_MS, one pass at a time. `alert` takes what an operator must see (error level). `gate`
 * says whether Bitcoin may run, asked by the server before it listens and by every pass until it may: a rail kept off by a
 * wrong setting or a check that failed stops nothing else.
 */
export function startRails(repo: DealRepository, log: Log, alert: Log = log, gate: Pick<BitcoinGate, 'current'> = bitcoinGate(log, alert)): Network[] {
  // Runs with or without a rail: erasing closed deals needs only SecureX.
  const rails = runningRails();
  if (!securex()) return [];
  // A rail with vaults and no stamped pair to check them against would sweep and park into whatever vault the
  // factory builds, keys the multisig chose included (final review I-1): refuse to start, naming the variables.
  reserveNetworks();
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try { await railsTick(repo, log, await gate.current(), alert); }
    catch (e) { log('rails pass failed', String(e)); }
    finally { running = false; }
  };
  setInterval(() => { void tick(); }, RAILS_EVERY_MS).unref();
  void tick();
  return rails;
}
