import { NotSent } from '../outcome';
import { DEFAULT_POLICY } from './plan';
import { reservesTick, type Finding, type MoveRow, type ReserveDriver, type ReserveStore, type VaultRow } from './runner';

const U = 1_000_000n;
const K = 1_000n * U;
const now = new Date('2026-11-26T12:00:00Z');
const WINDOW = 600_000;
const at = (ms: number) => new Date(now.getTime() + ms);

type Outcome = 'ok' | 'notSent' | 'unknown';

function world(opts: {
  hot: bigint; vaults: Array<VaultRow & { balance: bigint }>; owed?: bigint;
  network?: string;
  /** How proposing ends: confirmed, certainly not sent, or with the outcome unknown. A list gives one per call, the last repeating. */
  propose?: Outcome | Outcome[];
  /**
   * Behave like the EVM driver: ask the co-signer (unless a co-signature is
   * stored), hand its signature to `keep` before broadcasting, and report
   * that it never expires (keepsCosignature).
   */
  cosigns?: boolean;
  /** Vaults (by id) whose owner 0 is declared compromised. */
  declared?: string[];
  /** Vaults (by id) whose owner-0 read fails. */
  declaredReadFails?: string[];
  /** Vaults (by id) the registry no longer lists. */
  delisted?: string[];
  /** Vaults (by id) whose listing read fails. */
  listingReadFails?: string[];
  /** What the chain says about a proposal whose outcome was unknown. */
  found?: (m: MoveRow) => Finding;
  /** Retiring on the chain fails. */
  retireFails?: boolean;
}) {
  const calls: string[] = [];
  const logs: string[] = [];
  /** The registry as the test changes it: declared server keys, and where the destinations stand. */
  const chain = { declared: new Set(opts.declared ?? []), delisted: new Set(opts.delisted ?? []), cosignerDeclared: new Set<string>(), destination: 'listed' as 'listed' | 'declared' | 'unlisted' };
  /** Co-signer requests made, and the co-signature the store held when each proposal was broadcast. */
  const cosigner = { asked: 0, storedAtBroadcast: [] as Array<string | null> };
  let proposals = 0;
  const vaults = opts.vaults.map((v) => ({ ...v }));
  const moves: Array<MoveRow & { network: string; proposeTx?: string; executeTx?: string; error?: string | null }> = [];
  const proposed: Array<{ vault: string; serverSecret: string; to: string; amount: bigint; ref: string; reason: MoveRow['reason']; notAfter?: Date; recorded: MoveRow; stored: string | null; used?: string }> = [];
  const added: Array<{ address: string; owners: string[]; serverSecret: string }> = [];
  let n = 0;
  const driver: ReserveDriver = {
    network: opts.network ?? 'test', oneOutflowPerVault: false, proposalWindowMs: WINDOW, keepsCosignature: opts.cosigns ?? false,
    serverKeyDeclared: async (v) => {
      if (opts.declaredReadFails?.includes(v.id)) throw new Error('rpc blip');
      return chain.declared.has(v.id);
    },
    cosignerKeyDeclared: async (v) => chain.cosignerDeclared.has(v.id),
    coldKeyDeclared: async () => false,
    // Every vault here carries SettlX's pair; runner-chain.test.ts covers the ones that do not (final review I-1).
    expectedKeys: { cosigner: 'b', cold: 'c' },
    stampedKeys: async () => ['b', 'c'],
    vaultListed: async (v) => {
      if (opts.listingReadFails?.includes(v.id)) throw new Error('rpc blip');
      return !chain.delisted.has(v.id);
    },
    destinationState: async () => chain.destination,
    hotAddress: () => 'HOT', hotBalance: async () => opts.hot, inflowBalance: async () => 0n,
    vaultBalance: async (a) => vaults.find((v) => v.address === a)?.balance ?? 0n,
    createVault: async () => { calls.push('createVault'); return { address: `V${++n}`, owners: ['a', 'b', 'c'], serverSecret: 's0', activeAt: now }; },
    sweep: async () => { calls.push('sweep'); return 'tx'; },
    park: async (v, amount) => { calls.push(`park ${v} ${amount / K}K`); return 'tx'; },
    proposeMove: async (v, serverSecret, to, amount, ref, reason, notAfter, cosig) => {
      const record = moves.find((m) => m.ref === ref)!;
      const entry: (typeof proposed)[number] = { vault: v.id, serverSecret, to, amount, ref, reason, notAfter, recorded: { ...record }, stored: cosig?.stored ?? null };
      proposed.push(entry);
      calls.push(`propose ${v.address}->${to} ${amount / K}K (recorded: ${moves.length})`);
      const outcome = Array.isArray(opts.propose) ? opts.propose[Math.min(proposals, opts.propose.length - 1)] : opts.propose;
      proposals++;
      if (opts.cosigns) {
        if (cosig?.stored) entry.used = cosig.stored;
        else {
          entry.used = `0xcosig${++cosigner.asked}`;
          await cosig?.keep?.(entry.used);
        }
        cosigner.storedAtBroadcast.push(moves.find((m) => m.ref === ref)!.signed);
        if (outcome === 'notSent') throw new NotSent('estimateGas: execution reverted');
        if (outcome === 'unknown') throw new Error('transaction 0xabc: no receipt after 600000 ms');
        return { readyAt: at(3600_000), tx: '0xtx' };
      }
      if (outcome === 'notSent') throw new NotSent('co-signer refused: above the per-move limit');
      if (outcome === 'unknown') throw new Error('rpc timeout while waiting for the receipt');
      return { readyAt: at(3600_000), signed: 'id-ok', tx: '0xtx' };
    },
    findProposal: async (_v, m) => { calls.push(`find ${m.id}`); return opts.found ? opts.found(m) : { state: 'absent' }; },
    executeMove: async (_v, m) => { calls.push(`execute ${m.id}`); return 'exec'; },
    cancelMove: async (_v, _s, m) => { calls.push(`cancel ${m.id}`); return 'cancel'; },
    retire: async (v) => { calls.push(`retire ${v.address}`); if (opts.retireFails) throw new Error('rpc down'); },
  };
  const store: ReserveStore = {
    vaults: async () => vaults,
    moves: async (_n, status) => moves.filter((m) => m.status === status),
    serverSecret: async () => 's0',
    // As addRailVault: the vault it replaces becomes ROTATING in the same write.
    addVault: async (v) => {
      added.push({ address: v.address, owners: v.owners, serverSecret: v.serverSecret });
      vaults.push({ id: v.address, address: v.address, status: 'ANNOUNCED', activeAt: v.activeAt, replaces: v.replaces, balance: 0n });
      const old = vaults.find((x) => x.id === v.replaces && (x.status === 'ACTIVE' || x.status === 'ANNOUNCED'));
      if (old) { calls.push(`status ${old.id} ROTATING`); old.status = 'ROTATING'; }
      return v.address;
    },
    setVaultStatus: async (id, status) => { calls.push(`status ${id} ${status}`); vaults.find((v) => v.id === id)!.status = status; },
    deleteVaultKeys: async (id) => { calls.push(`deleteKeys ${id}`); },
    addMove: async (m) => { moves.push({ ...m, status: 'PROPOSED' }); },
    setMove: async (id, patch) => { Object.assign(moves.find((m) => m.id === id)!, patch); },
    owed: async () => opts.owed ?? 0n,
  };
  return { driver, store, calls, logs, chain, cosigner, vaults, moves, proposed, added };
}

