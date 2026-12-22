import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Transaction, p2pkh, p2sh, p2tr, p2wpkh, p2wsh, p2pk, utils, NETWORK, TEST_NETWORK } from '@scure/btc-signer';
import { pubECDSA } from '@scure/btc-signer/utils.js';
import type { BitcoinRailConfig } from './config';
import { Alarms } from './alarms';
import { depositAddress } from './derive';
import { scriptOfAddress, type VerifiedChain } from './deposits';
import { FakeChain, fakeTxOfHex, txidOf } from './fake-chain.fixture';
import { MemPayments } from './mem-payments.fixture';
import { treasuryAddress } from './sweep';
import { runWithdrawals, type WithdrawalRow } from '../withdrawals';
import {
  STALLED_ALERT_AFTER_MS, abandonConflictedBitcoinPayment, BITCOIN_PERMANENT_MARK, MAX_WITHDRAWAL_FEE_RATE, P2PKH_DUST_SATS, P2WPKH_DUST_SATS, RBF_SEQUENCE, REPLACE_AFTER_MS,
  SATS_PER_MIRROR_UNIT, abandonUnsignedBitcoinPayment, bitcoinMinerFeeOf, bitcoinPermanentPayoutError, bitcoinWithdrawalDeps,
  bitcoinWithdrawalSplit, findBitcoinPayment, payBitcoinWithdrawal, paymentVsize, platformFeeOf, quoteMinerFee, quoteMinerFeeSats,
  sameSpend, watchBitcoinPayments,
  type BitcoinPaymentDeps, type BitcoinPaymentRecord, type BitcoinPaymentState, type BitcoinPaymentStore, type PaymentPatch,
} from './payments';

const NETWORK_NAME = 'bitcoin-testnet' as const;
const N = 2;
const cfg: BitcoinRailConfig = {
  network: NETWORK_NAME, esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(4),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: N, maxTreasury: null, maxPlatformFee: 2_000n,
};
const TREASURY = treasuryAddress(cfg);
const TREASURY_SCRIPT = scriptOfAddress(NETWORK_NAME, TREASURY);
const MBTC = '0x' + 'b7'.repeat(20);

const key = (n: number) => new Uint8Array(32).fill(n);
const DEST = {
  wpkh: p2wpkh(pubECDSA(key(11)), TEST_NETWORK).address!,
  tr: p2tr(utils.pubSchnorr(key(12)), undefined, TEST_NETWORK).address!,
  pkh: p2pkh(pubECDSA(key(13)), TEST_NETWORK).address!,
  sh: p2sh(p2wpkh(pubECDSA(key(14)), TEST_NETWORK), TEST_NETWORK).address!,
  wsh: p2wsh(p2pk(pubECDSA(key(15))), TEST_NETWORK).address!,
  mainnet: p2wpkh(pubECDSA(key(16)), NETWORK).address!,
};

const clone = <T>(v: T): T => structuredClone(v);

function setup(opts: { utxos?: number[] } = {}) {
  const clock = { now: Date.parse('2026-11-27T00:00:00Z') };
  const chain = new FakeChain(NETWORK_NAME);
  chain.conflicts = true;
  chain.feeRates = { '1': 20, '3': 4, '6': 2, '144': 1 };
  chain.scriptOf.set(TREASURY, TREASURY_SCRIPT);
  const events: string[] = [];
  chain.onBroadcast = (hex) => { events.push('broadcast'); return chain.send(fakeTxOfHex(hex)).txid; };
  for (const [i, v] of (opts.utxos ?? [1_000_000]).entries()) {
    chain.send({ txid: txidOf(`fund-${i}`), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: v }] });
  }
  chain.mine(N);
  const store = new MemPayments(events);
  const alerts: string[] = [];
  const logs: string[] = [];
  const alarms = new Alarms(() => clock.now);
  const view = chain.view();
  /** Broadcasts that fail before reaching any node (every backend down). */
  const outage = { next: 0 };
  const sent: string[] = [];
  const wrapped = {
    ...view,
    broadcast: async (hex: string) => {
      sent.push(hex);
      if (outage.next > 0) { outage.next--; throw new Error('all 1 Esplora URLs failed: a.test: HTTP 503'); }
      return view.broadcast(hex);
    },
  } as unknown as VerifiedChain;
  const deps = (): BitcoinPaymentDeps => ({
    network: NETWORK_NAME, confirmations: N, treasuryKey: cfg.treasuryKey, chain: wrapped, store,
    log: (m) => { logs.push(m); }, alert: (m) => { alerts.push(m); }, alarms, now: () => clock.now,
  });
  return { clock, chain, store, events, alerts, logs, deps, outage, sent, view: wrapped as any, pay: (w: WithdrawalRow) => payBitcoinWithdrawal(deps(), w), watch: () => watchBitcoinPayments(deps()) };
}

let seq = 0;
/** A burned withdrawal of `gross` mirror units with a miner fee quote of `minerFee` units. */
function row(destination: string, gross = 5_000n, minerFee = 30n, extra: Partial<WithdrawalRow> = {}): WithdrawalRow {
  const s = bitcoinWithdrawalSplit(gross, minerFee);
  seq += 1;
  return {
    id: `w-${seq}`, status: 'BURNED', holder: '0x' + '11'.repeat(20), destination, gross, net: s.net, fee: s.fee,
    redemptionRef: `0x${seq.toString(16).padStart(64, '0')}`, permitDeadline: 9_999_999_999n, permitSignature: '0x', burnTx: '0xburn', ...extra,
  };
}

const parse = (hex: string) => Transaction.fromRaw(Buffer.from(hex, 'hex'));
const txidOfHex = (hex: string) => parse(hex).id;

describe('amounts', () => {
  it('takes the 0.2% and the miner fee quote from the gross; the destination gets net x 100 sat', () => {
    const s = bitcoinWithdrawalSplit(5_000n, 30n);
    expect(s).toEqual({ gross: 5_000n, platformFee: 10n, minerFee: 30n, fee: 40n, net: 4_960n, netSats: 496_000n, minerFeeCapSats: 3_000n });
    expect(bitcoinMinerFeeOf({ gross: 5_000n, fee: 40n })).toBe(30n);
    expect(() => bitcoinWithdrawalSplit(5_000n, 0n)).toThrow(/miner fee/);
    expect(() => bitcoinWithdrawalSplit(30n, 30n)).toThrow(/does not cover/);
  });
});

