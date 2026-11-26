/**
 * The reserve runner and planner against a small fake chain: balances per
 * address, pending transfers by id, a spent set, and the registry's listing
 * and declarations. Execution moves balances and refuses what the contract
 * refuses (not pending, not a destination, balance too low). These are the
 * rr2 review's runner PoCs (audit DE:M-1 to M-4, L-1), turned around: each
 * now shows the defect gone. The factory stamps the pair in `factoryKeys`
 * (the admin multisig's setKeys), and each vault's owner 1 and owner 2 are
 * what it was built with (final review I-1).
 */
import { NotSent } from '../outcome';
import { CosignerRefused } from './cosigner';
import { reservesPass, type PassLockSql } from './index';
import { DEFAULT_POLICY, planReserves, type VaultState } from './plan';
import { reservesTick, type Finding, type MoveRow, type ReserveDriver, type ReserveStore, type VaultRow } from './runner';
import { ForeignStampedKeys, isSettlxPair, type ExpectedKeys } from './stamped-keys';

const U = 1_000_000n;
const K = 1_000n * U;
const T0 = new Date('2026-11-26T12:00:00Z');
const DELAY = 3600_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const old = (ms: number) => new Date(T0.getTime() - ms);

// The pass reads the wall clock (reservesPass's hot target, reservesTick's default `now`), and the vaults' ages
// and the moves' deadlines here are set against T0: the clock is pinned to each world's own clock (T0, then what
// `advance` adds), so no test depends on the day it runs. Only Date is faked; every timer stays real.
beforeAll(() => {
  jest.useFakeTimers({
    now: T0,
    doNotFake: [
      'hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame', 'cancelAnimationFrame',
      'requestIdleCallback', 'cancelIdleCallback', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval',
      'setTimeout', 'clearTimeout',
    ],
  });
});
afterAll(() => { jest.useRealTimers(); });

/** `stamped`: the vault's owner 1 and owner 2 on the chain ([o1, o2], SettlX's pair, unless set). */
type Row = VaultRow & { owner1Declared?: boolean; owner2Declared?: boolean; stamped?: [string, string] };

