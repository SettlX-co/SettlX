import { DEFAULT_POLICY, hotTarget, planReserves, type RailState, type VaultState } from './plan';

const U = 1_000_000n; // 6 decimals
const K = 1_000n * U;
const DAY = 24 * 3600 * 1000;
const now = new Date('2026-11-26T12:00:00Z');
const policy = DEFAULT_POLICY(U);

function vault(id: string, balance: bigint, over: Partial<VaultState> = {}): VaultState {
  return {
    id, status: 'ACTIVE', balance, activeAt: new Date(now.getTime() - DAY), replaces: null,
    pendingOut: 0n, pendingIn: 0n, hasPendingOut: false, ...over,
  };
}
function state(over: Partial<RailState>): RailState {
  return { hot: 0n, inflow: 0n, owed: 0n, refillsPending: 0n, vaults: [], now, ...over };
}

describe('spreading a rail\'s reserves', () => {
  it('keeps the hot wallet at 5% of reserves, never above 500K', () => {
    expect(hotTarget(state({ hot: 100n * K, vaults: [vault('a', 400n * K), vault('b', 500n * K)] }), policy)).toBe(50n * K);
    const big = state({ hot: 0n, vaults: Array.from({ length: 40 }, (_, i) => vault(`v${i}`, 500n * K)) });
    expect(hotTarget(big, policy)).toBe(500n * K);
  });

  it("the target counts the vaults the engine can move and one unread this pass, not one whose pair is not SettlX's", () => {
    const rest = [vault('a', 900n * K)];
    const target = (extra: VaultState) => hotTarget(state({ hot: 100n * K, vaults: [...rest, extra] }), policy);
    // 5% of (100 + 900) = 50K, and of (100 + 900 + 1000) = 100K; a vault the engine can move adds to it, one it cannot does not.
    expect(target(vault('o', 1000n * K, { stampedPair: 'ours' }))).toBe(100n * K);
    expect(target(vault('o', 1000n * K))).toBe(100n * K);
    for (const stampedPair of ['foreign', 'foreign-cosigner'] as const) {
      expect(target(vault('x', 1000n * K, { stampedPair }))).toBe(50n * K);
    }
    // One failed key read must not drop the target and park the float.
    expect(target(vault('u', 1000n * K, { stampedPair: 'unknown' }))).toBe(100n * K);
  });

  it("parks nothing when a vault's keys could not be read this pass", () => {
    const vaults = [vault('a', 900n * K, { stampedPair: 'ours' }), vault('u', 1000n * K, { stampedPair: 'unknown' })];
    // At target with every vault counted (5% of 2000K = 100K).
    expect(planReserves(state({ hot: 100n * K, vaults }), policy).filter((x) => x.kind === 'park')).toEqual([]);
  });

  it('sweeps deposits into the vaults with the most room, never past 500K each', () => {
    const a = planReserves(state({ hot: 50n * K, inflow: 700n * K, vaults: [vault('a', 400n * K), vault('b', 0n)] }), policy);
    expect(a.filter((x) => x.kind === 'sweep')).toEqual([
      { kind: 'sweep', vaultId: 'b', amount: 500n * K },
      { kind: 'sweep', vaultId: 'a', amount: 100n * K },
    ]);
    expect(a).toContainEqual({ kind: 'newVault', replaces: null }); // 100K had nowhere to go
  });

  it('opens as many vaults as the money needs, counting those already on their way', () => {
    const full = vault('a', 500n * K);
    expect(planReserves(state({ inflow: 1_200n * K, vaults: [full] }), policy).filter((x) => x.kind === 'newVault')).toHaveLength(3);
    const a = planReserves(state({
      inflow: 900n * K,
      vaults: [full, vault('n', 0n, { status: 'ANNOUNCED', activeAt: new Date(now.getTime() + 3600_000) })],
    }), policy);
    expect(a.filter((x) => x.kind === 'newVault')).toHaveLength(1); // two needed, one already announced
  });

  it('parks the hot wallet\'s excess in vaults, and keeps what is owed to waiting withdrawals', () => {
    const a = planReserves(state({ hot: 600n * K, owed: 200n * K, vaults: [vault('a', 100n * K)] }), policy);
    // reserves 700K -> target 35K; keep 35K + 200K owed; park 365K
    expect(a).toEqual([{ kind: 'park', vaultId: 'a', amount: 365n * K }]);
  });

  it('refills the hot wallet from the fullest vault when withdrawals need more than it holds', () => {
    const a = planReserves(state({ hot: 10n * K, owed: 450n * K, vaults: [vault('a', 300n * K), vault('b', 500n * K)] }), policy);
    const refills = a.filter((x) => x.kind === 'refill');
    expect(refills[0]).toEqual({ kind: 'refill', vaultId: 'b', amount: 480_500n * U });
    expect(refills.reduce((t: bigint, r: any) => t + r.amount, 0n)).toBe(480_500n * U); // target 40.5K + 450K owed - 10K held
  });

  it('on Stellar, never stacks two transfers out of one vault', () => {
    const p = { ...policy, oneOutflowPerVault: true };
    const a = planReserves(state({ hot: 0n, owed: 400n * K, vaults: [vault('a', 500n * K, { hasPendingOut: true, pendingOut: 10n * K }), vault('b', 200n * K)] }), p);
    expect(a.filter((x) => x.kind === 'refill').map((x: any) => x.vaultId)).toEqual(['b']);
  });

  describe('a vault whose owner 0 is declared compromised', () => {
    const declared = (id: string, balance: bigint, over: Partial<VaultState> = {}) => vault(id, balance, { serverKey: 'declared', ...over });

    it('is never a refill source, even when it is the fullest', () => {
      const a = planReserves(state({ hot: 0n, owed: 400n * K, vaults: [declared('a', 500n * K), vault('b', 200n * K)] }), policy);
      expect(a.filter((x) => x.kind === 'refill').map((x: any) => x.vaultId)).toEqual(['b']);
      expect(planReserves(state({ hot: 0n, owed: 400n * K, vaults: [declared('a', 500n * K)] }), policy).filter((x) => x.kind === 'refill')).toEqual([]);
    });

    it('is never drained, and never rotated: its money waits for the co-signer and the cold key', () => {
      const rotating = declared('a', 300n * K, { status: 'ROTATING' });
      expect(planReserves(state({ hot: 20n * K, vaults: [rotating, vault('n', 0n, { replaces: 'a' })] }), policy).some((x) => x.kind === 'drain')).toBe(false);
      const old = declared('a', 300n * K, { activeAt: new Date(now.getTime() - 31 * DAY) });
      expect(planReserves(state({ hot: 20n * K, vaults: [old, vault('b', 0n)] }), policy)).not.toContainEqual({ kind: 'newVault', replaces: 'a' });
    });

    it('takes no swept or parked money', () => {
      const a = planReserves(state({ hot: 600n * K, inflow: 100n * K, vaults: [declared('a', 0n), vault('b', 300n * K)] }), policy);
      expect(a.filter((x) => x.kind === 'sweep' || x.kind === 'park').every((x: any) => x.vaultId === 'b')).toBe(true);
      expect(a.some((x) => x.kind === 'sweep')).toBe(true);
    });

    it('an ACTIVE one is never retired automatically, even empty: it is retired by hand (runbook 4.2)', () => {
      expect(planReserves(state({ hot: 20n * K, vaults: [declared('a', 0n), vault('b', 300n * K)] }), policy).some((x) => x.kind === 'retire')).toBe(false);
    });

    it('a ROTATING one is still retired once empty', () => {
      expect(planReserves(state({ hot: 20n * K, vaults: [declared('a', 0n, { status: 'ROTATING' }), vault('n', 300n * K, { replaces: 'a' })] }), policy))
        .toContainEqual({ kind: 'retire', vaultId: 'a' });
    });
  });

  describe('a vault whose owner-0 state could not be read this pass', () => {
    const unknown = (id: string, balance: bigint, over: Partial<VaultState> = {}) => vault(id, balance, { serverKey: 'unknown', ...over });

    it('is not a source of refills or drains, and is not rotated this pass', () => {
      expect(planReserves(state({ hot: 0n, owed: 400n * K, vaults: [unknown('a', 500n * K)] }), policy).filter((x) => x.kind === 'refill')).toEqual([]);
      expect(planReserves(state({ hot: 20n * K, vaults: [unknown('a', 300n * K, { status: 'ROTATING' }), vault('n', 0n, { replaces: 'a' })] }), policy)
        .some((x) => x.kind === 'drain')).toBe(false);
      const old = unknown('a', 300n * K, { activeAt: new Date(now.getTime() - 31 * DAY) });
      expect(planReserves(state({ hot: 20n * K, vaults: [old] }), policy).some((x) => x.kind === 'newVault')).toBe(false);
    });

    it('takes nothing in this pass, but its unknown room never opens a new vault', () => {
      // Its room (400K) would have taken the 365K park: nothing goes in, and nothing is opened instead.
      const a = planReserves(state({ hot: 600n * K, owed: 200n * K, vaults: [unknown('a', 100n * K)] }), policy);
      expect(a.filter((x) => x.kind === 'sweep' || x.kind === 'park')).toEqual([]);
      expect(a.some((x) => x.kind === 'newVault')).toBe(false);
      // Only what its room could not have taken anyway still opens one.
      const b = planReserves(state({ inflow: 900n * K, vaults: [unknown('a', 100n * K)] }), policy);
      expect(b.filter((x) => x.kind === 'newVault')).toHaveLength(1);
    });
  });

  describe('a vault the registry no longer lists (declared itself, or removed)', () => {
    const delisted = (id: string, balance: bigint, over: Partial<VaultState> = {}) => vault(id, balance, { listed: 'delisted', ...over });

    it('is never a refill source, ACTIVE or ROTATING, even when it is the fullest (the co-signer refuses a REFILL out of it)', () => {
      const a = planReserves(state({ hot: 0n, owed: 400n * K, vaults: [delisted('a', 500n * K), vault('b', 200n * K)] }), policy);
      expect(a.filter((x) => x.kind === 'refill').map((x: any) => x.vaultId)).toEqual(['b']);
      const r = planReserves(state({ hot: 0n, owed: 400n * K, vaults: [delisted('a', 500n * K, { status: 'ROTATING' }), vault('n', 100n * K, { replaces: 'a' })] }), policy);
      expect(r.filter((x) => x.kind === 'refill').map((x: any) => x.vaultId)).toEqual(['n']);
    });

    it('takes no swept or parked money, and its room opens a new vault like any missing room', () => {
      const a = planReserves(state({ hot: 600n * K, inflow: 100n * K, vaults: [delisted('a', 0n), vault('b', 300n * K)] }), policy);
      expect(a.filter((x) => x.kind === 'sweep' || x.kind === 'park').every((x: any) => x.vaultId === 'b')).toBe(true);
      expect(a.some((x) => x.kind === 'sweep')).toBe(true);
      // Alone: the deposit finds no home in it, and a vault is opened for it (besides its own replacement).
      const alone = planReserves(state({ inflow: 100n * K, vaults: [delisted('a', 0n)] }), policy);
      expect(alone.filter((x) => x.kind === 'sweep')).toEqual([]);
      expect(alone.filter((x) => x.kind === 'newVault')).toEqual([{ kind: 'newVault', replaces: 'a' }, { kind: 'newVault', replaces: null }]);
    });

    it('an ACTIVE one gets a replacement at once, however young, so the engine empties it by ROTATION', () => {
      const a = planReserves(state({ hot: 20n * K, vaults: [delisted('a', 300n * K), vault('b', 0n)] }), policy);
      expect(a).toContainEqual({ kind: 'newVault', replaces: 'a' });
      // Once replaced it is ROTATING, and drained into the replacement like any rotation.
      const d = planReserves(state({ hot: 20n * K, vaults: [delisted('a', 300n * K, { status: 'ROTATING' }), vault('n', 0n, { replaces: 'a' })] }), policy);
      expect(d).toContainEqual({ kind: 'drain', vaultId: 'a', toVaultId: 'n', amount: 300n * K });
      // And retired once empty.
      expect(planReserves(state({ hot: 20n * K, vaults: [delisted('a', 0n, { status: 'ROTATING' }), vault('n', 300n * K, { replaces: 'a' })] }), policy))
        .toContainEqual({ kind: 'retire', vaultId: 'a' });
    });

    it('with its owner 0 declared, nothing is planned: its money waits for the co-signer and the cold key (runbook 4.2)', () => {
      const a = planReserves(state({ hot: 20n * K, vaults: [delisted('a', 300n * K, { serverKey: 'declared' }), vault('b', 0n)] }), policy);
      expect(a.some((x) => x.kind === 'newVault')).toBe(false);
      const r = planReserves(state({ hot: 20n * K, vaults: [delisted('a', 300n * K, { serverKey: 'declared', status: 'ROTATING' }), vault('n', 0n, { replaces: 'a' })] }), policy);
      expect(r.some((x) => x.kind === 'drain')).toBe(false);
    });

    it('with its owner-0 state unknown this pass, no replacement is opened for it', () => {
      const a = planReserves(state({ hot: 20n * K, vaults: [delisted('a', 300n * K, { serverKey: 'unknown' }), vault('b', 0n)] }), policy);
      expect(a.some((x) => x.kind === 'newVault')).toBe(false);
    });

    it('a delisted replacement takes no drain; the vault before it drains into the replacement\'s own replacement', () => {
      const old = vault('a', 300n * K, { status: 'ROTATING' });
      // b replaced a and was then delisted: it is ROTATING into c.
      const b = delisted('b', 50n * K, { status: 'ROTATING', replaces: 'a' });
      const c = vault('c', 0n, { replaces: 'b' });
      const a = planReserves(state({ hot: 20n * K, vaults: [old, b, c] }), policy);
      expect(a).toContainEqual({ kind: 'drain', vaultId: 'a', toVaultId: 'c', amount: 300n * K });
      expect(a).toContainEqual({ kind: 'drain', vaultId: 'b', toVaultId: 'c', amount: 50n * K });
      // Still ACTIVE and delisted (not yet replaced): nothing drains into it.
      const d = planReserves(state({ hot: 20n * K, vaults: [old, delisted('b', 0n, { replaces: 'a' })] }), policy);
      expect(d.some((x) => x.kind === 'drain')).toBe(false);
      expect(d).toContainEqual({ kind: 'newVault', replaces: 'b' });
    });

    it('an ANNOUNCED one never counts as a vault on its way for money without a home', () => {
      const a = planReserves(state({ inflow: 400n * K, vaults: [delisted('n', 0n, { status: 'ANNOUNCED', activeAt: new Date(now.getTime() + 3600_000) })] }), policy);
      expect(a).toContainEqual({ kind: 'newVault', replaces: null });
    });
  });

  describe('a ROTATING vault left with money and nowhere to drain it', () => {
    const rotating = (id: string, balance: bigint, over: Partial<VaultState> = {}) => vault(id, balance, { status: 'ROTATING', ...over });
    const newFor = (a: ReturnType<typeof planReserves>, id: string) => a.filter((x) => x.kind === 'newVault' && x.replaces === id);

    it('gets a fresh replacement when its replacement is gone (retired after draining, the runner no longer lists it), delisted or not', () => {
      expect(newFor(planReserves(state({ hot: 20n * K, vaults: [rotating('a', 100n * K), vault('b', 0n)] }), policy), 'a')).toHaveLength(1);
      expect(newFor(planReserves(state({ hot: 20n * K, vaults: [rotating('a', 100n * K, { listed: 'delisted' }), vault('b', 0n)] }), policy), 'a')).toHaveLength(1);
    });

    it('gets a fresh replacement when its replacement has its owner 0 declared, once only, and then drains into the fresh one', () => {
      const a = rotating('a', 100n * K);
      const dead = vault('d', 0n, { replaces: 'a', serverKey: 'declared' });
      expect(newFor(planReserves(state({ hot: 20n * K, vaults: [a, dead] }), policy), 'a')).toHaveLength(1);
      // The next pass: the fresh one is on its way, so no second one is opened, and nothing drains yet.
      const coming = vault('n', 0n, { replaces: 'a', status: 'ANNOUNCED', activeAt: new Date(now.getTime() + 3600_000) });
      const waiting = planReserves(state({ hot: 20n * K, vaults: [a, dead, coming] }), policy);
      expect(newFor(waiting, 'a')).toEqual([]);
      expect(waiting.some((x) => x.kind === 'drain')).toBe(false);
      // Once it is active, the money goes there, never into the declared one.
      const live = planReserves(state({ hot: 20n * K, vaults: [a, dead, vault('n', 0n, { replaces: 'a' })] }), policy);
      expect(live).toContainEqual({ kind: 'drain', vaultId: 'a', toVaultId: 'n', amount: 100n * K });
      expect(newFor(live, 'a')).toEqual([]);
    });

    it('waits while its replacement is announced, unread, or a delisted vault about to be replaced itself', () => {
      const a = rotating('a', 100n * K);
      const announced = vault('n', 0n, { replaces: 'a', status: 'ANNOUNCED', activeAt: new Date(now.getTime() + 3600_000) });
      expect(newFor(planReserves(state({ hot: 20n * K, vaults: [a, announced] }), policy), 'a')).toEqual([]);
      for (const over of [{ serverKey: 'unknown' as const }, { listed: 'unknown' as const }]) {
        expect(newFor(planReserves(state({ hot: 20n * K, vaults: [a, vault('n', 0n, { replaces: 'a', ...over })] }), policy), 'a')).toEqual([]);
      }
      // b replaced a and was delisted: b gets its own replacement this pass, and a waits for it rather than opening another.
      const p = planReserves(state({ hot: 20n * K, vaults: [a, vault('b', 0n, { replaces: 'a', listed: 'delisted' })] }), policy);
      expect(newFor(p, 'a')).toEqual([]);
      expect(newFor(p, 'b')).toHaveLength(1);
    });

    it('is not given one with its owner 0 declared or unread, or with nothing left to drain', () => {
      for (const over of [{ serverKey: 'declared' as const }, { serverKey: 'unknown' as const }]) {
        expect(newFor(planReserves(state({ hot: 20n * K, vaults: [rotating('a', 100n * K, over)] }), policy), 'a')).toEqual([]);
      }
      expect(newFor(planReserves(state({ hot: 20n * K, vaults: [rotating('a', 100n * K, { pendingOut: 100n * K })] }), policy), 'a')).toEqual([]);
    });
  });

  describe('a vault whose listing could not be read this pass', () => {
    const unread = (id: string, balance: bigint, over: Partial<VaultState> = {}) => vault(id, balance, { listed: 'unknown', ...over });

    it('is not a refill source, takes nothing in, and its unknown room never opens a new vault', () => {
      expect(planReserves(state({ hot: 0n, owed: 400n * K, vaults: [unread('a', 500n * K)] }), policy).filter((x) => x.kind === 'refill')).toEqual([]);
      const a = planReserves(state({ hot: 600n * K, owed: 200n * K, vaults: [unread('a', 100n * K)] }), policy);
      expect(a.filter((x) => x.kind === 'sweep' || x.kind === 'park')).toEqual([]);
      expect(a.some((x) => x.kind === 'newVault')).toBe(false);
    });

    it('is not replaced for it: only an unread listing, never a delisting', () => {
      expect(planReserves(state({ hot: 20n * K, vaults: [unread('a', 300n * K)] }), policy).some((x) => x.kind === 'newVault')).toBe(false);
    });

    it('a ROTATING one is still drained: the co-signer signs a ROTATION out of a listed or delisted vault alike', () => {
      expect(planReserves(state({ hot: 20n * K, vaults: [unread('a', 300n * K, { status: 'ROTATING' }), vault('n', 0n, { replaces: 'a' })] }), policy))
        .toContainEqual({ kind: 'drain', vaultId: 'a', toVaultId: 'n', amount: 300n * K });
    });
  });

  describe('a vault whose co-signer key (owner 1) or cold key (owner 2) is declared (DE:M-4, DE:L-2)', () => {
    it.each([['owner1Declared'], ['owner2Declared']] as const)('%s: no refill source, no sweep or park target, and replaced at once however young', (k) => {
      const dead = vault('a', 400n * K, { [k]: true });
      const refill = planReserves(state({ hot: 0n, owed: 100n * K, vaults: [dead, vault('b', 300n * K)] }), policy);
      expect(refill.filter((x) => x.kind === 'refill').every((x) => x.vaultId === 'b')).toBe(true);
      expect(refill).toContainEqual({ kind: 'newVault', replaces: 'a' });
      const sweep = planReserves(state({ hot: 20n * K, inflow: 100n * K, vaults: [vault('a', 0n, { [k]: true }), vault('b', 450n * K)] }), policy);
      expect(sweep.filter((x) => (x.kind === 'sweep' || x.kind === 'park') && x.vaultId === 'a')).toEqual([]);
      const park = planReserves(state({ hot: 600n * K, vaults: [vault('a', 0n, { [k]: true })] }), policy);
      expect(park.filter((x) => x.kind === 'park' && x.vaultId === 'a')).toEqual([]);
    });

    it('with the cold key declared a ROTATING vault drains into its replacement; with owner 1 declared nothing leaves it', () => {
      const drain = (k: 'owner1Declared' | 'owner2Declared') => planReserves(state({
        hot: 20n * K, vaults: [vault('a', 300n * K, { status: 'ROTATING', [k]: true }), vault('n', 0n, { replaces: 'a' })],
      }), policy).filter((x) => x.kind === 'drain');
      expect(drain('owner2Declared')).toEqual([{ kind: 'drain', vaultId: 'a', toVaultId: 'n', amount: 300n * K }]);
      expect(drain('owner1Declared')).toEqual([]);
    });

    it('a replacement with a stamped key declared is looked through, never drained into', () => {
      const a = planReserves(state({
        hot: 20n * K,
        vaults: [vault('a', 300n * K, { status: 'ROTATING' }), vault('r', 0n, { replaces: 'a', owner2Declared: true })],
      }), policy);
      expect(a).toContainEqual({ kind: 'newVault', replaces: 'r' });
      expect(a.filter((x) => x.kind === 'drain')).toEqual([]);
      expect(a.some((x) => x.kind === 'newVault' && x.replaces === 'a')).toBe(false); // r's replacement is coming
    });

    it('either key unread: no refill, nothing in, no drain, no replacement, and its room never opens a vault', () => {
      const unread = vault('a', 100n * K, { owner1Declared: 'unknown', owner2Declared: 'unknown' });
      expect(planReserves(state({ hot: 0n, owed: 50n * K, vaults: [unread] }), policy).filter((x) => x.kind === 'refill')).toEqual([]);
      const a = planReserves(state({ hot: 600n * K, owed: 200n * K, vaults: [unread] }), policy);
      expect(a.filter((x) => x.kind === 'park' || x.kind === 'newVault')).toEqual([]);
      const r = planReserves(state({ hot: 20n * K, vaults: [vault('a', 300n * K, { status: 'ROTATING', owner1Declared: 'unknown', owner2Declared: 'unknown' }), vault('n', 0n, { replaces: 'a' })] }), policy);
      expect(r.filter((x) => x.kind === 'drain' || x.kind === 'newVault')).toEqual([]);
    });
  });

  describe('a vault whose stamped pair is not SettlX\'s (final review I-1)', () => {
    it.each([['foreign'], ['foreign-cosigner']] as const)('%s: no refill source, no sweep, park or drain target, and replaced at once however young', (p) => {
      const refill = planReserves(state({ hot: 0n, owed: 100n * K, vaults: [vault('a', 400n * K, { stampedPair: p }), vault('b', 300n * K)] }), policy);
      expect(refill.filter((x) => x.kind === 'refill').every((x) => x.vaultId === 'b')).toBe(true);
      expect(refill).toContainEqual({ kind: 'newVault', replaces: 'a' });
      // The most room, and still nothing goes in: not swept, not parked.
      const fill = planReserves(state({ hot: 600n * K, inflow: 100n * K, vaults: [vault('a', 0n, { stampedPair: p }), vault('b', 300n * K)] }), policy);
      expect(fill.filter((x) => (x.kind === 'sweep' || x.kind === 'park') && x.vaultId === 'a')).toEqual([]);
      expect(fill.filter((x) => x.kind === 'sweep' || x.kind === 'park').length).toBeGreaterThan(0);
      // As a replacement it is looked through, never drained into.
      const drain = planReserves(state({ hot: 20n * K, vaults: [vault('x', 300n * K, { status: 'ROTATING' }), vault('a', 0n, { replaces: 'x', stampedPair: p })] }), policy);
      expect(drain.filter((x) => x.kind === 'drain')).toEqual([]);
      expect(drain).toContainEqual({ kind: 'newVault', replaces: 'a' });
    });

    it('drained into its replacement only while its owner 1 is still a SettlX co-signer', () => {
      const drain = (p: VaultState['stampedPair']) => planReserves(state({
        hot: 20n * K, vaults: [vault('a', 300n * K, { status: 'ROTATING', stampedPair: p }), vault('n', 0n, { replaces: 'a' })],
      }), policy).filter((x) => x.kind === 'drain');
      expect(drain('foreign')).toEqual([{ kind: 'drain', vaultId: 'a', toVaultId: 'n', amount: 300n * K }]);
      expect(drain('foreign-cosigner')).toEqual([]);
      expect(drain('unknown')).toEqual([]);
    });

    it('unread: no refill, nothing in, no drain, no replacement, and its room never opens a vault', () => {
      const unread = vault('a', 100n * K, { stampedPair: 'unknown' });
      expect(planReserves(state({ hot: 0n, owed: 50n * K, vaults: [unread] }), policy).filter((x) => x.kind === 'refill')).toEqual([]);
      const a = planReserves(state({ hot: 600n * K, owed: 200n * K, vaults: [unread] }), policy);
      expect(a.filter((x) => x.kind === 'park' || x.kind === 'newVault')).toEqual([]);
    });

    it('a QUARANTINED vault is no replacement: the vault it would stand for is replaced as if it were not there', () => {
      const a = planReserves(state({
        hot: 20n * K, vaults: [vault('x', 300n * K, { status: 'ROTATING' }), vault('q', 0n, { status: 'QUARANTINED', replaces: 'x' })],
      }), policy);
      expect(a).toContainEqual({ kind: 'newVault', replaces: 'x' });
      expect(a.filter((x) => x.kind !== 'newVault')).toEqual([]);
    });
  });

  describe('monthly rotation', () => {
    it('a vault a month old gets a fresh replacement, and takes no new money meanwhile', () => {
      const old = vault('a', 300n * K, { activeAt: new Date(now.getTime() - 31 * DAY) });
      const a = planReserves(state({ hot: 20n * K, inflow: 100n * K, vaults: [old, vault('b', 0n)] }), policy);
      expect(a).toContainEqual({ kind: 'newVault', replaces: 'a' });
      expect(a.filter((x) => x.kind === 'sweep').map((x: any) => x.vaultId)).toEqual(['b']);
    });

    it('empties into its replacement once that is active, then is retired when empty', () => {
      const rotating = vault('a', 300n * K, { status: 'ROTATING' });
      const fresh = vault('n', 0n, { replaces: 'a' });
      expect(planReserves(state({ hot: 20n * K, vaults: [rotating, fresh] }), policy))
        .toContainEqual({ kind: 'drain', vaultId: 'a', toVaultId: 'n', amount: 300n * K });
      const waiting = vault('n', 0n, { replaces: 'a', status: 'ANNOUNCED', activeAt: new Date(now.getTime() + 3600_000) });
      expect(planReserves(state({ hot: 20n * K, vaults: [rotating, waiting] }), policy).some((x) => x.kind === 'drain')).toBe(false);
      expect(planReserves(state({ hot: 20n * K, vaults: [vault('a', 0n, { status: 'ROTATING' }), vault('n', 300n * K, { replaces: 'a' })] }), policy))
        .toContainEqual({ kind: 'retire', vaultId: 'a' });
    });

    it('activates a vault whose delay has passed', () => {
      const a = planReserves(state({ vaults: [vault('n', 0n, { status: 'ANNOUNCED', activeAt: new Date(now.getTime() - 1) })] }), policy);
      expect(a[0]).toEqual({ kind: 'activate', vaultId: 'n' });
    });
  });
});
