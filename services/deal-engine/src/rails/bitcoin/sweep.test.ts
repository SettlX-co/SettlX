import { Transaction, p2tr, utils } from '@scure/btc-signer';
import { signSchnorr } from '@scure/btc-signer/utils.js';
import type { BitcoinRailConfig } from './config';
import { bitcoinAddressParams } from './address';
import { depositAddress, depositSigningKey, taprootAddress } from './derive';
import { ALERT_MIN_INTERVAL_MS, Alarms } from './alarms';
import { schnorrVerify } from './bip340.fixture';
import { scriptOfAddress, type VerifiedChain } from './deposits';
import { FakeChain, txidOf } from './fake-chain.fixture';
import {
  MAX_SWEEP_FEE_RATE, MAX_SWEEP_INPUTS, abandonBitcoinSweep, SWEEP_TARGET_BLOCKS, UNSWEPT_ALERT_AFTER_MS, TAPROOT_INPUT_VBYTES, sweepBitcoinDeposits, treasuryAddress,
  type SweepBlock, type SweepDeps, type SweepRecord, type SweepState, type SweepStore, type SweepUtxo,
} from './sweep';

const NETWORK = 'bitcoin-testnet' as const;
const N = 2;
const cfg: BitcoinRailConfig = {
  network: NETWORK, esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(4),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: N, maxTreasury: null, maxPlatformFee: 2_000n,
};
const TREASURY = treasuryAddress(cfg);

class MemSweeps implements SweepStore {
  readonly sweeps: SweepRecord[] = [];
  credits: SweepUtxo[] = [];
  readonly claimed = new Map<string, string>();
  readonly sweptRefs: { refs: string[]; txid: string }[] = [];
  failAdvanceOnce = false;
  constructor(private readonly events: string[]) {}
  async open() { return this.sweeps.find((s) => s.state === 'PLANNED' || s.state === 'BROADCAST') ?? null; }
  lastMinSats: bigint | null = null;
  async candidates(limit: number, minSats: bigint, except: readonly string[] = []) {
    this.lastMinSats = minSats;
    return this.credits.filter((c) => !this.claimed.has(c.depositRef) && c.sats > minSats && !except.includes(c.depositRef))
      .sort((a, b) => (a.sats === b.sats ? 0 : a.sats > b.sats ? -1 : 1)).slice(0, limit);
  }
  async stale(before: Date, minSats: bigint, limit: number) {
    return this.credits.filter((c) => !this.claimed.has(c.depositRef) && c.since < before && c.sats > minSats)
      .sort((a, b) => (a.sats === b.sats ? 0 : a.sats > b.sats ? -1 : 1)).slice(0, limit);
  }
  async staleDust(before: Date, minSats: bigint) {
    const dust = this.credits.filter((c) => !this.claimed.has(c.depositRef) && c.since < before && c.sats <= minSats);
    return { count: dust.length, sats: dust.reduce((s, c) => s + c.sats, 0n) };
  }
  async plan(r: SweepRecord) {
    this.events.push(`plan ${r.txid}`);
    if (await this.open()) return false;
    if (r.inputs.some((i) => this.claimed.has(i.depositRef))) return false;
    this.sweeps.push({ ...r, inputs: r.inputs.map((i) => ({ ...i })) });
    for (const i of r.inputs) this.claimed.set(i.depositRef, r.id);
    return true;
  }
  readonly blocks = new Map<string, SweepBlock | null>();
  async recheck(from: number) {
    return this.sweeps.filter((s) => s.state === 'CONFIRMED').map((s) => ({ ...s, block: this.blocks.get(s.id) ?? null }))
      .filter((s) => s.block === null || s.block.height >= from);
  }
  async place(id: string, at: SweepBlock | null) { this.blocks.set(id, at); }
  async advance(id: string, from: SweepState, to: SweepState, at?: SweepBlock) {
    if (this.failAdvanceOnce) { this.failAdvanceOnce = false; throw new Error('the process died here'); }
    const s = this.sweeps.find((x) => x.id === id);
    if (!s || s.state !== from) return false;
    s.state = to;
    if (at) this.blocks.set(id, at);
    return true;
  }
  async swept(r: SweepRecord) { this.sweptRefs.push({ refs: r.inputs.map((i) => i.depositRef), txid: r.txid }); }
  async abandon(id: string, from: SweepState) {
    const s = this.sweeps.find((x) => x.id === id);
    if (!s || s.state !== from || !['PLANNED', 'BROADCAST'].includes(s.state)) return false;
    s.state = 'ABANDONED';
    for (const [ref, owner] of [...this.claimed]) if (owner === id) this.claimed.delete(ref);
    return true;
  }
}

