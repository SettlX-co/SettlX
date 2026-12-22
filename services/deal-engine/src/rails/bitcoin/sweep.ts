import { randomUUID } from 'node:crypto';
import { Transaction, p2tr, utils } from '@scure/btc-signer';
import type { BitcoinRailConfig } from './config';
import { bitcoinAddressParams } from './address';
import { depositSigningKey, taprootAddress } from './derive';
import { Alarms } from './alarms';
import { RECHECK_MULTIPLE, type Log, type VerifiedChain } from './deposits';

/**
 * Sweeping credited deposits into the treasury (D7: batched, paid by the
 * platform), idempotent by a sweep record written BEFORE the broadcast.
 *
 * A sweep is one transaction spending the UTXOs of credited deposits (key-path
 * Taproot spends, each signed with its deposit's derived key) to the treasury
 * address, less the miner fee at the current rate for SWEEP_TARGET_BLOCKS.
 *
 * STATES (bitcoin_sweeps.state): PLANNED -> BROADCAST -> CONFIRMED. At most
 * one sweep per network is open (PLANNED or BROADCAST): a partial unique index
 * enforces it, and while one is open no other is built.
 *
 * NEVER REBUILT. Once a sweep is signed and recorded it may be in a mempool,
 * so it is only ever sent again as recorded (the same bytes: harmless), never
 * replaced by a new one. A sweep the node refuses stays open and is raised at
 * error level for an operator.
 *
 * CRASH WINDOWS:
 *   - before the record: nothing was broadcast; the next pass builds afresh.
 *   - after the record, before or during the broadcast: the next pass finds
 *     the open sweep, does not find it on chain, and broadcasts the recorded
 *     bytes again.
 *   - after the broadcast, before BROADCAST is written: the next pass finds it
 *     on chain (or in the mempool) by its txid and writes BROADCAST.
 *   - after it is N deep, before CONFIRMED and the deposits' sweep_tx are
 *     written: the next pass sees it N deep and writes both (each idempotent).
 *
 * NO STARVATION. Candidates are read already filtered to outputs worth more
 * than it costs to spend them at the current rate, largest first, so outputs
 * not worth sweeping can never fill every batch. A credited deposit worth
 * sweeping and still unswept UNSWEPT_ALERT_AFTER_MS after it was first seen
 * (its output cannot be found, say) is raised for an operator on its own,
 * largest first, once per alarm interval; the old dust (worth no more than it
 * costs to spend) is one aggregated line, so it can neither hide a stuck large
 * deposit nor alarm once per dust row forever.
 *
 * Secrets: the keys are derived when signing and dropped; no log line or
 * error carries a key, a seed or a signature.
 */

/** The confirmation target the sweep's fee rate is read for: no hurry, it is the platform's own money. */
export const SWEEP_TARGET_BLOCKS = 6;
/** sat/vB above which sweeping waits for a calmer mempool. */
export const MAX_SWEEP_FEE_RATE = 100;
/** sat/vB: the relay floor. */
export const MIN_SWEEP_FEE_RATE = 1;
/** Inputs per sweep: keeps it far under the standard transaction size. */
export const MAX_SWEEP_INPUTS = 200;
/** A key-path Taproot input: 41 bytes plus a 66-byte witness / 4, rounded up. */
export const TAPROOT_INPUT_VBYTES = 58;
/** The smallest Taproot output the network relays (330 sat). */
export const TAPROOT_DUST_SATS = 330n;
/** A credited deposit unswept this long after it was first seen is raised. */
export const UNSWEPT_ALERT_AFTER_MS = 24 * 3_600_000;
/** Unswept deposits raised per pass, at most. */
const STALE_PER_PASS = 20;

/** ABANDONED: given up by an operator after the chain showed it nowhere (abandonBitcoinSweep); its deposits are free again. */
export type SweepState = 'PLANNED' | 'BROADCAST' | 'CONFIRMED' | 'ABANDONED';

/** A credited deposit's output, with what re-derives its key. */
export interface SweepUtxo {
  depositRef: string; address: string; index: number; txid: string; vout: number; sats: bigint;
  /** When the deposit was first seen (its credit row's created_at). */
  since: Date;
}

export interface SweepRecord {
  id: string;
  network: string;
  txid: string;
  /** The signed transaction, as broadcast. */
  rawTx: string;
  inputs: { depositRef: string; txid: string; vout: number; sats: bigint }[];
  amountSats: bigint;
  feeSats: bigint;
  state: SweepState;
}

export interface SweepBlock { hash: string; height: number }

