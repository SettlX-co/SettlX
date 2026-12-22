import { bitcoinNetwork, bitcoinOriginId } from '@settlx/shared';
import type { Credit } from '../deposits';
import type { BitcoinRailConfig } from './config';
import { depositAddress, taprootAddress } from './derive';
import {
  BITCOIN_FAILED_RETRIES_PER_PASS, BITCOIN_PASS_BUDGET, BITCOIN_LAPSED_READS_PER_PASS, MINT_FAILURES_BEFORE_ALERT, READ_FAILURES_BEFORE_ALERT,
  bitcoinDepositRef, creditBitcoinDeposits, scriptOfAddress, verifiedChain,
  type BitcoinChain, type BitcoinCreditRow, type BitcoinCreditState, type BitcoinCreditStore, type BitcoinDepositDeps,
  type VerifiedChain, type WatchedBitcoinAddress,
} from './deposits';
import { FakeChain, txidOf, type FakeTx } from './fake-chain.fixture';
import { ALERT_MIN_INTERVAL_MS, Alarms } from './alarms';
import { btcDepositSats } from './fees';
import { bitcoinFunding, type BtcDepositFacts } from './funding-view';

const DAY = 86_400_000;

const NETWORK = 'bitcoin-testnet' as const;
const GENESIS = bitcoinNetwork(NETWORK)!.genesisHash;
const ORIGIN = bitcoinOriginId(NETWORK, GENESIS);
const SEED = new Uint8Array(32).fill(3);
const N = 2;
const cfg: BitcoinRailConfig = {
  network: NETWORK, esploraUrls: ['https://a.test'], depositSeed: SEED,
  treasuryKey: new Uint8Array(32).fill(7), confirmations: N, maxTreasury: null, maxPlatformFee: 2_000n,
};
const TREASURY = taprootAddress(new Uint8Array(32).fill(9), NETWORK, 0, 0).address;
const BUYER = '0x00000000000000000000000000000000000b0b01';

/** The credit rows in memory, with the store's compare-and-set semantics. */
class MemStore implements BitcoinCreditStore {
  readonly byRef = new Map<string, BitcoinCreditRow>();
  watchedList: WatchedBitcoinAddress[] = [];
  cp: { block: number; hash: string } | null = null;
  swept = new Set<string>();
  readonly readLog: string[][] = [];
  async watched() { return this.watchedList.map((w) => ({ ...w, intent: w.intent && { ...w.intent } })); }
  readonly attemptLog: string[][] = [];
  async markRead(read: string[], attempted: string[], at: Date) {
    this.readLog.push([...read]);
    this.attemptLog.push([...attempted]);
    for (const w of this.watchedList) {
      if (attempted.includes(w.address)) w.lastAttemptAt = at;
      if (read.includes(w.address)) w.lastReadAt = at;
    }
  }
  async rows(recheckFrom: number) {
    return [...this.byRef.values()].filter((r) => !['CREDITED', 'DUST', 'EXPIRED_INTENT'].includes(r.state)
      || r.blockHeight === null || r.blockHeight >= recheckFrom).map((r) => ({ ...r }));
  }
  async insert(r: BitcoinCreditRow) {
    if (this.byRef.has(r.depositRef)) return false;
    this.byRef.set(r.depositRef, { ...r });
    return true;
  }
  async update(ref: string, from: BitcoinCreditState, patch: Partial<BitcoinCreditRow>) {
    const r = this.byRef.get(ref);
    if (!r || r.state !== from) return false;
    Object.assign(r, patch);
    return true;
  }
  async remove(ref: string, from: BitcoinCreditState) {
    const r = this.byRef.get(ref);
    if (!r || r.state !== from) return false;
    this.byRef.delete(ref);
    return true;
  }
  async custodySats() {
    let s = 0n;
    for (const r of this.byRef.values()) {
      if (['MINTING', 'CREDITED', 'REORGED_AFTER_CREDIT'].includes(r.state) && !this.swept.has(r.depositRef)) s += r.sats;
    }
    return s;
  }
  async cursor() { return this.cp; }
  async saveCursor(cp: { block: number; hash: string }) { this.cp = cp; }
  state(ref: string) { return this.byRef.get(ref)?.state; }
}

/** The Issuer: one mint per deposit reference, a repeat answered `{ txHash: null }` as the relay does. */
function issuer() {
  const used = new Set<string>();
  const mints: { to: string; amount: bigint; origin: string; ref: string }[] = [];
  const calls: string[] = [];
  return {
    mints, calls,
    issueDeposit: async (to: string, amount: bigint, origin: string, ref: string) => {
      calls.push(ref);
      if (used.has(ref)) return { txHash: null };
      used.add(ref);
      mints.push({ to, amount, origin, ref });
      return { txHash: `0xmint${mints.length}` };
    },
  };
}