function setup() {
  const clock = { now: Date.parse('2026-11-01T00:00:00Z') };
  const alarms = new Alarms(() => clock.now);
  const chain = new FakeChain(NETWORK);
  const events: string[] = [];
  const store = new MemSweeps(events);
  const alerts: string[] = [];
  const logs: string[] = [];
  chain.scriptOf.set(TREASURY, scriptOfAddress(NETWORK, TREASURY));
  // What a node does with a broadcast: the transaction joins the mempool.
  chain.onBroadcast = (hex) => {
    events.push('broadcast');
    const tx = Transaction.fromRaw(Buffer.from(hex, 'hex'));
    const outs = Array.from({ length: tx.outputsLength }, (_, i) => {
      const o = tx.getOutput(i);
      return { script: Buffer.from(o.script!).toString('hex'), value: Number(o.amount) };
    });
    const ins = Array.from({ length: tx.inputsLength }, (_, i) => {
      const x = tx.getInput(i);
      return { txid: Buffer.from(x.txid!).toString('hex'), vout: x.index! };
    });
    chain.send({ txid: tx.id, outs, ins });
    return tx.id;
  };
  /** A credited deposit of `sats` to deposit `id`, buried N deep. */
  const credit = (id: string, sats: number, label = id): SweepUtxo => {
    const { address, index } = depositAddress(cfg, id);
    chain.scriptOf.set(address, scriptOfAddress(NETWORK, address));
    chain.send({ txid: txidOf(label), outs: [{ script: scriptOfAddress(NETWORK, address), address, value: sats }] });
    const u = { depositRef: `ref-${label}`, address, index, txid: txidOf(label), vout: 0, sats: BigInt(sats), since: new Date(clock.now) };
    store.credits.push(u);
    return u;
  };
  const deps = (): SweepDeps => ({
    network: NETWORK, confirmations: N, depositSeed: cfg.depositSeed, treasuryAddress: TREASURY,
    chain: chain.view() as VerifiedChain, store,
    log: (m) => { logs.push(m); }, alert: (m) => { alerts.push(m); },
    now: () => clock.now, alarms,
  });
  return { chain, store, events, alerts, logs, credit, clock, deps, pass: () => sweepBitcoinDeposits(deps()) };
}

const parse = (hex: string) => Transaction.fromRaw(Buffer.from(hex, 'hex'));

describe('treasuryAddress', () => {
  it('is the key-path Taproot address of the treasury key on the network', () => {
    const expected = p2tr(utils.pubSchnorr(cfg.treasuryKey), undefined, bitcoinAddressParams(NETWORK)).address;
    expect(TREASURY).toBe(expected);
    expect(TREASURY.startsWith('tb1p')).toBe(true);
  });
});

