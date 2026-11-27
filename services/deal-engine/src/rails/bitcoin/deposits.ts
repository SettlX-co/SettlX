import { keccak256, toUtf8Bytes } from 'ethers';
import { Address, OutScript } from '@scure/btc-signer';
import { bitcoinNetwork, bitcoinOriginId } from '@settlx/shared';
import type { Credit } from '../deposits';
import { bitcoinAddressParams, validateBitcoinAddress } from './address';
import type { Esplora, TxStatus } from './esplora';
import { Alarms } from './alarms';
import { btcDepositSplit } from './fees';

/**
 * Crediting Bitcoin deposits to SecureX (design D4 to D7).
 *
 * Each deposit has its own Taproot address (open-deposit.ts), so a payment is
 * attributed by the address it pays, matched by the output's script, never by
 * the explorer's address string. Every output paying a watched address is a
 * payment of its own, keyed by `bitcoinDepositRef(origin, txid, vout)`: the
 * Issuer mints once per reference, the credit row is unique on it, so no pass,
 * however often it runs or wherever it stopped, can mint a payment twice.
 *
 * FINALITY (D6). A payment is credited once its transaction is N blocks deep
 * in the best chain (N = RAILS_BITCOIN_CONFIRMATIONS, at least 1): a payment
 * in the mempool is never credited, so a transaction replaced by fee (RBF)
 * before it was mined is simply never credited, its replacement is. Each pass
 * re-reads every payment not yet final and every credited one still within
 * RECHECK_MULTIPLE * N blocks of the tip:
 *
 *   - one that left the chain BEFORE it was minted is un-pended (its row is
 *     deleted; it was never anything but a sighting), and only once the tip
 *     has moved N blocks past where it was last seen and two reads agree it
 *     is gone (its address's history omits it and the transaction lookup does
 *     not know it). A lagging or failing backend decides nothing: an address
 *     whose history could not be read is not judged, and a pass whose tip is
 *     below the last pass's tip (the `rail_cursors` row) is skipped whole.
 *   - one that left the chain AFTER it was minted is NEVER reversed: it is
 *     flagged REORGED_AFTER_CREDIT and raised at error level (`alert`) for an
 *     operator; the loss is the platform's (D6). If it is mined again and
 *     buried N deep it is CREDITED again, never minted again.
 *
 * STATES of a payment (bitcoin_deposit_credits.state):
 *
 *   PENDING                seen, fewer than N confirmations (or in the mempool)
 *   HELD                   N deep, but minting it would take what the platform
 *                          holds over RAILS_BITCOIN_MAX_TREASURY; retried each pass
 *   DUST                   N deep, nets no mirror unit after the rounding and fee
 *   EXPIRED_INTENT         N deep, to an address whose intent is expired or
 *                          unknown: never minted, never dropped; an operator decides
 *   MINTING                chosen for minting; written BEFORE the mint
 *   CREDITED               minted and its rail_deposit_credits row written
 *   REORGED_AFTER_CREDIT   minted, then left the best chain: an alarm, nothing reversed
 *
 *   PENDING -> HELD | DUST | EXPIRED_INTENT | MINTING;  HELD -> MINTING | EXPIRED_INTENT;
 *   MINTING -> CREDITED;  CREDITED <-> REORGED_AFTER_CREDIT;
 *   PENDING, HELD, DUST, EXPIRED_INTENT -> PENDING (back in the mempool or under N) or deleted (gone).
 *
 * Every transition is a compare-and-set on the state the pass read, so two
 * passes at once cannot both take a payment the same way; the runtime also
 * runs the pass under an advisory lock (runtime.ts).
 *
 * CRASH WINDOWS (the restart picks up from the row's state):
 *   - before MINTING is written: the payment is PENDING (or HELD) and is judged afresh.
 *   - after MINTING, before or during the mint: the next pass mints again under
 *     the same reference; the Issuer refuses a reference already used and the
 *     relay reports `{ txHash: null }`. A MINTING row is never deleted, and is
 *     minted only while its transaction is N deep: if it left the chain, it is
 *     raised loudly and waits.
 *   - after the mint, before the credit row: the mint's transaction is written on
 *     the row first; the next pass's mint is the Issuer's no-op, and the credit
 *     row is written with that transaction.
 *   - after the credit row, before CREDITED: the credit row is unique on the
 *     reference (onConflictDoNothing); the next pass writes CREDITED.
 *
 * MONEY. Satoshis are bigint throughout. The 0.2% is taken on the mirror
 * amount, after rounding down to 100 sat, as the Stellar path takes it
 * (fees.ts btcDepositSplit). The mint is in the mBTC mirror (D1: BTC stays
 * BTC): `issueDeposit` is the relay bound to SECUREX_BTC_TOKEN (tick.ts,
 * runtime.ts), never the deployment's default USD mirror client. It goes to the
 * intent's recipient. Underpaid, overpaid or several payments to one address:
 * each is credited for what it is, as on the other rails, and the deposit's API
 * status (PARTLY_CREDITED / CREDITED) follows from its credit rows.
 *
 * NOT THE USDC LEDGER. A company account's ledger (accounts/ledger.ts) is one
 * USDC balance, and the accounts sweep credits `rail_deposit_credits.net` to it
 * as DEPOSIT: a Bitcoin credit there would read 1 BTC as about 1.00 USDC.
 * Bitcoin credits MUST NOT reach that ledger. uncreditedAccountDeposits
 * (deal.repository.ts) skips every reference this rail recorded; the adapter
 * that opens Bitcoin deposits for company accounts (Task 6) must keep them out
 * of it or give BTC a ledger of its own.
 *
 * WHAT A PASS READS (and its cost). Every pass reads the addresses opened in
 * the last BITCOIN_CREDIT_WINDOW_DAYS and those with a payment not final;
 * addresses older than that (up to the store's horizon) are read round-robin,
 * BITCOIN_LAPSED_READS_PER_PASS a pass, least recently tried first. Order is by
 * the last ATTEMPT, not the last successful read, so an address that fails
 * goes to the back; and at most BITCOIN_FAILED_RETRIES_PER_PASS addresses whose
 * previous attempt failed are tried in one pass, so a pile of unreadable
 * addresses (dust-griefed past the client's page cap, or refused by a backend)
 * can never take the budget from the others. They are still retried, a few a
 * pass in turn, and raised once they keep failing. Reading
 * stops when the pass budget (BITCOIN_PASS_BUDGET: calls and time) is spent,
 * so this rail cannot hold up the others; the addresses it did not reach are
 * read first next pass, and nothing at them is judged meanwhile.
 *
 * EXPIRY is judged at the time a payment was first seen (its row's
 * firstSeenAt), against when its deposit was opened: a payment broadcast inside
 * the window is credited however late it is buried, and a HELD deposit is
 * never turned into EXPIRED_INTENT by the time the ceiling held it.
 */