function setup(opts: { maxTreasury?: bigint | null; budget?: { ms: number; reads: number } } = {}) {
  const clock = { now: Date.parse('2026-11-01T00:00:00Z') };
  const alarms = new Alarms(() => clock.now);
  const chain = new FakeChain(NETWORK);
  const store = new MemStore();
  const iss = issuer();
  const credits: Credit[] = [];
  const logs: string[] = [];
  const alerts: { msg: string; detail?: unknown }[] = [];
  /** A deposit's address, opened `ageDays` ago, with its intent (null: none). */
  const addr = (id: string, intent: WatchedBitcoinAddress['intent'] | 'none' | 'default' = 'default', ageDays = 0) => {
    const { address } = depositAddress(cfg, id);
    const openedAt = new Date(clock.now - ageDays * DAY);
    chain.scriptOf.set(address, scriptOfAddress(NETWORK, address));
    store.watchedList.push({
      depositId: id, address, openedAt, lastReadAt: null, lastAttemptAt: null,
      intent: intent === 'none' ? null : intent === 'default' ? { id, recipient: BUYER, openedAt, closed: false } : intent,
    });
    return address;
  };
  // As repo.recordDepositCredit: one row per deposit reference, a repeat does nothing.
  let recordCredit = async (c: Credit) => { if (!credits.some((x) => x.depositRef === c.depositRef)) credits.push(c); };
  const deps = (): BitcoinDepositDeps => ({
    network: NETWORK, confirmations: N, maxTreasury: opts.maxTreasury ?? null, treasuryAddress: TREASURY,
    chain: chain.view() as VerifiedChain, store,
    issueDeposit: iss.issueDeposit,
    recordCredit: (c) => recordCredit(c),
    log: (m) => { logs.push(m); },
    alert: (msg, detail) => { alerts.push({ msg, detail }); },
    now: () => clock.now,
    alarms,
    ...(opts.budget ? { budget: opts.budget } : {}),
  });
  const pay = (label: string, address: string, value: number, extra: Partial<FakeTx> = {}) =>
    chain.send({ txid: txidOf(label), outs: [{ script: scriptOfAddress(NETWORK, address), address, value }], ...extra });
  const pass = () => creditBitcoinDeposits(deps());
  return {
    chain, store, iss, credits, logs, alerts, addr, pay, pass, deps, clock, alarms,
    failRecordOnce: () => {
      const real = recordCredit;
      recordCredit = async () => { recordCredit = real; throw new Error('the process died here'); };
    },
  };
}

const ref = (label: string, vout = 0) => bitcoinDepositRef(ORIGIN, txidOf(label), vout);

describe('bitcoinDepositRef', () => {
  it('is a bytes32 fixed by the origin, the txid and the output, and by nothing else', () => {
    const a = bitcoinDepositRef(ORIGIN, txidOf('x'), 0);
    expect(a).toMatch(/^0x[0-9a-f]{64}$/);
    expect(bitcoinDepositRef(ORIGIN, txidOf('x').toUpperCase(), 0)).toBe(a);
    expect(bitcoinDepositRef(ORIGIN, txidOf('x'), 1)).not.toBe(a);
    expect(bitcoinDepositRef(bitcoinOriginId('bitcoin-regtest', bitcoinNetwork('bitcoin-regtest')!.genesisHash), txidOf('x'), 0)).not.toBe(a);
  });
  it('refuses what is not a txid or an output index', () => {
    expect(() => bitcoinDepositRef(ORIGIN, 'zz', 0)).toThrow(/txid/);
    expect(() => bitcoinDepositRef(ORIGIN, txidOf('x'), -1)).toThrow(/output/);
  });
});

describe('scriptOfAddress', () => {
  it("is the address's scriptPubKey, as derive.ts gives it", () => {
    const t = taprootAddress(SEED, NETWORK, 0, 5);
    expect(scriptOfAddress(NETWORK, t.address)).toBe(t.scriptPubKey);
  });
  it('refuses an address of another network', () => {
    const t = taprootAddress(SEED, 'bitcoin-regtest', 0, 5);
    expect(() => scriptOfAddress(NETWORK, t.address)).toThrow(/Regtest/);
  });
});

