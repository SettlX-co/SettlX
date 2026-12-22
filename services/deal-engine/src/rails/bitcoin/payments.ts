import { randomUUID } from 'node:crypto';
import { Address, OutScript, Transaction, utils } from '@scure/btc-signer';
import { bitcoinNetwork, bitcoinOriginId } from '@settlx/shared';
import { WITHDRAW_FEE_BPS, feeOf } from '../fees';
import type { WithdrawalDeps, WithdrawalRow } from '../withdrawals';
import { isPublicPurpose } from '../public-payouts';
import type { BitcoinRailConfig } from './config';
import { bitcoinAddressParams, validateBitcoinAddress } from './address';
import { Alarms } from './alarms';
import { RECHECK_MULTIPLE, scriptOfAddress, verifiedChain, type BitcoinChain, type Log, type VerifiedChain } from './deposits';
import { Esplora, type Tx } from './esplora';
import { TAPROOT_DUST_SATS, treasuryAddress, TAPROOT_INPUT_VBYTES } from './sweep';

/**
 * Paying Bitcoin withdrawals out of the treasury (design D7, D8), idempotent by
 * a record we keep: Bitcoin has neither a Stellar memo nor an EVM `paid(ref)`.
 *
 * ONE RECORD PER REDEMPTION. A `bitcoin_payments` row, unique on the
 * withdrawal's redemption reference, moves
 *
 *   PLANNED -> SIGNED -> BROADCAST -> CONFIRMED <-> REORGED_AFTER_PAY
 *   PLANNED -> ABANDONED (an operator, only while nothing was ever signed and stored)
 *   SIGNED | BROADCAST | REORGED_AFTER_PAY -> ABANDONED_CONFLICTED (an operator, only
 *                      with the chain's proof that no version can ever confirm:
 *                      abandonConflictedBitcoinPayment)
 *   ABANDONED | ABANDONED_CONFLICTED -> PLANNED (the withdrawal is paid again by an
 *                      operator's retry: re-planned in place)
 *
 *   PLANNED            the treasury outputs it spends are chosen and CLAIMED (a
 *                      claim row per outpoint, unique, written in the same
 *                      database transaction as the record), with the amounts
 *                      and the fee. Nothing signed has left the process.
 *   SIGNED             the signed transaction (hex) and its txid are written,
 *                      BEFORE any broadcast: from here it may be in a mempool.
 *   BROADCAST          a node has it (accepted, or answered that it already
 *                      knew it, or the explorer shows it).
 *   CONFIRMED          one version is N blocks deep in the best chain (N =
 *                      RAILS_BITCOIN_CONFIRMATIONS).
 *   REORGED_AFTER_PAY  it was CONFIRMED and no version is in the best chain any
 *                      more: raised at error level, NOTHING is built anew; the
 *                      recorded bytes are sent again, and it is CONFIRMED again
 *                      once a version is N deep.
 *   ABANDONED          never signed and stored, given up by an operator: the
 *                      claims are released, `findBitcoinPayment` says NOT_FOUND.
 *   ABANDONED_CONFLICTED  signed, but proven never to confirm: every version is
 *                      unknown to every backend and an input is spent N deep in
 *                      the best chain by a transaction that is none of them.
 *                      Claims released, `findBitcoinPayment` says NOT_FOUND.
 *
 * Every write is a compare-and-set on (state, version): two passes at once
 * can never both sign, replace or confirm the same record, and only the pass
 * whose write won broadcasts what it wrote. The runtime also runs the pass
 * under the rail's advisory lock (Task 6).
 *
 * NEVER REBUILT. Once SIGNED a payment is only ever sent again as recorded,
 * or REPLACED by fee (BIP125): a replacement spends exactly the same inputs in
 * the same order, pays the same destination the same amount, and takes its
 * higher fee out of the change (the platform's side), so any two versions
 * conflict on every input and at most one can ever confirm. Every version's
 * txid stays on the record (`replaced`), and a confirmation of ANY of them is
 * the payment; none is ever followed by a third built from scratch. The
 * replacement is written to the record before it is broadcast.
 *
 * THE FEE (D7). The withdrawal's miner fee is quoted at the request
 * (`quoteMinerFee`), charged to the customer in mirror units rounded UP, and
 * fixed on the withdrawal row (see `bitcoinWithdrawalSplit`): it is the
 * CEILING of what this payment may spend on miners, first or by replacement.
 * The destination always gets exactly the row's `net` (in sats: net x 100);
 * what the quote and the 0.2% leave over stays in the treasury as change. At
 * the ceiling, an unconfirmed payment stays pending and is raised for an
 * operator; nothing more is spent.
 *
 * WHAT THE PLATFORM PAYS. A quote assumes two treasury outputs. A payment that
 * needs more of them, so many that its quote no longer covers the relay floor
 * of its size, is paid all the same: the platform adds to the quote, at most
 * RAILS_BITCOIN_MAX_PLATFORM_FEE satoshis a payout, never the customer, whose
 * net does not change. One that even this does not cover is not started:
 * `ready` keeps the row unburned until the treasury's outputs are larger. The allowance is on
 * the record (`platformSats`), every use of it is raised, and the reserve
 * report counts it (platformFeeOf).
 *
 * COINS. Only treasury outputs N blocks deep are spent (the sweep's outputs
 * and our own change included: never an unconfirmed one, so a replaced parent
 * can never strand a child payment), read with `utxos` alone, and only those
 * no open payment has claimed.
 *
 * CRASH WINDOWS (the restart picks up from the record):
 *   - before the PLANNED record: nothing claimed, nothing signed; planned afresh.
 *   - after PLANNED, before signing, or after signing before SIGNED is written:
 *     nothing was broadcast (only a stored SIGNED transaction is ever sent);
 *     the next pay signs the same plan again (the txid does not depend on the
 *     signatures), or re-plans in place if an input is no longer spendable.
 *   - after SIGNED, before the broadcast: the next pay (or the watch) looks the
 *     txid up, does not find it, and sends the recorded bytes again.
 *   - after the broadcast, before BROADCAST is written: the lookup finds it, or
 *     sending it again is answered "already in the mempool / block chain",
 *     which is success; BROADCAST is written.
 *   - after BROADCAST, before the withdrawal row says PAID: the next pay finds
 *     the record BROADCAST and answers its txid; nothing is sent.
 *   - after BROADCAST, before confirmation: the watch (watchBitcoinPayments)
 *     confirms it, sends it again if every node forgot it, or replaces it.
 *   - during a replacement: before its record write, the new version is lost
 *     unsent (the old one stays current); after it, both txids are on the
 *     record and either confirming is the payment.
 *   - after CONFIRMED: re-checked for RECHECK_MULTIPLE x N blocks; a reorg that
 *     takes it is REORGED_AFTER_PAY, never a second payment.
 *
 * Secrets: the treasury key signs and is not copied; no log line or error
 * carries a key or a signature.
 */

export const BITCOIN_PAYMENT_STATES = [
  'PLANNED', 'SIGNED', 'BROADCAST', 'CONFIRMED', 'ABANDONED', 'REORGED_AFTER_PAY', 'ABANDONED_CONFLICTED',
] as const;
export type BitcoinPaymentState = (typeof BITCOIN_PAYMENT_STATES)[number];
/** The states in which a record holds no claim and nothing of it can ever confirm: the payment may be made again. */
export const GIVEN_UP_STATES: readonly BitcoinPaymentState[] = ['ABANDONED', 'ABANDONED_CONFLICTED'];

/** One mirror unit is 100 sat (D4). */
export const SATS_PER_MIRROR_UNIT = 100n;
/** The confirmation target a withdrawal's fee rate is read for. */
export const QUOTE_TARGET_BLOCKS = 3;
/** sat/vB above which no withdrawal is quoted: the request is refused until the mempool calms. */
export const MAX_WITHDRAWAL_FEE_RATE = 100;
/** sat/vB: the relay floor. */
export const MIN_RELAY_FEE_RATE = 1;
/** sat/vB a replacement must add over what it replaces, on its own size (BIP125 rule 4). */
export const INCREMENTAL_RELAY_FEE_RATE = 1;
/** The quote covers this percentage of the current estimate, so a replacement has room under the ceiling. */
export const QUOTE_HEADROOM_PERCENT = 150n;
/** Treasury inputs a quote assumes (the treasury holds few, large outputs: the sweeps'). */
export const QUOTE_ASSUMED_INPUTS = 2;
/** Treasury inputs one payment may spend, at most. */
export const MAX_PAYMENT_INPUTS = 20;
/** An unconfirmed payment is replaced by fee once its current version has waited this long. */
export const REPLACE_AFTER_MS = 30 * 60_000;
/** A payment still unconfirmed this long after it was planned is raised (rate-limited), whatever the replacements do. */
export const STALLED_ALERT_AFTER_MS = 3 * 3_600_000;
/** Replacements one payment may have, at most; past them it is raised for an operator. */
export const MAX_REPLACEMENTS = 5;
/** nSequence of every input: opts in to replacement (BIP125), no relative lock time. */
export const RBF_SEQUENCE = 0xfffffffd;