/** What the rail asks of an Esplora: the same calls, so a test can stand in for it. */
export type BitcoinChain = Pick<Esplora, 'tip' | 'blockHash' | 'addressTxs' | 'tx' | 'txAnywhere' | 'outspend' | 'utxos' | 'feeEstimates' | 'broadcast'>;

declare const VERIFIED: unique symbol;
/** A chain view whose every backend answered the network's genesis block: only `verifiedChain` makes one. */
export type VerifiedChain = BitcoinChain & { readonly [VERIFIED]: true };

/** Credited payments are re-read while they are within this many times N blocks of the tip. */
export const RECHECK_MULTIPLE = 2;

/** How long after its deposit is opened a payment is credited (first seen within it): DEPOSIT_WATCH_DAYS of the other rails. */
export const BITCOIN_CREDIT_WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
/** Addresses older than the window read per pass, round-robin. */
export const BITCOIN_LAPSED_READS_PER_PASS = 20;
/** What one pass may spend reading addresses: Esplora calls, and wall time. */
export const BITCOIN_PASS_BUDGET = { reads: 150, ms: 5_000 } as const;
/** An address whose history cannot be read this many attempts in a row (an outage, or more than the client's page cap) is raised. */
export const READ_FAILURES_BEFORE_ALERT = 4;
/** Addresses whose previous attempt failed that one pass may try again: their share of the budget, at most. */
export const BITCOIN_FAILED_RETRIES_PER_PASS = 10;
/** A MINTING payment whose Issuer call fails this many passes in a row is raised. */
export const MINT_FAILURES_BEFORE_ALERT = 3;

