import { CANCELLING, PASS_LOCK_NAMESPACE, reserveReport, reserveStore, sumByMovable, UNCONFIRMED, vaultHoldings, withPassLock, type PassLockConn } from '.';

/** The store over a fake repository: what lands in rail_vault_moves, and how it reads back. */
function fakeRepo() {
  const rows: any[] = [];
  return {
    rows,
    repo: {
      addRailVaultMove: async (m: any) => { rows.push({ ...m }); },
      setRailVaultMove: async (id: string, patch: any) => { Object.assign(rows.find((r) => r.id === id), patch); },
      railVaultMoves: async (_n: string, status?: string) => rows.filter((r) => !status || r.status === status),
    } as any,
  };
}

const move = { id: 'm', network: 'n', fromVault: 'v', toAddress: 'HOT', toVault: null, amount: 5n, reason: 'REFILL' as const, readyAt: new Date(1), ref: '0x01', signed: null };

test('an unconfirmed move is kept in the error column, with no new column, and reads back as unconfirmed', async () => {
  const f = fakeRepo();
  const s = reserveStore(f.repo);
  await s.addMove({ ...move, unconfirmed: true });
  expect(f.rows[0]).toEqual(expect.objectContaining({ amount: '5', status: 'PROPOSED', error: `${UNCONFIRMED}proposing` }));
  expect(f.rows[0]).not.toHaveProperty('unconfirmed');
  expect((await s.moves('n', 'PROPOSED'))[0].unconfirmed).toBe(true);

  // An unknown outcome keeps the mark and says why.
  await s.setMove('m', { unconfirmed: true, error: 'rpc timeout' });
  expect(f.rows[0].error).toBe(`${UNCONFIRMED}rpc timeout`);
  expect((await s.moves('n', 'PROPOSED'))[0].unconfirmed).toBe(true);

  // Confirmed: the mark goes, and so does the error.
  await s.setMove('m', { unconfirmed: false, readyAt: new Date(2), error: null });
  expect(f.rows[0].error).toBeNull();
  expect((await s.moves('n', 'PROPOSED'))[0]).toEqual(expect.objectContaining({ unconfirmed: false, readyAt: new Date(2) }));
});

test('an execution error on a confirmed move is not mistaken for the mark', async () => {
  const f = fakeRepo();
  const s = reserveStore(f.repo);
  await s.addMove({ ...move, unconfirmed: false });
  expect(f.rows[0].error).toBeNull();
  await s.setMove('m', { error: 'not ready' });
  expect((await s.moves('n', 'PROPOSED'))[0].unconfirmed).toBe(false);
  // Failed for good: unmarked, with its reason.
  await s.setMove('m', { unconfirmed: false, status: 'FAILED', error: 'never reached the chain' });
  expect(f.rows[0]).toEqual(expect.objectContaining({ status: 'FAILED', error: 'never reached the chain' }));
});

