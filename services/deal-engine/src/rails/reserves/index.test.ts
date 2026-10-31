import { CANCELLING, PASS_LOCK_NAMESPACE, reserveStore, UNCONFIRMED, withPassLock, type PassLockConn } from '.';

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