describe('sweepBitcoinDeposits', () => {
  it('batches the credited deposits into the treasury at the current fee rate, recording the signed sweep before broadcasting it', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.credit('dep-2', 250_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: true, broadcast: true });
    const [rec] = t.store.sweeps;
    expect(t.events).toEqual([`plan ${rec.txid}`, 'broadcast']);
    expect(rec.state).toBe('BROADCAST');
    const tx = parse(rec.rawTx);
    expect(tx.id).toBe(rec.txid);
    expect(tx.isFinal).toBe(true);
    expect(tx.inputsLength).toBe(2);
    expect(tx.outputsLength).toBe(1);
    expect(Buffer.from(tx.getOutput(0).script!).toString('hex')).toBe(scriptOfAddress(NETWORK, TREASURY));
    // The fee is what the platform pays: the target's rate on the signed size.
    const rate = t.chain.feeRates[String(SWEEP_TARGET_BLOCKS)];
    expect(rec.feeSats).toBe(BigInt(Math.ceil(tx.vsize * rate)));
    expect(tx.getOutput(0).amount).toBe(350_000n - rec.feeSats);
    expect(rec.amountSats).toBe(350_000n - rec.feeSats);
    expect(rec.inputs.map((i) => i.depositRef).sort()).toEqual(['ref-dep-1', 'ref-dep-2']);
    // Each input is a key-path spend signed by the deposit's own derived key (a 64-byte Schnorr signature).
    for (let i = 0; i < tx.inputsLength; i++) expect(tx.getInput(i).finalScriptWitness?.[0]).toHaveLength(64);
    expect(JSON.stringify(t.logs)).not.toMatch(/[0-9a-f]{64}.*key|privateKey|seed/i);
  });

  it('leaves out a deposit worth no more than it costs to spend, and sweeps nothing when nothing is worth it', async () => {
    const t = setup();
    const rate = t.chain.feeRates[String(SWEEP_TARGET_BLOCKS)];
    t.credit('dust', Math.ceil(TAPROOT_INPUT_VBYTES * rate));
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: false });
    expect(t.store.sweeps).toHaveLength(0);
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    await t.pass();
    expect(t.store.sweeps[0].inputs.map((i) => i.depositRef)).toEqual(['ref-dep-1']);
  });

  it('sweeps only outputs still unspent and buried N deep', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    t.credit('dep-2', 100_000); // in the mempool only
    await t.pass();
    expect(t.store.sweeps[0].inputs.map((i) => i.depositRef)).toEqual(['ref-dep-1']);
  });

  it('waits rather than sweep at a fee rate above the cap', async () => {
    const t = setup();
    t.chain.feeRates = { [String(SWEEP_TARGET_BLOCKS)]: MAX_SWEEP_FEE_RATE + 1 };
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: false });
    expect(t.chain.broadcasts).toHaveLength(0);
  });

  it('after a crash between recording and broadcasting, sends the recorded sweep and builds no other', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    const real = t.chain.onBroadcast!;
    t.chain.onBroadcast = () => { t.chain.onBroadcast = real; throw new Error('all 1 Esplora URLs failed: a.test: timed out'); };
    expect(await t.pass()).toMatchObject({ planned: true, broadcast: false });
    const [rec] = t.store.sweeps;
    expect(rec.state).toBe('PLANNED');
    t.credit('dep-2', 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: false, broadcast: true });
    expect(t.store.sweeps).toHaveLength(1);
    expect(t.chain.broadcasts).toEqual([rec.rawTx, rec.rawTx]);
    expect(t.store.sweeps[0].state).toBe('BROADCAST');
  });

  it('after a crash between broadcasting and recording it, finds the sweep on chain and does not send it again', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    t.store.failAdvanceOnce = true;
    await expect(t.pass()).rejects.toThrow(/died/);
    expect(t.store.sweeps[0].state).toBe('PLANNED');
    expect(await t.pass()).toMatchObject({ broadcast: true });
    expect(t.chain.broadcasts).toHaveLength(1);
    expect(t.store.sweeps[0].state).toBe('BROADCAST');
  });

  it('confirms the sweep at N confirmations and marks its deposits swept, then plans the next', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    await t.pass();
    const [rec] = t.store.sweeps;
    t.chain.mine(1);
    expect(await t.pass()).toMatchObject({ confirmed: false });
    t.chain.mine(1);
    expect(await t.pass()).toMatchObject({ confirmed: true });
    expect(t.store.sweeps[0].state).toBe('CONFIRMED');
    expect(t.store.sweptRefs).toEqual([{ refs: ['ref-dep-1'], txid: rec.txid }]);
    t.credit('dep-2', 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: true });
    expect(t.store.sweeps).toHaveLength(2);
  });

  it('never rebuilds a sweep the node refuses: it stays open, says so loudly, and no other is planned', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    t.chain.reject = 'bad-txns-inputs-missingorspent';
    expect(await t.pass()).toMatchObject({ planned: true, broadcast: false });
    t.credit('dep-2', 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: false, broadcast: false });
    expect(t.store.sweeps).toHaveLength(1);
    expect(t.store.sweeps[0].state).toBe('PLANNED');
    expect(t.alerts.filter((m) => /sweep/.test(m))).toHaveLength(1);
    // Not every pass: once per interval.
    await t.pass();
    expect(t.alerts.filter((m) => /sweep/.test(m))).toHaveLength(1);
    t.clock.now += ALERT_MIN_INTERVAL_MS;
    await t.pass();
    expect(t.alerts.filter((m) => /sweep/.test(m))).toHaveLength(2);
  });

  it('treats the node saying it already has the sweep as broadcast', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    t.chain.reject = 'txn-already-in-mempool';
    expect(await t.pass()).toMatchObject({ planned: true, broadcast: true });
    expect(t.store.sweeps[0].state).toBe('BROADCAST');
  });
});