export const BITCOIN_CREDIT_STATES = [
  'PENDING', 'HELD', 'DUST', 'EXPIRED_INTENT', 'MINTING', 'CREDITED', 'REORGED_AFTER_CREDIT',
] as const;
export type BitcoinCreditState = (typeof BITCOIN_CREDIT_STATES)[number];

/** States in which a payment has been minted (or may have been): never deleted, never reversed. */
export const MINTED_STATES: readonly BitcoinCreditState[] = ['MINTING', 'CREDITED', 'REORGED_AFTER_CREDIT'];

export interface BitcoinCreditRow {
  depositRef: string;
  network: string;
  /** The deposit whose address it paid; null never once recorded (kept nullable as the deposit may be gone). */
  depositId: string | null;
  intentId: string | null;
  address: string;
  txid: string;
  vout: number;
  sats: bigint;
  state: BitcoinCreditState;
  /** Where it was last seen mined; null while in the mempool. Kept once credited. */
  blockHash: string | null;
  blockHeight: number | null;
  /** The tip of the last pass that saw it on the chain or in the mempool. */
  lastSeenTip: number;
  /** Who the mint goes to: written with MINTING, so a retry mints to the same address. */
  recipient: string | null;
  mintTx: string | null;
  /** When a pass first saw it (bitcoin_deposit_credits.created_at): what its deposit's expiry is judged at. */
  firstSeenAt: Date;
}

/** A deposit address the pass may read, and its intent: null when there is none (never opened, or erased). */
export interface WatchedBitcoinAddress {
  depositId: string;
  address: string;
  /** When the address was reserved. */
  openedAt: Date;
  /** When a pass last read its history successfully; null never. */
  lastReadAt: Date | null;
  /** When a pass last tried to read it, successfully or not; null never. */
  lastAttemptAt: Date | null;
  /** `closed`: the intent's status is EXPIRED (closed by hand); its age is judged against `openedAt`. */
  intent: { id: string; recipient: string; openedAt: Date; closed: boolean } | null;
}

export interface BitcoinCreditStore {
  /** The deposit addresses within the store's horizon, each with its intent; the pass chooses which to read. */
  watched(): Promise<WatchedBitcoinAddress[]>;
  /** Record that `attempted` were tried at `at`, and that `read` (among them) were read. */
  markRead(read: string[], attempted: string[], at: Date): Promise<void>;
  /** Every row not final (PENDING, HELD, MINTING, REORGED_AFTER_CREDIT), and the rest mined at or above `recheckFrom` or not mined. */
  rows(recheckFrom: number): Promise<BitcoinCreditRow[]>;
  /** Insert a new sighting; false when the reference is already recorded. */
  insert(row: BitcoinCreditRow): Promise<boolean>;
  /** Compare-and-set: apply `patch` only while the row is in state `from`. */
  update(depositRef: string, from: BitcoinCreditState, patch: Partial<BitcoinCreditRow>): Promise<boolean>;
  /** Delete a row only while it is in state `from` (never a minted state). */
  remove(depositRef: string, from: BitcoinCreditState): Promise<boolean>;
  /** Satoshis minted for (MINTING, CREDITED, REORGED_AFTER_CREDIT) and not yet swept into the treasury by a confirmed sweep. */
  custodySats(): Promise<bigint>;
  cursor(): Promise<{ block: number; hash: string } | null>;
  saveCursor(cp: { block: number; hash: string }): Promise<void>;
}

export type Log = (msg: string, detail?: unknown) => void;

export interface BitcoinDepositDeps {
  network: string;
  confirmations: number;
  /** Satoshis; null is no ceiling. */
  maxTreasury: bigint | null;
  treasuryAddress: string;
  chain: VerifiedChain;
  store: BitcoinCreditStore;
  issueDeposit(to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }>;
  /** rail_deposit_credits: idempotent on `depositRef`. */
  recordCredit(c: Credit): Promise<void>;
  log?: Log;
  /** Error level: what an operator must see (REORGED_AFTER_CREDIT, EXPIRED_INTENT, HELD, a stuck MINTING). */
  alert?: Log;
  /** Rate limits and failure counts that outlive the pass (one per network, tick.ts); a fresh one per pass when unset. */
  alarms?: Alarms;
  /** Milliseconds since the epoch; Date.now when unset. */
  now?: () => number;
  /** BITCOIN_PASS_BUDGET when unset. */
  budget?: { reads: number; ms: number };
}

