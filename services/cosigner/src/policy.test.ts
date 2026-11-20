import { decide, type ChainFacts, type Limits, type MoveRequest } from './policy';

const U = 10n ** 6n;
const limits: Limits = { perMove: 500_000n * U, per24h: 1_000_000n * U, hotCeiling: 500_000n * U };
const facts = (p: Partial<ChainFacts> = {}): ChainFacts => ({
  vaultFromRegistry: true, vaultListed: true, iAmOwner: true,
  destinationKind: 'hot', destinationFromRegistry: false, destinationOwnersOk: false, destinationOwnersNext: false, destinationOwnersHealthy: false,
  destinationCompromised: false, hotBalance: 10_000n * U, pendingRefills: 0n, sourceServerHealthy: true, ...p,
});
const req = (p: Partial<MoveRequest> = {}): MoveRequest => ({
  network: 'ethereum-sepolia', vault: '0xv', to: '0xhot', amount: 50_000n * U, reason: 'REFILL', ...p,
});
const toVault = { destinationKind: 'vault', destinationFromRegistry: true, destinationOwnersOk: true, destinationOwnersHealthy: true } as const;

test('a refill to the hot wallet within limits is signed', () => {
  expect(decide(req(), facts(), limits, 0n)).toEqual({ ok: true });
});

test.each([
  ['vault not built by the registry', facts({ vaultFromRegistry: false }), req(), 'vault not built by the registry'],
  ['vault not listed', facts({ vaultListed: false }), req(), 'vault not listed'],
  ['not an owner of this vault', facts({ iAmOwner: false }), req(), 'not an owner of this vault'],
  ['destination not listed', facts({ destinationKind: 'none' }), req(), 'destination not listed'],
  ['destination compromised', facts({ destinationCompromised: true }), req(), 'destination compromised'],
  [
    'destination vault compromised',
    facts({ ...toVault, destinationCompromised: true }), req({ reason: 'ROTATION' }), 'destination compromised',
  ],
  ['refill must go to the hot wallet', facts(toVault), req(), 'refill must go to the hot wallet'],
  [
    'rotation must go to a vault',
    facts({ destinationKind: 'hot' }), req({ reason: 'ROTATION' }), 'rotation or spread must go to a vault',
  ],
  [
    'spread must go to a vault',
    facts({ destinationKind: 'hot' }), req({ reason: 'SPREAD' }), 'rotation or spread must go to a vault',
  ],
  ['above the per-move limit', facts(), req({ amount: 500_001n * U }), 'above the per-move limit'],
  [
    'rotation above the per-move limit',
    facts(toVault), req({ reason: 'ROTATION', amount: 500_001n * U }), 'above the per-move limit',
  ],
  [
    'refill would overfill the hot wallet',
    facts({ hotBalance: 490_000n * U }), req({ amount: 20_000n * U }), 'refill would overfill the hot wallet',
  ],
  ['zero amount', facts(), req({ amount: 0n }), 'zero amount'],
  ['negative amount', facts(), req({ amount: -1n }), 'zero amount'],
  ['negative amount on a rotation', facts(toVault), req({ reason: 'ROTATION', amount: -1n }), 'zero amount'],
  ['unknown reason', facts(toVault), req({ reason: 'SWEEP' as never }), 'unknown reason'],
])('refuses: %s', (_name, f, r, reason) => {
  expect(decide(r, f, limits, 0n)).toEqual({ ok: false, reason });
});

test.each(['ROTATION', 'SPREAD', 'REFILL'] as const)('a non-bigint amount is refused on a %s', (reason) => {
  const f = reason === 'REFILL' ? facts() : facts(toVault);
  for (const bad of [NaN as never, 'abc' as never, 5 as never, undefined as never, null as never]) {
    expect(decide(req({ reason, amount: bad }), f, limits, 0n)).toEqual({
      ok: false, reason: 'amount must be a bigint',
    });
  }
});

test('refuses once the rolling 24 h total would be exceeded', () => {
  expect(decide(req(), facts(), limits, 960_000n * U).ok).toBe(false);
  expect(decide(req({ reason: 'ROTATION' }), facts(toVault), limits, 960_000n * U).ok).toBe(true);
});

test('the 24 h limit is inclusive at the boundary', () => {
  expect(decide(req(), facts(), limits, 950_000n * U).ok).toBe(true);
  expect(decide(req(), facts(), limits, 950_000n * U + 1n).ok).toBe(false);
});

test('the hot ceiling and per-move limit are inclusive at the boundary', () => {
  expect(decide(req({ amount: 20_000n * U }), facts({ hotBalance: 480_000n * U }), limits, 0n).ok).toBe(true);
  expect(decide(req({ amount: 500_000n * U }), facts({ hotBalance: 0n }), limits, 0n).ok).toBe(true);
});