describe('verifiedChain: each Esplora URL must be on the network it is configured for', () => {
  const on = (genesis: string | null | Error) => ({
    blockHash: async (h: number) => { if (genesis instanceof Error) throw genesis; return h === 0 ? genesis : null; },
  }) as unknown as BitcoinChain;

  it("keeps the URLs whose block 0 is the network's genesis block, in order", async () => {
    const asked: string[][] = [];
    const per: Record<string, BitcoinChain> = {
      'https://a.test': on(GENESIS), 'https://b.test': on(bitcoinNetwork('bitcoin')!.genesisHash), 'https://c.test': on(GENESIS.toUpperCase()),
    };
    const v = await verifiedChain(NETWORK, ['https://a.test', 'https://b.test', 'https://c.test'], (urls) => {
      asked.push([...urls]);
      return urls.length === 1 ? per[urls[0]] : ({ urls } as unknown as BitcoinChain);
    });
    expect(v.chain).not.toBeNull();
    expect(asked[asked.length - 1]).toEqual(['https://a.test', 'https://c.test']);
    expect(v.refused).toEqual([{ host: 'b.test', reason: expect.stringMatching(/another chain/) }]);
  });

  it('refuses to give a chain when no URL passes, a URL that is down counting as not passing', async () => {
    const v = await verifiedChain(NETWORK, ['https://a.test', 'https://b.test'], (urls) =>
      urls[0] === 'https://a.test' ? on(bitcoinNetwork('bitcoin-regtest')!.genesisHash) : on(new Error('all 1 Esplora URLs failed: b.test: HTTP 503')));
    expect(v.chain).toBeNull();
    expect(v.refused.map((r) => r.host)).toEqual(['a.test', 'b.test']);
    expect(v.refused[1].reason).toMatch(/could not be read/);
  });

  it('a pass cannot be given an unverified chain: the type has to come from verifiedChain', () => {
    // Compile-time: a plain BitcoinChain is not a VerifiedChain.
    // @ts-expect-error an unverified chain
    const d: Pick<BitcoinDepositDeps, 'chain'> = { chain: {} as BitcoinChain };
    expect(d).toBeTruthy();
  });
});

describe('creditBitcoinDeposits: confirmations', () => {
  it('a payment with too few confirmations is pending and not minted; at N it is minted once, then never again', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 150_000);
    expect(await t.pass()).toMatchObject({ credited: 0, pending: 1, reorged: 0 }); // in the mempool: zero confirmations are never credited
    expect(t.store.state(ref('p1'))).toBe('PENDING');
    t.chain.mine();
    expect(await t.pass()).toMatchObject({ credited: 0, pending: 1 });
    expect(t.iss.mints).toHaveLength(0);
    t.chain.mine();
    expect(await t.pass()).toMatchObject({ credited: 1, pending: 0 });
    // 150 000 sat = 1 500 mirror units; fee floor(1 500 * 0.002) = 3.
    expect(t.iss.mints).toEqual([{ to: BUYER, amount: 1_497n, origin: ORIGIN, ref: ref('p1') }]);
    expect(t.credits).toEqual([{ intentId: 'dep-1', depositRef: ref('p1'), gross: 1_500n, fee: 3n, net: 1_497n, mintTx: '0xmint1' }]);
    const row = t.store.byRef.get(ref('p1'))!;
    expect(row).toMatchObject({ state: 'CREDITED', txid: txidOf('p1'), vout: 0, sats: 150_000n, blockHash: t.chain.hashes[1], blockHeight: 1, mintTx: '0xmint1' });
    t.chain.mine();
    expect(await t.pass()).toMatchObject({ credited: 0, pending: 0 });
    expect(t.iss.calls).toHaveLength(1);
    expect(t.credits).toHaveLength(1);
  });

  it('credits each output separately: two payments to one address, and two outputs of one transaction', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 10_000);
    const s = scriptOfAddress(NETWORK, a);
    t.chain.send({ txid: txidOf('p2'), outs: [{ script: s, value: 20_000 }, { script: '0014' + 'ab'.repeat(20), value: 5 }, { script: s, value: 30_000 }] });
    t.chain.mine(2);
    expect(await t.pass()).toMatchObject({ credited: 3 });
    expect(t.iss.mints.map((m) => [m.ref, m.amount])).toEqual(expect.arrayContaining([
      [ref('p1'), 100n], [ref('p2', 0), 200n], [ref('p2', 2), 300n],
    ]));
  });

  it("matches outputs by their script, never by the explorer's address string, and skips a script that is not hex", async () => {
    const t = setup();
    const a = t.addr('dep-1');
    const other = taprootAddress(SEED, NETWORK, 0, 77);
    // Claims to pay our address but its script is another's: not ours.
    t.chain.send({ txid: txidOf('liar'), outs: [{ script: other.scriptPubKey, address: a, value: 50_000 }] });
    // Our script with no address string at all: ours.
    t.chain.send({ txid: txidOf('plain'), outs: [{ script: scriptOfAddress(NETWORK, a).toUpperCase(), value: 40_000 }, { script: 'not hex', address: a, value: 9 }] });
    t.chain.mine(2);
    await t.pass();
    expect(t.iss.mints.map((m) => m.ref)).toEqual([ref('plain')]);
    expect(t.store.byRef.has(ref('liar'))).toBe(false);
  });

  it('records a payment that nets nothing as DUST: not minted, not lost', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('tiny', a, 99);
    t.chain.mine(2);
    expect(await t.pass()).toMatchObject({ credited: 0, dust: 1 });
    expect(t.store.state(ref('tiny'))).toBe('DUST');
    expect(t.iss.calls).toHaveLength(0);
    expect(t.credits).toHaveLength(0);
    await t.pass();
    expect(t.iss.calls).toHaveLength(0);
  });
});