const vault = (id: string, balance: bigint, over: Partial<VaultRow> = {}) =>
  ({ id, address: id, status: 'ACTIVE' as const, activeAt: new Date(now.getTime() - 86_400_000), replaces: null, balance, ...over });

const refillWorld = (o: Partial<Parameters<typeof world>[0]> = {}) => world({ hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K)], ...o });
const tick = (w: ReturnType<typeof world>, when = now) => reservesTick(w.driver, w.store, DEFAULT_POLICY(U), (m) => { w.logs.push(m); }, when);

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

describe('a vault whose owner 0 is declared compromised', () => {
  it('is never asked about or planned from, and is logged once per vault, not every pass', async () => {
    const w = world({ network: 'declared-once', hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K), vault('B', 300n * K)], declared: ['A'] });
    await tick(w);
    expect(w.proposed.map((p) => p.vault)).toEqual(['B']);
    await tick(w, at(60_000));
    expect(w.proposed.every((p) => p.vault === 'B')).toBe(true);
    expect(w.logs.filter((m) => /owner 0 .*declared/.test(m))).toEqual([expect.stringMatching(/^declared-once: vault A /)]);
  });

  it('alone, it leaves the hot wallet unrefilled rather than ask the co-signer', async () => {
    const w = world({ network: 'declared-alone', hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K)], declared: ['A'] });
    await tick(w);
    expect(w.proposed).toEqual([]);
    expect(w.moves).toEqual([]);
  });
});

