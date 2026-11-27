import { Transaction, p2tr, utils } from '@scure/btc-signer';
import type { BitcoinRailConfig } from './config';
import { bitcoinAddressParams } from './address';
import { depositAddress } from './derive';
import { scriptOfAddress, type VerifiedChain } from './deposits';
import { FakeChain, txidOf } from './fake-chain.fixture';
import {
  MAX_SWEEP_FEE_RATE, SWEEP_TARGET_BLOCKS, TAPROOT_INPUT_VBYTES, sweepBitcoinDeposits, treasuryAddress,
  type SweepDeps, type SweepRecord, type SweepState, type SweepStore, type SweepUtxo,
} from './sweep';

const NETWORK = 'bitcoin-testnet' as const;
const N = 2;
const cfg: BitcoinRailConfig = {
  network: NETWORK, esploraUrls: ['https://a.test'], depositSeed: new Uint8Array(32).fill(4),
  treasuryKey: new Uint8Array(32).fill(7), confirmations: N, maxTreasury: null,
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
  async candidates(limit: number) { return this.credits.filter((c) => !this.claimed.has(c.depositRef)).slice(0, limit); }
  async plan(r: SweepRecord) {
    this.events.push(`plan ${r.txid}`);
    if (await this.open()) return false;
    if (r.inputs.some((i) => this.claimed.has(i.depositRef))) return false;
    this.sweeps.push({ ...r, inputs: r.inputs.map((i) => ({ ...i })) });
    for (const i of r.inputs) this.claimed.set(i.depositRef, r.id);
    return true;
  }
  async advance(id: string, from: SweepState, to: SweepState) {
    if (this.failAdvanceOnce) { this.failAdvanceOnce = false; throw new Error('the process died here'); }
    const s = this.sweeps.find((x) => x.id === id);
    if (!s || s.state !== from) return false;
    s.state = to;
    return true;
  }
  async swept(r: SweepRecord) { this.sweptRefs.push({ refs: r.inputs.map((i) => i.depositRef), txid: r.txid }); }
}

function setup() {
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
    const u = { depositRef: `ref-${label}`, address, index, txid: txidOf(label), vout: 0, sats: BigInt(sats) };
    store.credits.push(u);
    return u;
  };
  const deps = (): SweepDeps => ({
    network: NETWORK, confirmations: N, depositSeed: cfg.depositSeed, treasuryAddress: TREASURY,
    chain: chain.view() as VerifiedChain, store,
    log: (m) => { logs.push(m); }, alert: (m) => { alerts.push(m); },
  });
  return { chain, store, events, alerts, logs, credit, pass: () => sweepBitcoinDeposits(deps()) };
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
    expect(await t.pass()).toMatchObject({ planned: false, dust: 1 });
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
    expect(t.alerts.some((m) => /sweep/.test(m))).toBe(true);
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
