import { Address, Keypair, nativeToScVal, xdr, StrKey } from '@stellar/stellar-sdk';
import { parseProposeEntry, readStellarFacts, stellarRefillSettled, type StellarChain, type View } from './stellar';
import { proposeEntry } from './entry-fixture';

function entry(fn: string, credential: string, nested = 0) {
  return proposeEntry({ fn, credential, nested });
}

test('parses a propose authorisation', () => {
  const me = Keypair.random().publicKey();
  const e = entry('propose', me);
  const p = parseProposeEntry(e.xdr);
  expect(p).toMatchObject({ vault: e.vault, a: e.a, b: me, to: e.to, amount: 5n, credential: me, nested: 0, fn: 'propose' });
  expect(p.salt).toBe('01'.repeat(32));
});

test('reports the function and nested calls so the caller can refuse them', () => {
  const me = Keypair.random().publicKey();
  expect(parseProposeEntry(entry('cancel', me).xdr).fn).toBe('cancel');
  expect(parseProposeEntry(entry('propose', me, 1).xdr).nested).toBe(1);
});

test('a propose whose arguments are not (address, address, address, i128, bytes32) is refused', () => {
  const me = Keypair.random().publicKey();
  const A = (k = Keypair.random().publicKey()) => new Address(k).toScVal();
  const bad: xdr.ScVal[][] = [
    [A(), A(me), A(), nativeToScVal(5n, { type: 'i128' })], // missing salt
    [A(), A(me), A(), nativeToScVal(5n, { type: 'u64' }), nativeToScVal(Buffer.alloc(32))], // amount not i128
    [A(), A(me), A(), nativeToScVal(5n, { type: 'i128' }), nativeToScVal(Buffer.alloc(31))], // short salt
    [A(), A(me), nativeToScVal('x', { type: 'symbol' }), nativeToScVal(5n, { type: 'i128' }), nativeToScVal(Buffer.alloc(32))],
    [A(), A(me), A(), nativeToScVal(5n, { type: 'i128' }), nativeToScVal(Buffer.alloc(32)), A()], // extra arg
  ];
  for (const args of bad) expect(() => parseProposeEntry(proposeEntry({ credential: me, args }).xdr)).toThrow();
});

test('a source-account credential is refused', () => {
  const e = xdr.SorobanAuthorizationEntry.fromXDR(entry('propose', Keypair.random().publicKey()).xdr, 'base64');
  e.credentials(xdr.SorobanCredentials.sorobanCredentialsSourceAccount());
  expect(() => parseProposeEntry(e.toXDR('base64'))).toThrow();
});

// ---- chain facts through a stub view ----

const C = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const G = () => Keypair.random().publicKey();
const me = G(); const cold = G(); const hot = G(); const registry = C(1); const asset = C(2);
const chain: StellarChain = { registry, asset, hot, cold, me };

function stubView(w: {
  fromRegistry?: string[]; kinds?: Record<string, number>; live?: string[]; compromised?: string[];
  owners?: Record<string, string[]>; hotBalance?: bigint;
}): View & { calls: string[] } {
  const calls: string[] = [];
  const f = async (contract: string, fn: string, args: xdr.ScVal[]) => {
    const arg = args[0] ? Address.fromScVal(args[0]).toString() : '';
    calls.push(`${contract}.${fn}(${arg})`);
    if (contract === registry) {
      if (fn === 'from_registry') return (w.fromRegistry ?? []).includes(arg);
      if (fn === 'kind_of') return w.kinds?.[arg] ?? 0;
      if (fn === 'is_destination') return (w.live ?? []).includes(arg);
      if (fn === 'is_compromised') return (w.compromised ?? []).includes(arg);
    }
    if (contract === asset && fn === 'balance') return arg === hot ? (w.hotBalance ?? 0n) : 0n;
    if (fn === 'owners' && w.owners?.[contract]) return w.owners[contract];
    throw new Error(`no ${fn} on ${contract}`);
  };
  return Object.assign(f, { calls });
}

