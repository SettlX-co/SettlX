import { NotSent } from '../outcome';
import { DEFAULT_POLICY } from './plan';
import { reservesTick, type Finding, type MoveRow, type ReserveDriver, type ReserveStore, type VaultRow } from './runner';

const U = 1_000_000n;
const K = 1_000n * U;
const now = new Date('2026-11-26T12:00:00Z');
const WINDOW = 600_000;
const at = (ms: number) => new Date(now.getTime() + ms);

function world(opts: {
  hot: bigint; vaults: Array<VaultRow & { balance: bigint }>; owed?: bigint;
  /** How proposing ends: confirmed, certainly not sent, or with the outcome unknown. */
  propose?: 'ok' | 'notSent' | 'unknown';
  /** What the chain says about a proposal whose outcome was unknown. */
  found?: (m: MoveRow) => Finding;
  /** Retiring on the chain fails. */
  retireFails?: boolean;
}) {
  const calls: string[] = [];
  const vaults = opts.vaults.map((v) => ({ ...v }));
  const moves: Array<MoveRow & { network: string; proposeTx?: string; executeTx?: string; error?: string | null }> = [];
  const proposed: Array<{ vault: string; serverSecret: string; to: string; amount: bigint; ref: string; reason: MoveRow['reason']; notAfter?: Date; recorded: MoveRow }> = [];
  const added: Array<{ address: string; owners: string[]; serverSecret: string }> = [];
  let n = 0;
  const driver: ReserveDriver = {
    network: 'test', oneOutflowPerVault: false, proposalWindowMs: WINDOW,
    hotAddress: () => 'HOT', hotBalance: async () => opts.hot, inflowBalance: async () => 0n,
    vaultBalance: async (a) => vaults.find((v) => v.address === a)?.balance ?? 0n,
    createVault: async () => { calls.push('createVault'); return { address: `V${++n}`, owners: ['a', 'b', 'c'], serverSecret: 's0', activeAt: now }; },
    sweep: async () => { calls.push('sweep'); return 'tx'; },
    park: async (v, amount) => { calls.push(`park ${v} ${amount / K}K`); return 'tx'; },
    proposeMove: async (v, serverSecret, to, amount, ref, reason, notAfter) => {
      proposed.push({ vault: v.id, serverSecret, to, amount, ref, reason, notAfter, recorded: { ...moves[moves.length - 1] } });
      calls.push(`propose ${v.address}->${to} ${amount / K}K (recorded: ${moves.length})`);
      if (opts.propose === 'notSent') throw new NotSent('co-signer refused: above the per-move limit');
      if (opts.propose === 'unknown') throw new Error('rpc timeout while waiting for the receipt');
      return { readyAt: at(3600_000), signed: 'id-ok', tx: '0xtx' };
    },
    findProposal: async (_v, m) => { calls.push(`find ${m.id}`); return opts.found ? opts.found(m) : { state: 'absent' }; },
    executeMove: async (_v, m) => { calls.push(`execute ${m.id}`); return 'exec'; },
    retire: async (v) => { calls.push(`retire ${v.address}`); if (opts.retireFails) throw new Error('rpc down'); },
  };
  const store: ReserveStore = {
    vaults: async () => vaults,
    moves: async (_n, status) => moves.filter((m) => m.status === status),
    serverSecret: async () => 's0',
    addVault: async (v) => { added.push({ address: v.address, owners: v.owners, serverSecret: v.serverSecret }); vaults.push({ id: v.address, address: v.address, status: 'ANNOUNCED', activeAt: v.activeAt, replaces: v.replaces, balance: 0n }); return v.address; },
    setVaultStatus: async (id, status) => { calls.push(`status ${id} ${status}`); vaults.find((v) => v.id === id)!.status = status; },
    deleteVaultKeys: async (id) => { calls.push(`deleteKeys ${id}`); },
    addMove: async (m) => { moves.push({ ...m, status: 'PROPOSED' }); },
    setMove: async (id, patch) => { Object.assign(moves.find((m) => m.id === id)!, patch); },
    owed: async () => opts.owed ?? 0n,
  };
  return { driver, store, calls, vaults, moves, proposed, added };
}

const vault = (id: string, balance: bigint, over: Partial<VaultRow> = {}) =>
  ({ id, address: id, status: 'ACTIVE' as const, activeAt: new Date(now.getTime() - 86_400_000), replaces: null, balance, ...over });

const refillWorld = (o: Partial<Parameters<typeof world>[0]> = {}) => world({ hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K)], ...o });
const tick = (w: ReturnType<typeof world>, when = now) => reservesTick(w.driver, w.store, DEFAULT_POLICY(U), () => {}, when);