describe('withPassLock: the Postgres session advisory lock of a rail\'s reserves pass', () => {
  /** One reserved connection that records its queries; `locked` is what pg_try_advisory_lock answers. */
  function conn(locked: boolean, unlockFails = false) {
    const calls: string[] = [];
    const c = Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const q = strings.join('$').replace(/\s+/g, ' ').trim();
      calls.push(`${q} [${values.join(',')}]`);
      if (q.includes('pg_try_advisory_lock')) return [{ locked }];
      if (unlockFails) throw new Error('connection terminated');
      return [{ unlocked: true }];
    }, { release: () => { calls.push('release'); } }) as PassLockConn;
    let reserved = 0;
    return { calls, sql: { reserve: async () => { reserved++; return c; } }, reserved: () => reserved };
  }

  it('takes the lock, runs the pass, and unlocks on the same reserved connection before releasing it', async () => {
    const k = conn(true);
    const r = await withPassLock(k.sql, 'ethereum-sepolia', async () => { k.calls.push('pass'); return 7; });
    expect(r).toEqual({ ran: true, value: 7 });
    expect(k.reserved()).toBe(1);
    expect(k.calls).toEqual([
      `SELECT pg_try_advisory_lock(hashtext($::text)) AS locked [${PASS_LOCK_NAMESPACE}ethereum-sepolia]`,
      'pass',
      `SELECT pg_advisory_unlock(hashtext($::text)) AS unlocked [${PASS_LOCK_NAMESPACE}ethereum-sepolia]`,
      'release',
    ]);
  });

  it('held by another pass: the pass does not run, nothing is unlocked, and the connection goes back', async () => {
    const k = conn(false);
    let ran = false;
    expect(await withPassLock(k.sql, 'stellar-testnet', async () => { ran = true; })).toEqual({ ran: false });
    expect(ran).toBe(false);
    expect(k.calls).toEqual([`SELECT pg_try_advisory_lock(hashtext($::text)) AS locked [${PASS_LOCK_NAMESPACE}stellar-testnet]`, 'release']);
  });

  it('a pass that throws still unlocks and releases, and its error is the one thrown', async () => {
    const k = conn(true);
    await expect(withPassLock(k.sql, 'n', async () => { throw new Error('rpc down'); })).rejects.toThrow('rpc down');
    expect(k.calls.slice(-2)).toEqual([`SELECT pg_advisory_unlock(hashtext($::text)) AS unlocked [${PASS_LOCK_NAMESPACE}n]`, 'release']);
  });

  it('an unlock that fails still releases the connection', async () => {
    const k = conn(true, true);
    await expect(withPassLock(k.sql, 'n', async () => 1)).rejects.toThrow('connection terminated');
    expect(k.calls[k.calls.length - 1]).toBe('release');
  });
});

test('a move the engine is cancelling is marked in the error column, reads back with its cause, and the mark goes with the status', async () => {
  const f = fakeRepo();
  const s = reserveStore(f.repo);
  await s.addMove({ ...move, unconfirmed: false });
  await s.setMove('m', { cancelling: true, error: 'its destination is no longer a destination' });
  expect(f.rows[0].error).toBe(`${CANCELLING}its destination is no longer a destination`);
  expect(f.rows[0]).not.toHaveProperty('cancelling');
  expect((await s.moves('n', 'PROPOSED'))[0]).toEqual(expect.objectContaining({
    cancelling: true, unconfirmed: false, error: 'its destination is no longer a destination',
  }));
  await s.setMove('m', { cancelling: false, status: 'CANCELLED', error: 'cancelled by the engine: its destination is no longer a destination' });
  expect(f.rows[0]).toEqual(expect.objectContaining({ status: 'CANCELLED', error: 'cancelled by the engine: its destination is no longer a destination' }));
  expect((await s.moves('n', 'CANCELLED'))[0]).toEqual(expect.objectContaining({ cancelling: false, unconfirmed: false }));
});