/** The dust limits of Bitcoin Core (3 sat/vB dust relay fee), by the payee's script type. */
export const P2PKH_DUST_SATS = 546n;
export const P2SH_DUST_SATS = 540n;
export const P2WPKH_DUST_SATS = 294n;
export const P2WSH_DUST_SATS = 330n;
export const P2TR_DUST_SATS = TAPROOT_DUST_SATS;
const DUST_BY_TYPE: Record<string, bigint> = {
  pkh: P2PKH_DUST_SATS, sh: P2SH_DUST_SATS, wpkh: P2WPKH_DUST_SATS, wsh: P2WSH_DUST_SATS, tr: P2TR_DUST_SATS,
};

/** Weight units: version, locktime, input and output counts (40) and the segwit marker and flag (2). */
const TX_OVERHEAD_WU = 42;
/** A key-path Taproot input: 41 bytes (x4) and a 66-byte witness (count, length, 64-byte signature). */
const TAPROOT_KEYPATH_INPUT_WU = 41 * 4 + 66;

/** What marks a Bitcoin payout error that no retry can clear (bitcoinPermanentPayoutError). */
export const BITCOIN_PERMANENT_MARK = 'bitcoin payout refused for good';

/** A payout refused before anything was planned or signed, for a reason that cannot clear. */
export class PermanentBitcoinPayoutError extends Error {
  constructor(reason: string) { super(`${BITCOIN_PERMANENT_MARK}: ${reason}`); }
}

/**
 * Whether a Bitcoin payout's error can never clear by retrying. Only the
 * rail's own refusals of a destination or a row, made before anything is
 * planned, count: a node's words about a signed transaction never make it
 * permanent (that transaction may still confirm).
 */
export function bitcoinPermanentPayoutError(message: string): boolean {
  return message.includes(BITCOIN_PERMANENT_MARK);
}

// ---------------------------------------------------------------------------
// Amounts

/**
 * A Bitcoin withdrawal's amounts, all in mirror units (one is 100 sat) but
 * the two `Sats` fields:
 *
 *   gross        burned on SecureX (mBTC)
 *   platformFee  0.2% of gross, truncated (feeOf, as on the other rails)
 *   minerFee     the quote (quoteMinerFee), rounded UP to a whole unit
 *   fee          platformFee + minerFee: the withdrawal row's `fee`
 *   net          gross - fee: the withdrawal row's `net`, paid to the destination
 *   netSats      net x 100: exactly what the destination output carries
 *   minerFeeCapSats  minerFee x 100: the most this payment may spend on miners
 *
 * What is left over (platformFee x 100, plus the quote less the miner fee
 * actually paid) stays in the treasury as change.
 */
export interface BitcoinWithdrawalSplit {
  gross: bigint; platformFee: bigint; minerFee: bigint; fee: bigint; net: bigint; netSats: bigint; minerFeeCapSats: bigint;
}

export function bitcoinWithdrawalSplit(gross: bigint, minerFee: bigint): BitcoinWithdrawalSplit {
  if (minerFee <= 0n) throw new Error('a Bitcoin withdrawal needs a miner fee quote');
  const platformFee = feeOf(gross, WITHDRAW_FEE_BPS);
  const fee = platformFee + minerFee;
  const net = gross - fee;
  if (net <= 0n) throw new Error('the amount does not cover the platform fee and the miner fee');
  return { gross, platformFee, minerFee, fee, net, netSats: net * SATS_PER_MIRROR_UNIT, minerFeeCapSats: minerFee * SATS_PER_MIRROR_UNIT };
}

/** The miner fee quote a withdrawal row carries (its fee less the 0.2%), in mirror units. */
export function bitcoinMinerFeeOf(w: Pick<WithdrawalRow, 'gross' | 'fee'>): bigint {
  return w.fee - feeOf(w.gross, WITHDRAW_FEE_BPS);
}

/** The split a withdrawal row says, checked; a permanent refusal for a row that is not a Bitcoin withdrawal's. */
function splitOfRow(w: WithdrawalRow): BitcoinWithdrawalSplit {
  const minerFee = bitcoinMinerFeeOf(w);
  if (minerFee <= 0n) throw new PermanentBitcoinPayoutError('the withdrawal carries no miner fee quote (its fee is the 0.2% alone)');
  if (w.net !== w.gross - w.fee) throw new PermanentBitcoinPayoutError('the withdrawal row\'s net is not its gross less its fee');
  try {
    return bitcoinWithdrawalSplit(w.gross, minerFee);
  } catch (e) {
    throw new PermanentBitcoinPayoutError((e as Error).message);
  }
}

// ---------------------------------------------------------------------------
// Sizes and rates

/** The dust limit of an address's script type; a throw for an address `network` cannot pay. */
export function dustLimitSats(network: string, address: string): bigint {
  const bad = validateBitcoinAddress(network, address);
  if (bad) throw new Error(bad);
  const limit = DUST_BY_TYPE[Address(bitcoinAddressParams(network)).decode(address).type];
  if (limit === undefined) throw new Error('that is not a payee type this platform sends to');
  return limit;
}

/** The virtual size of a payment: `inputs` key-path Taproot inputs, one output per script (hex), rounded up. */
export function paymentVsize(inputs: number, outputScripts: string[]): number {
  const outputs = outputScripts.reduce((s, script) => s + (8 + 1 + script.length / 2) * 4, 0);
  return Math.ceil((TX_OVERHEAD_WU + inputs * TAPROOT_KEYPATH_INPUT_WU + outputs) / 4);
}

/** The rate (sat/vB) for `target` or the nearest slower target the explorer gives, at least the relay floor; null with no estimate. */
function rateFor(estimates: Record<string, number>, target: number): number | null {
  const targets = Object.keys(estimates).map(Number).filter((t) => Number.isInteger(t) && t > 0).sort((a, b) => a - b);
  const t = targets.find((x) => x >= target) ?? targets[targets.length - 1];
  if (t === undefined) return null;
  return Math.max(estimates[String(t)], MIN_RELAY_FEE_RATE);
}

/** A rate in milli-sat/vB, rounded up: integers from here on. */
const milli = (rate: number) => BigInt(Math.ceil(rate * 1000));
/** ceil(vbytes x rate) in satoshis, the rate in milli-sat/vB. */
const feeFor = (vbytes: number, rateMilli: bigint) => (BigInt(vbytes) * rateMilli + 999n) / 1000n;
const ceilDiv = (a: bigint, b: bigint) => (a + b - 1n) / b;

/**
 * The miner fee to charge a Bitcoin withdrawal to `destination`, in MIRROR
 * UNITS rounded UP (one unit is 100 sat), so the platform never under-collects:
 * the estimate for QUOTE_TARGET_BLOCKS (at least the relay floor) on the size
 * of a payment from QUOTE_ASSUMED_INPUTS Taproot inputs to the destination's
 * script type plus Taproot change, times QUOTE_HEADROOM_PERCENT. A throw for a
 * destination the network cannot pay, with no estimate, or while the rate is
 * above MAX_WITHDRAWAL_FEE_RATE (the cap: no quote then, rather than one that
 * would not confirm). The amount does not change the quote (one destination
 * output either way); it is taken so the caller states what the quote is for.
 */
export async function quoteMinerFee(
  cfg: Pick<BitcoinRailConfig, 'network' | 'esploraUrls'>, destination: string, _amount: bigint,
  deps: { chain?: Pick<BitcoinChain, 'feeEstimates'> } = {},
): Promise<bigint> {
  const sats = await quoteMinerFeeSats(cfg, destination, deps);
  return ceilDiv(sats, SATS_PER_MIRROR_UNIT);
}