export interface SweepStore {
  /** The open sweep (PLANNED or BROADCAST), if any. */
  open(): Promise<SweepRecord | null>;
  /** CREDITED deposits in no sweep yet worth more than `minSats`, largest first, but for the references `except`. */
  candidates(limit: number, minSats: bigint, except?: readonly string[]): Promise<SweepUtxo[]>;
  /** CREDITED deposits in no sweep, first seen before `before`, worth more than `minSats`, largest first. */
  stale(before: Date, minSats: bigint, limit: number): Promise<SweepUtxo[]>;
  /** How many CREDITED deposits in no sweep, first seen before `before`, are worth `minSats` or less, and their total. */
  staleDust(before: Date, minSats: bigint): Promise<{ count: number; sats: bigint }>;
  /** Record the sweep and claim its deposits in one transaction; false when another sweep is open or a deposit is claimed. */
  plan(r: SweepRecord): Promise<boolean>;
  /** Compare-and-set of the sweep's state; `at`, the block it is in, with CONFIRMED. */
  advance(id: string, from: SweepState, to: SweepState, at?: SweepBlock): Promise<boolean>;
  /** CONFIRMED sweeps last seen in a block at or above `from`, and those that have left the chain. */
  recheck(from: number): Promise<(SweepRecord & { block: SweepBlock | null })[]>;
  /** Where a CONFIRMED sweep is now: its block, or null when it has left the best chain. */
  place(id: string, at: SweepBlock | null): Promise<void>;
  /** The sweep is N deep: its deposits are swept (rail_deposit_credits.sweep_tx); idempotent. */
  swept(r: SweepRecord): Promise<void>;
  /** The open sweep `id`, still in state `from`, ABANDONED and its deposits unclaimed (sweep_id cleared), in one transaction. */
  abandon(id: string, from: SweepState): Promise<boolean>;
}

export interface SweepDeps {
  network: string;
  confirmations: number;
  depositSeed: Uint8Array;
  treasuryAddress: string;
  chain: VerifiedChain;
  store: SweepStore;
  log?: Log;
  alert?: Log;
  /** Rate limits that outlive the pass (one per network, tick.ts); a fresh one per pass when unset. */
  alarms?: Alarms;
  now?: () => number;
}

export interface SweepResult { planned: boolean; broadcast: boolean; confirmed: boolean; dust: number }

/** The treasury's address: the key-path Taproot address of RAILS_BITCOIN_TREASURY_KEY on the network. */
export function treasuryAddress(cfg: Pick<BitcoinRailConfig, 'network' | 'treasuryKey'>): string {
  return p2tr(utils.pubSchnorr(cfg.treasuryKey), undefined, bitcoinAddressParams(cfg.network)).address!;
}

/** The node already has it: as good as broadcast. */
const ALREADY = /already in (the )?(mempool|block ?chain|utxo set)|txn-already-(known|in-mempool)|transaction already exists/i;

/** The rate for the target, or the nearest slower target's, at least the floor; milli-sat/vB, rounded up. */
function rateFor(estimates: Record<string, number>): number | null {
  const targets = Object.keys(estimates).map(Number).filter((t) => Number.isInteger(t) && t > 0).sort((a, b) => a - b);
  const t = targets.find((x) => x >= SWEEP_TARGET_BLOCKS) ?? targets[targets.length - 1];
  if (t === undefined) return null;
  return Math.max(estimates[String(t)], MIN_SWEEP_FEE_RATE);
}

/** ceil(vbytes * rate) in satoshis, without letting a float decide a satoshi. */
function feeFor(vbytes: number, rate: number): bigint {
  const milli = BigInt(Math.ceil(rate * 1000));
  return (BigInt(vbytes) * milli + 999n) / 1000n;
}

function build(d: SweepDeps, inputs: SweepUtxo[], amount: bigint): Transaction {
  const params = bitcoinAddressParams(d.network);
  const tx = new Transaction();
  for (const u of inputs) {
    const pub = taprootAddress(d.depositSeed, d.network, 0, u.index);
    if (pub.address !== u.address) throw new Error(`deposit ${u.depositRef}: its index does not derive its address`);
    tx.addInput({
      txid: u.txid, index: u.vout,
      witnessUtxo: { script: Buffer.from(pub.scriptPubKey, 'hex'), amount: u.sats },
      // BIP-86: the internal key is the child's x-only key; the signer tweaks it.
      tapInternalKey: utils.pubSchnorr(depositSigningKey(d.depositSeed, d.network, u.index)),
    });
  }
  tx.addOutputAddress(d.treasuryAddress, amount, params);
  inputs.forEach((u, i) => {
    const key = depositSigningKey(d.depositSeed, d.network, u.index);
    try {
      if (!tx.signIdx(key, i)) throw new Error(`deposit ${u.depositRef}: its derived key does not sign its output`);
    } finally {
      key.fill(0);
    }
  });
  tx.finalize();
  return tx;
}