function world(init: {
  hot: bigint; owed?: bigint; inflow?: bigint; vaults: Array<Row & { balance: bigint }>; slow?: boolean;
  /** The driver's network: the runner's hourly log gate is per network, so a test that counts those lines uses its own. */
  network?: string;
  /** The pairs the engine is configured with (RAILS_<NET>_COSIGNER / _COLD / _NEXT_*); default (o1, o2). */
  expected?: ExpectedKeys;
}) {
  const bal = new Map<string, bigint>([['HOT', init.hot]]);
  for (const v of init.vaults) bal.set(v.address, v.balance);
  const vaults: Row[] = init.vaults.map(({ balance: _b, ...v }) => ({ ...v }));
  const listed = new Set<string>(['HOT', ...vaults.map((v) => v.address)]);
  const pending = new Map<string, { from: string; to: string; amount: bigint; readyAt: Date }>();
  const spent = new Set<string>();
  const moves: Array<MoveRow & { network: string; error?: string | null; executeTx?: string }> = [];
  const log: string[] = [];
  let clock = T0;
  // The wall clock is this world's: a pass that reads `new Date()` (reservesPass) sees what its own ticks see.
  jest.setSystemTime(clock);
  let inflow = init.inflow ?? 0n;
  let n = 0;
  /** Vaults (by id) whose owner 0 is declared; how the next cancels end (default: they land). */
  const declared = new Set<string>();
  const cancels: Array<'ok' | 'notSent' | 'lostLanded' | 'lostNotLanded'> = [];
  const cancelled: string[] = [];
  const failAddVault = { next: false };
  const expected: ExpectedKeys = init.expected ?? { cosigner: 'o1', cold: 'o2' };
  /** What the factory stamps now (`now`), and a pair set while a vault is being built (`duringBuild`, used once). */
  const factoryKeys: { now: [string, string]; duringBuild?: [string, string] } = { now: ['o1', 'o2'] };
  /** Each vault's owner 1 and owner 2, by address, as the chain has them. */
  const stampedOf = new Map<string, [string, string]>(init.vaults.map((v) => [v.address, v.stamped ?? ['o1', 'o2']]));
  const network = init.network ?? 'sepolia-fake';
  const yieldNow = () => new Promise<void>((r) => setImmediate(r));
  const maybeSlow = async () => { if (init.slow) { await yieldNow(); await yieldNow(); } };
  const idOf = (from: string, to: string, amount: bigint, ref: string) => `${from}|${to}|${amount}|${ref}`;
  const driver: ReserveDriver = {
    network, oneOutflowPerVault: false, proposalWindowMs: 3600_000, keepsCosignature: true,
    expectedKeys: expected,
    stampedKeys: async (v) => { const s = stampedOf.get(v.address); if (!s) throw new Error(`no vault at ${v.address}`); return s; },
    serverKeyDeclared: async (v) => { await maybeSlow(); return declared.has(v.id); },
    cosignerKeyDeclared: async (v) => !!vaults.find((x) => x.id === v.id)?.owner1Declared,
    coldKeyDeclared: async (v) => !!vaults.find((x) => x.id === v.id)?.owner2Declared,
    vaultListed: async (v) => { await maybeSlow(); return listed.has(v.address); },
    destinationState: async (to) => (listed.has(to) ? 'listed' : 'unlisted'),
    hotAddress: () => 'HOT',
    hotBalance: async () => bal.get('HOT') ?? 0n,
    inflowBalance: async () => inflow,
    vaultBalance: async (a) => { await maybeSlow(); return bal.get(a) ?? 0n; },
    // As the drivers: nothing is sent while the factory stamps a pair that is not SettlX's.
    createVault: async () => {
      if (!isSettlxPair(expected, ...factoryKeys.now)) throw new ForeignStampedKeys(network, ...factoryKeys.now, expected, 'factory');
      const keys = factoryKeys.duringBuild ?? factoryKeys.now;
      factoryKeys.duringBuild = undefined;
      const a = `N${++n}`; listed.add(a); bal.set(a, 0n); stampedOf.set(a, keys);
      log.push(`create ${a} [${keys.join(', ')}]`);
      return { address: a, owners: ['o0', ...keys], serverSecret: 's', activeAt: clock };
    },
    sweep: async (v, amount) => { inflow -= amount; bal.set(v, (bal.get(v) ?? 0n) + amount); log.push(`sweep ${v} ${amount / K}K`); return 'tx'; },
    park: async (v, amount) => { bal.set('HOT', bal.get('HOT')! - amount); bal.set(v, (bal.get(v) ?? 0n) + amount); log.push(`park ${v} ${amount / K}K`); return 'tx'; },
    proposeMove: async (v, _s, to, amount, ref, reason, _na, cosig) => {
      await maybeSlow();
      const row = vaults.find((x) => x.id === v.id)!;
      // The co-signer: not an owner of a vault whose owner 1 is its declared predecessor (runbook 4.4 after the switch).
      if (row.owner1Declared) throw new NotSent('co-signer refused', { cause: new CosignerRefused('not an owner of this vault') });
      if (!cosig?.stored) await cosig?.keep?.(`0xcosig-${ref.slice(2, 8)}`);
      if (!listed.has(to)) throw new NotSent('estimateGas: NotADestination');
      const id = idOf(v.address, to, amount, ref);
      if (pending.has(id) || spent.has(id)) throw new NotSent('AlreadyUsed');
      const readyAt = new Date(clock.getTime() + DELAY);
      pending.set(id, { from: v.address, to, amount, readyAt });
      log.push(`propose ${v.address}->${to} ${amount / K}K ${reason}`);
      return { readyAt, tx: '0xtx' };
    },
    findProposal: async (v, m): Promise<Finding> => {
      const id = idOf(v.address, m.toAddress, m.amount, m.ref);
      const p = pending.get(id);
      if (p) return { state: 'pending', readyAt: p.readyAt };
      return spent.has(id) ? { state: 'spent', id } : { state: 'absent' };
    },
    executeMove: async (v, m) => {
      const id = idOf(v.address, m.toAddress, m.amount, m.ref);
      if (spent.has(id)) return `already-done:${id}`;
      const p = pending.get(id);
      if (!p) throw new NotSent('NotProposed');
      if (clock < p.readyAt) throw new NotSent('NotReady');
      if (!listed.has(p.to)) throw new NotSent('NotADestination');
      if ((bal.get(p.from) ?? 0n) < p.amount) throw new NotSent('ERC20InsufficientBalance');
      pending.delete(id); spent.add(id);
      bal.set(p.from, bal.get(p.from)! - p.amount); bal.set(p.to, (bal.get(p.to) ?? 0n) + p.amount);
      log.push(`execute ${p.from}->${p.to} ${p.amount / K}K`);
      return '0xexec';
    },
    cancelMove: async (v, _s, m) => {
      const id = idOf(v.address, m.toAddress, m.amount, m.ref);
      const how = cancels.shift() ?? 'ok';
      if (how === 'notSent') throw new NotSent('estimateGas: execution reverted');
      if (!pending.has(id)) throw new NotSent('NotProposed');
      if (declared.has(v.id)) throw new NotSent('SignerCompromised');
      if (how !== 'lostNotLanded') { pending.delete(id); spent.add(id); cancelled.push(m.id); log.push(`cancel ${m.id}`); }
      if (how.startsWith('lost')) throw new Error('transaction 0xc: no receipt after 600000 ms; outcome unknown');
      return '0xcancel';
    },
    retire: async (v) => {
      if ((bal.get(v.address) ?? 0n) !== 0n) throw new Error('not empty');
      listed.delete(v.address); log.push(`retire ${v.address}`);
    },
  };
  const store: ReserveStore = {
    vaults: async () => vaults.map((v) => ({ ...v })),
    moves: async (_n, status) => moves.filter((m) => m.status === status).map((m) => ({ ...m })),
    serverSecret: async () => 's',
    // As addRailVault: one transaction, so a failure writes nothing.
    addVault: async (v) => {
      if (failAddVault.next) { failAddVault.next = false; throw new Error('connection terminated'); }
      vaults.push({ id: v.address, address: v.address, status: v.status ?? 'ANNOUNCED', activeAt: v.activeAt, replaces: v.replaces });
      const old = vaults.find((x) => x.id === v.replaces && (x.status === 'ACTIVE' || x.status === 'ANNOUNCED'));
      if (old) old.status = 'ROTATING';
      return v.address;
    },
    setVaultStatus: async (id, status) => { vaults.find((v) => v.id === id)!.status = status; },
    deleteVaultKeys: async () => {},
    addMove: async (m) => { moves.push({ ...m, status: 'PROPOSED' }); },
    setMove: async (id, patch) => { Object.assign(moves.find((m) => m.id === id)!, patch); },
    owed: async () => init.owed ?? 0n,
  };
  const tick = (policy = DEFAULT_POLICY(U)) => reservesTick(driver, store, policy, (m, x) => log.push(`LOG ${m} ${x ?? ''}`), clock);
  return {
    driver, store, bal, vaults, moves, pending, spent, listed, log, tick, declared, cancels, cancelled, failAddVault, factoryKeys, stampedOf,
    advance: (ms: number) => { clock = new Date(clock.getTime() + ms); jest.setSystemTime(clock); },
  };
}

/**
 * Postgres session advisory locks, as pg_try_advisory_lock / pg_advisory_unlock
 * behave: a key is held by one session (reserved connection) at a time, and
 * the session that holds it may take it again.
 */
function fakePg() {
  const held = new Map<string, number>();
  const queries: string[] = [];
  let sessions = 0;
  const sql: PassLockSql = {
    reserve: async () => {
      const me = ++sessions;
      return Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        await new Promise<void>((r) => setImmediate(r));
        const q = strings.join('$').replace(/\s+/g, ' ').trim();
        const key = String(values[0]);
        queries.push(`${me}: ${q} [${key}]`);
        if (q.includes('pg_try_advisory_lock')) {
          const owner = held.get(key);
          if (owner !== undefined && owner !== me) return [{ locked: false }];
          held.set(key, me);
          return [{ locked: true }];
        }
        if (q.includes('pg_advisory_unlock')) {
          const mine = held.get(key) === me;
          if (mine) held.delete(key);
          return [{ unlocked: mine }];
        }
        throw new Error(`unexpected query ${q}`);
      }, { release: () => { queries.push(`${me}: release`); } });
    },
  };
  return { sql, held, queries };
}

