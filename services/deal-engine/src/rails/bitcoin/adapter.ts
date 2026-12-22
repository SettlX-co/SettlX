import { createHash, randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import { BTC, BTC_UNITS, type BitcoinNetworkEntry, type TokenUnits } from '@settlx/shared';
import type { DepositWant, OpenedDeposit, PaymentQuery, RailAdapter, RailDescription, RailView, Redemption } from '../rail';
import type { BitcoinRailConfig } from './config';
import { validateBitcoinAddress } from './address';
import { bitcoinRailHeld } from './hold';
import { verifiedChain, type BitcoinChain, type VerifiedChain } from './deposits';
import { Esplora } from './esplora';
import { openBitcoinDeposit, type DepositAddressStore } from './open-deposit';
import { withdrawNet } from '../fees';
import { bitcoinMinimumPayout, type BitcoinMinimum } from './minimum';
import { treasuryAddress } from './sweep';
import {
  bitcoinDestinationError, bitcoinOrigin, bitcoinPermanentPayoutError, bitcoinTreasuryAvailableSats, bitcoinWithdrawalSplit,
  dustLimitSats, findBitcoinPayment, quoteMinerFee, SATS_PER_MIRROR_UNIT, type BitcoinPaymentDeps, type BitcoinPaymentStore,
  type BitcoinWithdrawalSplit,
} from './payments';
import type { BitcoinRuntime } from './tick';

/**
 * The Bitcoin rail behind the adapter interface (rails/rail.ts): what makes it
 * reachable by the engine. One adapter per Bitcoin network of @settlx/shared,
 * registered in rail-of.ts and configured only when `bitcoinRuntime()` reads a
 * complete rail of that network (RAILS_BITCOIN_* and SECUREX_BTC_TOKEN), so an
 * unconfigured network answers `knownRail` (its label, its block time) and
 * nothing else, exactly like an unconfigured EVM chain. A configuration that is
 * set but wrong, or fails its checks, is said by boot.ts, which keeps the rail
 * off; here a throw reads as "not configured", never as a rail.
 *
 * BTC STAYS BTC (D1). The rail's currency is BTC and its money is the mBTC
 * mirror (`mirrorToken`), never the deployment's USD mirror: accounts, loans
 * and secure withdrawals move the USD mirror, so none is offered this rail
 * (rail.ts railAdaptersOf). What uses it: a public deal in BTC (its deposits,
 * and its payouts, rails/public-payouts.ts), the runtime (deposits, sweep,
 * withdrawals, the payment watch), the reserve report and the rails map, and
 * the operator routes.
 *
 * AMOUNTS. A deposit is quoted by `openBitcoinDeposit` (btcDepositSats, the
 * Stellar rounding order), never by fees.ts depositGrossOn, which models the
 * EVM escrow and can be one mirror unit off here. A withdrawal's fee and net
 * are `bitcoinWithdrawalSplit` with the miner fee quoted at the request and
 * fixed on the row (`prepareWithdrawal`, `publicRedemption`): a row written
 * without it is refused for good by the payer after its burn.
 */

/** A Bitcoin block every ten minutes, for ETAs. */
export const BITCOIN_BLOCK_SECONDS = 600;

/** Where the app sends someone to look a transaction up. */
const EXPLORER_TX: Record<string, string> = {
  bitcoin: 'https://mempool.space/tx/{tx}',
  'bitcoin-testnet': 'https://mempool.space/testnet/tx/{tx}',
  'bitcoin-regtest': '{tx}',
};

/** Why devnetDeposit is refused: a test network cannot mint on demand. */
export class BitcoinDevnetDepositUnsupportedError extends Error {
  constructor(network: string) {
    super(`${network} cannot make a test deposit on demand: send test bitcoin to the deposit address from a funded test wallet (a faucet, or the regtest node's own wallet); it is credited once it is buried`);
    this.name = 'BitcoinDevnetDepositUnsupportedError';
  }
}

/**
 * Why findPayment cannot answer: the withdrawal's payment is planned, signed,
 * in flight or confirmed less than N deep. Never null in that case: a null
 * lets returnStuckPayout give back a payout that may still confirm (a double
 * pay). The operator's way out is named in the message.
 */
export class BitcoinPaymentPendingError extends Error {
  constructor(readonly state: string, readonly txids: string[]) {
    super(state === 'PLANNED'
      ? 'the Bitcoin payment is PLANNED (its coins are claimed, nothing signed was stored): abandon it first (POST /v1/rails/bitcoin/payments/:redemptionRef/abandon-unsigned), then return it'
      : `the Bitcoin payment is ${state}, not yet buried deep enough${txids.length ? ` (${txids.join(', ')})` : ''}: it may still confirm, so it cannot be returned; wait, or once the chain proves no version can confirm, abandon it (POST /v1/rails/bitcoin/payments/:redemptionRef/abandon-conflicted)`);
    this.name = 'BitcoinPaymentPendingError';
  }
}

export interface BitcoinAdapterDeps {
  /** The rail as this deployment runs it, or null; a throw reads as not configured (boot.ts says why). */
  runtime: () => BitcoinRuntime | null;
  /** The explorer client of the given URLs (tests: the fake chain). */
  chainOf?: (urls: readonly string[]) => BitcoinChain;
  addresses?: () => DepositAddressStore;
  payments?: (network: string) => BitcoinPaymentStore;
  /** A fresh redemption reference (tests pin it). */
  newRef?: () => string;
}

/** Where a miner fee's rate is read: an explorer already verified, asked for once by whoever quotes several payouts. */
export type FeeSource = () => Promise<Pick<VerifiedChain, 'feeEstimates'>>;

/** What a payout to a stamped wallet meets now (BitcoinAdapter.payability). */
export type Payability =
  | 'PAYABLE'
  /** The address can never be paid: another network's, or one of our own. */
  | 'WALLET'
  /** The amount does not cover the miner fee quoted now and the dust limit. */
  | 'MINER_FEE'
  /** No miner fee can be quoted now: the explorer does not answer, or the rate is above the cap. */
  | 'NO_FEE_QUOTE';

/** The stores, read when first used: they import the database client, which rail-of.ts must not load. */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const stores = (): typeof import('./store') => require('./store');

export class BitcoinAdapter implements RailAdapter {
  readonly kind = 'bitcoin' as const;
  readonly network: string;
  readonly currency = BTC.code;
  private readonly entry: BitcoinNetworkEntry;
  private readonly deps: BitcoinAdapterDeps;

  constructor(entry: BitcoinNetworkEntry, deps: BitcoinAdapterDeps) {
    this.entry = entry;
    this.network = entry.network;
    this.deps = deps;
  }

  /** Whether this deployment runs this network's rail. Never throws: boot.ts says why one is off. */
  configured(): boolean {
    try {
      return this.deps.runtime()?.cfg.network === this.network;
    } catch {
      return false;
    }
  }

  private rt(): BitcoinRuntime {
    const rt = this.deps.runtime();
    if (!rt || rt.cfg.network !== this.network) throw new Error(`this deployment has no ${this.network} rail`);
    return rt;
  }

  private cfg(): BitcoinRailConfig { return this.rt().cfg; }

  /** The rail's configuration (the reserve report, the operator routes); throws when this network is not configured. */
  railConfig(): BitcoinRailConfig { return this.cfg(); }

  /** The treasury's address: what the sweep pays and the withdrawals spend. */
  treasury(): string { return treasuryAddress(this.cfg()); }

  /** The explorer, every URL checked to answer this network's genesis block (deposits.ts verifiedChain). */
  async chain(): Promise<VerifiedChain> {
    const cfg = this.cfg();
    const v = await verifiedChain(cfg.network, cfg.esploraUrls, this.deps.chainOf ?? ((urls) => new Esplora(urls)));
    if (!v.chain) throw new Error(`no Esplora URL answers the ${cfg.network} genesis block`);
    return v.chain;
  }

  /**
   * One explorer view for a whole pass (or request): its URLs are verified once and its fee estimates read once, a
   * failure included, so any number of payouts asked about cost one verification, and a dead explorer one timeout.
   */
  feesForOnePass(): FeeSource {
    let source: ReturnType<FeeSource> | undefined;
    return () => (source ??= this.chain().then((chain) => {
      let rates: ReturnType<VerifiedChain['feeEstimates']> | undefined;
      return { feeEstimates: () => (rates ??= chain.feeEstimates()) };
    }));
  }

  private paymentStore(): BitcoinPaymentStore {
    return (this.deps.payments ?? ((n) => stores().bitcoinPaymentStore(n)))(this.network);
  }

  /** What the payment passes take, on a verified chain. */
  async paymentDeps(chain?: VerifiedChain): Promise<BitcoinPaymentDeps> {
    const cfg = this.cfg();
    return {
      network: cfg.network, confirmations: cfg.confirmations, treasuryKey: cfg.treasuryKey,
      chain: chain ?? await this.chain(), store: this.paymentStore(),
    };
  }

  label(): string { return this.entry.label; }
  testnet(): boolean { return this.entry.testnet; }
  explorerTx(): string { return EXPLORER_TX[this.network] ?? '{tx}'; }
  blockSeconds(): number { return BITCOIN_BLOCK_SECONDS; }
  assetCode(): string { return BTC.code; }
  mirrorToken(): string { return this.rt().mirrorToken; }
  originId(): string { this.rt(); return bitcoinOrigin(this.network); }
  async units(): Promise<TokenUnits> { this.rt(); return BTC_UNITS; }

  /** What the treasury can pay now, in mirror units (rounded down): outputs N deep no payment has claimed, less one dust change. */
  async hotBalance(_decimals: number): Promise<bigint> {
    return (await bitcoinTreasuryAvailableSats(await this.paymentDeps())) / SATS_PER_MIRROR_UNIT;
  }

  /** No cap per payment: a payment takes up to MAX_PAYMENT_INPUTS treasury outputs, and the treasury's balance bounds it. */
  async maxPerWithdrawal(): Promise<bigint | null> { this.rt(); return null; }

  validateDestination(dest: string): string | null {
    return validateBitcoinAddress(this.network, dest);
  }

  permanentPayoutError(msg: string): boolean { return bitcoinPermanentPayoutError(msg); }

  describe(): RailDescription {
    return {
      network: this.network, kind: 'bitcoin', label: this.label(), testnet: this.testnet(), explorerTx: this.explorerTx(),
      decimals: BTC.mirrorDecimals,
    };
  }

  /** No test payments: a Bitcoin test network cannot mint on demand (devnetDeposit). */
  async view(_devnet: boolean): Promise<RailView> {
    return { ...this.describe(), asset: { code: BTC.code, token: this.mirrorToken() }, devnet: false };
  }

  /**
   * The deposit's own Taproot address, reserved first (up to
   * MAX_ADDRESS_ATTEMPTS draws past another deposit's address or index), and,
   * for `want`, the BIP-21 request and what it is credited as: the net asked
   * for (the fewest satoshis that land it, btcDepositSats) or what will be sent.
   */
  async openDeposit(depositId: string, want?: DepositWant): Promise<OpenedDeposit> {
    const cfg = this.cfg();
    const opened = await openBitcoinDeposit(
      { cfg, addresses: (this.deps.addresses ?? (() => stores().bitcoinAddressStore()))() },
      { depositId, ...(want ? ('net' in want ? { net: want.net } : { gross: want.gross }) : {}) },
    );
    return {
      account: opened.account, origin: opened.origin, paymentRequest: opened.bip21,
      ...(opened.quote ? { quote: opened.quote } : {}),
    };
  }

  devnetDeposit(_accountRef: string, _amount: bigint): Promise<string> {
    return Promise.reject(new BitcoinDevnetDepositUnsupportedError(this.network));
  }

  /** bitcoinDestinationError, with no explorer asked: only the address, our treasury key and our deposit addresses. */
  private ownRefusal(destination: string, netSats: bigint): Promise<string | null> {
    return bitcoinDestinationError(
      { network: this.network, treasuryKey: this.cfg().treasuryKey, store: this.paymentStore() }, destination, netSats,
    );
  }

  /**
   * Why a wallet stamped on a deal can never be paid, or null: not an address
   * of this network, the treasury or one of our deposit addresses (compared by
   * script, so in any case), or, for a payout of `gross` (mirror units), a net
   * under the dust limit of its address type even before the miner fee.
   */
  async destinationRefusal(destination: string, gross?: bigint): Promise<string | null> {
    const bad = this.validateDestination(destination);
    if (bad) return bad;
    return this.ownRefusal(destination, gross === undefined ? dustLimitSats(this.network, destination) : withdrawNet(gross) * SATS_PER_MIRROR_UNIT);
  }

  /** The least a payout to `destination` can be now (minimum.ts); a throw while no miner fee can be quoted. */
  async minimumPayout(destination: string, fees: FeeSource = () => this.chain()): Promise<BitcoinMinimum> {
    return bitcoinMinimumPayout(this.network, destination, await quoteMinerFee(this.cfg(), destination, 0n, { chain: await fees() }));
  }

  /** What stands between a payout of `gross` and a stamped wallet now, the wallet's own fault told apart from the fee's. */
  async payability(destination: string, gross: bigint, fees: FeeSource = () => this.chain()): Promise<Payability> {
    if (await this.destinationRefusal(destination)) return 'WALLET';
    if (await this.destinationRefusal(destination, gross)) return 'MINER_FEE';
    let minerFee: bigint;
    try { minerFee = await quoteMinerFee(this.cfg(), destination, gross, { chain: await fees() }); } catch { return 'NO_FEE_QUOTE'; }
    const net = withdrawNet(gross) - minerFee;
    return net > 0n && (await this.ownRefusal(destination, net * SATS_PER_MIRROR_UNIT)) === null ? 'PAYABLE' : 'MINER_FEE';
  }

  /**
   * Whether a payout of `gross` to a stamped wallet can be paid now, its miner
   * fee counted; null when that cannot be told (no fee quote to be had now).
   * Asked before the money is collected, so what cannot be paid stays put.
   */
  async canPay(destination: string, gross?: bigint, fees?: FeeSource): Promise<boolean | null> {
    if (gross === undefined) return (await this.destinationRefusal(destination)) === null;
    const p = await this.payability(destination, gross, fees);
    return p === 'NO_FEE_QUOTE' ? null : p === 'PAYABLE';
  }

  /**
   * The withdrawal's amounts, quoted now: the miner fee for the destination
   * (rounded up to a mirror unit), fixed on the row with the 0.2%. A refusal
   * (the string) for an address of another network, an amount that does not
   * cover the fees, an output under the dust limit, the treasury or one of our
   * deposit addresses, or no quote to be had now (no estimate, a rate above
   * the cap).
   */
  async quoteWithdrawal(destination: string, amount: bigint, fees: FeeSource = () => this.chain()): Promise<BitcoinWithdrawalSplit | string> {
    const bad = this.validateDestination(destination);
    if (bad) return bad;
    const chain = await fees();
    let split: BitcoinWithdrawalSplit;
    try {
      split = bitcoinWithdrawalSplit(amount, await quoteMinerFee(this.cfg(), destination, amount, { chain }));
    } catch (e) {
      return (e as Error).message;
    }
    return (await this.ownRefusal(destination, split.netSats)) ?? split;
  }

  async prepareWithdrawal(destination: string, amount: bigint): Promise<Redemption | string> {
    const split = await this.quoteWithdrawal(destination, amount);
    if (typeof split === 'string') return split;
    const redemptionRef = this.deps.newRef?.() ?? ethers.id(`settlx-withdrawal:${randomUUID()}`);
    return { redemptionRef, payoutNonce: null, fee: split.fee, net: split.net, minerFee: split.minerFee };
  }

  /**
   * A public payout's redemption: its reference is the collecting transfer's
   * seed (as on Stellar); its amounts are quoted now, as a request's are. A
   * destination that cannot be paid throws: the payout is not recorded and
   * the pass tries again (the wallet stamped on a deal does not change).
   */
  async publicRedemption(destination: string, gross: bigint, seed: string, _nonce?: bigint, fees?: FeeSource): Promise<Redemption> {
    const split = await this.quoteWithdrawal(destination, gross, fees);
    if (typeof split === 'string') throw new Error(`a Bitcoin payout to ${destination} cannot be quoted: ${split}`);
    return { redemptionRef: seed, payoutNonce: null, fee: split.fee, net: split.net, minerFee: split.minerFee };
  }

  /**
   * The txid that paid this withdrawal (a version N deep in the best chain),
   * null only when no payment can ever pay it (no record, ABANDONED, or
   * ABANDONED_CONFLICTED), and a THROW while one is planned, signed, in flight
   * or shallow (BitcoinPaymentPendingError): never null then.
   */
  async findPayment(w: PaymentQuery): Promise<string | null> {
    const found = await findBitcoinPayment(await this.paymentDeps(), w.redemptionRef);
    if (found.status === 'PAID') return found.txid;
    if (found.status === 'NOT_FOUND') return null;
    throw new BitcoinPaymentPendingError(found.state, found.txids);
  }
}

/**
 * The Bitcoin rail this process runs, read from the environment and cached
 * until one of its settings changes (so `configured()` costs a string compare,
 * not a seed stretch). A throw is cached too, and thrown again.
 */
let memo: { key: string; value: BitcoinRuntime | null } | { key: string; error: unknown } | null = null;
export function currentBitcoinRuntime(env: Record<string, string | undefined> = process.env): BitcoinRuntime | null {
  // Kept off by its checks (boot.ts): not configured, for anyone.
  if (bitcoinRailHeld()) return null;
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { secretOrUndefined } = require('../../secrets') as typeof import('../../secrets');
  const names = [
    'RAILS_BITCOIN_NETWORK', 'RAILS_BITCOIN_ESPLORA_URLS', 'RAILS_BITCOIN_CONFIRMATIONS', 'RAILS_BITCOIN_MAX_TREASURY',
    'SECUREX_BTC_TOKEN', 'SECUREX_TOKEN',
  ];
  // Hashed: the secrets are compared, never kept a second time.
  const key = createHash('sha256').update(JSON.stringify([
    ...names.map((n) => env[n] ?? null),
    secretOrUndefined('RAILS_BITCOIN_DEPOSIT_SEED') ?? null, secretOrUndefined('RAILS_BITCOIN_TREASURY_KEY') ?? null,
  ])).digest('hex');
  if (memo?.key !== key) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      memo = { key, value: (require('./tick') as typeof import('./tick')).bitcoinRuntime(env) };
    } catch (error) {
      memo = { key, error };
    }
  }
  if ('error' in memo) throw memo.error;
  return memo.value;
}