describe('creditBitcoinDeposits: intents', () => {
  it('flags a payment to an expired intent, and to an address with no intent: never minted, never dropped', async () => {
    const t = setup();
    const a = t.addr('dep-old', { id: 'dep-old', recipient: BUYER, openedAt: new Date(t.clock.now - 40 * DAY), closed: false }, 40);
    const b = t.addr('dep-none', 'none');
    t.pay('late', a, 100_000);
    t.pay('stray', b, 100_000);
    t.chain.mine(2);
    expect(await t.pass()).toMatchObject({ credited: 0, flagged: 2 });
    expect(t.store.state(ref('late'))).toBe('EXPIRED_INTENT');
    expect(t.store.state(ref('stray'))).toBe('EXPIRED_INTENT');
    expect(t.iss.calls).toHaveLength(0);
    expect(t.alerts.map((x) => x.msg)).toEqual([expect.stringMatching(/expired or unknown/), expect.stringMatching(/expired or unknown/)]);
    // Still there on the next pass, and still not minted.
    t.chain.mine();
    await t.pass();
    expect(t.store.state(ref('late'))).toBe('EXPIRED_INTENT');
    expect(t.iss.calls).toHaveLength(0);
  });
});

describe('creditBitcoinDeposits: reorganisations', () => {
  it('un-pends a payment a reorg removes before it reaches N, once the tip has moved past it', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine();
    await t.pass();
    expect(t.store.state(ref('p1'))).toBe('PENDING');
    t.chain.reorg(1, [txidOf('p1')]);
    t.chain.mine();
    // Gone from this view, but the tip has not moved past where it was last seen: it waits.
    expect(await t.pass()).toMatchObject({ reorged: 0, pending: 1 });
    expect(t.store.state(ref('p1'))).toBe('PENDING');
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ reorged: 1, pending: 0, credited: 0 });
    expect(t.store.byRef.has(ref('p1'))).toBe(false);
    expect(t.iss.calls).toHaveLength(0);
  });

  it('keeps a payment the reorg put back in the mempool pending, and credits it when it is buried again', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine();
    await t.pass();
    t.chain.reorg(1);
    t.chain.mine(1, []); // the other branch's block, without it
    expect(await t.pass()).toMatchObject({ pending: 1, credited: 0 });
    expect(t.store.byRef.get(ref('p1'))).toMatchObject({ state: 'PENDING', blockHash: null, blockHeight: null });
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ credited: 1 });
    expect(t.store.byRef.get(ref('p1'))!.blockHash).toBe(t.chain.hashes[t.chain.height - 1]);
  });

  it('raises REORGED_AFTER_CREDIT for a credited payment that leaves the best chain, reverses nothing, and never mints it twice when it comes back', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    await t.pass();
    expect(t.iss.mints).toHaveLength(1);
    t.chain.reorg(N, [txidOf('p1')]);
    t.chain.mine(N + 1);
    expect(await t.pass()).toMatchObject({ reorged: 1, credited: 0 });
    expect(t.store.state(ref('p1'))).toBe('REORGED_AFTER_CREDIT');
    expect(t.alerts).toEqual([{ msg: expect.stringMatching(/REORGED_AFTER_CREDIT/), detail: expect.objectContaining({ depositRef: ref('p1'), txid: txidOf('p1') }) }]);
    // Nothing reverses it: no un-credit, no second record.
    expect(t.credits).toHaveLength(1);
    await t.pass();
    expect(t.store.state(ref('p1'))).toBe('REORGED_AFTER_CREDIT');
    // The same transaction comes back and is buried again: credited, still once.
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ credited: 0 });
    expect(t.store.state(ref('p1'))).toBe('CREDITED');
    expect(t.iss.calls).toHaveLength(1);
    expect(t.credits).toHaveLength(1);
  });

  it('keeps a credited payment credited when it is mined again in another block, with the new block hash', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    await t.pass();
    t.chain.reorg(N);
    t.chain.mine(N + 1);
    expect(await t.pass()).toMatchObject({ reorged: 0, credited: 0 });
    expect(t.store.byRef.get(ref('p1'))).toMatchObject({ state: 'CREDITED', blockHash: t.chain.hashes[t.chain.height - N] });
    expect(t.iss.calls).toHaveLength(1);
  });

  it('decides nothing from a backend behind the last pass, nor from one lagging transaction lookup', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    await t.pass();
    // A credited payment whose tx() answers null on a lagging backend while its address history still has it: nothing happens.
    t.chain.forgetful = true;
    expect(await t.pass()).toMatchObject({ reorged: 0 });
    expect(t.store.state(ref('p1'))).toBe('CREDITED');
    t.chain.forgetful = false;
    // A backend whose tip is below the tip of the last pass: the whole pass is skipped.
    t.pay('p2', a, 100_000);
    t.chain.mine(N);
    t.store.cp = { block: t.chain.height + 5, hash: 'ff'.repeat(32) };
    expect(await t.pass()).toMatchObject({ credited: 0, behind: true });
    expect(t.store.byRef.has(ref('p2'))).toBe(false);
    expect(t.logs.some((m) => /behind/.test(m))).toBe(true);
  });

  it('does not judge the payments of an address whose history could not be read', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine();
    await t.pass();
    // The transaction lookup says it is gone, but the address's history (the second read) cannot be had: no decision.
    t.chain.reorg(1, [txidOf('p1')]);
    t.chain.down.addressTxs = true;
    t.chain.mine(N + 3);
    expect(await t.pass()).toMatchObject({ reorged: 0, credited: 0 });
    expect(t.store.state(ref('p1'))).toBe('PENDING');
  });
});