describe('reserveReport: what the engine could move is held, what it could not is at risk', () => {
  const U = 1_000_000n;
  const ours: [string, string] = ['o1', 'o2'];
  const t0 = new Date('2026-11-26T12:00:00Z');
  const row = (id: string, status: string) => ({ id, address: id, status, owners: ['o0', 'o1', 'o2'], activeAt: t0, createdAt: t0, retiredAt: null, replaces: null });

  /** A driver whose vaults hold `balances` and whose chain stamps `stamped` (SettlX's pair unless set), over a repo with `rows`. */
  function setup(opts: { hot: bigint; inflow?: bigint; owed?: bigint; backing: bigint; rows: any[]; balances: Record<string, bigint>; stamped?: Record<string, [string, string] | Error> }) {
    const driver: any = {
      network: 'report-net', expectedKeys: { cosigner: 'o1', cold: 'o2' }, hotAddress: () => 'HOT',
      hotBalance: async () => opts.hot, inflowBalance: async () => opts.inflow ?? 0n,
      vaultBalance: async (a: string) => opts.balances[a] ?? 0n,
      stampedKeys: async (v: { id: string }) => { const s = opts.stamped?.[v.id] ?? ours; if (s instanceof Error) throw s; return s; },
    };
    const repo: any = {
      railVaults: async () => opts.rows, railVaultMoves: async () => [], railOwed: async () => opts.owed ?? 0n,
    };
    return { report: async () => (await reserveReport(repo, 6, async () => opts.backing, { drivers: [driver] }))[0] };
  }

  it('an ours vault with 100, a QUARANTINED one with 40 and a foreign one with 10, 130 to cover: only the 100 is held, the 50 is at risk', async () => {
    const w = setup({
      hot: 20n * U, inflow: 5n * U, backing: 130n * U,
      rows: [row('GOOD', 'ACTIVE'), row('Q', 'QUARANTINED'), row('F', 'ACTIVE')],
      balances: { GOOD: 100n * U, Q: 40n * U, F: 10n * U },
      stamped: { F: ['A', 'B'] },
    });
    const r = await w.report();
    expect(r.vaults.map((v) => [v.id, v.movable, v.balance])).toEqual([['GOOD', true, 100n * U], ['Q', false, 40n * U], ['F', false, 10n * U]]);
    expect(r.held).toBe(125n * U); // hot + inflow + 100
    expect(r.atRisk).toBe(50n * U);
    // hot + inflow is 25, under 30: the 50 at risk does not close the gap, however much sits there.
    expect(r.covered).toBe(false);
    expect(r.shortfall).toBe(5n * U);
  });

  it('is covered once hot + inflow reaches the rest, and the at-risk money is still reported', async () => {
    const w = setup({
      hot: 20n * U, inflow: 10n * U, backing: 130n * U,
      rows: [row('GOOD', 'ACTIVE'), row('Q', 'QUARANTINED'), row('F', 'ACTIVE')],
      balances: { GOOD: 100n * U, Q: 40n * U, F: 10n * U }, stamped: { F: ['A', 'B'] },
    });
    expect(await w.report()).toEqual(expect.objectContaining({ held: 130n * U, atRisk: 50n * U, covered: true, shortfall: 0n }));
  });

  it('what is owed counts like what is backed, and a pair that cannot be read is not movable', async () => {
    const w = setup({
      hot: 0n, owed: 30n * U, backing: 70n * U,
      rows: [row('GOOD', 'ACTIVE'), row('U', 'ROTATING')],
      balances: { GOOD: 90n * U, U: 25n * U }, stamped: { U: new Error('rpc down') },
    });
    const r = await w.report();
    expect(r.vaults.find((v) => v.id === 'U')!.movable).toBe(false);
    expect(r).toEqual(expect.objectContaining({ held: 90n * U, atRisk: 25n * U, covered: false, shortfall: 10n * U }));
  });

  it('with no at-risk vault the numbers are today\'s: held is everything, nothing is at risk or short', async () => {
    const w = setup({
      hot: 20n * U, inflow: 5n * U, backing: 100n * U, owed: 10n * U,
      rows: [row('A', 'ACTIVE'), row('B', 'ANNOUNCED'), row('R', 'RETIRED')],
      balances: { A: 60n * U, B: 25n * U, R: 999n * U },
    });
    const r = await w.report();
    expect(r.vaults.map((v) => [v.id, v.movable, v.balance])).toEqual([['A', true, 60n * U], ['B', true, 25n * U], ['R', false, 0n]]);
    expect(r).toEqual(expect.objectContaining({ held: 110n * U, atRisk: 0n, covered: true, shortfall: 0n }));
  });

  it('the hot target counts the vaults the engine can move, not a foreign one', async () => {
    // 5% of (hot + movable) = 5% of 1000 = 50, not of the 100000 a foreign vault also holds.
    const w = setup({
      hot: 0n, backing: 0n, rows: [row('GOOD', 'ACTIVE'), row('F', 'ACTIVE')],
      balances: { GOOD: 1000n * U, F: 100_000n * U }, stamped: { F: ['A', 'B'] },
    });
    expect((await w.report()).hot.target).toBe(50n * U);
  });
});