/** The quote of quoteMinerFee in satoshis, before it is rounded up to mirror units. */
export async function quoteMinerFeeSats(
  cfg: Pick<BitcoinRailConfig, 'network' | 'esploraUrls'>, destination: string,
  deps: { chain?: Pick<BitcoinChain, 'feeEstimates'> } = {},
): Promise<bigint> {
  const dest = scriptOfAddress(cfg.network, destination);
  let chain = deps.chain;
  if (!chain) {
    const v = await verifiedChain(cfg.network, cfg.esploraUrls, (urls) => new Esplora(urls));
    if (!v.chain) throw new Error(`no Esplora URL answers the ${cfg.network} genesis block: no miner fee can be quoted`);
    chain = v.chain;
  }
  const rate = rateFor(await chain.feeEstimates(), QUOTE_TARGET_BLOCKS);
  if (rate === null) throw new Error('the explorer gives no fee estimate: no miner fee can be quoted now');
  if (rate > MAX_WITHDRAWAL_FEE_RATE) {
    throw new Error(`the Bitcoin fee rate is ${rate} sat/vB, above the ${MAX_WITHDRAWAL_FEE_RATE} sat/vB this platform pays: try again later`);
  }
  const vsize = paymentVsize(QUOTE_ASSUMED_INPUTS, [dest, TAPROOT_SCRIPT_SHAPE]);
  return ceilDiv(feeFor(vsize, milli(rate)) * QUOTE_HEADROOM_PERCENT, 100n);
}

/** A key-path Taproot script's shape (OP_1, a 32-byte push): the change output's size, all a quote needs of the treasury. */
const TAPROOT_SCRIPT_SHAPE = `5120${'00'.repeat(32)}`;

// ---------------------------------------------------------------------------
// The record

export interface PaymentInput { txid: string; vout: number; sats: bigint }
/** An earlier version of the payment, replaced by fee: still a payment if it confirms. */
export interface PaymentVersion { txid: string; rawTx: string; feeSats: bigint }

export interface BitcoinPaymentRecord {
  id: string;
  network: string;
  redemptionRef: string;
  withdrawalId: string;
  destination: string;
  netSats: bigint;
  /** The most this payment may spend on miners: the quote, and `platformSats` above it. */
  ceilingSats: bigint;
  /** What of the ceiling is the platform's, above the row's quote; 0 but for a payout the quote alone cannot carry. */
  platformSats: bigint;
  inputs: PaymentInput[];
  changeSats: bigint;
  feeSats: bigint;
  /** Of the current version, milli-sat/vB. */
  feeRateMilli: bigint;
  /** The current version; null while PLANNED (or ABANDONED from PLANNED). */
  txid: string | null;
  rawTx: string | null;
  replaced: PaymentVersion[];
  state: BitcoinPaymentState;
  /** Bumped by every write: the compare-and-set key, with the state. */
  version: number;
  /** When the current version was recorded for broadcast: the replacement clock. */
  broadcastAt: Date | null;
  confirmedTxid: string | null;
  blockHash: string | null;
  blockHeight: number | null;
  /** When it was first planned: the stall alarm's clock. */
  createdAt: Date;
}

export type PaymentPatch = Partial<Omit<BitcoinPaymentRecord, 'id' | 'network' | 'redemptionRef' | 'version' | 'createdAt'>>;

export interface BitcoinPaymentStore {
  byRef(redemptionRef: string): Promise<BitcoinPaymentRecord | null>;
  /** Outpoints (`txid:vout`) claimed by any payment not ABANDONED. */
  claimed(): Promise<Set<string>>;
  /** Insert a PLANNED record and claim its inputs in one transaction: 'exists' when the reference has one, 'claimed' when an input is taken. */
  plan(r: BitcoinPaymentRecord): Promise<'planned' | 'exists' | 'claimed'>;
  /** A PLANNED, ABANDONED or ABANDONED_CONFLICTED record planned again in place (new inputs, claims swapped in one transaction); false when the compare-and-set or a claim fails. */
  replan(id: string, from: { state: BitcoinPaymentState; version: number }, patch: PaymentPatch): Promise<boolean>;
  /** Compare-and-set on (state, version); bumps the version. */
  update(id: string, from: { state: BitcoinPaymentState; version: number }, patch: PaymentPatch): Promise<boolean>;
  /** PLANNED -> ABANDONED and its claims released, in one transaction; false when it is no longer that PLANNED version. */
  abandon(id: string, version: number): Promise<boolean>;
  /** SIGNED, BROADCAST or REORGED_AFTER_PAY -> ABANDONED_CONFLICTED and its claims released, in one transaction; a compare-and-set on (state, version). */
  abandonConflicted(id: string, from: { state: BitcoinPaymentState; version: number }): Promise<boolean>;
  /** Records the watch reads: SIGNED, BROADCAST, REORGED_AFTER_PAY, and CONFIRMED at or above `recheckFrom`. */
  active(recheckFrom: number): Promise<BitcoinPaymentRecord[]>;
  /** Satoshis credited, worth more than `minSats` each, and still at their deposit addresses: in no sweep, or in one not sent yet. */
  unsweptSats(minSats: bigint): Promise<bigint>;
  /** Whether `address` (canonical: lower case, as derive.ts writes them) is one of this network's deposit addresses. */
  isDepositAddress(address: string): Promise<boolean>;
}

export interface BitcoinPaymentDeps {
  network: string;
  confirmations: number;
  treasuryKey: Uint8Array;
  chain: VerifiedChain;
  store: BitcoinPaymentStore;
  /** RAILS_BITCOIN_MAX_PLATFORM_FEE, satoshis; nothing above the quote when not given. */
  maxPlatformFee?: bigint;
  log?: Log;
  alert?: Log;
  alarms?: Alarms;
  now?: () => number;
}

const outpoint = (txid: string, vout: number) => `${txid.toLowerCase()}:${vout}`;

/** The node already has it: as good as broadcast (the same transaction; a conflict is told apart by the lookup). */
export const ALREADY_KNOWN = /already in (the )?(mempool|block ?chain|utxo set)|txn-already-(known|in-mempool)|transaction already exists|txn-mempool-conflict/i;

function versionsOf(r: BitcoinPaymentRecord): PaymentVersion[] {
  const out: PaymentVersion[] = [];
  if (r.txid && r.rawTx) out.push({ txid: r.txid, rawTx: r.rawTx, feeSats: r.feeSats });
  for (const v of r.replaced) if (!out.some((x) => x.txid === v.txid)) out.push(v);
  return out;
}

/**
 * The destination's refusal, or null: not an address of the network, under
 * the dust limit of its script type, the treasury itself, or one of our own
 * deposit addresses. Every one is permanent.
 */
export async function bitcoinDestinationError(
  d: Pick<BitcoinPaymentDeps, 'network' | 'treasuryKey' | 'store'>, destination: string, netSats: bigint,
): Promise<string | null> {
  const bad = validateBitcoinAddress(d.network, destination);
  if (bad) return bad;
  const dust = dustLimitSats(d.network, destination);
  if (netSats < dust) return `the payment of ${netSats} sat is under the ${dust} sat dust limit of that address type`;
  const treasury = treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey });
  if (scriptOfAddress(d.network, destination) === scriptOfAddress(d.network, treasury)) return 'that is the platform\'s own treasury address';
  if (await d.store.isDepositAddress(canonicalAddress(d.network, destination))) return 'that is one of the platform\'s own deposit addresses';
  return null;
}

/**
 * The canonical form of an address: re-encoded from its script, so an
 * all-upper-case bech32 address (valid, BIP-173) reads as the lower-case one
 * the deposit addresses are stored as.
 */
export function canonicalAddress(network: string, address: string): string {
  return Address(bitcoinAddressParams(network)).encode(OutScript.decode(Buffer.from(scriptOfAddress(network, address), 'hex')));
}

/** A signed payment: the same inputs in the same order, the destination first, the change to the treasury second. */
function build(d: BitcoinPaymentDeps, inputs: PaymentInput[], destination: string, netSats: bigint, changeSats: bigint): Transaction {
  const params = bitcoinAddressParams(d.network);
  const treasury = treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey });
  const script = Buffer.from(scriptOfAddress(d.network, treasury), 'hex');
  const tx = new Transaction();
  for (const u of inputs) {
    tx.addInput({
      txid: u.txid, index: u.vout, sequence: RBF_SEQUENCE,
      witnessUtxo: { script, amount: u.sats },
      tapInternalKey: utils.pubSchnorr(d.treasuryKey),
    });
  }
  tx.addOutputAddress(destination, netSats, params);
  tx.addOutputAddress(treasury, changeSats, params);
  for (let i = 0; i < inputs.length; i++) {
    if (!tx.signIdx(d.treasuryKey, i)) throw new Error('the treasury key does not sign a treasury output');
  }
  tx.finalize();
  return tx;
}

/** What two versions of one payment must share: every input in order, and the destination output. */
export function sameSpend(a: Transaction, b: Transaction): boolean {
  if (a.inputsLength !== b.inputsLength) return false;
  for (let i = 0; i < a.inputsLength; i++) {
    const x = a.getInput(i); const y = b.getInput(i);
    if (Buffer.compare(Buffer.from(x.txid!), Buffer.from(y.txid!)) !== 0 || x.index !== y.index) return false;
  }
  const p = a.getOutput(0); const q = b.getOutput(0);
  return p.amount === q.amount && Buffer.compare(Buffer.from(p.script!), Buffer.from(q.script!)) === 0;
}