describe('quoteMinerFee', () => {
  const quote = (rates: Record<string, number>, dest = DEST.wpkh) => quoteMinerFee(cfg, dest, 5_000n, { chain: { feeEstimates: async () => rates } });

  it('estimates the size by the script types: a 1-in Taproot payment to Taproot with Taproot change is 154 vB', () => {
    const tr = scriptOfAddress(NETWORK_NAME, DEST.tr);
    expect(paymentVsize(1, [tr, TREASURY_SCRIPT])).toBe(154);
    expect(paymentVsize(1, [scriptOfAddress(NETWORK_NAME, DEST.wpkh), TREASURY_SCRIPT])).toBe(142);
    expect(paymentVsize(2, [scriptOfAddress(NETWORK_NAME, DEST.pkh), TREASURY_SCRIPT])).toBe(Math.ceil((42 + 2 * 230 + 34 * 4 + 43 * 4) / 4));
  });

  it('is the target rate on that size with the headroom, in mirror units ROUNDED UP', async () => {
    // 2 inputs, P2WPKH and Taproot change: 200 vB; 7.3 sat/vB -> 1460 sat; x150% = 2190 sat = 21.9 units -> 22.
    expect(paymentVsize(2, [scriptOfAddress(NETWORK_NAME, DEST.wpkh), TREASURY_SCRIPT])).toBe(200);
    expect(await quoteMinerFeeSats(cfg, DEST.wpkh, { chain: { feeEstimates: async () => ({ '3': 7.3 }) } })).toBe(2_190n);
    expect(await quote({ '3': 7.3 })).toBe(22n);
  });

  it('reads the nearest slower target when the exact one is missing, and never under the relay floor', async () => {
    expect(await quote({ '1': 50, '6': 5 })).toBe(15n); // 200 vB x 5 x 1.5 = 1500 sat
    expect(await quote({ '3': 0.2 })).toBe(3n); // the floor: 200 vB x 1 x 1.5 = 300 sat
  });

  it('costs more to a bigger script: P2PKH over P2WPKH', async () => {
    expect(await quote({ '3': 10 }, DEST.pkh)).toBeGreaterThan(await quote({ '3': 10 }, DEST.wpkh));
  });

  it('is refused above the cap and for a destination of another network', async () => {
    await expect(quote({ '3': MAX_WITHDRAWAL_FEE_RATE + 1 })).rejects.toThrow(/above the 100 sat\/vB/);
    await expect(quote({ '3': 5 }, DEST.mainnet)).rejects.toThrow(/not a Bitcoin Testnet3 address|Bitcoin address/i);
  });
});