describe('sweepBitcoinDeposits: no starvation', () => {
  it('sweeps a big deposit behind a full batch of outputs not worth sweeping', async () => {
    const t = setup();
    for (let i = 0; i < MAX_SWEEP_INPUTS; i++) t.credit(`dust-${i}`, 150);
    t.credit('big', 500_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: true });
    expect(t.store.sweeps[0].inputs.map((i) => i.depositRef)).toEqual(['ref-big']);
    // The store is asked only for outputs worth more than they cost to spend at the current rate.
    expect(t.store.lastMinSats).toBe(BigInt(Math.ceil(TAPROOT_INPUT_VBYTES * t.chain.feeRates[String(SWEEP_TARGET_BLOCKS)])));
  });

  it('raises a credited deposit left unswept longer than UNSWEPT_ALERT_AFTER_MS, once per interval', async () => {
    const t = setup();
    t.credit('dust', 150);
    t.chain.mine(N);
    await t.pass();
    expect(t.alerts).toHaveLength(0);
    t.clock.now += UNSWEPT_ALERT_AFTER_MS + 1;
    await t.pass();
    expect(t.alerts).toEqual([expect.stringMatching(/1 credited deposits? .*unswept/)]);
    await t.pass();
    expect(t.alerts).toHaveLength(1);
  });

  it('cannot be blinded by dust: a stuck large deposit is raised on its own, the dust in one line', async () => {
    const t = setup();
    for (let i = 0; i < 25; i++) t.credit(`dust-${i}`, 150);
    t.clock.now += 1_000;
    // A large credited deposit whose output cannot be found (never on this chain): never swept.
    const lost = depositAddress(cfg, 'lost');
    t.store.credits.push({ depositRef: 'ref-lost', address: lost.address, index: lost.index, txid: txidOf('lost'), vout: 0, sats: 900_000n, since: new Date(t.clock.now) });
    t.chain.mine(N);
    t.clock.now += UNSWEPT_ALERT_AFTER_MS + 1;
    await t.pass();
    expect(t.alerts).toHaveLength(2);
    expect(t.alerts.filter((m) => /ref-lost/.test(m) || /900000/.test(m))).toHaveLength(1);
    expect(t.alerts.filter((m) => /25 credited deposits/.test(m))).toHaveLength(1);
  });
});