describe('creditBitcoinDeposits: replacement (RBF)', () => {
  it('never credits a replaced transaction: its replacement is credited at N, the replaced one is un-pended', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('first', a, 100_000);
    await t.pass();
    expect(t.store.state(ref('first'))).toBe('PENDING');
    // The sender bumps the fee: the first leaves the mempool, its replacement (paying us a little less) is mined.
    t.chain.drop(txidOf('first'));
    t.pay('second', a, 99_000);
    t.chain.mine(N);
    // The tip is N past where the first was last seen, and no view has it: un-pended in the same pass.
    expect(await t.pass()).toMatchObject({ credited: 1, reorged: 1 });
    expect(t.iss.mints.map((m) => m.ref)).toEqual([ref('second')]);
    expect(t.store.byRef.has(ref('first'))).toBe(false);
    t.chain.mine(N);
    await t.pass();
    expect(t.iss.calls).toEqual([ref('second')]);
  });
});

describe('creditBitcoinDeposits: crashes and concurrent passes', () => {
  it('a pass that minted and died before writing its credit mints nothing on the next pass, and writes the credit', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    t.failRecordOnce();
    await t.pass();
    expect(t.iss.mints).toHaveLength(1);
    expect(t.store.state(ref('p1'))).toBe('MINTING');
    expect(t.credits).toHaveLength(0);
    expect(await t.pass()).toMatchObject({ credited: 1 });
    expect(t.iss.mints).toHaveLength(1);
    // The mint's transaction was written on the row before the credit: the credit carries it.
    expect(t.credits).toEqual([expect.objectContaining({ depositRef: ref('p1'), net: 998n, mintTx: '0xmint1' })]);
    expect(t.store.byRef.get(ref('p1'))).toMatchObject({ state: 'CREDITED', mintTx: '0xmint1', recipient: BUYER });
  });

  it('does not mint again a MINTING payment whose transaction left the chain, and says so loudly', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    t.failRecordOnce();
    await t.pass();
    t.chain.reorg(N, [txidOf('p1')]);
    t.chain.mine(N + 2);
    await t.pass();
    expect(t.store.state(ref('p1'))).toBe('MINTING');
    expect(t.iss.calls).toHaveLength(1);
    expect(t.alerts.map((x) => x.msg)).toEqual([expect.stringMatching(/MINTING/)]);
  });

  it('two passes at once mint once', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.pay('p2', a, 200_000);
    t.chain.mine(N);
    const [x, y] = await Promise.all([t.pass(), t.pass()]);
    expect(x.credited + y.credited).toBe(2);
    expect(t.iss.mints).toHaveLength(2);
    expect(t.credits).toHaveLength(2);
  });
});

describe('creditBitcoinDeposits: the treasury ceiling', () => {
  it('HOLDS a deposit that would take what the platform holds over RAILS_BITCOIN_MAX_TREASURY, and mints it once there is room', async () => {
    const t = setup({ maxTreasury: 250_000n });
    const a = t.addr('dep-1');
    // 100 000 sat already in the treasury.
    t.chain.scriptOf.set(TREASURY, scriptOfAddress(NETWORK, TREASURY));
    t.chain.send({ txid: txidOf('treasury'), outs: [{ script: scriptOfAddress(NETWORK, TREASURY), address: TREASURY, value: 100_000 }] });
    t.pay('p1', a, 100_000);
    t.pay('p2', a, 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ credited: 1, held: 1 });
    const held = [ref('p1'), ref('p2')].find((r) => t.store.state(r) === 'HELD')!;
    expect(held).toBeDefined();
    expect(t.iss.mints).toHaveLength(1);
    // Still over: still held, still not minted.
    await t.pass();
    expect(t.store.state(held)).toBe('HELD');
    // A withdrawal empties the treasury: the held deposit is minted.
    t.chain.drop(txidOf('treasury'));
    expect(await t.pass()).toMatchObject({ credited: 1, held: 0 });
    expect(t.store.state(held)).toBe('CREDITED');
    expect(t.iss.mints).toHaveLength(2);
  });
});