const pass = (w: ReturnType<typeof world>, pg: ReturnType<typeof fakePg>, opts: { rotateNow?: string } = {}) =>
  reservesPass(null as any, 6, (m) => w.log.push(`LOG ${m}`), opts, { sql: pg.sql, drivers: [w.driver], store: w.store });

describe('DE:M-3: one reserves pass at a time per rail (PoC A)', () => {
  it('the rotate endpoint and the background tick at once: the drain of a rotating vault is planned once, and the vault is retired once empty', async () => {
    const w = world({
      hot: 0n, slow: true,
      vaults: [
        { id: 'X', address: 'X', status: 'ROTATING', activeAt: old(40 * 86400_000), replaces: null, balance: 300n * K },
        { id: 'R', address: 'R', status: 'ACTIVE', activeAt: old(86400_000), replaces: 'X', balance: 0n },
      ],
    });
    const pg = fakePg();
    const [a, b] = await Promise.all([pass(w, pg, { rotateNow: 'sepolia-fake' }), pass(w, pg)]);
    // One of the two found the rail's lock held, and planned nothing.
    expect([a.busy, b.busy].sort()).toEqual([[], ['sepolia-fake']]);
    expect(w.log).toContain('LOG reserves: sepolia-fake: skipped, another reserves pass is running');
    const drains = w.moves.filter((m) => m.reason === 'ROTATION');
    expect(drains).toHaveLength(1);
    expect(drains[0].amount).toBe(300n * K);
    // The lock was released on the session that took it, and every reserved connection went back to the pool.
    expect(pg.held.size).toBe(0);
    expect(pg.queries.filter((q) => q.endsWith('release'))).toHaveLength(2);

    for (let i = 0; i < 3; i++) { w.advance(DELAY + 1); await w.tick(); }
    expect(w.bal.get('X')).toBe(0n);
    // X was drained once over the whole run, into its replacement R.
    expect(drains[0].toVault).toBe('R');
    expect(w.moves.filter((m) => m.fromVault === 'X')).toHaveLength(1);
    // Everything X held is in the hot wallet (refilled to its target) and the newest vault. The rotate endpoint's pass
    // replaces every vault active when it runs (rotateNow), R included, so the rest may sit in R's replacement.
    const inVaults = [...w.bal.entries()].filter(([k]) => k !== 'HOT' && k !== 'X').reduce((t, [, v]) => t + v, 0n);
    expect(inVaults + w.bal.get('HOT')!).toBe(300n * K);
    expect(w.bal.get('HOT')).toBeGreaterThan(0n);
    expect(w.moves.filter((m) => m.status === 'PROPOSED')).toHaveLength(0);
    expect(w.vaults.find((v) => v.id === 'X')!.status).toBe('RETIRED');
  });

  it('two passes at once refill once', async () => {
    const w = world({ hot: 0n, owed: 100n * K, slow: true, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    const pg = fakePg();
    await Promise.all([pass(w, pg), pass(w, pg)]);
    expect(w.moves.filter((m) => m.reason === 'REFILL')).toHaveLength(1);
  });

  it('once the first pass ends, the next one runs', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    const pg = fakePg();
    expect((await pass(w, pg)).busy).toEqual([]);
    expect((await pass(w, pg)).busy).toEqual([]);
  });
});

describe('DE:M-1: a confirmed move that can never execute is cancelled on the chain and stops counting', () => {
  it('PoC C: a refill to a hot wallet replaced after the proposal is cancelled, and the new hot wallet is refilled', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick(); // refill A -> HOT proposed and confirmed
    const first = w.moves[0];
    expect(first).toEqual(expect.objectContaining({ reason: 'REFILL', status: 'PROPOSED', unconfirmed: false }));
    // The hot wallet is declared (runbook 4.2); the multisig lists a new payout; RAILS_SEPOLIA_PAYOUT changes.
    w.listed.delete('HOT');
    w.listed.add('HOT2');
    (w.driver as any).hotAddress = () => 'HOT2';
    w.bal.set('HOT2', 0n);
    (w.driver as any).hotBalance = async () => w.bal.get('HOT2')!;
    for (let i = 0; i < 3; i++) { w.advance(DELAY + 1); await w.tick(); }
    // Cancelled on the chain by owner 0, CANCELLED with its cause, and never taken for executed.
    expect(w.cancelled).toEqual([first.id]);
    expect(w.moves.find((m) => m.id === first.id)).toEqual(expect.objectContaining({
      status: 'CANCELLED', cancelling: false, error: 'cancelled by the engine (0xcancel): its destination is no longer a destination',
    }));
    // It no longer counts as a refill on its way: HOT2 is refilled, and gets what is owed.
    expect(w.moves.filter((m) => m.reason === 'REFILL' && m.toAddress === 'HOT2').length).toBeGreaterThan(0);
    expect(w.bal.get('HOT2')!).toBeGreaterThanOrEqual(100n * K);
    expect(w.bal.get('A')! + w.bal.get('HOT2')!).toBe(400n * K);
  });

  it('PoC A without the lock: of two drains of one balance, the one that can never run is cancelled, and the vault is retired', async () => {
    const w = world({
      hot: 0n, slow: true,
      vaults: [
        { id: 'X', address: 'X', status: 'ROTATING', activeAt: old(40 * 86400_000), replaces: null, balance: 300n * K },
        { id: 'R', address: 'R', status: 'ACTIVE', activeAt: old(86400_000), replaces: 'X', balance: 0n },
      ],
    });
    // Two passes with no lock (as before DE:M-3): twice the balance is proposed.
    await Promise.all([w.tick(), w.tick()]);
    expect(w.moves.filter((m) => m.reason === 'ROTATION')).toHaveLength(2);
    for (let i = 0; i < 3; i++) { w.advance(DELAY + 1); await w.tick(); }
    const drains = w.moves.filter((m) => m.reason === 'ROTATION');
    expect(drains.map((m) => m.status).sort()).toEqual(['CANCELLED', 'EXECUTED']);
    expect(drains.find((m) => m.status === 'CANCELLED')!.error).toMatch(/its source holds 0, less than its 300000000000, and nothing is on its way into it/);
    expect(w.bal.get('X')).toBe(0n);
    expect(w.vaults.find((v) => v.id === 'X')!.status).toBe('RETIRED');
  });

  it('a source short of the amount is not cancelled while a transfer is on its way into it', async () => {
    const w = world({
      hot: 0n,
      vaults: [
        { id: 'X', address: 'X', status: 'ROTATING', activeAt: old(40 * 86400_000), replaces: null, balance: 300n * K },
        { id: 'R', address: 'R', status: 'ROTATING', activeAt: old(86400_000), replaces: 'X', balance: 0n },
        { id: 'S', address: 'S', status: 'ACTIVE', activeAt: old(86400_000), replaces: 'R', balance: 0n },
      ],
    });
    // R's own drain is due while X -> R is not yet.
    w.moves.push({ id: 'r-out', network: 'sepolia-fake', fromVault: 'R', toAddress: 'S', toVault: 'S', amount: 50n * K, reason: 'ROTATION', status: 'PROPOSED', readyAt: T0, ref: '0xr', signed: '0xs', unconfirmed: false });
    w.pending.set('R|S|50000000000|0xr', { from: 'R', to: 'S', amount: 50n * K, readyAt: T0 });
    w.moves.push({ id: 'x-in', network: 'sepolia-fake', fromVault: 'X', toAddress: 'R', toVault: 'R', amount: 300n * K, reason: 'ROTATION', status: 'PROPOSED', readyAt: at(DELAY), ref: '0xx', signed: '0xs', unconfirmed: false });
    w.pending.set('X|R|300000000000|0xx', { from: 'X', to: 'R', amount: 300n * K, readyAt: at(DELAY) });
    await w.tick();
    expect(w.cancelled).toEqual([]);
    expect(w.moves.find((m) => m.id === 'r-out')).toEqual(expect.objectContaining({ status: 'PROPOSED', error: 'ERC20InsufficientBalance' }));
    w.advance(DELAY + 1);
    await w.tick();
    expect(w.moves.find((m) => m.id === 'x-in')!.status).toBe('EXECUTED');
    await w.tick(); // R now holds it
    expect(w.moves.find((m) => m.id === 'r-out')!.status).toBe('EXECUTED');
    expect(w.cancelled).toEqual([]);
  });

  it('with owner 0 declared the move cannot be cancelled: it stays PROPOSED, and "reserve move stuck" is logged at most once an hour', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick();
    const first = w.moves[0];
    w.listed.delete('HOT');
    w.declared.add('A');
    const stuck = () => w.log.filter((l) => l === `LOG reserve move stuck: ${first.id} its destination is no longer a destination `).length;
    w.advance(DELAY + 1);
    for (let i = 0; i < 4; i++) { await w.tick(); w.advance(DELAY / 4 - 1); }
    expect(stuck()).toBe(1);
    w.advance(DELAY);
    await w.tick();
    expect(stuck()).toBe(2);
    expect(w.cancelled).toEqual([]);
    expect(w.moves.find((m) => m.id === first.id)).toEqual(expect.objectContaining({ status: 'PROPOSED' }));
    expect(w.moves.find((m) => m.id === first.id)!.cancelling).toBeFalsy();
  });

  it('a cancel whose receipt was lost keeps the move marked; once the id reads spent it is CANCELLED, never EXECUTED', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick();
    const first = w.moves[0];
    w.listed.delete('HOT');
    w.cancels.push('lostLanded');
    w.advance(DELAY + 1);
    await w.tick();
    // The cancel landed but no receipt came back: still counted, and marked as ours.
    expect(w.moves.find((m) => m.id === first.id)).toEqual(expect.objectContaining({ status: 'PROPOSED', cancelling: true, error: 'its destination is no longer a destination' }));
    const executes = w.log.filter((l) => l.startsWith('execute')).length;
    await w.tick();
    // The id is spent, by our own cancel: CANCELLED, not "already-done" EXECUTED.
    expect(w.moves.find((m) => m.id === first.id)).toEqual(expect.objectContaining({ status: 'CANCELLED', cancelling: false, error: 'cancelled by the engine: its destination is no longer a destination' }));
    expect(w.moves.find((m) => m.id === first.id)!.executeTx).toBeUndefined();
    expect(w.log.filter((l) => l.startsWith('execute')).length).toBe(executes);
  });

  it('a lost cancel that never landed is sent again, and a refused second one keeps the mark (the first may still land)', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick();
    const first = w.moves[0];
    w.listed.delete('HOT');
    w.cancels.push('lostNotLanded', 'notSent');
    w.advance(DELAY + 1);
    await w.tick();
    await w.tick();
    expect(w.moves.find((m) => m.id === first.id)).toEqual(expect.objectContaining({ status: 'PROPOSED', cancelling: true }));
    await w.tick();
    expect(w.cancelled).toEqual([first.id]);
    expect(w.moves.find((m) => m.id === first.id)!.status).toBe('CANCELLED');
  });

  it('a first cancel certainly refused leaves an ordinary proposed move, tried again next pass', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick();
    const first = w.moves[0];
    w.listed.delete('HOT');
    w.cancels.push('notSent');
    w.advance(DELAY + 1);
    await w.tick();
    expect(w.moves.find((m) => m.id === first.id)).toEqual(expect.objectContaining({
      status: 'PROPOSED', cancelling: false, error: expect.stringMatching(/^its destination is no longer a destination; its cancel was refused: estimateGas/),
    }));
    await w.tick();
    expect(w.moves.find((m) => m.id === first.id)!.status).toBe('CANCELLED');
  });

  it('an execution whose outcome is unknown is never cancelled', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick();
    w.listed.delete('HOT');
    (w.driver as any).executeMove = async () => { throw new Error('transaction 0xe: no receipt after 600000 ms; outcome unknown'); };
    w.advance(DELAY + 1);
    await w.tick();
    expect(w.cancelled).toEqual([]);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', error: expect.stringMatching(/outcome unknown/) }));
  });
});