describe('sweepBitcoinDeposits: the signatures verify on a real chain', () => {
  it("each input's Schnorr signature verifies against its BIP-341 sighash under the deposit address's output key", async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.credit('dep-2', 250_000);
    t.credit('dep-3', 70_000);
    t.chain.mine(N);
    await t.pass();
    const tx = parse(t.store.sweeps[0].rawTx);
    const prev = Array.from({ length: tx.inputsLength }, (_, i) => {
      const x = tx.getInput(i);
      const u = t.store.credits.find((c) => c.txid === Buffer.from(x.txid!).toString('hex'))!;
      // Derived independently of the sweep: the address's own output key (the tweaked key in its script).
      const spk = taprootAddress(cfg.depositSeed, NETWORK, 0, u.index).scriptPubKey;
      return { script: Buffer.from(spk, 'hex'), amount: u.sats, outputKey: Buffer.from(spk.slice(4), 'hex') };
    });
    for (let i = 0; i < tx.inputsLength; i++) {
      const sig = tx.getInput(i).finalScriptWitness![0];
      expect(sig).toHaveLength(64); // SIGHASH_DEFAULT
      const msg = tx.preimageWitnessV1(i, prev.map((p) => p.script), 0, prev.map((p) => p.amount));
      expect(schnorrVerify(sig, msg, prev[i].outputKey)).toBe(true);
      // And not under the untweaked internal key, nor for another message.
      const other = Buffer.from(msg); other[0] ^= 1;
      expect(schnorrVerify(sig, other, prev[i].outputKey)).toBe(false);
      const u = t.store.credits.find((c) => c.txid === Buffer.from(tx.getInput(i).txid!).toString('hex'))!;
      expect(schnorrVerify(sig, msg, utils.pubSchnorr(depositSigningKey(cfg.depositSeed, NETWORK, u.index)))).toBe(false);
    }
  });
});

describe('abandonBitcoinSweep', () => {
  /** A sweep of two deposits, broadcast, whose first deposit then leaves the chain in a reorg (REORGED_AFTER_CREDIT). */
  async function jammed() {
    const t = setup();
    const bad = t.credit('dep-bad', 100_000);
    const good = t.credit('dep-good', 200_000);
    t.chain.mine(N);
    await t.pass();
    const [rec] = t.store.sweeps;
    t.chain.reorg(N, [bad.txid, rec.txid]);
    t.chain.mine(N); // the good deposit is mined again; the bad one and the sweep are gone
    t.chain.reject = 'bad-txns-inputs-missingorspent'; // what a node says of the sweep now
    return { t, rec, bad, good };
  }

  it('refuses while the sweep is known on chain, and changes nothing', async () => {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    await t.pass();
    const [rec] = t.store.sweeps;
    expect(await abandonBitcoinSweep(t.deps(), rec.id)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/known on chain/) });
    expect(rec.state).toBe('BROADCAST');
    expect(t.store.claimed.size).toBe(1);
  });

  it('refuses when an input on the chain is no longer unspent: something spent it, perhaps this sweep', async () => {
    const { t, rec, good } = await jammed();
    t.chain.send({ txid: txidOf('elsewhere'), outs: [{ script: '51', value: 1 }], ins: [{ txid: good.txid, vout: good.vout }] });
    expect(await abandonBitcoinSweep(t.deps(), rec.id)).toMatchObject({ abandoned: false, reason: expect.stringMatching(/spent by something/) });
    expect(rec.state).toBe('BROADCAST');
  });

  it('refuses a sweep that is not the open one', async () => {
    const { t } = await jammed();
    expect(await abandonBitcoinSweep(t.deps(), 'not-it')).toMatchObject({ abandoned: false });
  });

  it('abandons a sweep jammed by a reorged deposit once the chain shows it nowhere, and the next pass sweeps the rest', async () => {
    const { t, rec, good } = await jammed();
    expect(await t.pass()).toMatchObject({ planned: false }); // jammed: the open sweep is only ever sent again
    t.chain.reject = null;
    expect(await abandonBitcoinSweep(t.deps(), rec.id)).toMatchObject({ abandoned: true });
    expect(rec.state).toBe('ABANDONED');
    expect(t.store.claimed.size).toBe(0);
    // The reorged deposit is no longer CREDITED in the real store (REORGED_AFTER_CREDIT): it leaves the candidates.
    t.store.credits = t.store.credits.filter((c) => c.depositRef === good.depositRef);
    expect(await t.pass()).toMatchObject({ planned: true });
    const next = t.store.sweeps[1];
    expect(next.inputs.map((i) => i.depositRef)).toEqual([good.depositRef]);
  });
});