export async function sweepBitcoinDeposits(d: SweepDeps): Promise<SweepResult> {
  const log = d.log ?? (() => {});
  const alert = d.alert ?? log;
  const now = d.now ?? Date.now;
  const alarms = d.alarms ?? new Alarms(now);
  const res: SweepResult = { planned: false, broadcast: false, confirmed: false, dust: 0 };
  const net = d.network;
  const c = d.chain;

  const send = async (s: SweepRecord): Promise<boolean> => {
    try {
      await c.broadcast(s.rawTx);
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      if (!ALREADY.test(m)) {
        if (/rejected/i.test(m) && alarms.should(`sweep-refused:${s.id}`)) alert(`bitcoin ${net}: the node refuses the open sweep; it is not rebuilt while it may be in a mempool: an operator must look`, { sweep: s.id, txid: s.txid, error: m });
        else if (!/rejected/i.test(m)) log(`bitcoin ${net}: the open sweep could not be broadcast, will retry`, { sweep: s.id, txid: s.txid, error: m });
        return false;
      }
    }
    if (s.state === 'PLANNED') await d.store.advance(s.id, 'PLANNED', 'BROADCAST');
    res.broadcast = true;
    return true;
  };

  await recheckSweeps(d, log, alert, alarms);

  const open = await d.store.open();
  if (open) {
    const tip = await c.tip();
    const t = await c.tx(open.txid);
    if (!t) { await send(open); return res; }
    if (open.state === 'PLANNED') { await d.store.advance(open.id, 'PLANNED', 'BROADCAST'); res.broadcast = true; }
    if (t.status.confirmed) {
      const h = t.status.block_height!;
      if (tip - h + 1 >= d.confirmations && (await c.blockHash(h)) === t.status.block_hash!.toLowerCase()) {
        await d.store.swept(open);
        await d.store.advance(open.id, 'BROADCAST', 'CONFIRMED', { height: h, hash: t.status.block_hash!.toLowerCase() });
        res.confirmed = true;
        log(`bitcoin ${net}: sweep confirmed`, { sweep: open.id, txid: open.txid, inputs: open.inputs.length });
      }
    }
    return res;
  }

  const rate = rateFor(await c.feeEstimates());
  // What spending one output costs now (at the floor rate when there is no estimate): below it, a deposit is dust.
  const spendCost = feeFor(TAPROOT_INPUT_VBYTES, rate ?? MIN_SWEEP_FEE_RATE);
  const before = new Date(now() - UNSWEPT_ALERT_AFTER_MS);
  const stale = await d.store.stale(before, spendCost, STALE_PER_PASS);
  const taken = await plan(d, res, log, alert, alarms, send, rate);
  for (const u of stale) {
    if (taken.has(u.depositRef) || !alarms.should(`unswept:${u.depositRef}`)) continue;
    alert(`bitcoin ${net}: credited deposit ${u.depositRef} (${u.sats} sat) is still unswept a day after it was first seen; its output may not be found`, {
      depositRef: u.depositRef, txid: u.txid, vout: u.vout, sats: u.sats.toString(), since: u.since.toISOString(),
    });
  }
  const dust = await d.store.staleDust(before, spendCost);
  if (dust.count > 0 && alarms.should('unswept-dust')) {
    alert(`bitcoin ${net}: ${dust.count} credited deposit${dust.count === 1 ? '' : 's'} (${dust.sats} sat in all) worth no more than it costs to spend them stay unswept`, {
      count: dust.count, sats: dust.sats.toString(), spendCost: spendCost.toString(),
    });
  }
  return res;
}

/**
 * CONFIRMED sweeps, read again while their block is shallow (RECHECK_MULTIPLE x N, as payments and credits are): one that
 * left the best chain is raised and, when no mempool has it, sent again as recorded. It stays CONFIRMED, its deposits its
 * own, and is read every pass until it is mined again. One that cannot be read does not stop the sweep of the others.
 */
