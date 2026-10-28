import { decide, type ChainFacts, type Limits, type MoveRequest } from './policy';

const U = 10n ** 6n;
const limits: Limits = { perMove: 500_000n * U, per24h: 1_000_000n * U, hotCeiling: 500_000n * U };
const facts = (p: Partial<ChainFacts> = {}): ChainFacts => ({
  vaultFromRegistry: true, vaultListed: true, iAmOwner: true,
  destinationKind: 'hot', destinationFromRegistry: false, destinationCompromised: false,
  hotBalance: 10_000n * U, ...p,
});
const req = (p: Partial<MoveRequest> = {}): MoveRequest => ({
  network: 'ethereum-sepolia', vault: '0xv', to: '0xhot', amount: 50_000n * U, reason: 'REFILL', ...p,
});
const toVault = { destinationKind: 'vault', destinationFromRegistry: true } as const;

test('a refill to the hot wallet within limits is signed', () => {
  expect(decide(req(), facts(), limits, 0n)).toEqual({ ok: true });
});

test.each([
  ['vault not built by the registry', facts({ vaultFromRegistry: false }), req()],
  ['vault not listed', facts({ vaultListed: false }), req()],
  ['not an owner of this vault', facts({ iAmOwner: false }), req()],
  ['destination not listed', facts({ destinationKind: 'none' }), req()],
  ['destination compromised', facts({ destinationCompromised: true }), req()],
  ['destination vault compromised', facts({ ...toVault, destinationCompromised: true }), req({ reason: 'ROTATION' })],
  ['refill must go to the hot wallet', facts(toVault), req()],
  ['rotation must go to a vault', facts({ destinationKind: 'hot' }), req({ reason: 'ROTATION' })],
  ['spread must go to a vault', facts({ destinationKind: 'hot' }), req({ reason: 'SPREAD' })],
  ['above the per-move limit', facts(), req({ amount: 500_001n * U })],
  ['rotation above the per-move limit', facts(toVault), req({ reason: 'ROTATION', amount: 500_001n * U })],
  ['refill would overfill the hot wallet', facts({ hotBalance: 490_000n * U }), req({ amount: 20_000n * U })],
  ['zero amount', facts(), req({ amount: 0n })],
  ['negative amount', facts(), req({ amount: -1n })],
  ['negative amount on a rotation', facts(toVault), req({ reason: 'ROTATION', amount: -1n })],
  ['unknown reason', facts(toVault), req({ reason: 'SWEEP' as never })],
])('refuses: %s', (_name, f, r) => {
  expect(decide(r, f, limits, 0n).ok).toBe(false);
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
      const d = decide(req({ reason }), facts({ destinationKind: 'vault', destinationFromRegistry: false }), limits, 0n);
      expect(d).toEqual({ ok: false, reason: 'destination vault not built by the registry' });
    },
  );
  test('a hot destination does not need to be registry-built', () => {
    expect(decide(req(), facts({ destinationKind: 'hot', destinationFromRegistry: false }), limits, 0n).ok).toBe(true);
  });
});