describe('a vault the registry no longer lists', () => {
  it('is never a refill source; it is replaced at once and drained into its replacement by ROTATION, and logged once', async () => {
    const w = world({ network: 'delisted-once', hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K), vault('B', 300n * K)], delisted: ['A'] });
    await tick(w);
    // The refill comes out of B, never A; A gets a replacement though it is a day old.
    expect(w.proposed.map((p) => [p.vault, p.reason])).toEqual([['B', 'REFILL']]);
    expect(w.calls).toContain('createVault');
    const fresh = w.vaults.find((v) => v.replaces === 'A')!;
    expect(w.vaults.find((v) => v.id === 'A')!.status).toBe('ROTATING');
    // Once the replacement is active, the engine drains A into it as a ROTATION (the co-signer signs that out of a delisted vault).
    fresh.status = 'ACTIVE';
    await tick(w, at(60_000));
    expect(w.proposed.filter((p) => p.vault === 'A')).toEqual([expect.objectContaining({ to: fresh.address, amount: 400n * K, reason: 'ROTATION' })]);
    expect(w.logs.filter((m) => /no longer listed/.test(m))).toEqual([expect.stringMatching(/^delisted-once: vault A /)]);
  });

  it('with its owner 0 declared too, nothing is planned for it and no replacement is opened', async () => {
    const w = world({ network: 'delisted-declared', hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K)], delisted: ['A'], declared: ['A'] });
    await tick(w);
    expect(w.calls.filter((c) => c === 'createVault' || c.startsWith('propose'))).toEqual([]);
  });

  it('with its owner-0 read failing, no replacement is opened for it this pass', async () => {
    const w = world({ network: 'delisted-unknown', hot: 20n * K, vaults: [vault('A', 400n * K)], delisted: ['A'], declaredReadFails: ['A'] });
    await tick(w);
    expect(w.calls.filter((c) => c === 'createVault' || c.startsWith('propose'))).toEqual([]);
  });
});

describe('a listing read that fails', () => {
  it('stops refills out of the vault and money into it for that pass, and opens no vault because of it', async () => {
    const w = world({ network: 'listing-fails', hot: 400n * K, vaults: [vault('A', 100n * K)], listingReadFails: ['A'] });
    await tick(w);
    expect(w.calls.filter((c) => c === 'createVault' || c.startsWith('park') || c.startsWith('propose'))).toEqual([]);
    expect(w.logs).toContainEqual(expect.stringMatching(/could not read whether the registry still lists it/));
    const r = world({ network: 'listing-fails-refill', hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K)], listingReadFails: ['A'] });
    await tick(r);
    expect(r.proposed).toEqual([]);
  });
});