describe('refills already signed but not yet executed count against the hot ceiling', () => {
  const first = req({ amount: 300_000n * U });
  test('each of two refills fits alone', () => {
    expect(decide(first, facts({ hotBalance: 100_000n * U }), limits, 0n).ok).toBe(true);
    expect(decide(first, facts({ hotBalance: 100_000n * U }), limits, 300_000n * U).ok).toBe(true);
  });
  test('the second is refused once the first is pending', () => {
    const d = decide(first, facts({ hotBalance: 100_000n * U, pendingRefills: 300_000n * U }), limits, 300_000n * U);
    expect(d).toEqual({ ok: false, reason: 'refill would overfill the hot wallet' });
  });
  test('the ceiling is inclusive with a pending refill', () => {
    const f = facts({ hotBalance: 100_000n * U, pendingRefills: 100_000n * U });
    expect(decide(req({ amount: 300_000n * U }), f, limits, 0n).ok).toBe(true);
    expect(decide(req({ amount: 300_000n * U + 1n }), f, limits, 0n).ok).toBe(false);
  });
});

describe('a destination vault must have been built by the registry', () => {
  test('a rotation to a registry-built vault is signed', () => {
    expect(decide(req({ reason: 'ROTATION' }), facts(toVault), limits, 0n)).toEqual({ ok: true });
  });
  test('a spread to a registry-built vault is signed', () => {
    expect(decide(req({ reason: 'SPREAD' }), facts(toVault), limits, 0n)).toEqual({ ok: true });
  });
  test.each(['ROTATION', 'SPREAD'] as const)(
    'a %s to a listed vault the registry did not build is refused',
    (reason) => {
      const d = decide(
        req({ reason }),
        facts({ destinationKind: 'vault', destinationFromRegistry: false, destinationOwnersOk: true }),
        limits, 0n,
      );
      expect(d).toEqual({ ok: false, reason: 'destination vault not built by the registry' });
    },
  );
  test('a hot destination does not need to be registry-built', () => {
    expect(decide(req(), facts({ destinationKind: 'hot', destinationFromRegistry: false }), limits, 0n).ok).toBe(true);
  });
});

describe('a destination vault must be co-owned by the co-signer and the cold key', () => {
  test.each(['ROTATION', 'SPREAD'] as const)('a %s to a vault with the expected owners is signed', (reason) => {
    expect(decide(req({ reason }), facts(toVault), limits, 0n)).toEqual({ ok: true });
  });
  test.each(['ROTATION', 'SPREAD'] as const)(
    'a %s to a registry-built vault with other owners is refused',
    (reason) => {
      const d = decide(
        req({ reason }),
        facts({ destinationKind: 'vault', destinationFromRegistry: true, destinationOwnersOk: false }),
        limits, 0n,
      );
      expect(d).toEqual({ ok: false, reason: 'destination vault not co-owned by the co-signer and cold key' });
    },
  );
  test('a hot destination does not need the owner check', () => {
    expect(decide(req(), facts({ destinationKind: 'hot', destinationOwnersOk: false }), limits, 0n).ok).toBe(true);
  });
});

describe('a vault whose owner 0 (the server key) is declared (two guardians or the admin)', () => {
  const declared = { sourceServerHealthy: false } as const;
  test.each(['REFILL', 'SPREAD'] as const)('a %s out of it is refused', (reason) => {
    const f = reason === 'REFILL' ? facts(declared) : facts({ ...toVault, ...declared });
    expect(decide(req({ reason }), f, limits, 0n)).toEqual({ ok: false, reason: 'source server key declared' });
  });
  test('a ROTATION out of it into a healthy, listed, registry-built vault co-owned by the co-signer and cold key is signed', () => {
    // The co-signer + cold key rescue (runbook 4.2): it counts against no refill limit, only the per-move one.
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...toVault, ...declared }), limits, limits.per24h)).toEqual({ ok: true });
    expect(decide(req({ reason: 'ROTATION', amount: limits.perMove + 1n }), facts({ ...toVault, ...declared }), limits, 0n))
      .toEqual({ ok: false, reason: 'above the per-move limit' });
  });
  test.each([
    ['not listed', { destinationKind: 'none' as const }, 'destination not listed'],
    ['declared', { destinationCompromised: true }, 'destination compromised'],
    ['not built by the registry', { destinationFromRegistry: false }, 'destination vault not built by the registry'],
    ['not co-owned by the co-signer and cold key', { destinationOwnersOk: false }, 'destination vault not co-owned by the co-signer and cold key'],
    ['the hot wallet', { destinationKind: 'hot' as const }, 'rotation or spread must go to a vault'],
  ])('a ROTATION out of it to a destination %s is refused', (_name, over, reason) => {
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...toVault, ...declared, ...over }), limits, 0n)).toEqual({ ok: false, reason });
  });
  test('refused before any limit is counted: the refusal names the key, not a limit', () => {
    const overEverything = facts({ ...declared, hotBalance: limits.hotCeiling, pendingRefills: limits.hotCeiling });
    expect(decide(req({ amount: limits.perMove + 1n }), overEverything, limits, limits.per24h))
      .toEqual({ ok: false, reason: 'source server key declared' });
  });
});