describe('vaultHoldings: the one count of what a rail\'s vaults hold, shared by the report, the rail limits and the rails map', () => {
  const t0 = new Date(0);
  const v = (id: string, status: string) => ({ id, address: id, status, activeAt: t0, replaces: null });
  const driver = (stamped: Record<string, [string, string]>, reads: string[]): any => ({
    expectedKeys: { cosigner: 'o1', cold: 'o2' },
    vaultBalance: async (a: string) => ({ A: 5n, Q: 7n, F: 11n, R: 13n } as Record<string, bigint>)[a] ?? 0n,
    stampedKeys: async (x: { id: string }) => { reads.push(x.id); return stamped[x.id] ?? ['o1', 'o2']; },
  });

  it('a foreign or QUARANTINED vault is not movable, so its balance is in no movable sum (capacity, held, inVaults); a RETIRED one is not read', async () => {
    const reads: string[] = [];
    const h = await vaultHoldings(driver({ F: ['x', 'y'] }, reads), [v('A', 'ACTIVE'), v('Q', 'QUARANTINED'), v('F', 'ROTATING'), v('R', 'RETIRED')]);
    expect(h.map((x) => [x.id, x.movable, x.balance])).toEqual([['A', true, 5n], ['Q', false, 7n], ['F', false, 11n], ['R', false, 0n]]);
    expect(h.filter((x) => x.movable).reduce((t, x) => t + x.balance, 0n)).toBe(5n);
    expect(h.filter((x) => !x.movable).reduce((t, x) => t + x.balance, 0n)).toBe(18n);
    // Neither a QUARANTINED nor a RETIRED vault's keys are read: neither could be movable.
    expect(reads).toEqual(['A', 'F']);
  });
});

describe('a vault whose stamped keys cannot be read', () => {
  const t0 = new Date(0);
  const v = (id: string) => ({ id, address: id, status: 'ACTIVE', activeAt: t0, replaces: null });
  const broken = (network: string): any => ({
    network, expectedKeys: { cosigner: 'o1', cold: 'o2' }, vaultBalance: async () => 9n,
    stampedKeys: async () => { throw new Error('rpc blip'); },
  });

  it('is flagged unreadable, and counted at risk, not held', async () => {
    const h = await vaultHoldings(broken('unread-flag'), [v('U')]);
    expect(h).toEqual([expect.objectContaining({ id: 'U', movable: false, unreadable: true, balance: 9n })]);
    expect(sumByMovable(h)).toEqual({ movable: 0n, atRisk: 9n });
  });

  it('is logged at most once an hour per vault, whoever polls', async () => {
    const lines: string[] = [];
    const log = (m: string) => { lines.push(m); };
    const d = broken('unread-hourly');
    const t0 = new Date('2026-11-26T12:00:00Z');
    await vaultHoldings(d, [v('U'), v('W')], log, t0);
    await vaultHoldings(d, [v('U'), v('W')], log, new Date(t0.getTime() + 60_000));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^unread-hourly: vault U: could not read its stamped keys; its balance is counted as at risk/);
    await vaultHoldings(d, [v('U')], log, new Date(t0.getTime() + 3600_000));
    expect(lines).toHaveLength(3);
  });

  it('a vault that reads fine is not flagged', async () => {
    const d: any = { network: 'unread-ok', expectedKeys: { cosigner: 'o1', cold: 'o2' }, vaultBalance: async () => 1n, stampedKeys: async () => ['o1', 'o2'] };
    expect((await vaultHoldings(d, [v('A')]))[0]).toEqual(expect.objectContaining({ movable: true, unreadable: false }));
  });
});

describe('sumByMovable: the one split every route uses', () => {
  it('movable balances and the rest (at risk) are summed apart', () => {
    expect(sumByMovable([{ balance: 5n, movable: true }, { balance: 7n, movable: false }, { balance: 11n, movable: true }, { balance: 13n, movable: false }]))
      .toEqual({ movable: 16n, atRisk: 20n });
    expect(sumByMovable([])).toEqual({ movable: 0n, atRisk: 0n });
  });
});