describe('DE:M-2: a ROTATING vault is retired only when empty and quiet (PoC B)', () => {
  const v = (x: Partial<VaultState> & { id: string }): VaultState => ({
    status: 'ACTIVE', balance: 0n, activeAt: old(86400_000), replaces: null, pendingOut: 0n, pendingIn: 0n, hasPendingOut: false, ...x,
  });

  it('planReserves does not retire a ROTATING vault with a drain on its way into it', () => {
    const actions = planReserves({
      hot: 50n * K, inflow: 0n, owed: 0n, refillsPending: 0n, now: T0,
      vaults: [
        v({ id: 'X', status: 'ROTATING', balance: 300n * K, pendingOut: 300n * K }),
        v({ id: 'R', status: 'ROTATING', replaces: 'X', balance: 0n, pendingIn: 300n * K }),
        v({ id: 'R2', status: 'ANNOUNCED', replaces: 'R', activeAt: at(86400_000) }),
      ],
    }, DEFAULT_POLICY(U));
    expect(actions).not.toContainEqual({ kind: 'retire', vaultId: 'R' });
  });

  it('end to end: "rotate now" during a rotation keeps the target until the drain into it ran; everything ends in the newest vault', async () => {
    const w = world({
      hot: 0n,
      vaults: [
        { id: 'X', address: 'X', status: 'ROTATING', activeAt: old(40 * 86400_000), replaces: null, balance: 300n * K },
        { id: 'R', address: 'R', status: 'ACTIVE', activeAt: old(1000), replaces: 'X', balance: 0n },
      ],
    });
    await w.tick(); // X -> R proposed (300K), R ACTIVE
    expect(w.moves.filter((m) => m.reason === 'ROTATION')).toHaveLength(1);
    await w.tick({ ...DEFAULT_POLICY(U), rotateAfterMs: 0 }); // the operator presses "rotate now"
    expect(w.vaults.find((x) => x.id === 'R')!.status).toBe('ROTATING');
    await w.tick();
    expect(w.vaults.find((x) => x.id === 'R')!.status).toBe('ROTATING'); // not retired: 300K is on its way in
    expect(w.log).not.toContain('retire R');
    for (let i = 0; i < 6; i++) { w.advance(DELAY + 1); await w.tick(); }
    expect(w.moves.filter((m) => m.status === 'PROPOSED')).toEqual([]);
    expect(w.moves.filter((m) => m.status === 'CANCELLED')).toEqual([]);
    expect(w.vaults.filter((x) => x.status === 'RETIRED').map((x) => x.id).sort()).toEqual(['R', 'X']);
    expect(w.bal.get('X')).toBe(0n);
    expect(w.bal.get('R')).toBe(0n);
    expect(w.bal.get('N1')! + w.bal.get('HOT')!).toBe(300n * K);
  });
});