test('a refill from a co-owned registry vault to the configured hot wallet', async () => {
  const vault = C(3);
  const v = stubView({ fromRegistry: [vault], kinds: { [vault]: 1, [hot]: 2 }, live: [vault, hot], owners: { [vault]: [G(), me, cold] }, hotBalance: 7n });
  expect(await readStellarFacts(v, chain, vault, hot)).toEqual({
    vaultFromRegistry: true, vaultListed: true, iAmOwner: true,
    destinationKind: 'hot', destinationFromRegistry: false, destinationOwnersOk: false, destinationOwnersNext: false, destinationOwnersHealthy: false,
    destinationCompromised: false, hotBalance: 7n, sourceServerHealthy: true,
  });
});

test('a rotation needs the destination built by the registry and owned [*, me, cold]', async () => {
  const vault = C(3); const dest = C(4); const rogue = C(5);
  const base = { fromRegistry: [vault, dest, rogue], kinds: { [vault]: 1, [dest]: 1, [rogue]: 1 }, live: [vault, dest, rogue] };
  const v = stubView({ ...base, owners: { [vault]: [G(), me, cold], [dest]: [G(), me, cold], [rogue]: [G(), me, G()] } });
  expect(await readStellarFacts(v, chain, vault, dest)).toMatchObject({ destinationKind: 'vault', destinationFromRegistry: true, destinationOwnersOk: true });
  expect(await readStellarFacts(v, chain, vault, rogue)).toMatchObject({ destinationKind: 'vault', destinationOwnersOk: false });
});

test('the next co-signer (STELLAR_NEXT_COSIGNER / STELLAR_NEXT_COLD): owner 1 next, owner 2 the cold key or the next cold key', async () => {
  const next = G(); const nextCold = G();
  const facts = async (destOwners: string[], c: StellarChain, built = true) => {
    const vault = C(3); const dest = C(4);
    const v = stubView({
      fromRegistry: built ? [vault, dest] : [vault], kinds: { [vault]: 1, [dest]: 1 }, live: [vault, dest],
      owners: { [vault]: [G(), me, cold], [dest]: destOwners },
    });
    return readStellarFacts(v, c, vault, dest);
  };
  const c = { ...chain, nextCosigner: next, nextCold };
  expect(await facts([G(), next, cold], c)).toMatchObject({ destinationOwnersOk: false, destinationOwnersNext: true });
  expect(await facts([G(), next, nextCold], c)).toMatchObject({ destinationOwnersNext: true });
  expect(await facts([G(), next, nextCold], { ...chain, nextCosigner: next })).toMatchObject({ destinationOwnersNext: false });
  expect(await facts([G(), me, nextCold], c)).toMatchObject({ destinationOwnersOk: false, destinationOwnersNext: false });
  expect(await facts([G(), next, G()], c)).toMatchObject({ destinationOwnersNext: false });
  expect(await facts([next, me, cold], c)).toMatchObject({ destinationOwnersOk: true, destinationOwnersNext: false });
  expect(await facts([G(), next, cold], chain)).toMatchObject({ destinationOwnersNext: false });
  expect(await facts([G(), next, cold], c, false)).toMatchObject({ destinationOwnersNext: false });
});

test('a vault not built by the registry is never asked for its owners', async () => {
  const vault = C(3); const dest = C(6);
  const v = stubView({ fromRegistry: [vault], kinds: { [vault]: 1, [dest]: 1 }, live: [vault, dest], owners: { [vault]: [G(), me, cold] } });
  expect(await readStellarFacts(v, chain, vault, dest)).toMatchObject({ destinationFromRegistry: false, destinationOwnersOk: false });
  expect(v.calls.some((c) => c.startsWith(`${dest}.owners`))).toBe(false);
});

test('another key in owner slot 1, another hot wallet, a declared destination', async () => {
  const vault = C(3); const otherHot = G();
  const v = stubView({
    fromRegistry: [vault], kinds: { [vault]: 1, [otherHot]: 2, [hot]: 2 }, live: [vault, otherHot, hot],
    compromised: [hot], owners: { [vault]: [me, G(), cold] },
  });
  expect(await readStellarFacts(v, chain, vault, otherHot)).toMatchObject({ iAmOwner: false, destinationKind: 'none' });
  expect(await readStellarFacts(v, chain, vault, hot)).toMatchObject({ destinationKind: 'hot', destinationCompromised: true });
});