/** Treasury outputs N deep and claimed by no other payment, largest first. */
async function spendable(d: BitcoinPaymentDeps, mine: Set<string> = new Set()): Promise<PaymentInput[]> {
  const treasury = treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey });
  const [tip, utxos, claimed] = await Promise.all([d.chain.tip(), d.chain.utxos(treasury), d.store.claimed()]);
  return utxos
    .filter((u) => u.status.confirmed && tip - u.status.block_height! + 1 >= d.confirmations)
    .filter((u) => mine.has(outpoint(u.txid, u.vout)) || !claimed.has(outpoint(u.txid, u.vout)))
    .map((u) => ({ txid: u.txid.toLowerCase(), vout: u.vout, sats: BigInt(u.value) }))
    .sort((a, b) => (a.sats === b.sats ? a.txid.localeCompare(b.txid) || a.vout - b.vout : a.sats > b.sats ? -1 : 1));
}

/**
 * What the treasury can pay now, in satoshis: its outputs N deep that no
 * payment has claimed, less one Taproot dust output (the change every payment
 * keeps).
 */
export async function bitcoinTreasuryAvailableSats(d: BitcoinPaymentDeps): Promise<bigint> {
  const total = (await spendable(d)).reduce((s, u) => s + u.sats, 0n);
  return total > TAPROOT_DUST_SATS ? total - TAPROOT_DUST_SATS : 0n;
}

/** An error-level message, once per alarm interval. */
function raise(d: BitcoinPaymentDeps, key: string, msg: string, detail: unknown): void {
  if ((d.alarms ?? new Alarms(d.now)).should(key)) (d.alert ?? d.log ?? (() => {}))(`bitcoin ${d.network}: ${msg}`, detail);
}

/**
 * A payout the treasury cannot pay even once all that is on its way to it (a sweep, a payment's change, a credited deposit
 * not swept yet) is deep enough. No vault refills this rail, so nothing will move the payout until someone sends the
 * treasury bitcoin: raised, at a limited rate, where a wait for confirmations is only logged. It happens on a treasury with
 * no float of its own: the 0.2% kept of a small deposit does not cover its sweep, the payment's miner fee and the change
 * the payment keeps.
 */
async function raiseTreasuryShort(d: BitcoinPaymentDeps, w: WithdrawalRow, need: bigint): Promise<void> {
  const address = treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey });
  const held = (await d.chain.utxos(address)).reduce((s, u) => s + BigInt(u.value), 0n);
  if (held >= need) return;
  // Worth sweeping at the rate of now: one that is not will never reach the treasury.
  const rate = rateFor(await d.chain.feeEstimates(), QUOTE_TARGET_BLOCKS) ?? MIN_RELAY_FEE_RATE;
  const coming = await d.store.unsweptSats(feeFor(TAPROOT_INPUT_VBYTES, milli(rate)));
  if (held + coming >= need) return;
  raise(d, `treasury-short:${w.redemptionRef}`, 'the treasury cannot pay a payout, whatever confirms: it needs a float; send it bitcoin', {
    withdrawalId: w.id, treasury: address, heldSats: held.toString(), comingSats: coming.toString(), needSats: need.toString(),
    shortSats: (need - held - coming).toString(),
  });
}

/** The treasury outputs a payment would spend now, largest first, and what its quote makes of them. */
interface Coins {
  /** PAYABLE within the quote; OVER_QUOTE when the relay floor of that many inputs is above it; TOO_MANY past MAX_PAYMENT_INPUTS; SHORT otherwise. */
  verdict: 'PAYABLE' | 'OVER_QUOTE' | 'TOO_MANY' | 'SHORT';
  inputs: PaymentInput[]; total: bigint; vsize: number;
  /** The relay floor of that payment. */
  floor: bigint;
  /** What the outputs must hold: the net, the larger of the quote and the floor, and a dust change. */
  need: bigint;
}

async function coinsFor(d: BitcoinPaymentDeps, destination: string, split: BitcoinWithdrawalSplit, mine?: Set<string>): Promise<Coins> {
  const outputs = [scriptOfAddress(d.network, destination), scriptOfAddress(d.network, treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey }))];
  const sized = (n: number) => {
    const vsize = paymentVsize(n, outputs);
    const floor = feeFor(vsize, milli(MIN_RELAY_FEE_RATE));
    return { vsize, floor, need: split.netSats + (floor > split.minerFeeCapSats ? floor : split.minerFeeCapSats) + TAPROOT_DUST_SATS };
  };
  const coins = await spendable(d, mine);
  const inputs: PaymentInput[] = [];
  let total = 0n;
  for (const u of coins) {
    if ((inputs.length && total >= sized(inputs.length).need) || inputs.length >= MAX_PAYMENT_INPUTS) break;
    inputs.push(u); total += u.sats;
  }
  const s = sized(Math.max(inputs.length, 1));
  const verdict = inputs.length && total >= s.need ? (s.floor > split.minerFeeCapSats ? 'OVER_QUOTE' : 'PAYABLE')
    : coins.reduce((t, u) => t + u.sats, 0n) >= s.need ? 'TOO_MANY' : 'SHORT';
  return { verdict, inputs, total, ...s };
}

/** What a payment on these outputs needs of the platform above its quote, and whether it may be spent: the one test, asked before the burn (notReady) and at the payment (choose). */
function platformShare(d: Pick<BitcoinPaymentDeps, 'maxPlatformFee'>, c: Coins, split: BitcoinWithdrawalSplit): { over: bigint; most: bigint; allowed: boolean } {
  const most = d.maxPlatformFee ?? 0n;
  const over = c.floor > split.minerFeeCapSats ? c.floor - split.minerFeeCapSats : 0n;
  return { over, most, allowed: over <= most };
}

const NO_ESTIMATE = 'no fee estimate: the payment waits';
const SMALL_OUTPUTS = 'the treasury is in too many small outputs';

/**
 * Why a payout is not started now, or null: what would pay it, within its quote and what the platform may add to it, must be
 * in the treasury before anything of it is burned. Short, it waits for what is on its way; in too many small outputs, for a larger one, and that is raised.
 */
async function notReady(d: BitcoinPaymentDeps, w: WithdrawalRow): Promise<string | null> {
  const split = splitOfRow(w);
  // The payment would refuse without one, too (choose).
  if (rateFor(await d.chain.feeEstimates(), QUOTE_TARGET_BLOCKS) === null) throw new Error(NO_ESTIMATE);
  const c = await coinsFor(d, w.destination, split);
  if (c.verdict === 'PAYABLE') return null;
  if (c.verdict === 'SHORT') {
    await raiseTreasuryShort(d, w, c.need);
    return `the treasury has not ${c.need} sat in outputs ${d.confirmations} deep and unclaimed`;
  }
  // What the platform may add counts here too: ordinary small deposits must not stop payouts.
  const { most, allowed } = platformShare(d, c, split);
  if (c.verdict === 'OVER_QUOTE' && allowed) return null;
  const why = c.verdict === 'TOO_MANY'
    ? `${SMALL_OUTPUTS}: this payout needs more than ${MAX_PAYMENT_INPUTS} of them`
    : `${SMALL_OUTPUTS}: this payout needs ${c.inputs.length} of them, a miner fee of ${c.floor} sat at least, and its quote is ${split.minerFeeCapSats} sat and RAILS_BITCOIN_MAX_PLATFORM_FEE (${most}) does not cover the rest`;
  raise(d, `not-started:${w.redemptionRef}`, `a payout is not started, nothing of it is burned: ${why}. Send the treasury one output of ${c.need} sat or more`, {
    withdrawalId: w.id, treasury: treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey }),
  });
  return why;
}

/**
 * The plan of a payment: its inputs, change and fee, or a throw that can clear (the treasury short, no estimate). Called for
 * a burned payout only, so what its quote cannot carry is the platform's to pay, up to `maxPlatformFee` (notReady counts it too).
 */