describe('carrying out the reserve plan', () => {
  it('records a transfer out as unconfirmed before proposing it, with a deadline the driver is told', async () => {
    const w = refillWorld();
    await tick(w);
    expect(w.calls[0]).toMatch(/propose A->HOT .* \(recorded: 1\)/);
    expect(w.proposed[0].recorded).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: true, readyAt: at(WINDOW) }));
    expect(w.proposed[0].notAfter).toEqual(at(WINDOW));
    expect(w.proposed[0]).toEqual(expect.objectContaining({ vault: 'A', serverSecret: 's0', to: 'HOT', reason: 'REFILL', ref: w.moves[0].ref }));
    // Confirmed: the chain's own ready time and id.
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: false, readyAt: at(3600_000), signed: 'id-ok', proposeTx: '0xtx', error: null }));
  });

  it('a proposal that certainly never reached the chain is marked failed', async () => {
    const w = refillWorld({ propose: 'notSent' });
    await tick(w);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false, error: expect.stringMatching(/per-move limit/) }));
  });

  it('a proposal whose outcome is unknown stays proposed and unconfirmed, still counted, never executed', async () => {
    const w = refillWorld({ propose: 'unknown' });
    await tick(w);
    expect(w.moves).toHaveLength(1);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: true, readyAt: at(WINDOW), error: expect.stringMatching(/rpc timeout/) }));
    // Still inside its window and not found yet: left alone, and its amount still counts, so no second refill is proposed.
    await tick(w, at(60_000));
    expect(w.calls).toContain(`find ${w.moves[0].id}`);
    expect(w.moves).toHaveLength(1);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: true }));
    expect(w.calls.filter((c) => c.startsWith('execute'))).toEqual([]);
  });

  it('the next pass finds an unconfirmed proposal pending on the chain: it is an ordinary proposed move', async () => {
    const w = refillWorld({ propose: 'unknown', found: () => ({ state: 'pending', readyAt: at(86_400_000), signed: 'id-chain' }) });
    await tick(w);
    await tick(w, at(60_000));
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: false, readyAt: at(86_400_000), signed: 'id-chain', error: null }));
    expect(w.calls.filter((c) => c.startsWith('execute'))).toEqual([]);
    // From then on it runs like any other once its delay is over.
    await tick(w, at(86_400_000 + 1));
    expect(w.calls).toContain(`execute ${w.moves[0].id}`);
  });

  it('the next pass finds an unconfirmed proposal already spent: it is done', async () => {
    const w = refillWorld({ propose: 'unknown', found: () => ({ state: 'spent', id: 'id-chain' }) });
    await tick(w);
    await tick(w, at(60_000));
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'EXECUTED', unconfirmed: false, executeTx: 'already-done:id-chain', error: null }));
  });

  it('an unconfirmed proposal still absent once its deadline has passed is failed, and never executed', async () => {
    const w = refillWorld({ propose: 'unknown' });
    await tick(w);
    const id = w.moves[0].id;
    await tick(w, at(WINDOW + 1));
    expect(w.moves.find((m) => m.id === id)).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false, error: expect.stringMatching(/never reached the chain/) }));
    expect(w.calls).not.toContain(`execute ${id}`);
  });

  it('a pass that died before proposing leaves an unconfirmed record, resolved the same way', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 300n * K)] });
    w.moves.push({ id: 'm0', network: 'test', fromVault: 'A', toAddress: 'HOT', toVault: null, amount: 1n, reason: 'REFILL', status: 'PROPOSED', readyAt: at(WINDOW), ref: '0x', signed: null, unconfirmed: true });
    await tick(w, at(WINDOW + 1));
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false }));
    expect(w.calls).not.toContain('execute m0');
  });

  it('rotation: opens the replacement and marks the old vault as being replaced', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 300n * K, { activeAt: new Date(now.getTime() - 31 * 86_400_000) })] });
    await tick(w);
    expect(w.calls).toContain('createVault');
    expect(w.vaults.find((v) => v.id === 'A')!.status).toBe('ROTATING');
    expect(w.vaults.find((v) => v.replaces === 'A')).toBeTruthy();
    // The new vault is stored with its one server key, owner 0, and nothing else.
    expect(w.added.length).toBeGreaterThan(0);
    for (const a of w.added) expect(a).toEqual({ address: expect.stringMatching(/^V\d$/), owners: ['a', 'b', 'c'], serverSecret: 's0' });
  });

  it('a rotation drain is proposed as ROTATION with the old vault\'s server key', async () => {
    const w = world({ hot: 20n * K, vaults: [
      vault('A', 300n * K, { status: 'ROTATING' }),
      vault('B', 0n, { replaces: 'A' }),
    ] });
    await tick(w);
    const drain = w.proposed.find((p) => p.vault === 'A' && p.to === 'B');
    expect(drain).toEqual(expect.objectContaining({ serverSecret: 's0', reason: 'ROTATION' }));
  });

  it('retiring an empty vault deletes its key rows, right after it is marked RETIRED', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 0n, { status: 'ROTATING' }), vault('B', 300n * K, { replaces: 'A' })] });
    await tick(w);
    const i = w.calls.indexOf('retire A');
    expect(i).toBeGreaterThanOrEqual(0);
    expect(w.calls.slice(i, i + 3)).toEqual(['retire A', 'status A RETIRED', 'deleteKeys A']);
    expect(w.calls.filter((c) => c.startsWith('deleteKeys'))).toEqual(['deleteKeys A']);
  });

  it('a vault whose retirement failed keeps its key', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 0n, { status: 'ROTATING' }), vault('B', 300n * K, { replaces: 'A' })], retireFails: true });
    await tick(w);
    expect(w.calls).toContain('retire A');
    expect(w.calls.some((c) => c.startsWith('deleteKeys'))).toBe(false);
    expect(w.vaults.find((v) => v.id === 'A')!.status).toBe('ROTATING');
  });

  it('a vault that still holds money is not retired and keeps its key', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 5n * K, { status: 'ROTATING' }), vault('B', 300n * K, { replaces: 'A' })] });
    await tick(w);
    expect(w.calls).not.toContain('retire A');
    expect(w.calls.some((c) => c.startsWith('deleteKeys'))).toBe(false);
  });

  it('runs a transfer whose delay has passed, and only then', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 300n * K)] });
    w.moves.push({ id: 'm1', network: 'test', fromVault: 'A', toAddress: 'HOT', toVault: null, amount: 1n, reason: 'REFILL', status: 'PROPOSED', readyAt: at(60_000), ref: '0x', signed: null, unconfirmed: false });
    await tick(w);
    expect(w.calls).not.toContain('execute m1');
    await tick(w, at(120_000));
    expect(w.calls).toContain('execute m1');
    expect(w.moves[0].status).toBe('EXECUTED');
  });
});