describe('DE:M-4, DE:L-2: a vault whose co-signer key or cold key is declared is no source, no home, and is replaced', () => {
  it('PoC D: with owner 1 of OLD declared, refills come from NEW, and OLD is replaced instead of picked again', async () => {
    const w = world({
      hot: 0n, owed: 100n * K,
      vaults: [
        { id: 'OLD', address: 'OLD', status: 'ACTIVE', activeAt: old(5 * 86400_000), replaces: null, balance: 400n * K, owner1Declared: true },
        { id: 'NEW', address: 'NEW', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 300n * K },
      ],
    });
    for (let i = 0; i < 5; i++) { w.advance(60_000); await w.tick(); }
    const refills = w.moves.filter((m) => m.reason === 'REFILL');
    expect(refills.length).toBeGreaterThan(0);
    expect(refills.every((m) => m.fromVault === 'NEW')).toBe(true);
    expect(refills.filter((m) => m.status === 'FAILED')).toEqual([]);
    // Replaced, but nothing is drained out of it by the engine: its co-signer can no longer sign (runbook 4.4 ceremony).
    expect(w.vaults.find((v) => v.id === 'OLD')!.status).toBe('ROTATING');
    expect(w.vaults.filter((v) => v.replaces === 'OLD')).toHaveLength(1);
    expect(w.moves.filter((m) => m.fromVault === 'OLD')).toEqual([]);
    expect(w.log.filter((l) => l.includes('vault OLD has owner 1 (the co-signer key) declared compromised'))).toEqual([
      'LOG sepolia-fake: vault OLD has owner 1 (the co-signer key) declared compromised; no refill out of it and nothing into it, and the engine replaces it; the engine cannot drain it: its money needs the runbook §4.4 manual drain (owner 0 and the cold key) ',
    ]);
    w.advance(DELAY + 1);
    await w.tick();
    expect(w.bal.get('HOT')!).toBeGreaterThanOrEqual(100n * K);
  });

  it('PoC D: deposits are never swept into a vault whose owner 1 is declared, even with the most room', async () => {
    const w = world({
      hot: 0n, inflow: 200n * K,
      vaults: [
        { id: 'OLD', address: 'OLD', status: 'ACTIVE', activeAt: old(5 * 86400_000), replaces: null, balance: 0n, owner1Declared: true },
        { id: 'NEW', address: 'NEW', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 450n * K },
      ],
    });
    await w.tick();
    expect(w.log.filter((l) => l.startsWith('sweep OLD'))).toEqual([]);
    expect(w.log).toContain('sweep NEW 50K');
  });

  it('with the cold key of A declared, A is replaced however young, drained into its replacement, and retired', async () => {
    const w = world({
      hot: 15n * K,
      vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 300n * K, owner2Declared: true }],
    });
    await w.tick();
    expect(w.vaults.map((v) => `${v.id}:${v.status}:${v.replaces}`)).toEqual(['A:ROTATING:null', 'N1:ANNOUNCED:A']);
    expect(w.log.filter((l) => l.startsWith('park A'))).toEqual([]);
    for (let i = 0; i < 4; i++) { w.advance(DELAY + 1); await w.tick(); }
    expect(w.moves.filter((m) => m.fromVault === 'A').map((m) => `${m.reason} ${m.status}`)).toEqual(['ROTATION EXECUTED']);
    expect(w.vaults.find((v) => v.id === 'A')!.status).toBe('RETIRED');
    expect(w.bal.get('N1')! + w.bal.get('HOT')!).toBe(315n * K);
  });
});