async function choose(
  d: BitcoinPaymentDeps, w: Pick<WithdrawalRow, 'id' | 'destination' | 'redemptionRef'>, split: BitcoinWithdrawalSplit, mine?: Set<string>,
): Promise<Pick<BitcoinPaymentRecord, 'inputs' | 'changeSats' | 'feeSats' | 'feeRateMilli' | 'ceilingSats' | 'platformSats'>> {
  const rate = rateFor(await d.chain.feeEstimates(), QUOTE_TARGET_BLOCKS);
  if (rate === null) throw new Error(NO_ESTIMATE);
  const c = await coinsFor(d, w.destination, split, mine);
  const facts = { withdrawalId: w.id, redemptionRef: w.redemptionRef, inputs: c.inputs.length, quoteSats: split.minerFeeCapSats.toString() };
  if (c.verdict === 'TOO_MANY') {
    raise(d, `small-outputs:${w.redemptionRef}`, `a burned payout cannot be paid: ${SMALL_OUTPUTS}, it needs more than ${MAX_PAYMENT_INPUTS} of them. Send it one output of ${c.need} sat or more`, facts);
  }
  if (c.verdict === 'TOO_MANY' || c.verdict === 'SHORT') {
    throw new Error(`the treasury has no ${c.need} sat in outputs ${d.confirmations} deep and unclaimed (in ${MAX_PAYMENT_INPUTS} inputs at most): the payment waits`);
  }
  let ceilingSats = split.minerFeeCapSats;
  if (c.verdict === 'OVER_QUOTE') {
    const { over, most, allowed } = platformShare(d, c, split);
    if (!allowed) {
      raise(d, `small-outputs:${w.redemptionRef}`, `a burned payout cannot be paid: ${SMALL_OUTPUTS}, and the relay floor of the ${c.inputs.length} it needs is ${over} sat above its quote, over RAILS_BITCOIN_MAX_PLATFORM_FEE (${most}). Send it one output of ${c.need} sat or more, or raise that setting`, facts);
      throw new Error(`the relay floor of a ${c.inputs.length}-input payment (${c.floor} sat) is ${over} sat above the quoted miner fee, more than the platform pays (${most} sat): an operator must look`);
    }
    // Room for a replacement too, as far as the change allows: never under dust.
    const room = c.total - split.netSats - TAPROOT_DUST_SATS;
    ceilingSats = split.minerFeeCapSats + most < room ? split.minerFeeCapSats + most : room;
  }
  let fee = feeFor(c.vsize, milli(rate));
  if (fee > ceilingSats) fee = ceilingSats;
  if (fee < c.floor) fee = c.floor;
  const platformSats = ceilingSats - split.minerFeeCapSats;
  if (platformSats > 0n) {
    raise(d, `platform-fee:${w.redemptionRef}`, `the platform pays ${fee - split.minerFeeCapSats} sat of miner fee above the quote of a payout: ${SMALL_OUTPUTS}`, { ...facts, feeSats: fee.toString(), mostSats: platformSats.toString() });
  }
  // The outputs cover the ceiling and a dust change: the change is never under dust, whatever fee up to the ceiling.
  return { inputs: c.inputs, changeSats: c.total - split.netSats - fee, feeSats: fee, feeRateMilli: (fee * 1000n) / BigInt(c.vsize), ceilingSats, platformSats };
}

/** What of a payment's miner fee the platform paid above its quote: of the version that confirmed, else of the current one. */
export function platformFeeOf(r: Pick<BitcoinPaymentRecord, 'ceilingSats' | 'platformSats' | 'feeSats' | 'txid' | 'confirmedTxid' | 'replaced'>): bigint {
  const paid = r.replaced.find((v) => v.txid === r.confirmedTxid)?.feeSats ?? r.feeSats;
  const over = paid - (r.ceilingSats - r.platformSats);
  return over > 0n ? over : 0n;
}

/** Sign a PLANNED record's plan; the txid does not depend on the signatures. */
function signPlan(d: BitcoinPaymentDeps, r: BitcoinPaymentRecord): Transaction {
  const tx = build(d, r.inputs, r.destination, r.netSats, r.changeSats);
  const treasury = treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey });
  const estimated = paymentVsize(r.inputs.length, [scriptOfAddress(d.network, r.destination), scriptOfAddress(d.network, treasury)]);
  if (tx.vsize > estimated) throw new Error(`a payment's size (${tx.vsize} vB) is over its estimate (${estimated} vB): not sent`);
  return tx;
}

/** Where the versions of a record are: each one's lookup (null: unknown to the explorer). */
async function lookUp(d: BitcoinPaymentDeps, r: BitcoinPaymentRecord): Promise<{ v: PaymentVersion; t: Tx | null }[]> {
  const out: { v: PaymentVersion; t: Tx | null }[] = [];
  for (const v of versionsOf(r)) out.push({ v, t: await d.chain.tx(v.txid) });
  return out;
}

/** The version N deep in the best chain, if one is. */
async function deepVersion(d: BitcoinPaymentDeps, seen: { v: PaymentVersion; t: Tx | null }[], tip: number) {
  for (const { v, t } of seen) {
    if (!t?.status.confirmed) continue;
    const h = t.status.block_height!;
    if (tip - h + 1 < d.confirmations) continue;
    if ((await d.chain.blockHash(h)) !== t.status.block_hash!.toLowerCase()) continue;
    return { txid: v.txid, height: h, hash: t.status.block_hash!.toLowerCase() };
  }
  return null;
}

/** The version in the best chain at any depth, if one is. */
async function minedVersion(d: BitcoinPaymentDeps, seen: { v: PaymentVersion; t: Tx | null }[]) {
  for (const { v, t } of seen) {
    if (!t?.status.confirmed) continue;
    const h = t.status.block_height!;
    if ((await d.chain.blockHash(h)) !== t.status.block_hash!.toLowerCase()) continue;
    return { txid: v.txid, height: h, hash: t.status.block_hash!.toLowerCase() };
  }
  return null;
}

type Sent = 'sent' | 'refused' | 'failed';

/**
 * Send a recorded version (the same bytes) and say how it went. An answer that
 * the node already has it is success; so is any refusal after which the
 * explorer knows the txid. Nothing is ever built here.
 */
async function sendRecorded(d: BitcoinPaymentDeps, v: PaymentVersion): Promise<{ sent: Sent; error?: string }> {
  try {
    await d.chain.broadcast(v.rawTx);
    return { sent: 'sent' };
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    if (ALREADY_KNOWN.test(m)) {
      // "Already known" of these bytes, or a conflict: only the lookup can tell a conflict apart.
      if (!/txn-mempool-conflict/i.test(m)) return { sent: 'sent' };
    }
    let known: Tx | null = null;
    try { known = await d.chain.tx(v.txid); } catch { /* cannot tell: not success */ }
    if (known) return { sent: 'sent' };
    return { sent: /rejected/i.test(m) ? 'refused' : 'failed', error: m };
  }
}

/** SIGNED -> BROADCAST once a node or the explorer has a version; a throw (retried) when not. */
async function broadcastSigned(d: BitcoinPaymentDeps, r: BitcoinPaymentRecord): Promise<BitcoinPaymentRecord> {
  const now = d.now ?? Date.now;
  const seen = await lookUp(d, r);
  let ok = seen.some((x) => x.t !== null);
  let error: string | undefined;
  let refused = false;
  if (!ok) {
    const res = await sendRecorded(d, { txid: r.txid!, rawTx: r.rawTx!, feeSats: r.feeSats });
    ok = res.sent === 'sent';
    error = res.error;
    refused = res.sent === 'refused';
  }
  if (!ok) {
    const alarms = d.alarms ?? new Alarms(now);
    if (refused && alarms.should(`payment-refused:${r.redemptionRef}`)) {
      (d.alert ?? d.log ?? (() => {}))(`bitcoin ${d.network}: the node refuses a signed payment; it is never rebuilt while it may confirm, only sent again as recorded: an operator must look`, {
        redemptionRef: r.redemptionRef, txid: r.txid, error,
      });
    }
    throw new Error(`bitcoin payment ${r.txid} is signed and recorded but not yet accepted, and is sent again as recorded: ${error}`);
  }
  const patch = { state: 'BROADCAST' as const, broadcastAt: r.broadcastAt ?? new Date(now()) };
  if (await d.store.update(r.id, { state: 'SIGNED', version: r.version }, patch)) {
    return { ...r, ...patch, version: r.version + 1 };
  }
  return (await d.store.byRef(r.redemptionRef))!;
}

/**
 * Pay a burned Bitcoin withdrawal: the D8 state machine, keyed by its
 * redemption reference. Answers the txid once a node has the payment
 * (BROADCAST, or later); the watch (watchBitcoinPayments) carries it to
 * CONFIRMED. A PermanentBitcoinPayoutError for a destination or row that can
 * never be paid (thrown only before anything is planned); any other throw is
 * retried by the next pass, and never builds a second payment.
 */