describe('a vault the registry built but no longer lists (retired, removed or declared)', () => {
  const delisted = { vaultListed: false } as const;
  test('a ROTATION out of it into a healthy, listed, registry-built vault co-owned by the co-signer and cold key is signed', () => {
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...toVault, ...delisted }), limits, 0n)).toEqual({ ok: true });
    // Also when its owner 0 is declared: the co-signer + cold key way out of runbook 4.2.
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...toVault, ...delisted, sourceServerHealthy: false }), limits, 0n)).toEqual({ ok: true });
  });
  test.each(['REFILL', 'SPREAD'] as const)('a %s out of it is still refused', (reason) => {
    const f = reason === 'REFILL' ? facts(delisted) : facts({ ...toVault, ...delisted });
    expect(decide(req({ reason }), f, limits, 0n)).toEqual({ ok: false, reason: 'vault not listed' });
  });
  test.each([
    ['not built by the registry', { vaultFromRegistry: false }, 'vault not built by the registry'],
    ['not co-owned by this co-signer', { iAmOwner: false }, 'not an owner of this vault'],
  ])('a ROTATION out of a delisted vault %s is refused', (_name, over, reason) => {
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...toVault, ...delisted, ...over }), limits, 0n)).toEqual({ ok: false, reason });
  });
  test.each([
    ['not listed', { destinationKind: 'none' as const }, 'destination not listed'],
    ['declared', { destinationCompromised: true }, 'destination compromised'],
    ['not built by the registry', { destinationFromRegistry: false }, 'destination vault not built by the registry'],
    ['not co-owned by the co-signer and cold key', { destinationOwnersOk: false }, 'destination vault not co-owned by the co-signer and cold key'],
    ['the hot wallet', { destinationKind: 'hot' as const, destinationFromRegistry: false, destinationOwnersOk: false }, 'rotation or spread must go to a vault'],
  ])('a ROTATION out of a delisted vault to a destination %s is refused', (_name, over, reason) => {
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...toVault, ...delisted, ...over }), limits, 0n)).toEqual({ ok: false, reason });
  });
  test('the per-move limit still holds', () => {
    expect(decide(req({ reason: 'ROTATION', amount: limits.perMove + 1n }), facts({ ...toVault, ...delisted }), limits, 0n))
      .toEqual({ ok: false, reason: 'above the per-move limit' });
  });
});

describe('a destination co-owned by the next co-signer (NEXT_COSIGNER, with the cold key or NEXT_COLD)', () => {
  const next = { destinationKind: 'vault', destinationFromRegistry: true, destinationOwnersOk: false, destinationOwnersNext: true, destinationOwnersHealthy: true } as const;
  test('a ROTATION into it is signed, out of a listed or a delisted vault', () => {
    expect(decide(req({ reason: 'ROTATION' }), facts(next), limits, 0n)).toEqual({ ok: true });
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...next, vaultListed: false }), limits, 0n)).toEqual({ ok: true });
  });
  test('a SPREAD into it is refused: only a rotation moves money to the next co-signer', () => {
    expect(decide(req({ reason: 'SPREAD' }), facts(next), limits, 0n))
      .toEqual({ ok: false, reason: 'destination vault not co-owned by the co-signer and cold key' });
  });
  test('a REFILL into it is refused', () => {
    expect(decide(req(), facts(next), limits, 0n))
      .toEqual({ ok: false, reason: 'destination vault not co-owned by the co-signer and cold key' });
  });
  test.each([
    ['not built by the registry', { destinationFromRegistry: false }, 'destination vault not built by the registry'],
    ['declared', { destinationCompromised: true }, 'destination compromised'],
    ['not listed', { destinationKind: 'none' as const }, 'destination not listed'],
  ])('a ROTATION into a next-pair vault %s is refused', (_name, over, reason) => {
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...next, ...over }), limits, 0n)).toEqual({ ok: false, reason });
  });
});

describe('a destination vault whose co-signer or cold key (owner 1 or 2) the admin declared', () => {
  const sick = { ...toVault, destinationOwnersHealthy: false } as const;
  test.each(['ROTATION', 'SPREAD'] as const)('a %s into it is refused', (reason) => {
    expect(decide(req({ reason }), facts(sick), limits, 0n)).toEqual({ ok: false, reason: 'destination vault has a declared co-signer or cold key' });
  });
  test('also when it is a vault of the next co-signer, and out of a delisted or owner-0-declared vault', () => {
    const nextSick = { ...sick, destinationOwnersOk: false, destinationOwnersNext: true };
    expect(decide(req({ reason: 'ROTATION' }), facts(nextSick), limits, 0n)).toEqual({ ok: false, reason: 'destination vault has a declared co-signer or cold key' });
    expect(decide(req({ reason: 'ROTATION' }), facts({ ...sick, vaultListed: false, sourceServerHealthy: false }), limits, 0n))
      .toEqual({ ok: false, reason: 'destination vault has a declared co-signer or cold key' });
  });
  test('the hot wallet is not a vault: a refill does not depend on it', () => {
    expect(decide(req(), facts({ destinationOwnersHealthy: false }), limits, 0n)).toEqual({ ok: true });
  });
});