describe('creditBitcoinDeposits: the cursor', () => {
  it('records the tip it judged at, by height and hash', async () => {
    const t = setup();
    t.chain.mine(3);
    await t.pass();
    expect(t.store.cp).toEqual({ block: 3, hash: t.chain.hashes[3] });
  });
});

describe('creditBitcoinDeposits: expiry is judged when the payment was first seen', () => {
  it('credits a payment first seen inside the window even when it is buried after the window closed', async () => {
    const t = setup();
    const a = t.addr('dep-29', 'default', 29);
    t.pay('p1', a, 100_000);
    await t.pass(); // first seen on day 29, in the mempool
    t.clock.now += 2 * DAY; // day 31
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ credited: 1, flagged: 0 });
  });

  it('flags a payment first seen after the window closed', async () => {
    const t = setup();
    const a = t.addr('dep-31', 'default', 31);
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ credited: 0, flagged: 1 });
    expect(t.store.state(ref('p1'))).toBe('EXPIRED_INTENT');
  });

  it('flags a payment to an intent closed as EXPIRED, whatever its age', async () => {
    const t = setup();
    const a = t.addr('dep-x', { id: 'dep-x', recipient: BUYER, openedAt: new Date(t.clock.now), closed: true });
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ flagged: 1 });
  });

  it('never moves a HELD deposit to EXPIRED_INTENT, however long the ceiling holds it', async () => {
    const t = setup({ maxTreasury: 50_000n });
    const a = t.addr('dep-1', 'default', 25);
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    expect(await t.pass()).toMatchObject({ held: 1 });
    t.clock.now += 60 * DAY;
    // Even its intent closed meanwhile: a deposit admitted and held stays HELD for an operator, never flagged as expired.
    t.store.watchedList[0].intent!.closed = true;
    t.chain.mine();
    expect(await t.pass()).toMatchObject({ held: 1, flagged: 0 });
    expect(t.store.state(ref('p1'))).toBe('HELD');
  });
});

describe('creditBitcoinDeposits: which addresses a pass reads', () => {
  it('reads every address of the last 30 days and every address with a payment not final; lapsed ones round-robin, a bounded batch per pass', async () => {
    const t = setup();
    const fresh = t.addr('fresh', 'default', 1);
    const lapsedPending = t.addr('lapsed-pending', 'default', 100);
    const lapsed = Array.from({ length: BITCOIN_LAPSED_READS_PER_PASS + 5 }, (_, i) => t.addr(`old-${i}`, 'default', 60 + i));
    // A payment not final at a lapsed address keeps that address read every pass.
    t.store.byRef.set('ref-x', {
      depositRef: 'ref-x', network: NETWORK, depositId: 'lapsed-pending', intentId: 'lapsed-pending', address: lapsedPending,
      txid: txidOf('x'), vout: 0, sats: 1n, state: 'PENDING', blockHash: null, blockHeight: null, lastSeenTip: 0,
      recipient: null, mintTx: null, firstSeenAt: new Date(t.clock.now),
    });
    await t.pass();
    const first = t.store.readLog[0];
    expect(first).toEqual(expect.arrayContaining([fresh, lapsedPending]));
    expect(first.filter((x) => lapsed.includes(x))).toHaveLength(BITCOIN_LAPSED_READS_PER_PASS);
    t.clock.now += 60_000;
    await t.pass();
    const second = t.store.readLog[1];
    // The lapsed ones not read last time come first.
    const unreadBefore = lapsed.filter((x) => !first.includes(x));
    expect(second).toEqual(expect.arrayContaining(unreadBefore));
    expect(second).toEqual(expect.arrayContaining([fresh, lapsedPending]));
    expect(second.filter((x) => lapsed.includes(x))).toHaveLength(BITCOIN_LAPSED_READS_PER_PASS);
  });

  it('stops reading when the pass budget is spent and reads the unread addresses first next pass', async () => {
    const t = setup({ budget: { ms: 60_000, reads: 3 } });
    const addrs = Array.from({ length: 5 }, (_, i) => t.addr(`dep-${i}`));
    for (const [i, a] of addrs.entries()) t.pay(`p${i}`, a, 100_000);
    t.chain.mine(N);
    const r1 = await t.pass();
    expect(r1).toMatchObject({ credited: 3, budgetSpent: true });
    expect(t.store.readLog[0]).toHaveLength(3);
    t.clock.now += 60_000;
    const r2 = await t.pass();
    expect(r2.credited).toBe(2);
    expect(t.store.readLog[1].slice(0, 2).sort()).toEqual(addrs.filter((a) => !t.store.readLog[0].includes(a)).sort());
    expect(t.iss.mints).toHaveLength(5);
  });

  it('stops on the time budget too', async () => {
    const t = setup({ budget: { ms: 1_000, reads: 1_000 } });
    const addrs = Array.from({ length: 4 }, (_, i) => t.addr(`dep-${i}`));
    const view = t.chain.view();
    const slow = { ...view, addressTxs: async (a: string) => { t.clock.now += 600; return view.addressTxs(a); } };
    const r = await creditBitcoinDeposits({ ...t.deps(), chain: slow as VerifiedChain });
    expect(r.budgetSpent).toBe(true);
    expect(t.store.readLog[0]).toHaveLength(2);
    expect(addrs).toEqual(expect.arrayContaining(t.store.readLog[0]));
  });
});