export async function payBitcoinWithdrawal(d: BitcoinPaymentDeps, w: WithdrawalRow): Promise<string> {
  const split = splitOfRow(w);
  const now = d.now ?? Date.now;
  for (let round = 0; round < 6; round++) {
    let r = await d.store.byRef(w.redemptionRef);
    if (r && (r.destination !== w.destination || r.netSats !== split.netSats || r.ceilingSats - r.platformSats !== split.minerFeeCapSats)) {
      throw new Error(`bitcoin payment of ${w.redemptionRef}: its record does not match the withdrawal row; nothing is sent: an operator must look`);
    }
    if (!r || GIVEN_UP_STATES.includes(r.state)) {
      // Nothing signed exists for this reference: the only place a payment is planned.
      const refusal = await bitcoinDestinationError(d, w.destination, split.netSats);
      if (refusal) throw new PermanentBitcoinPayoutError(refusal);
      const plan = await choose(d, w, split);
      if (!r) {
        const rec: BitcoinPaymentRecord = {
          id: randomUUID(), network: d.network, redemptionRef: w.redemptionRef, withdrawalId: w.id,
          destination: w.destination, netSats: split.netSats, ...plan,
          txid: null, rawTx: null, replaced: [], state: 'PLANNED', version: 0, broadcastAt: null,
          confirmedTxid: null, blockHash: null, blockHeight: null, createdAt: new Date(now()),
        };
        const res = await d.store.plan(rec);
        if (res === 'claimed') continue; // another payment took an input in the meantime: choose again
        continue; // planned, or another pass planned it: read it back
      }
      // Given up (never signed, or proven never to confirm): planned afresh in place; the dead versions are dropped.
      if (r.state === 'ABANDONED_CONFLICTED') (d.log ?? (() => {}))(`bitcoin ${d.network}: a payment proven never to confirm is planned again`, { redemptionRef: r.redemptionRef, dead: versionsOf(r).map((v) => v.txid) });
      await d.store.replan(r.id, { state: r.state, version: r.version }, {
        ...plan, state: 'PLANNED', txid: null, rawTx: null, replaced: [], broadcastAt: null, confirmedTxid: null, blockHash: null, blockHeight: null,
      });
      continue;
    }
    if (r.state === 'PLANNED') {
      // Still spendable, all of them? Otherwise planned again in place: nothing of it was ever sent.
      const mine = new Set(r.inputs.map((u) => outpoint(u.txid, u.vout)));
      const live = new Set((await spendable(d, mine)).map((u) => outpoint(u.txid, u.vout)));
      if (!r.inputs.every((u) => live.has(outpoint(u.txid, u.vout)))) {
        const plan = await choose(d, w, split, mine);
        await d.store.replan(r.id, { state: 'PLANNED', version: r.version }, plan);
        continue;
      }
      const tx = signPlan(d, r);
      // Written before any broadcast; only the pass whose write wins sends it.
      if (!(await d.store.update(r.id, { state: 'PLANNED', version: r.version }, { state: 'SIGNED', txid: tx.id, rawTx: tx.hex }))) continue;
      r = { ...r, state: 'SIGNED', txid: tx.id, rawTx: tx.hex, version: r.version + 1 };
    }
    if (r.state === 'SIGNED') r = await broadcastSigned(d, r);
    if (r.state === 'SIGNED') continue;
    (d.log ?? (() => {}))(`bitcoin ${d.network}: withdrawal ${w.id} payment ${r.state === 'BROADCAST' ? 'broadcast' : r.state.toLowerCase()}`, {
      txid: r.confirmedTxid ?? r.txid, at: new Date(now()).toISOString(),
    });
    return r.confirmedTxid ?? r.txid!;
  }
  throw new Error(`bitcoin payment of ${w.redemptionRef}: the record kept changing under this pass; retried next pass`);
}

// ---------------------------------------------------------------------------
// The watch

export interface PaymentWatchResult { broadcast: number; confirmed: number; replaced: number; reorged: number; atCeiling: number; stalled: number }

export interface PaymentWatchDeps extends BitcoinPaymentDeps {
  /** The version that confirmed, for the withdrawal row's pay_tx (it may be a replacement). */
  recordPayTx?: (redemptionRef: string, txid: string) => Promise<void>;
}

/**
 * Carry every signed payment to CONFIRMED: send SIGNED ones (as recorded),
 * confirm BROADCAST ones N deep (any version), send again a version every node
 * forgot, replace by fee one unconfirmed past REPLACE_AFTER_MS (up to the
 * ceiling, then raise it), and re-check CONFIRMED ones for RECHECK_MULTIPLE x N
 * blocks: one no version of which is in the best chain any more is
 * REORGED_AFTER_PAY, raised loudly, and never paid again.
 */
export async function watchBitcoinPayments(d: PaymentWatchDeps): Promise<PaymentWatchResult> {
  const log = d.log ?? (() => {});
  const alert = d.alert ?? log;
  const now = d.now ?? Date.now;
  const alarms = d.alarms ?? new Alarms(now);
  const res: PaymentWatchResult = { broadcast: 0, confirmed: 0, replaced: 0, reorged: 0, atCeiling: 0, stalled: 0 };
  const tip = await d.chain.tip();
  const net = d.network;
  for (const r of await d.store.active(tip - RECHECK_MULTIPLE * d.confirmations + 1)) {
    try {
      // A payment still unconfirmed long after it was planned (a pinned original, refused replacements): said, whatever else happens.
      if ((r.state === 'SIGNED' || r.state === 'BROADCAST') && now() - r.createdAt.getTime() >= STALLED_ALERT_AFTER_MS) {
        res.stalled++;
        if (alarms.should(`payment-stalled:${r.redemptionRef}`)) {
          alert(`bitcoin ${net}: a payment is still unconfirmed ${Math.floor((now() - r.createdAt.getTime()) / 3_600_000)} h after it was planned: an operator must look`, {
            redemptionRef: r.redemptionRef, withdrawalId: r.withdrawalId, state: r.state, txids: versionsOf(r).map((v) => v.txid), replacements: r.replaced.length,
          });
        }
      }
      if (r.state === 'SIGNED') {
        const b = await broadcastSigned({ ...d, alarms }, r).catch((e) => { log(`bitcoin ${net}: a signed payment is not yet accepted, will retry`, String(e)); return r; });
        if (b.state === 'BROADCAST') res.broadcast++;
        continue;
      }
      const seen = await lookUp(d, r);
      const deep = await deepVersion(d, seen, tip);
      const from = { state: r.state, version: r.version };
      if (r.state === 'BROADCAST' || r.state === 'REORGED_AFTER_PAY') {
        if (deep) {
          // The row's transaction first: a process that dies between the two finds the payment still open and writes both
          // again; the other way round, a replaced payment would leave its row naming the version that never confirmed.
          if (d.recordPayTx) await d.recordPayTx(r.redemptionRef, deep.txid);
          if (await d.store.update(r.id, from, { state: 'CONFIRMED', confirmedTxid: deep.txid, blockHash: deep.hash, blockHeight: deep.height })) {
            res.confirmed++;
            const again = r.state === 'REORGED_AFTER_PAY';
            (again ? alert : log)(`bitcoin ${net}: payment ${again ? 'confirmed again after a reorg' : 'confirmed'}`, { redemptionRef: r.redemptionRef, txid: deep.txid });
          }
          continue;
        }
        if (seen.some((x) => x.t?.status.confirmed)) continue; // mined, not yet N deep
        if (r.state === 'REORGED_AFTER_PAY') {
          if (alarms.should(`reorged-after-pay:${r.redemptionRef}`)) alert(`bitcoin ${net}: a confirmed payment left the best chain (REORGED_AFTER_PAY); its recorded bytes are sent again, nothing is built anew: an operator must look`, { redemptionRef: r.redemptionRef, txids: versionsOf(r).map((v) => v.txid) });
          if (!seen.some((x) => x.t)) await sendRecorded(d, versionsOf(r)[0]);
          continue;
        }
        const current = seen.find((x) => x.v.txid === r.txid);
        if (!current?.t) {
          // Every node forgot the current version (or it is not yet accepted over an older one): the same bytes again.
          const s = await sendRecorded(d, versionsOf(r)[0]);
          if (s.sent !== 'sent' && !seen.some((x) => x.t) && alarms.should(`payment-refused:${r.redemptionRef}`)) {
            alert(`bitcoin ${net}: no version of a broadcast payment is known and the node refuses it again; it is never rebuilt: an operator must look`, { redemptionRef: r.redemptionRef, txid: r.txid, error: s.error });
          }
          continue;
        }
        if (r.broadcastAt && now() - r.broadcastAt.getTime() >= REPLACE_AFTER_MS) {
          const out = await replace({ ...d, alarms }, r);
          if (out === 'replaced') res.replaced++;
          if (out === 'ceiling') res.atCeiling++;
        }
        continue;
      }
      if (r.state === 'CONFIRMED') {
        const mined = await minedVersion(d, seen);
        if (mined) {
          if (mined.txid !== r.confirmedTxid || mined.hash !== r.blockHash) {
            if (mined.txid !== r.confirmedTxid && d.recordPayTx) await d.recordPayTx(r.redemptionRef, mined.txid);
            await d.store.update(r.id, from, { confirmedTxid: mined.txid, blockHash: mined.hash, blockHeight: mined.height });
          }
          continue;
        }
        if (await d.store.update(r.id, from, { state: 'REORGED_AFTER_PAY' })) {
          res.reorged++;
          alarms.should(`reorged-after-pay:${r.redemptionRef}`);
          alert(`bitcoin ${net}: a CONFIRMED payment left the best chain: REORGED_AFTER_PAY. It is NOT paid again; its recorded bytes are sent again: an operator must look`, {
            redemptionRef: r.redemptionRef, withdrawalId: r.withdrawalId, txid: r.confirmedTxid, blockHash: r.blockHash, blockHeight: r.blockHeight,
          });
        }
      }
    } catch (e) {
      log(`bitcoin ${net}: a payment could not be checked this pass, will retry`, { redemptionRef: r.redemptionRef, error: String(e) });
    }
  }
  return res;
}