describe('payBitcoinWithdrawal', () => {
  it('records PLANNED and SIGNED before broadcasting, pays exactly net x 100 sat and keeps the change in the treasury', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    const txid = await t.pay(w);
    expect(t.events).toEqual(['PLANNED', 'SIGNED', 'broadcast', 'BROADCAST']);
    const [r] = [...t.store.rows.values()];
    expect(r).toMatchObject({ state: 'BROADCAST', txid, netSats: 496_000n, ceilingSats: 3_000n });
    const tx = parse(r.rawTx!);
    expect(tx.id).toBe(txid);
    expect(Buffer.from(tx.getOutput(0).script!).toString('hex')).toBe(scriptOfAddress(NETWORK_NAME, DEST.wpkh));
    expect(tx.getOutput(0).amount).toBe(w.net * SATS_PER_MIRROR_UNIT);
    expect(Buffer.from(tx.getOutput(1).script!).toString('hex')).toBe(TREASURY_SCRIPT);
    expect(tx.getOutput(1).amount).toBe(r.changeSats);
    expect(r.feeSats).toBeLessThanOrEqual(r.ceilingSats);
    expect(1_000_000n - 496_000n - r.changeSats).toBe(r.feeSats);
    expect(tx.getInput(0).sequence).toBe(RBF_SEQUENCE);
    // The size estimate is the signed size: the rate the record says is the rate paid.
    expect(tx.vsize).toBe(paymentVsize(1, [scriptOfAddress(NETWORK_NAME, DEST.wpkh), TREASURY_SCRIPT]));
    expect(r.feeSats).toBe(BigInt(tx.vsize * 4)); // the 3-block target: 4 sat/vB
  });

  it('a crash after signing and before the broadcast: the retry sends the SAME recorded transaction, never a new one', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    t.outage.next = 1;
    await expect(t.pay(w)).rejects.toThrow(/signed and recorded but not yet accepted/);
    const [r] = [...t.store.rows.values()];
    expect(r.state).toBe('SIGNED');
    const txid = await t.pay(w);
    expect(txid).toBe(r.txid);
    expect(t.sent).toEqual([r.rawTx, r.rawTx]);
    expect(t.store.rows.size).toBe(1);
  });

  it('a crash between PLANNED and SIGNED: the retry signs the same plan (same txid); nothing was ever sent', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    t.store.dieBefore = 'SIGNED';
    await expect(t.pay(w)).rejects.toThrow(/died/);
    expect(t.sent).toEqual([]);
    const planned = [...t.store.rows.values()][0];
    expect(planned.state).toBe('PLANNED');
    await t.pay(w);
    const r = [...t.store.rows.values()][0];
    expect(r.inputs).toEqual(planned.inputs);
    expect(t.sent.map(txidOfHex)).toEqual([r.txid]);
  });

  it('a broadcast whose reply was lost: the txid on the chain is success; with a lagging explorer, the retry finds it and writes BROADCAST without sending again', async () => {
    const t = setup();
    t.chain.takeThenFail.push('all 1 Esplora URLs failed: a.test: timed out after 10000 ms');
    const txid = await t.pay(row(DEST.wpkh));
    expect(t.chain.inMempool(txid)).toBe(true);

    const u = setup();
    const w = row(DEST.wpkh);
    u.chain.takeThenFail.push('all 1 Esplora URLs failed: a.test: timed out after 10000 ms');
    u.chain.forgetful = true;
    await expect(u.pay(w)).rejects.toThrow(/not yet accepted/);
    expect([...u.store.rows.values()][0].state).toBe('SIGNED');
    u.chain.forgetful = false;
    const again = await u.pay(w);
    expect(u.sent).toHaveLength(1);
    expect(u.chain.inMempool(again)).toBe(true);
    expect([...u.store.rows.values()][0].state).toBe('BROADCAST');
  });

  it.each([
    'the Bitcoin node rejected the transaction (HTTP 400): sendrawtransaction RPC error: {"code":-27,"message":"Transaction already in block chain"}',
    'the Bitcoin node rejected the transaction (HTTP 400): txn-already-in-mempool',
    'the Bitcoin node rejected the transaction (HTTP 400): txn-already-known',
  ])('a fallback answering that it already has the transaction is SUCCESS, even when no explorer knows it yet: %s', async (answer) => {
    const t = setup();
    const w = row(DEST.wpkh);
    t.chain.takeThenFail.push(answer);
    t.chain.forgetful = true; // a lagging explorer: only the node's word says it is there
    const txid = await t.pay(w);
    expect([...t.store.rows.values()][0]).toMatchObject({ state: 'BROADCAST', txid });
  });

  it('txn-mempool-conflict is success only when the lookup finds the transaction', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    t.chain.takeThenFail.push('the Bitcoin node rejected the transaction (HTTP 400): txn-mempool-conflict');
    expect(await t.pay(w)).toBe([...t.store.rows.values()][0].txid);

    const u = setup();
    const v = row(DEST.wpkh);
    u.chain.rejectNext.push('txn-mempool-conflict');
    await expect(u.pay(v)).rejects.toThrow(/not yet accepted/);
    expect([...u.store.rows.values()][0].state).toBe('SIGNED');
  });

  it('a refusal the txid lookup does not contradict keeps it SIGNED (never permanent), raises it, and sends the same bytes again', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    t.chain.rejectNext.push('bad-txns-inputs-missingorspent');
    let message = '';
    await t.pay(w).catch((e) => { message = e.message; });
    expect(message).toMatch(/not yet accepted/);
    expect(bitcoinPermanentPayoutError(message)).toBe(false);
    expect(t.alerts.join('\n')).toMatch(/never rebuilt/);
    await t.pay(w);
    expect(new Set(t.sent).size).toBe(1);
    expect(t.store.rows.size).toBe(1);
  });

  it('spends only treasury outputs N deep and unclaimed: never an unconfirmed or shallow one', async () => {
    const t = setup({ utxos: [600_000] });
    t.chain.send({ txid: txidOf('fresh'), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: 5_000_000 }] });
    t.chain.mine(1); // 1 deep, N is 2
    await t.pay(row(DEST.wpkh));
    const [r] = [...t.store.rows.values()];
    expect(r.inputs.map((i) => i.txid)).toEqual([txidOf('fund-0')]);
    await expect(t.pay(row(DEST.wpkh))).rejects.toThrow(/treasury has no/);
  });

  it('two passes at once pay one redemption once, and two withdrawals never take the same output', async () => {
    const t = setup({ utxos: [600_000, 600_000] });
    const w = row(DEST.wpkh);
    const [a, b] = await Promise.all([t.pay(w), t.pay(w)]);
    expect(a).toBe(b);
    expect(t.store.rows.size).toBe(1);
    expect(new Set(t.sent.map(txidOfHex)).size).toBe(1);

    const u = setup({ utxos: [600_000, 600_000] });
    const [x, y] = [row(DEST.wpkh), row(DEST.tr)];
    await Promise.all([u.pay(x), u.pay(y)]);
    const [r1, r2] = [...u.store.rows.values()];
    const outs = (r: BitcoinPaymentRecord) => r.inputs.map((i) => `${i.txid}:${i.vout}`);
    expect(outs(r1).filter((o) => outs(r2).includes(o))).toEqual([]);
    expect(u.store.claims.size).toBe(2);
  });

  it('an output claimed by a payment not yet signed is never chosen by another', async () => {
    const t = setup({ utxos: [600_000, 600_000] });
    const [x, y] = [row(DEST.wpkh), row(DEST.tr)];
    t.store.dieBefore = 'SIGNED';
    await expect(t.pay(x)).rejects.toThrow(/died/); // x holds its claim, nothing of it on chain
    await t.pay(y);
    const [rx, ry] = [...t.store.rows.values()];
    expect(rx.state).toBe('PLANNED');
    expect(ry.state).toBe('BROADCAST');
    expect(ry.inputs[0]).not.toEqual(rx.inputs[0]);
    await t.pay(x);
    expect(t.store.claims.size).toBe(2);
  });

  it('refuses for good a destination of another network, under dust for its type, the treasury or a deposit address of ours', async () => {
    const t = setup();
    const refusal = async (w: WithdrawalRow) => { try { await t.pay(w); return ''; } catch (e) { return (e as Error).message; } };
    expect(await refusal(row(DEST.mainnet))).toMatch(BITCOIN_PERMANENT_MARK);
    // 2 units = 200 sat under P2WPKH's 294; 5 units = 500 sat under P2PKH's 546; 3 units = 300 sat is enough for P2WPKH.
    expect(P2WPKH_DUST_SATS).toBe(294n);
    expect(P2PKH_DUST_SATS).toBe(546n);
    expect(await refusal(row(DEST.wpkh, 4n, 2n))).toMatch(/dust limit/);
    expect(await refusal(row(DEST.pkh, 7n, 2n))).toMatch(/dust limit/);
    expect(await refusal(row(TREASURY))).toMatch(/treasury/);
    const { address } = depositAddress(cfg, '00000000-0000-4000-8000-000000000001');
    t.store.deposits.add(address);
    expect(await refusal(row(address))).toMatch(/deposit addresses/);
    expect(await refusal(row(DEST.wpkh, 5_000n, 30n, { fee: 10n, net: 4_990n }))).toMatch(/no miner fee quote/);
    expect(t.store.rows.size).toBe(0);
    expect(t.sent).toEqual([]);
    for (const m of [await refusal(row(DEST.mainnet)), await refusal(row(TREASURY))]) expect(bitcoinPermanentPayoutError(m)).toBe(true);
  });
});

