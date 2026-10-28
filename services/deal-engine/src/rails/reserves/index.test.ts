import { reserveStore, UNCONFIRMED } from '.';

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