/**
 * Replace the current version by fee: the same inputs in the same order, the
 * same destination output, a higher absolute fee (by at least the incremental
 * relay fee on its size, BIP125) taken from the change, at most the ceiling.
 * Recorded (the old txid kept) before it is broadcast.
 */
async function replace(d: BitcoinPaymentDeps & { alarms: Alarms }, r: BitcoinPaymentRecord): Promise<'replaced' | 'ceiling' | 'none'> {
  const log = d.log ?? (() => {});
  const alert = d.alert ?? log;
  if (r.replaced.length >= MAX_REPLACEMENTS) {
    if (d.alarms.should(`payment-ceiling:${r.redemptionRef}`)) alert(`bitcoin ${d.network}: a payment is still unconfirmed after ${MAX_REPLACEMENTS} replacements; it stays pending: an operator must look`, { redemptionRef: r.redemptionRef, txid: r.txid });
    return 'ceiling';
  }
  const treasury = treasuryAddress({ network: d.network as any, treasuryKey: d.treasuryKey });
  const vsize = paymentVsize(r.inputs.length, [scriptOfAddress(d.network, r.destination), scriptOfAddress(d.network, treasury)]);
  const paid = versionsOf(r).reduce((m, v) => (v.feeSats > m ? v.feeSats : m), 0n);
  const least = paid + feeFor(vsize, milli(INCREMENTAL_RELAY_FEE_RATE));
  const rate = rateFor(await d.chain.feeEstimates(), QUOTE_TARGET_BLOCKS);
  let fee = rate === null ? least : feeFor(vsize, milli(rate));
  if (fee < least) fee = least;
  if (fee > r.ceilingSats) fee = r.ceilingSats;
  if (fee < least) {
    if (d.alarms.should(`payment-ceiling:${r.redemptionRef}`)) {
      alert(`bitcoin ${d.network}: an unconfirmed payment is at its quoted miner fee ceiling (${r.ceilingSats} sat) and cannot be replaced; it stays pending: an operator must look`, { redemptionRef: r.redemptionRef, txid: r.txid, feeSats: paid.toString() });
    }
    return 'ceiling';
  }
  const total = r.inputs.reduce((s, u) => s + u.sats, 0n);
  const change = total - r.netSats - fee;
  if (change < TAPROOT_DUST_SATS) throw new Error('a replacement would leave change under dust: not built');
  const tx = build(d, r.inputs, r.destination, r.netSats, change);
  if (!sameSpend(Transaction.fromRaw(Buffer.from(r.rawTx!, 'hex')), tx)) throw new Error('a replacement must spend the same inputs and pay the same output: not built');
  const now = d.now ?? Date.now;
  const patch: PaymentPatch = {
    txid: tx.id, rawTx: tx.hex, feeSats: fee, feeRateMilli: (fee * 1000n) / BigInt(vsize), changeSats: change,
    replaced: [...r.replaced, { txid: r.txid!, rawTx: r.rawTx!, feeSats: r.feeSats }], broadcastAt: new Date(now()),
  };
  if (!(await d.store.update(r.id, { state: r.state, version: r.version }, patch))) return 'none';
  log(`bitcoin ${d.network}: payment replaced by fee`, { redemptionRef: r.redemptionRef, from: r.txid, to: tx.id, feeSats: fee.toString() });
  const s = await sendRecorded(d, { txid: tx.id, rawTx: tx.hex, feeSats: fee });
  if (s.sent !== 'sent') log(`bitcoin ${d.network}: a replacement is recorded but not yet accepted; both versions are watched`, { redemptionRef: r.redemptionRef, error: s.error });
  return 'replaced';
}

// ---------------------------------------------------------------------------
// Finding a payment, abandoning one

export type BitcoinPaymentFinding =
  | { status: 'NOT_FOUND' }
  | { status: 'PENDING'; state: BitcoinPaymentState; txids: string[] }
  | { status: 'PAID'; txid: string };

/**
 * Whether the withdrawal of `redemptionRef` was paid: PAID (a version N deep
 * in the best chain, with its txid), PENDING (a record that is not given up,
 * with no version N deep: planned, signed, in a mempool, mined but shallow, or
 * reorged out), or NOT_FOUND (no record, ABANDONED: nothing signed was ever
 * stored for it, or ABANDONED_CONFLICTED: proven never to confirm). PENDING is NEVER NOT_FOUND: the adapter's
 * `findPayment(): string | null` must THROW on PENDING (Task 6), since a null
 * there lets returnStuckPayout credit back a payout that may still confirm.
 * A chain read that fails throws.
 */
export async function findBitcoinPayment(d: BitcoinPaymentDeps, redemptionRef: string): Promise<BitcoinPaymentFinding> {
  const r = await d.store.byRef(redemptionRef);
  if (!r || GIVEN_UP_STATES.includes(r.state)) return { status: 'NOT_FOUND' };
  const txids = versionsOf(r).map((v) => v.txid);
  if (r.state === 'PLANNED') return { status: 'PENDING', state: r.state, txids };
  const deep = await deepVersion(d, await lookUp(d, r), await d.chain.tip());
  if (deep) return { status: 'PAID', txid: deep.txid };
  return { status: 'PENDING', state: r.state, txids };
}

/**
 * An operator's: give up the payment of `redemptionRef` while it is PLANNED,
 * that is, while nothing signed was ever stored for it (only a stored SIGNED
 * transaction is ever broadcast). One compare-and-set: a pass signing it at the
 * same moment loses its SIGNED write and sends nothing. Its claims are
 * released and findBitcoinPayment then says NOT_FOUND. A SIGNED or later
 * payment is refused: it may be in a mempool.
 */
export async function abandonUnsignedBitcoinPayment(
  d: Pick<BitcoinPaymentDeps, 'store'>, redemptionRef: string,
): Promise<{ abandoned: boolean; reason: string }> {
  const r = await d.store.byRef(redemptionRef);
  if (!r) return { abandoned: false, reason: 'there is no payment record for this reference' };
  if (r.state === 'ABANDONED') return { abandoned: true, reason: 'already abandoned' };
  if (r.state !== 'PLANNED') return { abandoned: false, reason: `the payment is ${r.state}: a signed payment may be in a mempool and is never abandoned here` };
  if (!(await d.store.abandon(r.id, r.version))) return { abandoned: false, reason: 'the payment changed meanwhile (it may have been signed): read it again' };
  return { abandoned: true, reason: 'abandoned: nothing signed was stored for it' };
}

/** What moves a withdrawal row whose payment was proven never to confirm: from PAID (or BURNED) to STUCK, for an operator's retry or return. */
export interface ConflictedWithdrawalPatch { status: 'STUCK'; error: string }

export interface ConflictedAbandon {
  abandoned: boolean;
  reason: string;
  /** The spend that proves it: an input of the payment, spent N deep by a transaction that is none of its versions. */
  conflict?: { input: string; txid: string; height: number };
  /** The withdrawal row's move, when abandoned: Task 6 applies it (repo.updateWithdrawal) unless `updateWithdrawal` was given and did. */
  withdrawal?: { id: string; patch: ConflictedWithdrawalPatch };
}

/**
 * The proof, both (a) and (b), that a signed payment can never confirm: the
 * spend that conflicts with it, or why there is none. Reads the chain only, so
 * the operators' view asks it too (operator-view.ts).
 */