describe('the BIP-340 verifier the sweep tests use', () => {
  it('accepts what a BIP-340 signer signs and refuses a changed message, key or signature', () => {
    const key = new Uint8Array(32).fill(0x2a);
    const msg = Buffer.alloc(32, 7);
    const sig = signSchnorr(msg, key, new Uint8Array(32));
    const pub = utils.pubSchnorr(key);
    expect(schnorrVerify(sig, msg, pub)).toBe(true);
    expect(schnorrVerify(sig, Buffer.alloc(32, 8), pub)).toBe(false);
    expect(schnorrVerify(sig, msg, utils.pubSchnorr(new Uint8Array(32).fill(0x2b)))).toBe(false);
    const bad = Uint8Array.from(sig); bad[63] ^= 1;
    expect(schnorrVerify(bad, msg, pub)).toBe(false);
  });
});

describe('a confirmed sweep, read again while it is shallow (I4)', () => {
  /** A sweep confirmed N deep, and its transaction. */
  async function confirmed() {
    const t = setup();
    t.credit('dep-1', 100_000);
    t.chain.mine(N);
    await t.pass();
    t.chain.mine(N);
    await t.pass();
    const [s] = t.store.sweeps;
    expect(s.state).toBe('CONFIRMED');
    return { t, s };
  }

  it('keeps the block it is in, and one that left the chain is raised, sent again when no mempool has it, and mined again', async () => {
    const { t, s } = await confirmed();
    expect(t.store.blocks.get(s.id)).toMatchObject({ height: t.chain.height - 1 });
    t.chain.reorg(N);
    t.chain.drop(s.txid);
    const sent = t.chain.broadcasts.length;
    await t.pass();
    expect(t.chain.broadcasts.slice(sent)).toEqual([s.rawTx]);
    expect([s.state, t.store.blocks.get(s.id)]).toEqual(['CONFIRMED', null]);
    expect(t.alerts.filter((a) => /a confirmed sweep left the best chain/.test(a))).toHaveLength(1);
    // In a mempool: nothing to send, and it is still looked for however far the tip goes.
    t.chain.mine(5, []);
    await t.pass();
    expect(t.chain.broadcasts).toHaveLength(sent + 1);
    t.chain.mine(1);
    await t.pass();
    expect(t.store.blocks.get(s.id)).toMatchObject({ height: t.chain.height });
  });

  it('one the node refuses is raised with its reason, once per interval, and the next deposits are still swept', async () => {
    const { t, s } = await confirmed();
    t.chain.reorg(N);
    t.chain.drop(s.txid);
    t.credit('dep-2', 200_000);
    t.chain.mine(N, [txidOf('dep-1'), txidOf('dep-2')]);
    t.chain.rejectNext.push('bad-txns-inputs-missingorspent');
    expect(await t.pass()).toMatchObject({ planned: true });
    expect(t.alerts.filter((a) => /sent again as recorded and refused/.test(a))).toHaveLength(1);
  });

  it('one deep enough is not read any more', async () => {
    const { t } = await confirmed();
    t.chain.mine(2 * N);
    const read: string[] = [];
    const deps = t.deps();
    const tx = deps.chain.tx;
    deps.chain = { ...deps.chain, tx: async (id: string) => { read.push(id); return tx(id); } } as VerifiedChain;
    await sweepBitcoinDeposits(deps);
    expect(read).toEqual([]);
  });
});

describe('a deposit whose key does not re-derive (I3)', () => {
  it('is left out and raised; the others are swept', async () => {
    const t = setup();
    const bad = t.credit('dep-1', 300_000);
    t.credit('dep-2', 100_000);
    bad.index += 1;
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ planned: true, broadcast: true });
    expect(t.store.sweeps[0].inputs.map((i) => i.depositRef)).toEqual(['ref-dep-2']);
    expect(t.alerts).toEqual([expect.stringMatching(/cannot be swept: its index does not derive its address/)]);
  });

  it('a whole batch of them does not hide a deposit that can be swept', async () => {
    const t = setup();
    const good = t.credit('dep-1', 100_000);
    for (let i = 0; i < MAX_SWEEP_INPUTS; i++) t.store.credits.push({ ...good, depositRef: `bad-${i}`, index: good.index + 1, sats: 500_000n });
    t.chain.mine(N);
    await t.pass();
    expect(t.store.sweeps[0].inputs.map((i) => i.depositRef)).toEqual(['ref-dep-1']);
  });
});
