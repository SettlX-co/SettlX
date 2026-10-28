import { DEFAULT_POLICY } from './plan';
import { reservesTick, type MoveRow, type ReserveDriver, type ReserveStore, type VaultRow } from './runner';

const U = 1_000_000n;
const K = 1_000n * U;
const now = new Date('2026-11-26T12:00:00Z');

function world(opts: { hot: bigint; vaults: Array<VaultRow & { balance: bigint }>; owed?: bigint; failPropose?: boolean }) {
  const calls: string[] = [];
  const vaults = opts.vaults.map((v) => ({ ...v }));
  const moves: Array<MoveRow & { network: string }> = [];
  const proposed: Array<{ vault: string; serverSecret: string; to: string; amount: bigint; ref: string; reason: MoveRow['reason'] }> = [];
  const added: Array<{ address: string; owners: string[]; serverSecret: string }> = [];
  let n = 0;
  const driver: ReserveDriver = {
    network: 'test', oneOutflowPerVault: false,
    hotAddress: () => 'HOT', hotBalance: async () => opts.hot, inflowBalance: async () => 0n,
    vaultBalance: async (a) => vaults.find((v) => v.address === a)?.balance ?? 0n,
    createVault: async () => { calls.push('createVault'); return { address: `V${++n}`, owners: ['a', 'b', 'c'], serverSecret: 's0', activeAt: now }; },
    sweep: async () => { calls.push('sweep'); return 'tx'; },
    park: async (v, amount) => { calls.push(`park ${v} ${amount / K}K`); return 'tx'; },
    proposeMove: async (v, serverSecret, to, amount, ref, reason) => {
      proposed.push({ vault: v.id, serverSecret, to, amount, ref, reason });
      calls.push(`propose ${v.address}->${to} ${amount / K}K (recorded: ${moves.length})`);
      if (opts.failPropose) throw new Error('rpc down');
      return { readyAt: new Date(now.getTime() + 3600_000) };
    },
    executeMove: async (_v, m) => { calls.push(`execute ${m.id}`); return 'exec'; },
    retire: async (v) => { calls.push(`retire ${v.address}`); },
  };
  const store: ReserveStore = {
    vaults: async () => vaults,
    moves: async (_n, status) => moves.filter((m) => m.status === status),
    serverSecret: async () => 's0',
    addVault: async (v) => { added.push({ address: v.address, owners: v.owners, serverSecret: v.serverSecret }); vaults.push({ id: v.address, address: v.address, status: 'ANNOUNCED', activeAt: v.activeAt, replaces: v.replaces, balance: 0n }); return v.address; },
    setVaultStatus: async (id, status) => { vaults.find((v) => v.id === id)!.status = status; },
    addMove: async (m) => { moves.push({ ...m, status: 'PROPOSED' }); },
    setMove: async (id, patch) => { Object.assign(moves.find((m) => m.id === id)!, patch); },
    owed: async () => opts.owed ?? 0n,
  };
  return { driver, store, calls, vaults, moves, proposed, added };
}

const vault = (id: string, balance: bigint, over: Partial<VaultRow> = {}) =>
  ({ id, address: id, status: 'ACTIVE' as const, activeAt: new Date(now.getTime() - 86_400_000), replaces: null, balance, ...over });

describe('carrying out the reserve plan', () => {
  it('records a transfer out before proposing it, and marks it failed if the proposal fails', async () => {
    const w = world({ hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K)], failPropose: true });
    await reservesTick(w.driver, w.store, DEFAULT_POLICY(U), () => {}, now);
    expect(w.calls[0]).toMatch(/propose A->HOT .* \(recorded: 1\)/);
    expect(w.moves[0].status).toBe('FAILED');
    expect(w.proposed[0]).toEqual(expect.objectContaining({ vault: 'A', serverSecret: 's0', to: 'HOT', reason: 'REFILL', ref: w.moves[0].ref }));
  });

  it('rotation: opens the replacement and marks the old vault as being replaced', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 300n * K, { activeAt: new Date(now.getTime() - 31 * 86_400_000) })] });
    await reservesTick(w.driver, w.store, DEFAULT_POLICY(U), () => {}, now);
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
    await reservesTick(w.driver, w.store, DEFAULT_POLICY(U), () => {}, now);
    const drain = w.proposed.find((p) => p.vault === 'A' && p.to === 'B');
    expect(drain).toEqual(expect.objectContaining({ serverSecret: 's0', reason: 'ROTATION' }));
  });

  it('runs a transfer whose delay has passed, and only then', async () => {
    const w = world({ hot: 20n * K, vaults: [vault('A', 300n * K)] });
    w.moves.push({ id: 'm1', network: 'test', fromVault: 'A', toAddress: 'HOT', toVault: null, amount: 1n, reason: 'REFILL', status: 'PROPOSED', readyAt: new Date(now.getTime() + 60_000), ref: '0x', signed: null });
    await reservesTick(w.driver, w.store, DEFAULT_POLICY(U), () => {}, now);
    expect(w.calls).not.toContain('execute m1');
    await reservesTick(w.driver, w.store, DEFAULT_POLICY(U), () => {}, new Date(now.getTime() + 120_000));
    expect(w.calls).toContain('execute m1');
    expect(w.moves[0].status).toBe('EXECUTED');
  });
});