describe('creditBitcoinDeposits: alarms escalate and are rate-limited', () => {
  it('raises an address that keeps failing to read after READ_FAILURES_BEFORE_ALERT passes, then not again within the interval', async () => {
    const t = setup();
    t.addr('dep-1');
    t.chain.down.addressTxs = true;
    for (let i = 1; i < READ_FAILURES_BEFORE_ALERT; i++) { await t.pass(); t.clock.now += 15_000; }
    expect(t.alerts).toHaveLength(0);
    await t.pass();
    expect(t.alerts.map((x) => x.msg)).toEqual([expect.stringMatching(/could not be read .* attempts in a row/)]);
    t.clock.now += 15_000;
    await t.pass();
    expect(t.alerts).toHaveLength(1);
    t.clock.now += ALERT_MIN_INTERVAL_MS;
    await t.pass();
    expect(t.alerts).toHaveLength(2);
    // Read again: the count starts over.
    t.chain.down.addressTxs = false;
    await t.pass();
    t.chain.down.addressTxs = true;
    t.clock.now += ALERT_MIN_INTERVAL_MS;
    await t.pass();
    expect(t.alerts).toHaveLength(2);
  });

  it('raises a MINTING payment whose Issuer call keeps failing after MINT_FAILURES_BEFORE_ALERT passes', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    const deps = { ...t.deps(), issueDeposit: async (): Promise<{ txHash: string | null }> => { throw new Error('the relay is down'); } };
    for (let i = 1; i < MINT_FAILURES_BEFORE_ALERT; i++) { await creditBitcoinDeposits(deps); t.clock.now += 15_000; }
    expect(t.alerts).toHaveLength(0);
    expect(t.store.state(ref('p1'))).toBe('MINTING');
    await creditBitcoinDeposits(deps);
    expect(t.alerts.map((x) => x.msg)).toEqual([expect.stringMatching(/MINTING .* failed .* passes in a row/)]);
    // It recovers: minted once.
    expect(await t.pass()).toMatchObject({ credited: 1 });
  });

  it('does not repeat the alarm of a stuck MINTING payment every pass', async () => {
    const t = setup();
    const a = t.addr('dep-1');
    t.pay('p1', a, 100_000);
    t.chain.mine(N);
    t.failRecordOnce();
    await t.pass();
    t.chain.reorg(N, [txidOf('p1')]);
    t.chain.mine(N + 2);
    await t.pass();
    t.clock.now += 15_000;
    await t.pass();
    expect(t.alerts).toHaveLength(1);
    t.clock.now += ALERT_MIN_INTERVAL_MS;
    await t.pass();
    expect(t.alerts).toHaveLength(2);
  });
});

describe('creditBitcoinDeposits: unreadable addresses cannot take the budget', () => {
  it('reads and credits the readable deposits behind 200 addresses that never read, and retries those a few at a time', async () => {
    const t = setup();
    const bad = Array.from({ length: 200 }, (_, i) => t.addr(`bad-${i}`));
    for (const b of bad) t.chain.unreadable.add(b);
    const good = Array.from({ length: 3 }, (_, i) => t.addr(`good-${i}`));
    // Two passes to settle: the first meets every address for the first time and stops at the budget.
    expect((await t.pass()).budgetSpent).toBe(true);
    t.clock.now += 15_000;
    await t.pass();
    // Steady state: payments arrive; the next single pass reads and credits all three.
    for (const [i, g] of good.entries()) t.pay(`g${i}`, g, 100_000);
    t.chain.mine(N);
    const before = new Map(t.chain.attempts);
    t.clock.now += 15_000;
    const r = await t.pass();
    expect(r.credited).toBe(3);
    const failingTried = bad.filter((b) => (t.chain.attempts.get(b) ?? 0) > (before.get(b) ?? 0));
    expect(failingTried.length).toBeLessThanOrEqual(BITCOIN_FAILED_RETRIES_PER_PASS);
    expect(failingTried.length).toBeGreaterThan(0);
    // Not abandoned: over enough passes every failing address is tried again, and its alarm fires.
    for (let i = 0; i < 200 / BITCOIN_FAILED_RETRIES_PER_PASS * READ_FAILURES_BEFORE_ALERT + 2; i++) { t.clock.now += 15_000; await t.pass(); }
    expect(bad.every((b) => (t.chain.attempts.get(b) ?? 0) >= READ_FAILURES_BEFORE_ALERT)).toBe(true);
    expect(t.alerts.some((x) => /could not be read .* attempts in a row/.test(x.msg))).toBe(true);
    expect(BITCOIN_FAILED_RETRIES_PER_PASS).toBeLessThan(BITCOIN_PASS_BUDGET.reads);
  });

  it('puts an address that failed behind the ones not tried since', async () => {
    const t = setup({ budget: { ms: 60_000, reads: 2 } });
    const a = t.addr('a');
    const b = t.addr('b');
    const c = t.addr('c');
    t.chain.unreadable.add(a);
    await t.pass(); // tries a (fails) and b
    t.clock.now += 15_000;
    await t.pass(); // c, never tried, before a, which failed
    expect(t.store.attemptLog[1][0]).toBe(c);
    expect(t.store.attemptLog[0]).toEqual(expect.arrayContaining([a]));
    expect(b).toBeDefined();
  });
});