export interface BitcoinCreditResult {
  credited: number;
  pending: number;
  reorged: number;
  dust: number;
  held: number;
  flagged: number;
  alerts: number;
  /** The explorer was behind the last pass: nothing was decided. */
  behind: boolean;
  /** Addresses read this pass. */
  read: number;
  /** The budget ran out before every chosen address was read. */
  budgetSpent: boolean;
}

const HEX = /^(?:[0-9a-fA-F]{2})+$/;
const TXID = /^[0-9a-fA-F]{64}$/;

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return '<url>'; }
}

/**
 * The chain view of the URLs whose block 0 is `network`'s genesis block, each
 * URL asked on its own (a fallback must not land on another chain). A URL that
 * fails the check, or cannot be asked, is refused for this pass; with none
 * left there is no chain, and nothing is credited.
 */
export async function verifiedChain(
  network: string, urls: readonly string[], chainOf: (urls: readonly string[]) => BitcoinChain,
): Promise<{ chain: VerifiedChain | null; refused: { host: string; reason: string }[] }> {
  const entry = bitcoinNetwork(network);
  if (!entry) throw new Error(`${JSON.stringify(network)} is not a Bitcoin network`);
  const ok: string[] = [];
  const refused: { host: string; reason: string }[] = [];
  for (const url of urls) {
    const host = hostOf(url);
    let hash: string | null;
    try {
      hash = await chainOf([url]).blockHash(0);
    } catch (e) {
      const m = (e instanceof Error ? e.message : String(e)).slice(0, 200);
      refused.push({ host, reason: `its block 0 could not be read (${m})` });
      continue;
    }
    if (hash !== null && hash.toLowerCase() === entry.genesisHash.toLowerCase()) ok.push(url);
    else refused.push({ host, reason: `its block 0 is ${hash ?? 'missing'}, not the ${entry.label} genesis block: it is on another chain` });
  }
  return { chain: ok.length ? (chainOf(ok) as VerifiedChain) : null, refused };
}

/** The reference a payment is minted under: one per output, fixed by the rail's origin, the txid and the output index. */
export function bitcoinDepositRef(origin: string, txid: string, vout: number): string {
  if (!TXID.test(txid)) throw new Error('a txid is 32 bytes of hex');
  if (!Number.isSafeInteger(vout) || vout < 0) throw new Error('an output index is a whole number, 0 or more');
  return keccak256(toUtf8Bytes(`settlx-bitcoin-deposit:${origin.toLowerCase()}:${txid.toLowerCase()}:${vout}`));
}

/** The scriptPubKey (lower-case hex) an address of `network` is paid to; a throw for an address of another network. */
export function scriptOfAddress(network: string, address: string): string {
  const bad = validateBitcoinAddress(network, address);
  if (bad) throw new Error(bad);
  return Buffer.from(OutScript.encode(Address(bitcoinAddressParams(network)).decode(address))).toString('hex');
}

type Where =
  | { kind: 'block'; height: number; hash: string }
  | { kind: 'mempool' }
  | { kind: 'gone' }
  | { kind: 'unknown' };

interface Sighting { txid: string; vout: number; sats: bigint; status: TxStatus; watch: WatchedBitcoinAddress }