describe('watchBitcoinPayments', () => {
  async function broadcastOne(t: ReturnType<typeof setup>, w = row(DEST.wpkh, 5_000n, 60n)) {
    const txid = await t.pay(w);
    return { w, txid, r: () => clone([...t.store.rows.values()][0]) };
  }

  it('confirms a payment N deep and tells the withdrawal row which version paid', async () => {
    const t = setup();
    const { txid, r } = await broadcastOne(t);
    t.chain.mine(1);
    expect((await t.watch()).confirmed).toBe(0);
    t.chain.mine(1);
    const paid: string[] = [];
    expect((await watchBitcoinPayments({ ...t.deps(), recordPayTx: async (_ref, tx) => { paid.push(tx); } })).confirmed).toBe(1);
    expect(r()).toMatchObject({ state: 'CONFIRMED', confirmedTxid: txid });
    expect(paid).toEqual([txid]);
  });

  it('replaces an unconfirmed payment past the limit with a higher fee on the SAME inputs and output; only one of the two can confirm', async () => {
    const t = setup();
    const { txid: first, r } = await broadcastOne(t);
    const before = r();
    t.clock.now += REPLACE_AFTER_MS - 1;
    expect((await t.watch()).replaced).toBe(0);
    t.clock.now += 1;
    t.chain.feeRates = { '3': 12 };
    expect((await t.watch()).replaced).toBe(1);
    const after = r();
    expect(after.txid).not.toBe(first);
    expect(after.replaced.map((v) => v.txid)).toEqual([first]);
    expect(after.feeSats).toBeGreaterThan(before.feeSats);
    expect(after.feeSats).toBeLessThanOrEqual(after.ceilingSats);
    expect(after.changeSats).toBe(before.changeSats - (after.feeSats - before.feeSats)); // from the platform's side
    const [a, b] = [parse(before.rawTx!), parse(after.rawTx!)];
    expect(sameSpend(a, b)).toBe(true);
    expect(b.getOutput(0).amount).toBe(a.getOutput(0).amount);
    expect(after.inputs).toEqual(before.inputs);
    // Two miners, one with each version: a block takes one, never both.
    t.chain.sendBeside(fakeTxOfHex(before.rawTx!));
    t.chain.mine(N);
    expect([t.chain.confirmations(first), t.chain.confirmations(after.txid!)].filter((c) => c > 0)).toHaveLength(1);
    await t.watch();
    expect(r().state).toBe('CONFIRMED');
    expect([first, after.txid]).toContain(r().confirmedTxid);
  });

  it('a late confirmation of the ORIGINAL after a replacement is the payment, and never leads to a third', async () => {
    const t = setup();
    const { w, txid: first, r } = await broadcastOne(t);
    t.clock.now += REPLACE_AFTER_MS;
    t.chain.feeRates = { '3': 12 };
    await t.watch();
    const second = r().txid!;
    // The original wins after all (a miner had it).
    t.chain.drop(second);
    t.chain.sendBeside(fakeTxOfHex(r().replaced[0].rawTx));
    t.chain.mine(N);
    t.clock.now += REPLACE_AFTER_MS;
    await t.watch();
    expect(r()).toMatchObject({ state: 'CONFIRMED', confirmedTxid: first });
    expect(new Set(t.sent.map(txidOfHex))).toEqual(new Set([first, second]));
    expect(await t.pay(w)).toBe(first);
    expect(await findBitcoinPayment(t.deps(), w.redemptionRef)).toEqual({ status: 'PAID', txid: first });
  });

  it('at the quoted ceiling it replaces no more: the payment stays pending and an operator is alerted', async () => {
    const t = setup();
    t.chain.feeRates = { '3': 50 }; // over what the 30-unit quote covers: the first version already pays the ceiling
    const { r } = await broadcastOne(t, row(DEST.wpkh, 5_000n, 30n));
    expect(r().feeSats).toBe(3_000n);
    t.clock.now += REPLACE_AFTER_MS;
    expect((await t.watch()).atCeiling).toBe(1);
    expect(r().replaced).toEqual([]);
    expect(t.alerts.join('\n')).toMatch(/ceiling/);
    expect(new Set(t.sent).size).toBe(1);
  });

  it('sends the recorded bytes again when every node forgot the payment, never a rebuilt one', async () => {
    const t = setup();
    const { txid } = await broadcastOne(t);
    t.chain.drop(txid);
    await t.watch();
    expect(t.sent.map(txidOfHex)).toEqual([txid, txid]);
    expect(t.chain.inMempool(txid)).toBe(true);
  });

  it('a confirmed payment that leaves the chain is REORGED_AFTER_PAY, raised loudly, and nothing is paid again', async () => {
    const t = setup();
    const { w, txid, r } = await broadcastOne(t);
    t.chain.mine(N);
    await t.watch();
    expect(r().state).toBe('CONFIRMED');
    t.chain.reorg(N, [txid]);
    t.chain.mine(1);
    expect((await t.watch()).reorged).toBe(1);
    expect(r().state).toBe('REORGED_AFTER_PAY');
    expect(t.alerts.join('\n')).toMatch(/REORGED_AFTER_PAY/);
    await t.watch();
    expect(await t.pay(w)).toBe(txid);
    // Only ever the recorded bytes: no second payment exists, in the store or on the wire.
    expect(new Set(t.sent.map(txidOfHex))).toEqual(new Set([txid]));
    expect(t.store.rows.size).toBe(1);
    expect((await findBitcoinPayment(t.deps(), w.redemptionRef)).status).toBe('PENDING');
    t.chain.mine(N);
    await t.watch();
    expect(r()).toMatchObject({ state: 'CONFIRMED', confirmedTxid: txid });
  });
});

describe('findBitcoinPayment', () => {
  it('is NOT_FOUND only with no record or an ABANDONED one, and PENDING is NEVER reported as NOT_FOUND', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    expect(await findBitcoinPayment(t.deps(), w.redemptionRef)).toEqual({ status: 'NOT_FOUND' });
    await t.pay(w);
    const r = [...t.store.rows.values()][0];
    t.chain.forgetful = true; // the explorer knows nothing: still pending, never not found
    for (const state of ['PLANNED', 'SIGNED', 'BROADCAST', 'CONFIRMED', 'REORGED_AFTER_PAY'] as const) {
      r.state = state;
      const f = await findBitcoinPayment(t.deps(), w.redemptionRef);
      expect([state, f.status]).toEqual([state, 'PENDING']);
    }
    t.chain.forgetful = false;
    r.state = 'BROADCAST';
    t.chain.mine(N);
    expect(await findBitcoinPayment(t.deps(), w.redemptionRef)).toEqual({ status: 'PAID', txid: r.txid });
    r.state = 'ABANDONED';
    expect(await findBitcoinPayment(t.deps(), w.redemptionRef)).toEqual({ status: 'NOT_FOUND' });
  });

  it('throws when the chain cannot be read, rather than answering', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    await t.pay(w);
    t.chain.down.tx = true;
    await expect(findBitcoinPayment(t.deps(), w.redemptionRef)).rejects.toThrow(/Esplora/);
  });
});

describe('abandonUnsignedBitcoinPayment', () => {
  it('abandons a PLANNED payment (claims released, NOT_FOUND), refuses a SIGNED one, and a retry plans again in place', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    t.store.dieBefore = 'SIGNED';
    await expect(t.pay(w)).rejects.toThrow(/died/);
    expect(t.store.claims.size).toBe(1);
    expect(await abandonUnsignedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: true });
    expect(t.store.claims.size).toBe(0);
    expect(await findBitcoinPayment(t.deps(), w.redemptionRef)).toEqual({ status: 'NOT_FOUND' });
    const txid = await t.pay(w);
    expect(t.events).toContain('REPLANNED from ABANDONED');
    expect(t.store.rows.size).toBe(1);
    expect(await abandonUnsignedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/BROADCAST/) });
    expect(txid).toBe([...t.store.rows.values()][0].txid);
  });

  it('a pass that signed meanwhile loses its SIGNED write and broadcasts nothing', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    const realUpdate = t.store.update.bind(t.store);
    let abandoned = false;
    t.store.update = async (id, from, patch) => {
      // The operator's abandon lands between this pass's signing and its SIGNED write.
      if (patch.state === 'SIGNED' && !abandoned) { abandoned = true; await abandonUnsignedBitcoinPayment(t.deps(), w.redemptionRef); }
      return realUpdate(id, from, patch);
    };
    await t.pay(w).catch(() => undefined);
    expect(abandoned).toBe(true);
    // The pass re-read the record, found it ABANDONED and planned it again: whatever was sent is the one SIGNED record.
    const r = [...t.store.rows.values()][0];
    for (const hex of t.sent) expect(txidOfHex(hex)).toBe(r.txid);
  });
});