describe('DE:L-1: the replacement and the old vault\'s ROTATING are one write (PoC E)', () => {
  it('a failed write leaves neither, and the next pass plans the replacement again; the delisted vault is drained and retired', async () => {
    const w = world({
      hot: 0n,
      vaults: [{ id: 'D', address: 'D', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 300n * K }],
    });
    w.listed.delete('D'); // the vault itself declared (runbook 4.2 "A delisted vault with money in it")
    w.failAddVault.next = true;
    await w.tick();
    expect(w.vaults.map((v) => `${v.id}:${v.status}:${v.replaces}`)).toEqual(['D:ACTIVE:null']);
    expect(w.log.some((l) => l.startsWith('LOG sepolia-fake: newVault failed'))).toBe(true);
    await w.tick();
    expect(w.vaults.map((v) => `${v.id}:${v.status}:${v.replaces}`)).toEqual(['D:ROTATING:null', 'N2:ANNOUNCED:D']);
    for (let i = 0; i < 4; i++) { w.advance(DELAY + 1); await w.tick(); }
    expect(w.bal.get('D')).toBe(0n);
    expect(w.vaults.find((v) => v.id === 'D')!.status).toBe('RETIRED');
  });
});

describe('review fix round 1: lines about one move are logged at most once an hour', () => {
  it('"could not run yet" for an execution with an unknown outcome', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick();
    const id = w.moves[0].id;
    (w.driver as any).executeMove = async () => { throw new Error('transaction 0xe: no receipt after 600000 ms; outcome unknown'); };
    w.advance(DELAY + 1);
    const lines = () => w.log.filter((l) => l.startsWith(`LOG sepolia-fake: move ${id} could not run yet`)).length;
    for (let i = 0; i < 4; i++) { await w.tick(); w.advance(DELAY / 4 - 1); }
    expect(lines()).toBe(1);
    w.advance(DELAY);
    await w.tick();
    expect(lines()).toBe(2);
  });

  it('"could not be cancelled" for a cancel refused every time', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [{ id: 'A', address: 'A', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 400n * K }] });
    await w.tick();
    const id = w.moves[0].id;
    w.listed.delete('HOT');
    w.cancels.push(...Array(10).fill('notSent'));
    w.advance(DELAY + 1);
    const lines = () => w.log.filter((l) => l.startsWith(`LOG sepolia-fake: move ${id} could not be cancelled`)).length;
    for (let i = 0; i < 4; i++) { await w.tick(); w.advance(DELAY / 4 - 1); }
    expect(w.cancels.length).toBeLessThan(10); // tried every pass
    expect(lines()).toBe(1);
    w.advance(DELAY);
    await w.tick();
    expect(lines()).toBe(2);
  });
});

describe('review fix round 1: a drain into a vault whose stamped key is declared says where the money ends up', () => {
  const into = (owner1Declared: boolean, owner2Declared: boolean) => {
    const w = world({
      hot: 15n * K,
      vaults: [
        { id: 'X', address: 'X', status: 'ROTATING', activeAt: old(40 * 86400_000), replaces: null, balance: 300n * K },
        { id: 'R', address: 'R', status: 'ACTIVE', activeAt: old(86400_000), replaces: 'X', balance: 0n },
      ],
    });
    return { w, declare: () => { Object.assign(w.vaults.find((v) => v.id === 'R')!, { owner1Declared, owner2Declared }); } };
  };

  it('owner 1 declared: the line names the vault and the runbook §4.4 manual drain, once an hour', async () => {
    const { w, declare } = into(true, false);
    await w.tick(); // X -> R proposed
    const id = w.moves[0].id;
    declare();
    await w.tick();
    await w.tick();
    expect(w.log.filter((l) => l.includes(`move ${id} drains`))).toEqual([
      `LOG sepolia-fake: move ${id} drains 300000000000 into vault R, which has owner 1 (the co-signer key) declared compromised; once it lands, the engine cannot drain it: its money needs the runbook §4.4 manual drain (owner 0 and the cold key) `,
    ]);
  });

  it('only the cold key declared: the line says the engine drains it on', async () => {
    const { w, declare } = into(false, true);
    await w.tick();
    const id = w.moves[0].id;
    declare();
    await w.tick();
    expect(w.log.filter((l) => l.includes(`move ${id} drains`))).toEqual([
      `LOG sepolia-fake: move ${id} drains 300000000000 into vault R, which has owner 2 (the cold key) declared compromised; once it lands, the engine drains it into its replacement (owner 0 and the co-signer still sign; runbook §4.4) `,
    ]);
  });
});