/**
 * An address that lapsed, a new one opened for the same deal, and a payment that shows at the old one after all
 * (funding-view.ts says what the buyer is told): credited once if it was seen in time, flagged and named if not.
 */
describe('a payment seen late at the old address of a deal while a new deposit is open', () => {
  const NEED = 100_000n;
  const facts = (t: ReturnType<typeof setup>, id: string, address: string, openedAt: Date): BtcDepositFacts => ({
    id, network: NETWORK, address, openedAt, closed: false, net: NEED,
    payments: [...t.store.byRef.values()].filter((r) => r.depositId === id),
  });

  it('in time: minted once, to the buyer, and never asked for again at the new address', async () => {
    const t = setup();
    const old = t.addr('old', 'default', 29.2);
    const fresh = t.addr('new', 'default', 0);
    const openedOld = t.store.watchedList[0].openedAt;
    const openedNew = t.store.watchedList[1].openedAt;
    const both = () => [facts(t, 'new', fresh, openedNew), facts(t, 'old', old, openedOld)];
    const show = (shortfall: bigint) => bitcoinFunding({ deposits: both(), shortfall, now: new Date(t.clock.now) });
    expect(show(NEED)).toMatchObject({ step: 'pay', pay: { depositId: 'new' } });

    t.pay('late', old, Number(btcDepositSats(NEED)));
    await t.pass();
    expect(show(NEED)).toMatchObject({ step: 'wait', following: 'old', pay: null });
    // Buried only after the old address's own thirty days: still credited, once, whatever the passes do.
    t.clock.now += 2 * DAY;
    t.chain.mine(N);
    for (let i = 0; i < 4; i++) await t.pass();
    expect(t.iss.mints).toEqual([expect.objectContaining({ to: BUYER, amount: NEED })]);
    expect(t.credits).toHaveLength(1);
    expect(t.credits[0].intentId).toBe('old');
    expect(show(0n)).toMatchObject({ step: 'funded', late: [] });
  });

  it('in time, and the new address paid as well: each is credited for itself, once', async () => {
    const t = setup();
    const old = t.addr('old', 'default', 29.2);
    const fresh = t.addr('new', 'default', 0);
    const sats = Number(btcDepositSats(NEED));
    t.pay('to-old', old, sats);
    t.pay('to-new', fresh, sats);
    t.chain.mine(N);
    for (let i = 0; i < 3; i++) await t.pass();
    expect(t.iss.mints.map((m) => m.amount)).toEqual([NEED, NEED]);
    expect(new Set(t.credits.map((c) => c.depositRef)).size).toBe(2);
    expect(t.credits).toHaveLength(2);
  });

  it('too late: not minted, raised to an operator, named to the buyer, and the new address still asked for all of it', async () => {
    const t = setup();
    const old = t.addr('old', 'default', 30.5);
    const fresh = t.addr('new', 'default', 0);
    const openedOld = t.store.watchedList[0].openedAt;
    const openedNew = t.store.watchedList[1].openedAt;
    const sats = btcDepositSats(NEED);
    const sent = t.pay('too-late', old, Number(sats));
    const show = () => bitcoinFunding({
      deposits: [facts(t, 'new', fresh, openedNew), facts(t, 'old', old, openedOld)], shortfall: NEED, now: new Date(t.clock.now),
    });
    await t.pass();
    // Said from its first sighting, not only once it is buried.
    expect(show()).toMatchObject({ step: 'pay', onItsWay: '0', late: [{ txid: sent.txid }], pay: { depositId: 'new', sats: sats.toString() } });
    t.chain.mine(N);
    for (let i = 0; i < 3; i++) await t.pass();
    expect(t.iss.mints).toEqual([]);
    expect(t.alerts.some((a) => a.msg.includes('EXPIRED_INTENT'))).toBe(true);
    expect(show()).toMatchObject({ step: 'pay', late: [{ txid: sent.txid }], pay: { depositId: 'new', rest: false } });
  });
});