describe('a move that failed after the co-signer signed it (EVM: the signature never expires)', () => {
  const evmWorld = (propose: Outcome[]) => world({ network: 'evm', hot: 0n, owed: 100n * K, vaults: [vault('A', 400n * K)], cosigns: true, propose });

  it('keeps the co-signature in the record before the proposal is broadcast', async () => {
    const w = evmWorld(['ok']);
    await tick(w);
    expect(w.cosigner.storedAtBroadcast).toEqual(['0xcosig1']);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: false, signed: '0xcosig1' }));
  });

  it('a transient NotSent leaves it unconfirmed; the next pass re-broadcasts it with the stored signature, asking the co-signer nothing', async () => {
    const w = evmWorld(['notSent', 'ok']);
    await tick(w);
    expect(w.moves).toHaveLength(1);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: true, signed: '0xcosig1', error: expect.stringMatching(/estimateGas/) }));
    expect(w.cosigner.asked).toBe(1);

    await tick(w, at(60_000));
    // The same (to, amount, ref), with the signature the co-signer already gave and still counts.
    expect(w.proposed).toHaveLength(2);
    expect(w.proposed[1]).toEqual(expect.objectContaining({ vault: 'A', to: 'HOT', amount: w.proposed[0].amount, ref: w.proposed[0].ref, reason: 'REFILL', stored: '0xcosig1', used: '0xcosig1' }));
    expect(w.proposed[1].notAfter).toEqual(at(60_000 + WINDOW));
    expect(w.cosigner.asked).toBe(1);
    expect(w.moves).toHaveLength(1);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: false, readyAt: at(3600_000), signed: '0xcosig1', proposeTx: '0xtx', error: null }));
  });

  it('a re-broadcast that fails again stays unconfirmed, and is tried again the pass after', async () => {
    const w = evmWorld(['notSent', 'notSent', 'ok']);
    await tick(w);
    await tick(w, at(60_000));
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: true, signed: '0xcosig1' }));
    await tick(w, at(120_000));
    expect(w.proposed.map((p) => p.stored)).toEqual([null, '0xcosig1', '0xcosig1']);
    expect(w.cosigner.asked).toBe(1);
    expect(w.moves).toHaveLength(1);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: false }));
  });

  it('an unknown outcome after signing (a receipt that never came) is looked up first, and re-broadcast only once past its deadline', async () => {
    const w = evmWorld(['unknown', 'ok']);
    await tick(w);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: true, readyAt: at(WINDOW), signed: '0xcosig1' }));
    await tick(w, at(60_000));
    expect(w.proposed).toHaveLength(1); // may still land: left alone
    await tick(w, at(WINDOW + 1));
    expect(w.proposed[1]).toEqual(expect.objectContaining({ stored: '0xcosig1', ref: w.proposed[0].ref }));
    expect(w.cosigner.asked).toBe(1);
    expect(w.moves).toHaveLength(1);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'PROPOSED', unconfirmed: false }));
  });

  it.each([
    ['the destination is declared', (w: ReturnType<typeof world>) => { w.chain.destination = 'declared'; }, /destination declared/],
    ['the destination is no longer a destination', (w: ReturnType<typeof world>) => { w.chain.destination = 'unlisted'; }, /destination no longer a destination/],
    // Declared after the plan (which no longer picks such a vault as a source) and before the broadcast.
    ['the source vault\'s owner 1 (the co-signer key) is declared while proposing', (w: ReturnType<typeof world>) => {
      const propose = w.driver.proposeMove;
      w.driver.proposeMove = async (...a) => { w.chain.cosignerDeclared.add('A'); return propose(...a); };
    }, /source co-signer key declared/],
  ])('a permanent failure (%s) is FAILED at once, saying the co-signer still counts the signature', async (_name, make, why) => {
    // The planner does not read the destination: the refill is planned, co-signed, and fails to broadcast.
    const w = evmWorld(['notSent']);
    make(w);
    await tick(w);
    expect(w.cosigner.asked).toBe(1);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false, signed: '0xcosig1' }));
    expect(w.moves[0].error).toMatch(why);
    expect(w.moves[0].error).toMatch(/co-signer still counts the signature until it is spent or the cold-key ceremony uses it/);
  });

  it('the source vault\'s owner 0 declared while proposing is a permanent failure too', async () => {
    const w = evmWorld(['notSent']);
    w.driver.proposeMove = (async (_v, _s, _to, _amount, _ref, _reason, _notAfter, cosig) => {
      await cosig?.keep?.('0xcosig1');
      w.chain.declared.add('A'); // owner 0 is declared between the co-signature and the broadcast
      throw new NotSent('estimateGas: execution reverted: signer compromised');
    }) as ReserveDriver['proposeMove'];
    await tick(w);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false, signed: '0xcosig1' }));
    expect(w.moves[0].error).toMatch(/source server key declared.*co-signer still counts the signature until it is spent or the cold-key ceremony uses it/);
  });

  it.each([
    ['the destination is declared', (w: ReturnType<typeof world>) => { w.chain.destination = 'declared'; }, /destination declared/],
    ['the destination is no longer a destination', (w: ReturnType<typeof world>) => { w.chain.destination = 'unlisted'; }, /destination no longer a destination/],
    ['the source vault\'s owner 0 is declared', (w: ReturnType<typeof world>) => { w.chain.declared.add('A'); }, /source server key declared/],
    ['the source vault\'s owner 1 (the co-signer key) is declared', (w: ReturnType<typeof world>) => { w.chain.cosignerDeclared.add('A'); }, /source co-signer key declared/],
  ])('a permanent failure found when re-broadcasting (%s) is FAILED without broadcasting', async (_name, make, why) => {
    const w = evmWorld(['notSent', 'ok']);
    await tick(w);
    make(w);
    await tick(w, at(60_000));
    // Never broadcast again. (A fresh refill may be planned once this one stops counting: the co-signer refuses it
    // before signing if its destination is the declared one.)
    expect(w.proposed.filter((p) => p.ref === w.moves[0].ref)).toHaveLength(1);
    expect(w.proposed.some((p) => p.stored !== null)).toBe(false);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false, signed: '0xcosig1' }));
    expect(w.moves[0].error).toMatch(why);
    expect(w.moves[0].error).toMatch(/co-signer still counts the signature until it is spent or the cold-key ceremony uses it/);
  });

  it('a ROTATION drain that can never be broadcast is FAILED without claiming the co-signer counts it (only refills are counted)', async () => {
    const w = world({ network: 'evm', hot: 20n * K, cosigns: true, propose: ['notSent'], vaults: [
      vault('A', 300n * K, { status: 'ROTATING' }), vault('B', 0n, { replaces: 'A' }),
    ] });
    w.chain.destination = 'unlisted';
    await tick(w);
    const drain = w.moves.find((m) => m.reason === 'ROTATION')!;
    expect(drain).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false, signed: '0xcosig1' }));
    expect(drain.error).toMatch(/^destination no longer a destination: /);
    expect(drain.error).not.toMatch(/still counts/);
    expect(drain.error).toMatch(/counts toward no refill limit/);
  });

  it('a NotSent before the co-signer signed is still FAILED at once', async () => {
    const w = evmWorld(['notSent']);
    w.driver.proposeMove = async () => { throw new NotSent('co-signer refused: above the per-move limit'); };
    await tick(w);
    expect(w.moves[0]).toEqual(expect.objectContaining({ status: 'FAILED', unconfirmed: false, signed: null }));
  });
});

describe('an owner-0 read that fails', () => {
  it('stops moves out of the vault for that pass, and never opens a new vault because of it', async () => {
    // 400K in the hot wallet: the 375K excess would be parked into A (400K of room). With A unread, nothing goes in, and no vault is opened instead.
    const w = world({ network: 'read-fails', hot: 400n * K, vaults: [vault('A', 100n * K)], declaredReadFails: ['A'] });
    await tick(w);
    expect(w.calls.filter((c) => c === 'createVault' || c.startsWith('park') || c.startsWith('propose'))).toEqual([]);
    expect(w.logs).toContainEqual(expect.stringMatching(/could not read whether its owner 0 is declared/));
    // Not taken for a declaration: nothing is logged as declared.
    expect(w.logs.some((m) => /has its owner 0 .*declared compromised/.test(m))).toBe(false);
  });
});