describe('final review I-1: money goes only into vaults stamped with SettlX\'s own pair', () => {
  const foreignLine = (net: string, id: string, o1: string, o2: string, fate: string) =>
    `LOG ${net}: vault ${id} carries stamped keys that are not SettlX's (${o1}, ${o2}): the multisig changed the keys; ${id} takes no sweep, park or drain and is no refill source; ${fate} (runbook §8 KeysChanged, §9.17) `;
  const NOT_OURS = 'the co-signer is none of its owners, so whatever it holds is for a human to move';
  const factoryLine = (net: string, o1: string, o2: string, pairs = '(o1, o2)') =>
    `LOG ${net}: the factory stamps keys that are not SettlX's (${o1}, ${o2}): the multisig changed the keys; no vault is opened until it stamps ${pairs} again (runbook §8, KeysChanged / keys) `;
  const fills = (w: ReturnType<typeof world>) => w.log.filter((l) => /^(sweep|park) /.test(l));

  it('the review\'s scenario: after setKeys to the multisig\'s own pair, a sweep and a park go only into the vault with SettlX\'s keys, and no vault is built with theirs', async () => {
    const net = 'i1-scenario';
    const w = world({
      network: net, hot: 600n * K, inflow: 300n * K,
      vaults: [
        { id: 'GOOD', address: 'GOOD', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 100n * K },
        // Built after the multisig set (A, B), before the engine checked stamped keys: two of its three owners are theirs.
        // Its record says nothing of its owners; the chain is what is read.
        { id: 'BAD', address: 'BAD', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 0n, stamped: ['A', 'B'] },
      ],
    });
    w.factoryKeys.now = ['A', 'B']; // the Safe's setKeys(A, B): KeysChanged pages
    await w.tick();
    // The deposits are swept and the excess float parked, all into GOOD: BAD had the most room, and got nothing.
    expect(fills(w)).toEqual(['sweep GOOD 300K', 'park GOOD 100K']);
    expect(w.bal.get('BAD')).toBe(0n);
    expect(w.bal.get('GOOD')).toBe(500n * K);
    // No vault was built while the factory stamps their pair: not the replacement BAD is due, not one for the homeless float.
    expect(w.log.filter((l) => l.startsWith('create '))).toEqual([]);
    expect(w.vaults.map((v) => `${v.id}:${v.status}`)).toEqual(['GOOD:ACTIVE', 'BAD:ACTIVE']);
    expect(w.log.filter((l) => l.includes('carries stamped keys'))).toEqual([foreignLine(net, 'BAD', 'A', 'B', NOT_OURS)]);
    expect(w.log.filter((l) => l.includes('the factory stamps'))).toEqual([factoryLine(net, 'A', 'B')]);

    // Every pass plans the same and sends nothing into BAD; each line comes back once an hour, not every pass.
    for (let i = 0; i < 3; i++) { w.advance(60_000); await w.tick(); }
    expect(w.log.filter((l) => /^(sweep|park) BAD/.test(l))).toEqual([]);
    expect(w.log.filter((l) => l.includes('carries stamped keys'))).toHaveLength(1);
    expect(w.log.filter((l) => l.includes('the factory stamps'))).toHaveLength(1);
    w.advance(3600_000);
    await w.tick();
    expect(w.log.filter((l) => l.includes('carries stamped keys'))).toHaveLength(2);
    expect(w.log.filter((l) => l.includes('the factory stamps'))).toHaveLength(2);
    expect(w.moves.filter((m) => m.toVault === 'BAD' || m.fromVault === 'BAD')).toEqual([]);

    // Once the factory stamps SettlX's pair again, vaults with it are built and take the float; BAD is replaced and, empty, retired.
    w.factoryKeys.now = ['o1', 'o2'];
    await w.tick();
    expect(w.log.filter((l) => l.startsWith('create '))).toEqual(['create N1 [o1, o2]', 'create N2 [o1, o2]']);
    for (let i = 0; i < 2; i++) { w.advance(60_000); await w.tick(); }
    expect(w.vaults.find((v) => v.id === 'BAD')!.status).toBe('RETIRED');
    expect(fills(w).filter((l) => /^park N\d/.test(l)).length).toBeGreaterThan(0);
    expect(fills(w).filter((l) => / BAD /.test(l))).toEqual([]);
    expect(w.bal.get('BAD')).toBe(0n);
  });

  it('a vault whose keys changed while it was being built is recorded QUARANTINED, and no plan ever touches it', async () => {
    const net = 'i1-race';
    const w = world({ network: net, hot: 15n * K, inflow: 300n * K, vaults: [] });
    w.factoryKeys.duringBuild = ['A', 'B']; // setKeys lands between the driver's check and the build
    await w.tick();
    expect(w.vaults.map((v) => `${v.id}:${v.status}:${v.replaces}`)).toEqual(['N1:QUARANTINED:null']);
    expect(w.log).toContain(`LOG ${net}: vault N1 carries stamped keys that are not SettlX's (A, B): the multisig changed the keys; N1 was just built with them and is recorded QUARANTINED: no plan touches it, and it is left for a human (runbook §8 KeysChanged, §9.17) `);
    // It counts as no vault on its way: a vault with SettlX's pair is opened for the deposits, and only it takes them.
    for (let i = 0; i < 3; i++) { w.advance(60_000); await w.tick(); }
    expect(w.vaults.map((v) => `${v.id}:${v.status}`)).toEqual(['N1:QUARANTINED', 'N2:ACTIVE']);
    expect(fills(w)).toEqual(['sweep N2 300K']);
    expect(w.bal.get('N1')).toBe(0n);
    expect(w.moves.filter((m) => m.toVault === 'N1' || m.fromVault === 'N1')).toEqual([]);
  });

  it('a vault whose owner 1 is still the co-signer (the cold key replaced, runbook §4.4) is no refill source and takes nothing, but is replaced, drained and retired', async () => {
    const net = 'i1-cold';
    const w = world({
      network: net, hot: 15n * K, owed: 100n * K,
      vaults: [{ id: 'OLD', address: 'OLD', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 300n * K, stamped: ['o1', 'oldCold'] }],
    });
    await w.tick();
    expect(w.vaults.map((v) => `${v.id}:${v.status}:${v.replaces}`)).toEqual(['OLD:ROTATING:null', 'N1:ANNOUNCED:OLD']);
    expect(w.log).toContain(foreignLine(net, 'OLD', 'o1', 'oldCold', 'its owner 1 is still the co-signer, so the engine replaces it and empties it'));
    for (let i = 0; i < 4; i++) { w.advance(DELAY + 1); await w.tick(); }
    expect(w.moves.filter((m) => m.fromVault === 'OLD').map((m) => `${m.reason} ${m.status}`)).toEqual(['ROTATION EXECUTED']);
    expect(w.moves.filter((m) => m.toVault === 'OLD')).toEqual([]);
    expect(w.vaults.find((v) => v.id === 'OLD')!.status).toBe('RETIRED');
    expect(w.bal.get('N1')! + w.bal.get('HOT')!).toBe(315n * K);
  });

  it('during a planned co-signer replacement (runbook §4.9) the next pair is SettlX\'s; any other pair the multisig sets opens nothing', async () => {
    const net = 'i1-next';
    const w = world({
      network: net, hot: 15n * K, expected: { cosigner: 'o1', cold: 'o2', nextCosigner: 'n1' },
      vaults: [{ id: 'OLD', address: 'OLD', status: 'ACTIVE', activeAt: old(40 * 86400_000), replaces: null, balance: 300n * K }],
    });
    w.factoryKeys.now = ['n1', 'o2']; // step 3: the next pair is stamped
    await w.tick();
    expect(w.vaults.map((v) => `${v.id}:${v.status}:${v.replaces}`)).toEqual(['OLD:ROTATING:null', 'N1:ANNOUNCED:OLD']);
    for (let i = 0; i < 4; i++) { w.advance(DELAY + 1); await w.tick(); }
    expect(w.vaults.find((v) => v.id === 'OLD')!.status).toBe('RETIRED');
    expect(w.log.filter((l) => l.includes('carries stamped keys'))).toEqual([]);
    // Mid-window the multisig stamps a pair of its own: the deposits go into N1 as far as it has room, and no vault is built.
    w.factoryKeys.now = ['A', 'o2'];
    (w.driver as any).inflowBalance = async () => 900n * K;
    w.advance(60_000);
    await w.tick();
    expect(fills(w).every((l) => l.startsWith('sweep N1 ') || l.startsWith('park N1 '))).toBe(true);
    expect(fills(w).some((l) => l.startsWith('sweep N1 '))).toBe(true);
    expect(w.log.filter((l) => l.startsWith('create '))).toEqual(['create N1 [n1, o2]']);
    expect(w.log.filter((l) => l.includes('the factory stamps'))).toEqual([
      factoryLine(net, 'A', 'o2', '(o1, o2), or (n1, o2) while the co-signer is replaced'),
    ]);
  });
});