test('the source server key is owner index 0 of the vault, checked with the registry', async () => {
  const vault = C(3); const key0 = G();
  const base = { fromRegistry: [vault], kinds: { [vault]: 1, [hot]: 2 }, live: [vault, hot], owners: { [vault]: [key0, me, cold] } };
  expect((await readStellarFacts(stubView(base), chain, vault, hot)).sourceServerHealthy).toBe(true);
  const declared = stubView({ ...base, compromised: [key0] });
  expect((await readStellarFacts(declared, chain, vault, hot)).sourceServerHealthy).toBe(false);
  expect(declared.calls).toContain(`${registry}.is_compromised(${key0})`);
  // Only index 0: the co-signer or the cold key declared is not the server key.
  expect((await readStellarFacts(stubView({ ...base, compromised: [me, cold] }), chain, vault, hot)).sourceServerHealthy).toBe(true);
});

test('a vault the registry did not build has no trusted owner 0: not healthy', async () => {
  const vault = C(3);
  const v = stubView({ kinds: { [vault]: 1, [hot]: 2 }, live: [vault, hot], owners: { [vault]: [G(), me, cold] } });
  expect((await readStellarFacts(v, chain, vault, hot)).sourceServerHealthy).toBe(false);
  expect(v.calls.some((c) => c.startsWith(`${vault}.owners`))).toBe(false);
});

test('a signed refill counts until it is spent, or until its authorisation expired unused', async () => {
  const vault = C(3);
  const state = { spent: false, pending: null as null | object, ledger: 100 };
  const view: View = async (_c, fn) => (fn === 'spent' ? state.spent : fn === 'pending' ? state.pending : undefined);
  const latest = async () => state.ledger;
  const id = 'ab'.repeat(32);
  expect(await stellarRefillSettled(view, latest, vault, id, 120)).toBe('open'); // still usable
  state.ledger = 121;
  expect(await stellarRefillSettled(view, latest, vault, id, 120)).toBe('expired'); // this authorisation expired, never proposed
  state.pending = { to: 'x', amount: 5n, ready_at: 1n };
  expect(await stellarRefillSettled(view, latest, vault, id, 120)).toBe('open'); // proposed, waiting
  state.pending = null; state.spent = true;
  expect(await stellarRefillSettled(view, latest, vault, id, 120)).toBe('spent'); // executed or cancelled: final for the id
});

test('a destination vault is healthy only while neither its owner 1 nor its owner 2 is declared; its owner 0 is not checked', async () => {
  const vault = C(3); const dest = C(4); const dest0 = G(); const next = G();
  const base = { fromRegistry: [vault, dest], kinds: { [vault]: 1, [dest]: 1 }, live: [vault, dest], owners: { [vault]: [G(), me, cold], [dest]: [dest0, me, cold] } };
  expect((await readStellarFacts(stubView(base), chain, vault, dest)).destinationOwnersHealthy).toBe(true);
  expect((await readStellarFacts(stubView({ ...base, compromised: [dest0] }), chain, vault, dest)).destinationOwnersHealthy).toBe(true);
  expect((await readStellarFacts(stubView({ ...base, compromised: [me] }), chain, vault, dest)).destinationOwnersHealthy).toBe(false);
  expect((await readStellarFacts(stubView({ ...base, compromised: [cold] }), chain, vault, dest)).destinationOwnersHealthy).toBe(false);
  const nb = { ...base, owners: { ...base.owners, [dest]: [dest0, next, cold] } };
  expect(await readStellarFacts(stubView({ ...nb, compromised: [next] }), { ...chain, nextCosigner: next }, vault, dest))
    .toMatchObject({ destinationOwnersNext: true, destinationOwnersHealthy: false });
});