async function recheckSweeps(d: SweepDeps, log: Log, alert: Log, alarms: Alarms): Promise<void> {
  const c = d.chain;
  const tip = await c.tip();
  for (const s of await d.store.recheck(tip - RECHECK_MULTIPLE * d.confirmations + 1)) {
    try {
      const t = await c.tx(s.txid);
      const h = t?.status.confirmed ? t.status.block_height! : null;
      if (h !== null) {
        const hash = t!.status.block_hash!.toLowerCase();
        // A status naming a block that is not the best chain's is not believed, either way.
        if ((await c.blockHash(h)) !== hash) continue;
        if (s.block?.hash !== hash || s.block.height !== h) {
          await d.store.place(s.id, { height: h, hash });
          if (!s.block) log(`bitcoin ${d.network}: a sweep that had left the chain is mined again`, { sweep: s.id, txid: s.txid, height: h });
        }
        continue;
      }
      if (s.block) await d.store.place(s.id, null);
      let error: string | undefined;
      if (!t) {
        try { await c.broadcast(s.rawTx); } catch (e) {
          const m = e instanceof Error ? e.message : String(e);
          if (!ALREADY.test(m)) error = m;
        }
      }
      if (alarms.should(`sweep-reorged:${s.id}`)) {
        alert(`bitcoin ${d.network}: a confirmed sweep left the best chain; ${t ? 'it waits in the mempool' : error ? 'it was sent again as recorded and refused: an operator must look' : 'it was sent again as recorded'}`, {
          sweep: s.id, txid: s.txid, sats: s.amountSats.toString(), block: s.block, ...(error ? { error } : {}),
        });
      }
    } catch (e) {
      log(`bitcoin ${d.network}: a confirmed sweep could not be read again, will retry`, { sweep: s.id, error: String(e) });
    }
  }
}

/** Whether a deposit's stored index derives its address under the seed of now: a sweep signs it only then. */
function derives(d: Pick<SweepDeps, 'depositSeed' | 'network'>, u: SweepUtxo): boolean {
  try { return taprootAddress(d.depositSeed, d.network, 0, u.index).address === u.address; } catch { return false; }
}

/** The largest deposits to sweep, those the seed does not derive left out and raised: one of them must not stop the others. */
async function sweepable(d: SweepDeps, minSats: bigint, alert: Log, alarms: Alarms): Promise<SweepUtxo[]> {
  const bad: string[] = [];
  for (;;) {
    const found = await d.store.candidates(MAX_SWEEP_INPUTS, minSats, bad);
    const wrong = found.filter((u) => !derives(d, u));
    for (const u of wrong) {
      if (alarms.should(`underivable:${u.depositRef}`)) {
        alert(`bitcoin ${d.network}: a credited deposit cannot be swept: its index does not derive its address (RAILS_BITCOIN_DEPOSIT_SEED is not the seed it was opened under); left out of the sweeps: an operator must look`, {
          depositRef: u.depositRef, address: u.address, index: u.index, sats: u.sats.toString(),
        });
      }
    }
    // Asked again without them while they filled the batch, so a batch of nothing else hides no deposit that can be swept.
    if (!wrong.length || found.length < MAX_SWEEP_INPUTS || wrong.length < found.length) return found.filter((u) => !wrong.includes(u));
    bad.push(...wrong.map((u) => u.depositRef));
  }
}