describe('bitcoinWithdrawalDeps', () => {
  function relay() {
    const calls: { token: string | null; args: unknown[] }[] = [];
    const bound = (token: string) => ({
      redeemWithPermit: async (...args: unknown[]) => { calls.push({ token, args }); return { txHash: '0xburned' }; },
    });
    const sx = {
      // The default client is the USD mirror: a Bitcoin burn must never reach it.
      redeemWithPermit: async (...args: unknown[]) => { calls.push({ token: null, args }); return { txHash: '0xusd' }; },
      withToken: (token: string) => bound(token),
    };
    return { sx, calls };
  }

  function deps(t: ReturnType<typeof setup>, rows: WithdrawalRow[], updates: { id: string; patch: unknown }[], sx = relay().sx) {
    return bitcoinWithdrawalDeps(cfg, {
      mirrorToken: MBTC, sx, chain: t.deps().chain, store: t.store,
      rows: { pending: async () => rows, update: async (id, patch) => { updates.push({ id, patch }); } },
      now: () => t.clock.now, alarms: new Alarms(() => t.clock.now),
    });
  }

  it('burns in the mBTC mirror, never through the default (USD) client', async () => {
    const t = setup();
    const { sx, calls } = relay();
    const w = row(DEST.wpkh, 5_000n, 30n, { status: 'REQUESTED' });
    const updates: { id: string; patch: any }[] = [];
    const r = await runWithdrawals(deps(t, [w], updates, sx));
    expect(calls).toHaveLength(1);
    expect(calls[0].token).toBe(MBTC);
    expect(calls[0].args.slice(0, 2)).toEqual([w.holder, w.gross]);
    expect(calls[0].args[3]).toBe(w.redemptionRef);
    expect(r).toMatchObject({ burned: 1, paid: 1 });
    expect(updates.at(-1)!.patch).toMatchObject({ status: 'PAID', payTx: [...t.store.rows.values()][0].txid });
    expect(() => bitcoinWithdrawalDeps(cfg, { mirrorToken: '', sx, chain: t.deps().chain, store: t.store, rows: { pending: async () => [], update: async () => {} } }))
      .toThrow(/mBTC/);
  });

  it('a bad destination is STUCK at once for an account, and HELD with nothing burned for a public payout', async () => {
    const t = setup();
    const { sx, calls } = relay();
    const acct = row(DEST.mainnet);
    const pub = row(DEST.wpkh, 4n, 2n, { status: 'REQUESTED', purpose: 'PUBLIC_PAYOUT' });
    const updates: { id: string; patch: any }[] = [];
    const r = await runWithdrawals(deps(t, [acct, pub], updates, sx));
    expect(updates.find((u) => u.id === acct.id)!.patch).toMatchObject({ status: 'STUCK', attempts: 1 });
    expect(updates.find((u) => u.id === pub.id)!.patch).toMatchObject({ status: 'HELD' });
    expect(calls).toEqual([]);
    expect(r).toMatchObject({ stuck: 1, held: 1, burned: 0 });
  });

  it('counts the treasury in mirror units from outputs N deep and unclaimed, rounded down', async () => {
    const t = setup({ utxos: [600_050, 300_000] });
    t.chain.send({ txid: txidOf('shallow'), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: 9_000_000 }] });
    const d = deps(t, [], []);
    expect(await d.treasuryBalance()).toBe((900_050n - 330n) / 100n);
    await t.pay(row(DEST.wpkh)); // claims the 600 050 output
    expect(await d.treasuryBalance()).toBe((300_000n - 330n) / 100n);
  });
});

describe('a treasury too short to pay a burned payout', () => {
  function run(t: ReturnType<typeof setup>, w: WithdrawalRow) {
    const alerts: { m: string; d: any }[] = [];
    const deps = bitcoinWithdrawalDeps(cfg, {
      mirrorToken: MBTC, sx: { withToken: () => ({ redeemWithPermit: async () => ({ txHash: '0x' }) }) }, chain: t.deps().chain, store: t.store,
      rows: { pending: async () => [w], update: async (_id, patch) => { Object.assign(w, patch); } },
      now: () => t.clock.now, alarms: new Alarms(() => t.clock.now), alert: (m, d) => { alerts.push({ m, d }); },
    });
    return { alerts, pass: () => runWithdrawals(deps) };
  }

  // The end-to-end run's own figures: 0.0011 BTC deposited, swept for 223 sat, and refunded whole.
  it('is raised, with what is missing, once per interval: no vault refills this rail and nothing else would move the payout', async () => {
    const t = setup({ utxos: [109_977] });
    const w = row(DEST.tr, 1_100n, 7n);
    const r = run(t, w);
    await r.pass();
    expect(w.status).toBe('BURNED');
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0].m).toMatch(/treasury cannot pay a payout, whatever confirms/);
    expect(r.alerts[0].d).toEqual({ withdrawalId: w.id, treasury: TREASURY, heldSats: '109977', comingSats: '0', needSats: '110130', shortSats: '153' });
    await r.pass();
    expect(r.alerts).toHaveLength(1);
    // Sent what it lacks, it pays.
    t.chain.send({ txid: txidOf('float'), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: 1_000 }] });
    t.chain.mine(N);
    await r.pass();
    expect(w.status).toBe('PAID');
  });

  it('counts the credited deposits still behind an open sweep, but for those not worth sweeping (M2)', async () => {
    const t = setup({ utxos: [50_000] });
    const r = run(t, row(DEST.tr, 1_100n, 7n));
    t.store.unswept = [100_000n];
    await r.pass();
    expect(r.alerts).toEqual([]);
    t.store.unswept = [10_130n, 200n, 200n];
    await r.pass();
    expect(r.alerts.map((a) => a.d.shortSats)).toEqual(['50000']);
  });

  it('is not raised while a sweep or a change on its way is enough', async () => {
    const t = setup({ utxos: [50_000] });
    t.chain.send({ txid: txidOf('sweep'), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: 100_000 }] });
    const w = row(DEST.tr, 1_100n, 7n);
    const r = run(t, w);
    await r.pass();
    expect([w.status, r.alerts]).toEqual(['BURNED', []]);
    t.chain.mine(N);
    await r.pass();
    expect([w.status, r.alerts]).toEqual(['PAID', []]);
  });
});

