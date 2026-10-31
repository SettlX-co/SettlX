/**
 * The reserve runner and planner against a small fake chain: balances per
 * address, pending transfers by id, a spent set, and the registry's listing
 * and declarations. Execution moves balances and refuses what the contract
 * refuses (not pending, not a destination, balance too low). These are the
 * rr2 review's runner PoCs (audit DE:M-1 to M-4, L-1), turned around: each
 * now shows the defect gone.
 */
import { NotSent } from '../outcome';
import { CosignerRefused } from './cosigner';
import { reservesPass, type PassLockSql } from './index';
import { DEFAULT_POLICY, planReserves, type VaultState } from './plan';
import { reservesTick, type Finding, type MoveRow, type ReserveDriver, type ReserveStore, type VaultRow } from './runner';

const U = 1_000_000n;
const K = 1_000n * U;
const T0 = new Date('2026-11-26T12:00:00Z');
const DELAY = 3600_000;
const at = (ms: number) => new Date(T0.getTime() + ms);
const old = (ms: number) => new Date(T0.getTime() - ms);

type Row = VaultRow & { owner1Declared?: boolean };

function world(init: { hot: bigint; owed?: bigint; inflow?: bigint; vaults: Array<Row & { balance: bigint }>; slow?: boolean }) {
  const bal = new Map<string, bigint>([['HOT', init.hot]]);
  for (const v of init.vaults) bal.set(v.address, v.balance);
  const vaults: Row[] = init.vaults.map(({ balance: _b, ...v }) => ({ ...v }));
  const listed = new Set<string>(['HOT', ...vaults.map((v) => v.address)]);
  const pending = new Map<string, { from: string; to: string; amount: bigint; readyAt: Date }>();
  const spent = new Set<string>();
  const moves: Array<MoveRow & { network: string; error?: string | null; executeTx?: string }> = [];
  const log: string[] = [];
  let clock = T0;
  let inflow = init.inflow ?? 0n;
  let n = 0;
  const yieldNow = () => new Promise<void>((r) => setImmediate(r));
  const maybeSlow = async () => { if (init.slow) { await yieldNow(); await yieldNow(); } };
  const idOf = (from: string, to: string, amount: bigint, ref: string) => `${from}|${to}|${amount}|${ref}`;
  const driver: ReserveDriver = {
    network: 'sepolia-fake', oneOutflowPerVault: false, proposalWindowMs: 3600_000, keepsCosignature: true,
    serverKeyDeclared: async () => { await maybeSlow(); return false; },
    cosignerKeyDeclared: async (v) => !!vaults.find((x) => x.id === v.id)?.owner1Declared,
    vaultListed: async (v) => { await maybeSlow(); return listed.has(v.address); },
    destinationState: async (to) => (listed.has(to) ? 'listed' : 'unlisted'),
    hotAddress: () => 'HOT',
    hotBalance: async () => bal.get('HOT') ?? 0n,
    inflowBalance: async () => inflow,
    vaultBalance: async (a) => { await maybeSlow(); return bal.get(a) ?? 0n; },
    createVault: async () => { const a = `N${++n}`; listed.add(a); bal.set(a, 0n); return { address: a, owners: ['o0', 'o1', 'o2'], serverSecret: 's', activeAt: clock }; },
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
    retire: async (v) => {
      if ((bal.get(v.address) ?? 0n) !== 0n) throw new Error('not empty');
      listed.delete(v.address); log.push(`retire ${v.address}`);
    },
  };
  const store: ReserveStore = {
    vaults: async () => vaults.map((v) => ({ ...v })),
    moves: async (_n, status) => moves.filter((m) => m.status === status).map((m) => ({ ...m })),
    serverSecret: async () => 's',
    addVault: async (v) => { vaults.push({ id: v.address, address: v.address, status: 'ANNOUNCED', activeAt: v.activeAt, replaces: v.replaces }); return v.address; },
    setVaultStatus: async (id, status) => { vaults.find((v) => v.id === id)!.status = status; },
    deleteVaultKeys: async () => {},
    addMove: async (m) => { moves.push({ ...m, status: 'PROPOSED' }); },
    setMove: async (id, patch) => { Object.assign(moves.find((m) => m.id === id)!, patch); },
    owed: async () => init.owed ?? 0n,
  };
  const tick = (policy = DEFAULT_POLICY(U)) => reservesTick(driver, store, policy, (m, x) => log.push(`LOG ${m} ${x ?? ''}`), clock);
  return {
    driver, store, bal, vaults, moves, pending, spent, listed, log, tick,
    advance: (ms: number) => { clock = new Date(clock.getTime() + ms); },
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
    expect(w.bal.get('R')! + w.bal.get('HOT')!).toBe(300n * K); // R refills the hot wallet to its target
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