export async function provenConflict(
  d: Pick<BitcoinPaymentDeps, 'chain' | 'confirmations'>, r: BitcoinPaymentRecord,
): Promise<{ conflict: NonNullable<ConflictedAbandon['conflict']> } | { reason: string }> {
  const versions = versionsOf(r);
  const ours = new Set(versions.map((v) => v.txid.toLowerCase()));
  for (const v of versions) {
    let known: Tx | null;
    try { known = await d.chain.txAnywhere(v.txid); } catch (e) {
      return { reason: `not every backend could say whether it knows version ${v.txid}: ${(e as Error).message}` };
    }
    if (known) return { reason: `version ${v.txid} is known on chain (in a mempool or mined): it may confirm` };
  }
  const tip = await d.chain.tip();
  for (const u of r.inputs) {
    const o = await d.chain.outspend(u.txid, u.vout);
    if (!o.spent || !o.txid || ours.has(o.txid.toLowerCase())) continue;
    const t = await d.chain.tx(o.txid);
    if (!t?.status.confirmed) continue;
    const h = t.status.block_height!;
    if (tip - h + 1 < d.confirmations) continue;
    if ((await d.chain.blockHash(h)) !== t.status.block_hash!.toLowerCase()) continue;
    return { conflict: { input: outpoint(u.txid, u.vout), txid: o.txid.toLowerCase(), height: h } };
  }
  return { reason: `no input is proven spent ${d.confirmations} deep in the best chain by a transaction other than this payment's` };
}

/**
 * An operator's: give up a SIGNED, BROADCAST or REORGED_AFTER_PAY payment that
 * can NEVER confirm, only on the chain's proof, both of:
 *
 *   (a) every version's txid is unknown to EVERY backend (txAnywhere: a
 *       lagging backend's 404 is not proof, a backend that cannot answer
 *       refuses), and
 *   (b) an input of the payment is spent (outspend) by a transaction that is
 *       none of its versions, mined at least N deep, in a block whose hash is
 *       the best chain's at that height. An input merely missing from the
 *       treasury's UTXOs is no proof: one of our own versions may spend it in
 *       a mempool the explorer does not show.
 *
 * Every version conflicts with that spend on the same input, so none can ever
 * confirm. Then one compare-and-set on (state, version) into
 * ABANDONED_CONFLICTED, releasing the claims in the same transaction: a pass
 * confirming or replacing it meanwhile wins, and this refuses. The withdrawal
 * row must move from PAID to STUCK (`withdrawal` in the answer; applied
 * through `updateWithdrawal` when given) so an operator can retry it (it is
 * planned afresh) or return it (findBitcoinPayment says NOT_FOUND).
 */
export async function abandonConflictedBitcoinPayment(
  d: BitcoinPaymentDeps, redemptionRef: string,
  opts: { updateWithdrawal?: (id: string, patch: ConflictedWithdrawalPatch) => Promise<void> } = {},
): Promise<ConflictedAbandon> {
  const r = await d.store.byRef(redemptionRef);
  if (!r) return { abandoned: false, reason: 'there is no payment record for this reference' };
  if (!['SIGNED', 'BROADCAST', 'REORGED_AFTER_PAY'].includes(r.state)) {
    return { abandoned: false, reason: `the payment is ${r.state}: only a signed payment not confirmed is abandoned here` };
  }
  const versions = versionsOf(r);
  const proof = await provenConflict(d, r);
  if (!('conflict' in proof)) return { abandoned: false, reason: proof.reason };
  const { conflict } = proof;
  if (!(await d.store.abandonConflicted(r.id, { state: r.state, version: r.version }))) {
    return { abandoned: false, reason: 'the payment changed meanwhile (confirmed or replaced): read it again' };
  }
  const withdrawal = {
    id: r.withdrawalId,
    patch: { status: 'STUCK' as const, error: `the Bitcoin payment can never confirm (input ${conflict.input} spent by ${conflict.txid}, ${d.confirmations}+ deep): retry pays it afresh, or return it` },
  };
  (d.alert ?? d.log ?? (() => {}))(`bitcoin ${d.network}: a signed payment proven never to confirm was abandoned by an operator; its withdrawal must go STUCK`, {
    redemptionRef, withdrawalId: r.withdrawalId, versions: versions.map((v) => v.txid), conflict,
  });
  if (opts.updateWithdrawal) await opts.updateWithdrawal(withdrawal.id, withdrawal.patch);
  return { abandoned: true, reason: 'abandoned: no version can ever confirm', conflict, withdrawal };
}

// ---------------------------------------------------------------------------
// The withdrawal runner's dependencies

/** The relay bound to the mBTC mirror: what a Bitcoin burn calls. */
export interface MbtcRelay {
  redeemWithPermit(
    owner: string, amount: bigint, origin: string, redemptionRef: string, deadline: bigint, signature: string, permitValue?: bigint,
  ): Promise<{ txHash: string | null }>;
}

export interface BitcoinWithdrawalOptions {
  /** SECUREX_BTC_TOKEN as bitcoinRuntime read it: the burn is in this token and no other. */
  mirrorToken: string;
  /** The deployment's relay; the burn goes through `withToken(mirrorToken)`, never the default (USD) client. */
  sx: { withToken(token: string): MbtcRelay };
  chain: VerifiedChain;
  store: BitcoinPaymentStore;
  /** The withdrawal rows of this network (runtime.ts pendingRows, repo.updateWithdrawal). */
  rows: Pick<WithdrawalDeps, 'pending' | 'update'>;
  /** A public payout burns from the hot wallet: the Issuer must be approved on the mBTC token first (Task 6). */
  beforePublicBurn?: (w: WithdrawalRow) => Promise<void>;
  log?: Log;
  alert?: Log;
  alarms?: Alarms;
  now?: () => number;
}

/** The Issuer's bucket of a Bitcoin network: what a burn and a mint name (the same as deposits.ts). */
export function bitcoinOrigin(network: string): string {
  const entry = bitcoinNetwork(network);
  if (!entry) throw new Error(`${JSON.stringify(network)} is not a Bitcoin network`);
  return bitcoinOriginId(network, entry.genesisHash);
}

/**
 * The Bitcoin rail's WithdrawalDeps for runWithdrawals: burn in mBTC, pay by
 * the payment record, the treasury's balance in mirror units (outputs N deep
 * and unclaimed, rounded down), a destination check for public payouts before
 * anything is burned, and the rail's own permanent errors.
 */
export function bitcoinWithdrawalDeps(
  cfg: Pick<BitcoinRailConfig, 'network' | 'confirmations' | 'treasuryKey' | 'maxPlatformFee'>, o: BitcoinWithdrawalOptions,
): WithdrawalDeps {
  if (!/^0x[0-9a-fA-F]{40}$/.test(o.mirrorToken ?? '')) throw new Error('a Bitcoin withdrawal burns the mBTC mirror: its token address is required');
  const d: BitcoinPaymentDeps = {
    network: cfg.network, confirmations: cfg.confirmations, treasuryKey: cfg.treasuryKey, maxPlatformFee: cfg.maxPlatformFee,
    chain: o.chain, store: o.store, log: o.log, alert: o.alert, alarms: o.alarms ?? new Alarms(o.now), now: o.now,
  };
  const origin = bitcoinOrigin(cfg.network);
  return {
    pending: () => o.rows.pending(),
    update: (id, patch) => o.rows.update(id, patch),
    burn: async (w) => {
      if (isPublicPurpose(w.purpose) && o.beforePublicBurn) await o.beforePublicBurn(w);
      // D1: BTC stays BTC. The mBTC client, never the deployment's default (the USD mirror).
      return o.sx.withToken(o.mirrorToken).redeemWithPermit(
        w.holder, w.gross, origin, w.redemptionRef, w.permitDeadline, w.permitSignature, w.permitValue ?? w.gross,
      );
    },
    ready: (w) => notReady(d, w),
    pay: (w) => payBitcoinWithdrawal(d, w),
    treasuryBalance: async (w) => {
      const free = (await bitcoinTreasuryAvailableSats(d)) / SATS_PER_MIRROR_UNIT;
      if (!w || free >= w.gross) return free;
      // A row whose payment is already planned holds its coins (claimed): it is never "waiting for a refill".
      const r = await d.store.byRef(w.redemptionRef);
      if (r && !GIVEN_UP_STATES.includes(r.state)) return w.gross;
      // The payment takes the net, the miner fee and a dust change, not the 0.2% kept: whether the outputs carry that is
      // `coinsFor`'s to say. Enough of them, too small or too many, is no wait for a refill either: the payment says why.
      let split: BitcoinWithdrawalSplit;
      try { split = splitOfRow(w); } catch { return w.gross; } // refused for good by the payer, which names the reason
      const c = await coinsFor(d, w.destination, split);
      if (c.verdict !== 'SHORT') return w.gross;
      await raiseTreasuryShort(d, w, c.need);
      return free;
    },
    canReceive: async (w) => {
      let split: BitcoinWithdrawalSplit;
      try { split = splitOfRow(w); } catch { return false; }
      return (await bitcoinDestinationError(d, w.destination, split.netSats)) === null;
    },
    permanentError: bitcoinPermanentPayoutError,
    now: o.now,
    log: o.log,
  };
}