/** Build, record and send a new sweep; the deposit references it took. */
async function plan(
  d: SweepDeps, res: SweepResult, log: Log, alert: Log, alarms: Alarms, send: (s: SweepRecord) => Promise<boolean>, rate: number | null,
): Promise<Set<string>> {
  const net = d.network;
  const c = d.chain;
  const none = new Set<string>();
  if (rate === null) { log(`bitcoin ${net}: no fee estimate; sweeping waits`); return none; }
  if (rate > MAX_SWEEP_FEE_RATE) { log(`bitcoin ${net}: the fee rate is ${rate} sat/vB, above ${MAX_SWEEP_FEE_RATE}; sweeping waits`); return none; }
  // Only outputs worth more than they cost to spend, largest first: dust can never fill the batch.
  const spendCost = feeFor(TAPROOT_INPUT_VBYTES, rate);
  const candidates = await sweepable(d, spendCost, alert, alarms);
  if (candidates.length === 0) return none;

  // Each output must still be there, unspent and N deep: read from the deposit address's own UTXOs.
  const tip = await c.tip();
  const byAddress = new Map<string, Awaited<ReturnType<VerifiedChain['utxos']>>>();
  const inputs: SweepUtxo[] = [];
  for (const u of candidates) {
    if (!byAddress.has(u.address)) {
      try { byAddress.set(u.address, await c.utxos(u.address)); } catch (e) { log(`bitcoin ${net}: could not read a deposit address's outputs; left for the next sweep`, String(e)); byAddress.set(u.address, []); }
    }
    const live = byAddress.get(u.address)!.find((x) => x.txid.toLowerCase() === u.txid.toLowerCase() && x.vout === u.vout);
    if (!live || BigInt(live.value) !== u.sats || !live.status.confirmed || tip - live.status.block_height! + 1 < d.confirmations) continue;
    if (u.sats <= spendCost) { res.dust++; continue; }
    inputs.push(u);
  }
  if (inputs.length === 0) return none;

  const total = inputs.reduce((s, u) => s + u.sats, 0n);
  // Signed once to learn its size (Schnorr signatures are 64 bytes, so it does not change), then for real.
  const vsize = build(d, inputs, total).vsize;
  const fee = feeFor(vsize, rate);
  const amount = total - fee;
  if (amount < TAPROOT_DUST_SATS) { res.dust += inputs.length; return none; }
  const tx = build(d, inputs, amount);
  const rec: SweepRecord = {
    id: randomUUID(), network: net, txid: tx.id, rawTx: tx.hex,
    inputs: inputs.map((u) => ({ depositRef: u.depositRef, txid: u.txid, vout: u.vout, sats: u.sats })),
    amountSats: amount, feeSats: fee, state: 'PLANNED',
  };
  // Recorded before it can be anywhere.
  if (!(await d.store.plan(rec))) { log(`bitcoin ${net}: another sweep is open; this one is not sent`); return none; }
  res.planned = true;
  log(`bitcoin ${net}: sweep planned`, { sweep: rec.id, txid: rec.txid, inputs: inputs.length, sats: amount.toString(), fee: fee.toString() });
  await send(rec);
  return new Set(inputs.map((u) => u.depositRef));
}

/** Why a sweep may still confirm, or null when the chain shows it nowhere and none of its inputs spent. Reads only (the operators' view asks it too). */
export async function sweepMayConfirm(chain: Pick<SweepDeps['chain'], 'tx' | 'utxos'>, s: SweepRecord): Promise<string | null> {
  if (await chain.tx(s.txid)) return 'the sweep is known on chain (in a mempool or mined): it may confirm';
  for (const i of s.inputs) {
    const funding = await chain.tx(i.txid);
    if (!funding || !funding.status.confirmed) continue; // not on the best chain: the sweep cannot spend it now
    const address = funding.vout[i.vout]?.scriptpubkey_address;
    if (!address) return `input ${i.txid}:${i.vout} has no address the explorer names: cannot prove it unspent`;
    const unspent = (await chain.utxos(address)).some((u) => u.txid.toLowerCase() === i.txid.toLowerCase() && u.vout === i.vout);
    if (!unspent) return `input ${i.txid}:${i.vout} is spent by something (perhaps this sweep, on a lagging backend)`;
  }
  return null;
}

/**
 * An operator's way out of an open sweep that can never confirm (a deposit
 * input REORGED_AFTER_CREDIT jams it for good, since a sweep is never
 * rebuilt): it is ABANDONED, and its deposits freed for the next sweep, only
 * once the chain proves it is nowhere and spends nothing:
 *
 *   - its txid is unknown to the explorer (neither in a mempool nor mined), and
 *   - each input is either not on the best chain (its funding transaction is
 *     unknown or unconfirmed: the reorged deposit) or still UNSPENT at its
 *     deposit address. An input whose funding transaction is mined but which is
 *     not unspent was spent by something, perhaps by this very sweep on a
 *     lagging backend: refused.
 *
 * Otherwise it refuses and changes nothing. A freed deposit swept again can
 * only conflict with this sweep (the same input): at most one of the two
 * confirms, and both pay the treasury. No HTTP route here (Task 6).
 */
export async function abandonBitcoinSweep(
  d: Pick<SweepDeps, 'network' | 'chain' | 'store' | 'log'>, sweepId: string,
): Promise<{ abandoned: boolean; reason: string }> {
  const open = await d.store.open();
  if (!open || open.id !== sweepId) return { abandoned: false, reason: 'that is not the open sweep' };
  const mayConfirm = await sweepMayConfirm(d.chain, open);
  if (mayConfirm) return { abandoned: false, reason: mayConfirm };
  if (!(await d.store.abandon(open.id, open.state))) return { abandoned: false, reason: 'the sweep changed meanwhile: read it again' };
  (d.log ?? (() => {}))(`bitcoin ${d.network}: sweep abandoned by an operator; its deposits are free for the next sweep`, { sweep: open.id, txid: open.txid });
  return { abandoned: true, reason: 'abandoned: the chain shows it nowhere and none of its inputs spent' };
}