describe('a treasury in too many small outputs (I1)', () => {
  function run(t: ReturnType<typeof setup>, w: WithdrawalRow, maxPlatformFee = 2_000n) {
    const alerts: string[] = [];
    const burned: string[] = [];
    const deps = bitcoinWithdrawalDeps({ ...cfg, maxPlatformFee }, {
      mirrorToken: MBTC, sx: { withToken: () => ({ redeemWithPermit: async () => { burned.push(w.id); return { txHash: '0xburned' }; } }) }, chain: t.deps().chain, store: t.store,
      rows: { pending: async () => (['REQUESTED', 'BURNED', 'HELD'].includes(w.status) ? [w] : []), update: async (_id, patch) => { Object.assign(w, patch); } },
      now: () => t.clock.now, alarms: new Alarms(() => t.clock.now), alert: (m) => { alerts.push(m); },
    });
    return { alerts, burned, pass: () => runWithdrawals(deps) };
  }
  // At 1 sat/vB the quote to a P2WPKH wallet is 300 sat (two inputs and half as much again): enough for the 258 vB of three inputs, not the 315 of four.
  const at1 = () => { const t = setup({ utxos: [120_000, 120_000, 120_000, 120_000] }); t.chain.feeRates = { '3': 1 }; return t; };
  const quoted = (over: Partial<WithdrawalRow> = {}) => row(DEST.wpkh, 4_200n, 3n, over);

  it('starts a payout its quote and the platform\'s allowance cover together, to the satoshi, and none beyond', async () => {
    // Four inputs: 315 sat at the relay floor, 15 above the quote.
    for (const [bound, status, burned] of [[15n, 'PAID', 1], [14n, 'REQUESTED', 0]] as const) {
      const t = at1();
      const w = quoted({ status: 'REQUESTED', purpose: 'PUBLIC_PAYOUT', burnTx: null });
      const net = w.net;
      const r = run(t, w, bound);
      await r.pass();
      expect([bound, w.status, r.burned.length, w.net]).toEqual([bound, status, burned, net]);
      expect(r.alerts).toHaveLength(1);
      if (burned) {
        const [p] = [...t.store.rows.values()];
        expect([p.feeSats, p.platformSats, platformFeeOf(p)]).toEqual([315n, 15n, 15n]);
        expect(r.alerts[0]).toMatch(/the platform pays 15 sat of miner fee above the quote/);
      } else {
        expect(r.alerts[0]).toMatch(/not started, nothing of it is burned: .*RAILS_BITCOIN_MAX_PLATFORM_FEE \(14\)/);
      }
    }
  });

  it('burns nothing that the payment then refuses: on any treasury, quote, rate and allowance, a payout is paid or not started', async () => {
    let seed = 7;
    const pick = (n: number) => { seed = (seed * 48_271) % 2_147_483_647; return seed % n; };
    const ends = { PAID: 0, REQUESTED: 0 } as Record<string, number>;
    for (let i = 0; i < 150; i++) {
      const size = [20_000, 60_000, 150_000][pick(3)];
      const t = setup({ utxos: Array.from({ length: 1 + pick(26) }, () => size + pick(size)) });
      t.chain.feeRates = pick(12) === 0 ? {} : { '3': 1 + pick(6) };
      const w = row([DEST.wpkh, DEST.tr, DEST.pkh][pick(3)], BigInt(1_500 + pick(12_000)), BigInt(2 + pick(12)), { status: 'REQUESTED', purpose: 'PUBLIC_PAYOUT', burnTx: null });
      const r = run(t, w, BigInt([0, 5, 40, 300, 2_000][pick(5)]));
      await r.pass();
      expect([i, w.status, r.burned.length]).toEqual([i, w.status === 'PAID' ? 'PAID' : 'REQUESTED', w.status === 'PAID' ? 1 : 0]);
      ends[w.status]++;
    }
    expect(Math.min(ends.PAID, ends.REQUESTED)).toBeGreaterThan(20);
  });

  it('is why a payout is not started: nothing is burned, it is raised, and it goes once one output is large enough', async () => {
    const t = at1();
    const w = quoted({ status: 'REQUESTED', purpose: 'PUBLIC_PAYOUT', burnTx: null });
    const r = run(t, w, 0n);
    await r.pass();
    await r.pass();
    expect([w.status, r.burned, t.store.rows.size]).toEqual(['REQUESTED', [], 0]);
    expect(r.alerts).toHaveLength(1);
    expect(r.alerts[0]).toMatch(/not started, nothing of it is burned: the treasury is in too many small outputs: this payout needs 4 of them/);
    t.chain.send({ txid: txidOf('large'), outs: [{ script: TREASURY_SCRIPT, address: TREASURY, value: 900_000 }] });
    t.chain.mine(N);
    expect(await r.pass()).toMatchObject({ burned: 1, paid: 1 });
  });

  it('a payout is not started on a treasury short of it either, nor when the explorer cannot say', async () => {
    const t = setup({ utxos: [100_000] });
    const w = row(DEST.wpkh, 5_000n, 30n, { status: 'REQUESTED', purpose: 'PUBLIC_PAYOUT', burnTx: null });
    const r = run(t, w);
    await r.pass();
    expect([w.status, r.burned]).toEqual(['REQUESTED', []]);
    const utxos = t.view.utxos;
    t.view.utxos = async () => { throw new Error('a.test: HTTP 500'); };
    await r.pass();
    t.view.utxos = utxos;
    expect([w.status, r.burned]).toEqual(['REQUESTED', []]);
  });

  it('once burned, the platform pays the miner fee above the quote: the net does not change, it is recorded, and raised', async () => {
    const t = at1();
    const w = quoted();
    const net = w.net;
    const r = run(t, w);
    expect(await r.pass()).toMatchObject({ paid: 1 });
    const [p] = [...t.store.rows.values()];
    const tx = parse(p.rawTx!);
    expect(tx.inputsLength).toBe(4);
    expect(tx.getOutput(0).amount).toBe(net * 100n);
    expect(w.net).toBe(net);
    const quote = 300n;
    expect(p.feeSats).toBeGreaterThanOrEqual(BigInt(tx.vsize));
    expect(p.platformSats).toBe(2_000n);
    expect(p.ceilingSats).toBe(quote + 2_000n);
    expect(platformFeeOf(p)).toBe(p.feeSats > quote ? p.feeSats - quote : 0n);
    expect(r.alerts).toEqual([expect.stringMatching(/the platform pays \d+ sat of miner fee above the quote of a payout/)]);
    // The record still answers for its row: the next pass finds it paid and sends nothing.
    expect(await t.pay(w)).toBe(p.txid);
    expect(t.sent).toHaveLength(1);
  });

  it('never above the bound: refused, and raised with the setting that would allow it', async () => {
    const t = at1();
    const w = row(DEST.wpkh, 4_200n, 3n);
    const r = run(t, w, 10n);
    await r.pass();
    expect([w.status, t.store.rows.size]).toEqual(['BURNED', 0]);
    expect(r.alerts).toEqual([expect.stringMatching(/a burned payout cannot be paid: .*RAILS_BITCOIN_MAX_PLATFORM_FEE \(10\)/)]);
  });

  it('a payment that needs more outputs than one may spend is raised too', async () => {
    const t = setup({ utxos: Array.from({ length: 25 }, () => 30_000) });
    const w = row(DEST.wpkh, 7_000n, 100n);
    const r = run(t, w);
    await r.pass();
    expect([w.status, t.store.rows.size]).toEqual(['BURNED', 0]);
    expect(r.alerts).toEqual([expect.stringMatching(/more than 20 of them/)]);
  });

  it('an ordinary payout is not touched: its ceiling is its quote', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    const r = run(t, w);
    await r.pass();
    const [p] = [...t.store.rows.values()];
    expect([p.ceilingSats, p.platformSats, platformFeeOf(p), r.alerts]).toEqual([3_000n, 0n, 0n, []]);
  });

  it('says what the runbook tells operators to look for', async () => {
    const book = readFileSync(join(__dirname, '../../../../../docs/runbooks/bitcoin-rail.md'), 'utf8');
    const waiting = { status: 'REQUESTED', purpose: 'PUBLIC_PAYOUT', burnTx: null } as const;
    const alertOf = async (t: ReturnType<typeof setup>, w: WithdrawalRow, bound: bigint) => { const r = run(t, w, bound); await r.pass(); return r.alerts[0]; };
    const many = 'the treasury is in too many small outputs';
    for (const [alert, phrases] of [
      [await alertOf(at1(), quoted(waiting), 0n), [`a payout is not started, nothing of it is burned: ${many}`]],
      [await alertOf(at1(), quoted(), 0n), [`a burned payout cannot be paid: ${many}`]],
      [await alertOf(at1(), quoted(), 2_000n), ['the platform pays ', ' sat of miner fee above the quote of a payout']],
      [await alertOf(setup({ utxos: [1_000] }), quoted(), 0n), ['the treasury cannot pay a payout, whatever confirms']],
    ] as const) for (const p of phrases) expect([p, alert.includes(p), book.includes(p)]).toEqual([p, true, true]);
  });

  it('platformFeeOf reads the version that confirmed', () => {
    const v = { ceilingSats: 2_400n, platformSats: 2_000n, feeSats: 1_500n, txid: 'b', confirmedTxid: 'a', replaced: [{ txid: 'a', rawTx: '', feeSats: 700n }] };
    expect(platformFeeOf(v)).toBe(300n);
    expect(platformFeeOf({ ...v, confirmedTxid: 'b' })).toBe(1_100n);
    expect(platformFeeOf({ ...v, confirmedTxid: null, feeSats: 350n })).toBe(0n);
  });
});