describe('reserves the engine cannot move are said to be at risk, once an hour per network, and counted as no reserve', () => {
  const atRiskLines = (w: ReturnType<typeof world>) => w.log.filter((l) => l.includes('sits in vaults SettlX cannot move'));

  it('a QUARANTINED vault and a foreign one are named with their total; the line comes back hourly, not every pass', async () => {
    const net = 'at-risk-hourly';
    const w = world({
      network: net, hot: 15n * K,
      vaults: [
        { id: 'GOOD', address: 'GOOD', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 100n * K },
        { id: 'Q', address: 'Q', status: 'QUARANTINED', activeAt: old(86400_000), replaces: null, balance: 40n * K, stamped: ['A', 'B'] },
        { id: 'F', address: 'F', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 10n * K, stamped: ['A', 'B'] },
      ],
    });
    await w.tick();
    expect(atRiskLines(w)).toEqual([
      `LOG reserves: ${net}: 50000.0 sits in vaults SettlX cannot move (F, Q): it is not counted as held; unless the engine drains it into a vault of its own, it is a loss to make good (runbook §9.18) `,
    ]);
    for (let i = 0; i < 3; i++) { w.advance(60_000); await w.tick(); }
    expect(atRiskLines(w)).toHaveLength(1);
    w.advance(3600_000);
    await w.tick();
    expect(atRiskLines(w)).toHaveLength(2);
  });

  it('a vault that newly is at risk says so at once, even within the hour; an unchanged set does not repeat', async () => {
    const net = 'at-risk-new';
    const w = world({
      network: net, hot: 15n * K,
      vaults: [
        { id: 'GOOD', address: 'GOOD', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 100n * K },
        { id: 'Q', address: 'Q', status: 'QUARANTINED', activeAt: old(86400_000), replaces: null, balance: 40n * K, stamped: ['A', 'B'] },
      ],
    });
    await w.tick();
    expect(atRiskLines(w)).toHaveLength(1);
    // The multisig's keys land on GOOD's neighbour a minute later: a new id, so a new line naming both.
    w.vaults.push({ id: 'F', address: 'F', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, stamped: ['A', 'B'] } as any);
    w.bal.set('F', 10n * K);
    w.stampedOf.set('F', ['A', 'B']);
    w.advance(60_000);
    await w.tick();
    expect(atRiskLines(w)).toHaveLength(2);
    expect(atRiskLines(w)[1]).toContain('50000.0 sits in vaults SettlX cannot move (F, Q)');
    w.advance(60_000);
    await w.tick();
    expect(atRiskLines(w)).toHaveLength(2);
  });

  it('no line while every vault is SettlX\'s, and none for an empty QUARANTINED vault', async () => {
    const net = 'at-risk-none';
    const w = world({
      network: net, hot: 15n * K,
      vaults: [
        { id: 'GOOD', address: 'GOOD', status: 'ACTIVE', activeAt: old(86400_000), replaces: null, balance: 100n * K },
        { id: 'Q', address: 'Q', status: 'QUARANTINED', activeAt: old(86400_000), replaces: null, balance: 0n, stamped: ['A', 'B'] },
      ],
    });
    await w.tick();
    expect(atRiskLines(w)).toEqual([]);
  });

  it('the gate is per network: another rail with money at risk logs its own line in the same hour', async () => {
    const mk = (network: string) => world({
      network, hot: 15n * K,
      vaults: [{ id: 'Q', address: 'Q', status: 'QUARANTINED', activeAt: old(86400_000), replaces: null, balance: 1n * K, stamped: ['A', 'B'] }],
    });
    const [a, b] = [mk('at-risk-net-a'), mk('at-risk-net-b')];
    await a.tick();
    await b.tick();
    expect(atRiskLines(a)).toHaveLength(1);
    expect(atRiskLines(b)).toHaveLength(1);
  });

  it('a QUARANTINED vault whose balance cannot be read is said so, not guessed at, and does not stop the pass', async () => {
    const net = 'at-risk-read';
    const w = world({
      network: net, hot: 15n * K,
      vaults: [{ id: 'Q', address: 'Q', status: 'QUARANTINED', activeAt: old(86400_000), replaces: null, balance: 5n * K, stamped: ['A', 'B'] }],
    });
    (w.driver as any).vaultBalance = async () => { throw new Error('rpc blip'); };
    await expect(w.tick()).resolves.toBeDefined();
    expect(atRiskLines(w)).toEqual([]);
    expect(w.log.filter((l) => l.includes('could not read the balance of a QUARANTINED vault'))).toHaveLength(1);
  });
});