export async function creditBitcoinDeposits(d: BitcoinDepositDeps): Promise<BitcoinCreditResult> {
  const log = d.log ?? (() => {});
  const alert = d.alert ?? log;
  const now = d.now ?? Date.now;
  const alarms = d.alarms ?? new Alarms(now);
  const budget = d.budget ?? BITCOIN_PASS_BUDGET;
  const res: BitcoinCreditResult = {
    credited: 0, pending: 0, reorged: 0, dust: 0, held: 0, flagged: 0, alerts: 0, behind: false, read: 0, budgetSpent: false,
  };
  /** An operator alarm, at most once per key per interval. */
  const raise = (key: string, msg: string, detail?: unknown) => {
    if (!alarms.should(key)) return;
    res.alerts++;
    alert(msg, detail);
  };
  const entry = bitcoinNetwork(d.network);
  if (!entry) throw new Error(`${JSON.stringify(d.network)} is not a Bitcoin network`);
  if (!Number.isSafeInteger(d.confirmations) || d.confirmations < 1) {
    throw new Error('a deposit is credited at 1 confirmation or more, never at zero');
  }
  const N = d.confirmations;
  const net = d.network;
  const origin = bitcoinOriginId(net, entry.genesisHash);
  const c = d.chain;

  const tip = await c.tip();
  const tipHash = await c.blockHash(tip);
  if (!tipHash) throw new Error(`the explorer has no block at its own tip ${tip}`);
  const cp = await d.store.cursor();
  if (cp && tip < cp.block) {
    log(`bitcoin ${net}: the explorer is behind the last pass (tip ${tip}, last pass ${cp.block}); nothing is decided this pass`);
    res.behind = true;
    return res;
  }
  if (cp) {
    const then = await c.blockHash(cp.block);
    if (then !== null && then !== cp.hash.toLowerCase()) {
      log(`bitcoin ${net}: the chain reorganised at or below the last pass's tip`, { height: cp.block, was: cp.hash, now: then });
    }
  }

  const recheckFrom = Math.max(0, tip - RECHECK_MULTIPLE * N + 1);
  const rows = new Map((await d.store.rows(recheckFrom)).map((r) => [r.depositRef, r]));
  const watched = await d.store.watched();
  const byDeposit = new Map(watched.map((w) => [w.depositId, w]));
  const byAddress = new Map(watched.map((w) => [w.address, w]));
  const scripts = new Map<string, string>();
  const scriptOf = (address: string) => {
    let s = scripts.get(address);
    if (s === undefined) { s = scriptOfAddress(net, address); scripts.set(address, s); }
    return s;
  };

  // 1. Choose the addresses to read: every one of the window or with a payment not final, then the lapsed ones,
  //    least recently read first; unread before read, so what a spent budget left out goes first next pass.
  const started = now();
  const windowStart = started - BITCOIN_CREDIT_WINDOW_DAYS * DAY_MS;
  const open = new Set([...rows.values()].filter((r) => !['CREDITED', 'DUST', 'EXPIRED_INTENT'].includes(r.state)).map((r) => r.address));
  const isHot = (w: WatchedBitcoinAddress) => w.openedAt.getTime() > windowStart || open.has(w.address);
  // Least recently TRIED first: a failed read moves an address to the back like a successful one.
  const byLastAttempt = (a: WatchedBitcoinAddress, b: WatchedBitcoinAddress) =>
    (a.lastAttemptAt?.getTime() ?? -1) - (b.lastAttemptAt?.getTime() ?? -1);
  const failedLast = (w: WatchedBitcoinAddress) =>
    w.lastAttemptAt !== null && (w.lastReadAt === null || w.lastReadAt.getTime() < w.lastAttemptAt.getTime());
  const hot = watched.filter(isHot).sort(byLastAttempt);
  const lapsed = watched.filter((w) => !isHot(w)).sort(byLastAttempt).slice(0, BITCOIN_LAPSED_READS_PER_PASS);

  // 2. Read their histories (deposit addresses only: a short history, unlike the treasury's), within the budget.
  const read = new Set<string>();
  const attempted = new Set<string>();
  const seen = new Map<string, Sighting>();
  let calls = 0;
  let retries = 0;
  for (const w of [...hot, ...lapsed]) {
    if (calls >= budget.reads || now() - started >= budget.ms) {
      res.budgetSpent = true;
      log(`bitcoin ${net}: the pass budget is spent; the addresses left are read first next pass`, { read: read.size });
      break;
    }
    // Failed last time: only a few a pass, so they can never take the budget from the others.
    if (failedLast(w)) {
      if (retries >= BITCOIN_FAILED_RETRIES_PER_PASS) continue;
      retries++;
    }
    let script: string;
    try {
      script = scriptOf(w.address);
    } catch (e) {
      raise(`address:${w.address}`, `bitcoin ${net}: a deposit address is not an address of this network; not read`, { depositId: w.depositId, error: String(e) });
      continue;
    }
    let txs;
    calls++;
    attempted.add(w.address);
    const readKey = `read:${w.address}`;
    try {
      txs = await c.addressTxs(w.address);
    } catch (e) {
      log(`bitcoin ${net}: could not read deposit ${w.depositId}'s address, will retry`, String(e));
      const n = alarms.failed(readKey);
      if (n >= READ_FAILURES_BEFORE_ALERT) {
        raise(readKey, `bitcoin ${net}: deposit ${w.depositId}'s address could not be read ${n} attempts in a row; payments to it are not judged`, {
          depositId: w.depositId, error: String(e),
        });
      }
      continue;
    }
    alarms.cleared(readKey);
    read.add(w.address);
    for (const tx of txs) {
      tx.vout.forEach((o, vout) => {
        if (typeof o.scriptpubkey !== 'string' || !HEX.test(o.scriptpubkey)) {
          if (o.scriptpubkey_address === w.address) log(`bitcoin ${net}: an output names a deposit address but its script is not hex; ignored`, { txid: tx.txid, vout });
          return;
        }
        if (o.scriptpubkey.toLowerCase() !== script) return;
        const ref = bitcoinDepositRef(origin, tx.txid, vout);
        seen.set(ref, { txid: tx.txid.toLowerCase(), vout, sats: BigInt(o.value), status: tx.status, watch: w });
      });
    }
  }

  res.read = read.size;
  if (attempted.size) await d.store.markRead([...read], [...attempted], new Date(now()));

  // 3. A payment seen for the first time is recorded PENDING before anything is decided about it.
  for (const [ref, s] of seen) {
    if (rows.has(ref)) continue;
    const mined = s.status.confirmed;
    const row: BitcoinCreditRow = {
      depositRef: ref, network: net, depositId: s.watch.depositId, intentId: s.watch.intent?.id ?? null,
      address: s.watch.address, txid: s.txid, vout: s.vout, sats: s.sats, state: 'PENDING',
      blockHash: mined ? s.status.block_hash!.toLowerCase() : null, blockHeight: mined ? s.status.block_height! : null,
      lastSeenTip: tip, recipient: null, mintTx: null, firstSeenAt: new Date(now()),
    };
    // False: already recorded (final and out of the recheck window, or another pass's); judged where it is.
    if (await d.store.insert(row)) rows.set(ref, row);
  }

  /** Where a payment stands on this view of the chain. */
  const where = async (row: BitcoinCreditRow): Promise<Where> => {
    const s = seen.get(row.depositRef);
    let status: TxStatus;
    if (s) {
      status = s.status;
    } else {
      // Its address's history, when read, omitted it. Not read (an outage, or a history past the page cap): not judged.
      if (byAddress.has(row.address) && !read.has(row.address)) return { kind: 'unknown' };
      let t;
      try { t = await c.tx(row.txid); } catch { return { kind: 'unknown' }; }
      // Two reads agree (or the address is no longer watched and the lookup does not know it).
      if (!t) return { kind: 'gone' };
      const o = t.vout[row.vout];
      if (!o || typeof o.scriptpubkey !== 'string' || o.scriptpubkey.toLowerCase() !== scriptOf(row.address) || BigInt(o.value) !== row.sats) {
        raise(`differs:${row.depositRef}`, `bitcoin ${net}: the explorer describes a recorded payment differently; not judged`, { depositRef: row.depositRef, txid: row.txid, vout: row.vout });
        return { kind: 'unknown' };
      }
      status = t.status;
    }
    if (!status.confirmed) return { kind: 'mempool' };
    const height = status.block_height!;
    const hash = status.block_hash!.toLowerCase();
    // A status naming a block this view's best chain does not have at that height is not believed.
    if (height > tip || (await c.blockHash(height)) !== hash) return { kind: 'unknown' };
    return { kind: 'block', height, hash };
  };

  // Lazily: what the platform holds, for the treasury ceiling (D7 custody cap). The treasury is read by its UTXOs.
  let custody: bigint | null = null;
  const holding = async (): Promise<bigint> => {
    if (custody === null) {
      const utxos = await c.utxos(d.treasuryAddress);
      custody = utxos.reduce((s, u) => s + BigInt(u.value), 0n) + (await d.store.custodySats());
    }
    return custody;
  };

  const mint = async (row: BitcoinCreditRow, patch: Partial<BitcoinCreditRow>) => {
    const ref = row.depositRef;
    if (!row.recipient || !row.intentId) throw new Error('a payment being minted has no recipient');
    const split = btcDepositSplit(row.sats);
    const mintKey = `mint:${ref}`;
    let r: { txHash: string | null };
    try {
      r = await d.issueDeposit(row.recipient, split.net, origin, ref);
    } catch (e) {
      const n = alarms.failed(mintKey);
      if (n >= MINT_FAILURES_BEFORE_ALERT) {
        raise(mintKey, `bitcoin ${net}: minting a MINTING payment has failed ${n} passes in a row; it is retried, never minted twice`, {
          depositRef: ref, txid: row.txid, vout: row.vout, error: String(e),
        });
      }
      throw e;
    }
    alarms.cleared(mintKey);
    // The mint's transaction before anything else, so a restart's credit still names it.
    if (r.txHash) await d.store.update(ref, 'MINTING', { mintTx: r.txHash });
    const mintTx = r.txHash ?? row.mintTx;
    await d.recordCredit({ intentId: row.intentId, depositRef: ref, gross: split.gross, fee: split.fee, net: split.net, mintTx });
    if (await d.store.update(ref, 'MINTING', { ...patch, state: 'CREDITED', ...(mintTx ? { mintTx } : {}) })) {
      res.credited++;
      log(`bitcoin ${net}: deposit credited`, { depositRef: ref, txid: row.txid, vout: row.vout, sats: row.sats.toString(), net: split.net.toString() });
    }
  };

  /** N deep, not minted yet: flag, dust, hold or mint. */
  const decide = async (row: BitcoinCreditRow, patch: Partial<BitcoinCreditRow>) => {
    const ref = row.depositRef;
    const intent = (row.depositId ? byDeposit.get(row.depositId)?.intent : null) ?? null;
    const facts = { depositRef: ref, depositId: row.depositId, txid: row.txid, vout: row.vout, sats: row.sats.toString() };
    // Judged when the payment was first seen, not now; a HELD deposit was admitted already and stays held, never expired.
    const expired = !intent || intent.closed
      || row.firstSeenAt.getTime() - intent.openedAt.getTime() > BITCOIN_CREDIT_WINDOW_DAYS * DAY_MS;
    if (row.state !== 'HELD' && expired) {
      if (await d.store.update(ref, row.state, { ...patch, state: 'EXPIRED_INTENT' })) {
        res.flagged++;
        raise(`expired:${ref}`, `bitcoin ${net}: a payment to an expired or unknown deposit is N deep: flagged EXPIRED_INTENT, not minted; an operator decides`, facts);
      }
      return;
    }
    if (!intent) {
      // HELD, and its intent is gone (erased): it stays held for an operator rather than minting to nobody.
      res.held++;
      raise(`held-no-intent:${ref}`, `bitcoin ${net}: a HELD deposit has no intent any more; it stays HELD`, facts);
      return;
    }
    const split = btcDepositSplit(row.sats);
    if (split.net === 0n) {
      if (await d.store.update(ref, row.state, { ...patch, state: 'DUST' })) {
        res.dust++;
        log(`bitcoin ${net}: a payment nets no mirror unit; recorded as DUST, nothing minted`, facts);
      }
      return;
    }
    if (d.maxTreasury !== null && (await holding()) + row.sats > d.maxTreasury) {
      if (row.state !== 'HELD') {
        if (await d.store.update(ref, row.state, { ...patch, state: 'HELD' })) {
          raise(`held:${ref}`, `bitcoin ${net}: a deposit would take what the platform holds over RAILS_BITCOIN_MAX_TREASURY: HELD, not minted`, { ...facts, ceiling: d.maxTreasury.toString() });
        }
      } else {
        await d.store.update(ref, 'HELD', patch);
      }
      res.held++;
      return;
    }
    const minting = { ...patch, state: 'MINTING' as const, recipient: intent.recipient, intentId: intent.id };
    if (!(await d.store.update(ref, row.state, minting))) return; // another pass took it
    if (custody !== null) custody += row.sats;
    await mint({ ...row, ...minting }, patch);
  };

  const judge = async (row: BitcoinCreditRow) => {
    const ref = row.depositRef;
    const w = await where(row);
    if (w.kind === 'unknown') {
      if (row.state === 'PENDING') res.pending++;
      if (row.state === 'HELD') res.held++;
      return;
    }
    const mined: Partial<BitcoinCreditRow> = w.kind === 'block' ? { blockHash: w.hash, blockHeight: w.height, lastSeenTip: tip } : {};
    const confs = w.kind === 'block' ? tip - w.height + 1 : 0;
    const moved = w.kind === 'block' && (row.blockHash !== w.hash || row.blockHeight !== w.height || row.lastSeenTip !== tip);

    switch (row.state) {
      case 'PENDING': case 'HELD': case 'DUST': case 'EXPIRED_INTENT': {
        if (w.kind === 'gone') {
          if (tip >= row.lastSeenTip + N) {
            if (await d.store.remove(ref, row.state)) {
              res.reorged++;
              log(`bitcoin ${net}: a payment left the chain before it was credited; un-pended`, { depositRef: ref, txid: row.txid, vout: row.vout, was: row.state });
            }
          } else if (row.state === 'PENDING') {
            res.pending++;
          }
          return;
        }
        if (w.kind === 'mempool' || confs < N) {
          // Not (or no longer) N deep: pending, whatever it was decided to be.
          const patch: Partial<BitcoinCreditRow> = w.kind === 'mempool'
            ? { state: 'PENDING', blockHash: null, blockHeight: null, lastSeenTip: tip }
            : { ...mined, state: 'PENDING' };
          if (row.state !== 'PENDING' || row.blockHash !== (patch.blockHash ?? null) || row.lastSeenTip !== tip) {
            await d.store.update(ref, row.state, patch);
            if (row.state !== 'PENDING') log(`bitcoin ${net}: a ${row.state} payment is no longer ${N} deep; pending again`, { depositRef: ref });
          }
          res.pending++;
          return;
        }
        if (row.state === 'DUST' || row.state === 'EXPIRED_INTENT') {
          if (moved) await d.store.update(ref, row.state, mined);
          return;
        }
        await decide(row, mined);
        return;
      }
      case 'MINTING': {
        if (w.kind === 'block' && confs >= N) { await mint(row, mined); return; }
        raise(`minting-off-chain:${ref}`, `bitcoin ${net}: a payment marked MINTING is no longer ${N} deep in the best chain; not minted again until it is (it may already be minted)`, {
          depositRef: ref, txid: row.txid, vout: row.vout, sats: row.sats.toString(), where: w.kind,
        });
        return;
      }
      case 'CREDITED': {
        if (w.kind === 'block') {
          if (row.blockHash !== w.hash || row.blockHeight !== w.height) {
            await d.store.update(ref, 'CREDITED', mined);
            log(`bitcoin ${net}: a credited payment was mined again in another block; still credited`, { depositRef: ref, was: row.blockHash, now: w.hash });
          }
          return;
        }
        // In the mempool or gone: it left the best chain after it was minted. Raised; nothing is reversed.
        if (await d.store.update(ref, 'CREDITED', { state: 'REORGED_AFTER_CREDIT', lastSeenTip: tip })) {
          res.reorged++;
          raise(`reorged:${ref}`, `bitcoin ${net}: REORGED_AFTER_CREDIT: a credited deposit left the best chain; its mint stands, nothing was reversed; an operator must look`, {
            depositRef: ref, txid: row.txid, vout: row.vout, sats: row.sats.toString(),
            blockHash: row.blockHash, blockHeight: row.blockHeight, mintTx: row.mintTx, now: w.kind,
          });
        }
        return;
      }
      case 'REORGED_AFTER_CREDIT': {
        if (w.kind === 'block' && confs >= N && (await d.store.update(ref, 'REORGED_AFTER_CREDIT', { ...mined, state: 'CREDITED' }))) {
          log(`bitcoin ${net}: a REORGED_AFTER_CREDIT deposit is ${N} deep in the best chain again: credited again, not minted again`, { depositRef: ref });
        }
        return;
      }
    }
  };

  // Oldest first, so the treasury ceiling admits deposits in the order they were mined.
  const ordered = [...rows.values()].sort((a, b) =>
    (a.blockHeight ?? Number.MAX_SAFE_INTEGER) - (b.blockHeight ?? Number.MAX_SAFE_INTEGER) || (a.depositRef < b.depositRef ? -1 : 1));
  for (const row of ordered) {
    try {
      await judge(row);
    } catch (e) {
      // One payment's trouble is not the others'; its row says where it stopped.
      log(`bitcoin ${net}: payment ${row.depositRef} could not be judged, will retry`, String(e));
    }
  }

  await d.store.saveCursor({ block: tip, hash: tipHash });
  return res;
}