describe('a confirmation and its row (M5)', () => {
  it('writes the row\'s transaction before the payment is CONFIRMED, so a process dying between the two writes both again', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    const txid = await t.pay(w);
    t.chain.mine(N);
    const written: string[] = [];
    const recordPayTx = async (_ref: string, id: string) => { written.push(id); };
    t.store.dieBefore = 'CONFIRMED';
    await watchBitcoinPayments({ ...t.deps(), recordPayTx });
    expect([written, [...t.store.rows.values()][0].state]).toEqual([[txid], 'BROADCAST']);
    await watchBitcoinPayments({ ...t.deps(), recordPayTx });
    expect([written, [...t.store.rows.values()][0].state]).toEqual([[txid, txid], 'CONFIRMED']);
  });

  it('a row that cannot be written leaves the payment open', async () => {
    const t = setup();
    await t.pay(row(DEST.wpkh));
    t.chain.mine(N);
    await watchBitcoinPayments({ ...t.deps(), recordPayTx: async () => { throw new Error('the database is gone'); } });
    expect([...t.store.rows.values()][0].state).toBe('BROADCAST');
  });
});

describe('review round 1', () => {
  /** runWithdrawals over Bitcoin deps whose rows take their own patches, as the repository would. */
  function runner(t: ReturnType<typeof setup>, rows: WithdrawalRow[]) {
    const sx = { withToken: () => ({ redeemWithPermit: async () => ({ txHash: '0xburned' }) }) };
    const logs: string[] = [];
    const d = bitcoinWithdrawalDeps(cfg, {
      mirrorToken: MBTC, sx, chain: t.view, store: t.store,
      rows: {
        pending: async () => rows.filter((r) => ['REQUESTED', 'BURNED', 'HELD'].includes(r.status)),
        update: async (id, patch) => { Object.assign(rows.find((r) => r.id === id)!, patch); },
      },
      now: () => t.clock.now, alarms: new Alarms(() => t.clock.now), log: (m) => { logs.push(m); },
    });
    return { run: () => runWithdrawals({ ...d, log: (m) => { logs.push(m); } }), logs };
  }

  it('1a. a row whose PLANNED payment holds the only treasury output is signed and paid next pass, not held for a refill', async () => {
    const t = setup({ utxos: [600_000] });
    const w = row(DEST.wpkh);
    const r = runner(t, [w]);
    t.store.dieBefore = 'SIGNED';
    await r.run();
    expect([...t.store.rows.values()][0].state).toBe('PLANNED');
    expect(await r.run()).toMatchObject({ paid: 1 });
    expect(w.status).toBe('PAID');
    expect(r.logs.join('\n')).not.toMatch(/waiting for the hot wallet/);
  });

  it('1b. a row whose SIGNED payment met a broadcast outage is paid when the outage ends', async () => {
    const t = setup({ utxos: [600_000] });
    const w = row(DEST.wpkh);
    const r = runner(t, [w]);
    t.outage.next = 1;
    await r.run();
    expect([...t.store.rows.values()][0].state).toBe('SIGNED');
    expect(await r.run()).toMatchObject({ paid: 1 });
    expect(w).toMatchObject({ status: 'PAID', payTx: [...t.store.rows.values()][0].txid });
  });

  it('1c. a row with no payment yet still waits while the treasury is short', async () => {
    const t = setup({ utxos: [100_000] });
    const w = row(DEST.wpkh);
    const r = runner(t, [w]);
    expect(await r.run()).toMatchObject({ paid: 0 });
    expect(r.logs.join('\n')).toMatch(/waiting for the hot wallet/);
    expect(t.store.rows.size).toBe(0);
  });

  /** A broadcast payment whose input is then spent by another transaction (a double spend), buried `depth` deep. */
  async function conflicted(depth = N, utxos = [600_000, 600_000]) {
    const t = setup({ utxos });
    const w = row(DEST.wpkh);
    const txid = await t.pay(w);
    const rec = [...t.store.rows.values()][0];
    const input = rec.inputs[0];
    const other = { txid: txidOf('double-spend'), ins: [{ txid: input.txid, vout: input.vout }], outs: [{ script: '51', value: 1 }] };
    t.chain.send(other); // evicts the payment: they conflict
    if (depth > 0) t.chain.mine(depth);
    return { t, w, txid, rec, other };
  }

  it('2. abandons a signed payment proven never to confirm, moves its withdrawal to STUCK, and a retry pays it afresh', async () => {
    const { t, w, txid, other } = await conflicted();
    expect((await findBitcoinPayment(t.deps(), w.redemptionRef)).status).toBe('PENDING');
    const moved: { id: string; patch: unknown }[] = [];
    const res = await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef, { updateWithdrawal: async (id, patch) => { moved.push({ id, patch }); } });
    expect(res).toMatchObject({ abandoned: true, conflict: { txid: other.txid } });
    expect(res.withdrawal).toEqual({ id: w.id, patch: { status: 'STUCK', error: expect.stringMatching(/can never confirm/) } });
    expect(moved).toEqual([res.withdrawal]);
    expect([...t.store.rows.values()][0].state).toBe('ABANDONED_CONFLICTED');
    expect(t.store.claims.size).toBe(0);
    expect(await findBitcoinPayment(t.deps(), w.redemptionRef)).toEqual({ status: 'NOT_FOUND' });
    const again = await t.pay(w);
    expect(again).not.toBe(txid);
    const r = [...t.store.rows.values()][0];
    expect(r).toMatchObject({ state: 'BROADCAST', replaced: [] });
    expect(r.inputs[0].txid).not.toBe(other.ins[0].txid);
    expect(t.store.rows.size).toBe(1);
  });

  it('2. refuses while any backend still knows a version, or one cannot say', async () => {
    const { t, w, txid } = await conflicted();
    t.chain.alsoKnown.add(txid);
    expect(await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/known on chain/) });
    t.chain.down.tx = true;
    expect(await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/not every backend/) });
    expect([...t.store.rows.values()][0].state).toBe('BROADCAST');
  });

  it.each([['unconfirmed', 0], ['only N-1 deep', N - 1]])('2. refuses when the conflicting spend is %s', async (_label, depth) => {
    const { t, w } = await conflicted(depth as number);
    expect(await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/no input is proven spent/) });
    expect([...t.store.rows.values()][0].state).toBe('BROADCAST');
  });

  it('2. refuses when the conflicting spend is on a stale fork (its block is not the best chain one at that height)', async () => {
    const { t, w, other } = await conflicted();
    const real = t.view.tx;
    t.view.tx = async (id: string) => {
      const x = await real(id);
      return id === other.txid && x ? { ...x, status: { ...x.status, block_hash: 'ab'.repeat(32) } } : x;
    };
    expect(await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/no input is proven spent/) });
    expect([...t.store.rows.values()][0].state).toBe('BROADCAST');
  });

  it('2. refuses when the input is gone from the UTXOs only because one of our own versions spends it', async () => {
    const t = setup({ utxos: [600_000] });
    const w = row(DEST.wpkh);
    await t.pay(w);
    t.chain.forgetful = true; // no explorer shows our version, yet it spends the input
    expect((await t.view.utxos(TREASURY)).map((u: { txid: string }) => u.txid)).not.toContain(txidOf('fund-0'));
    expect(await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/no input is proven spent/) });
  });

  it('2. loses to a pass that confirmed it meanwhile', async () => {
    const { t, w } = await conflicted();
    const real = t.store.abandonConflicted.bind(t.store);
    t.store.abandonConflicted = async (id, from) => {
      await t.store.update(id, from, { state: 'CONFIRMED', confirmedTxid: 'cd'.repeat(32), blockHash: 'ef'.repeat(32), blockHeight: 1 });
      return real(id, from);
    };
    expect(await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/changed meanwhile/) });
    expect([...t.store.rows.values()][0].state).toBe('CONFIRMED');
    expect(t.store.claims.size).toBe(1);
  });

  it('2. refuses a payment that is not signed and unconfirmed', async () => {
    const t = setup();
    const w = row(DEST.wpkh);
    await t.pay(w);
    t.chain.mine(N);
    await t.watch();
    expect(await abandonConflictedBitcoinPayment(t.deps(), w.redemptionRef)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/CONFIRMED/) });
  });

  it('3. refuses an upper-case deposit address of ours and the upper-case treasury', async () => {
    const t = setup();
    const { address } = depositAddress(cfg, '00000000-0000-4000-8000-000000000002');
    t.store.deposits.add(address);
    const refusal = async (dest: string) => { try { await t.pay(row(dest)); return ''; } catch (e) { return (e as Error).message; } };
    expect(await refusal(address.toUpperCase())).toMatch(/deposit addresses/);
    expect(await refusal(TREASURY.toUpperCase())).toMatch(/treasury/);
    expect(t.sent).toEqual([]);
  });

  it('4. with an unchanged estimate, a replacement adds exactly the incremental relay fee on its size, at a strictly higher rate', async () => {
    const t = setup();
    await t.pay(row(DEST.wpkh, 5_000n, 60n));
    const before = clone([...t.store.rows.values()][0]);
    t.clock.now += REPLACE_AFTER_MS;
    expect((await t.watch()).replaced).toBe(1);
    const after = [...t.store.rows.values()][0];
    const vsize = parse(after.rawTx!).vsize;
    expect(after.feeSats - before.feeSats).toBe(BigInt(vsize)); // 1 sat/vB on its own size (BIP125 rule 4)
    expect(after.feeRateMilli).toBeGreaterThan(before.feeRateMilli);
  });

  it('5. raises a payment still unconfirmed past the stall threshold, once per alarm interval, even while replacements are refused', async () => {
    const t = setup();
    await t.pay(row(DEST.wpkh, 5_000n, 60n));
    t.chain.reject = 'insufficient fee'; // every replacement refused: the original stays pinned
    t.clock.now += STALLED_ALERT_AFTER_MS - 1;
    expect((await t.watch()).stalled).toBe(0);
    expect(t.alerts.join('\n')).not.toMatch(/still unconfirmed/);
    t.clock.now += 1;
    expect((await t.watch()).stalled).toBe(1);
    expect(t.alerts.filter((a) => /still unconfirmed 3 h/.test(a))).toHaveLength(1);
    await t.watch();
    expect(t.alerts.filter((a) => /still unconfirmed/.test(a))).toHaveLength(1);
    expect([...t.store.rows.values()][0].replaced.length).toBeGreaterThan(0);
  });
});
