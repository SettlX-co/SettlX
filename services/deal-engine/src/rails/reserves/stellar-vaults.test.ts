import { randomBytes } from 'node:crypto';
import { Keypair, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { NotSent } from '../outcome';
import { stellarReserveDriver, vaultAddressOf } from './stellar-vaults';
import { ForeignStampedKeys } from './stamped-keys';

// Real-format addresses: the driver encodes every one of them as an ScAddress.
const G = () => Keypair.random().publicKey();
const C = () => StrKey.encodeContract(randomBytes(32));
const CREG = C(); const CASSET = C(); const CVAULT = C(); const CLISTED = C(); const CGONE = C();
const GCO = G(); const GCOLD = G(); const GHOT = G(); const GOWNER0 = G();
/** SettlX's own stamped pair, as RAILS_STELLAR_COSIGNER / RAILS_STELLAR_COLD configure it. */
const EXPECTED = { cosigner: GCO, cold: GCOLD };

const rail = () => ({
  passphrase: 'Test SDF Network ; September 2015', sponsor: Keypair.random(), treasury: Keypair.random(),
  asset: { contractId: () => CASSET }, soroban: {}, network: 'stellar-testnet',
}) as any;

const vaultRow = (address: string) => ({ id: 'v', address, status: 'ACTIVE' as const, activeAt: new Date(0), replaces: null });
const native = (args: any[]) => args.map((a) => scValToNative(a));

test('createVault asks the registry for a vault owned by a fresh owner 0, and keeps only that key', async () => {
  const calls: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { calls.push({ contract, fn, args, signers }); return { hash: 'h', value: CVAULT }; }) as any;
  // The vault's own owners, as the registry stamped them: [owner0 asked for, cosigner, cold].
  const readFn = (async (_d: any, c: string, fn: string) => (c === CVAULT && fn === 'owners' ? [scValToNative(calls[0].args[1]), GCO, GCOLD]
    : c === CREG && fn === 'keys' ? [GCO, GCOLD] : fn === 'delay' ? 86400n : null)) as any;
  const r = rail();
  const before = Date.now();
  const v = await stellarReserveDriver(r, CREG, 6, EXPECTED, invokeFn, readFn).createVault();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ contract: CREG, fn: 'create_vault' });
  const [creator, owner0, salt] = native(calls[0].args);
  expect(creator).toBe(r.sponsor.publicKey());
  expect(owner0).toBe(v.owners[0]);
  expect(Buffer.from(salt)).toHaveLength(32);
  expect(calls[0].signers.map((k: Keypair) => k.publicKey())).toEqual([r.sponsor.publicKey()]);
  expect(v.address).toBe(CVAULT);
  expect(v.owners.slice(1)).toEqual([GCO, GCOLD]);
  expect(Keypair.fromSecret(v.serverSecret).publicKey()).toBe(v.owners[0]);
  expect(v.activeAt.getTime()).toBeGreaterThanOrEqual(before + 86400_000);
});

test('createVault refuses a vault whose owner 0 is not the key it keeps', async () => {
  const invokeFn = (async () => ({ hash: 'h', value: CVAULT })) as any;
  const readFn = (async (_d: any, _c: string, fn: string) => (fn === 'owners' ? [Keypair.random().publicKey(), GCO, GCOLD] : fn === 'keys' ? [GCO, GCOLD] : 86400n)) as any;
  await expect(stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, readFn).createVault()).rejects.toThrow(/owner 0/);
});

test('proposeMove signs as owner 0 and passes the co-signer callback', async () => {
  let seen: any;
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[], cosign: any, notAfter: any) => { seen = { contract, fn, args, signers, cosign, notAfter }; return { hash: 'h', value: Buffer.alloc(32, 3) }; }) as any;
  const reads: string[] = [];
  const readFn = (async (_d: any, _c: string, fn: string) => { reads.push(fn); return fn === 'owners' ? [GOWNER0, GCO, GCOLD] : { ready_at: 1000n }; }) as any;
  const owner0 = Keypair.random();
  const authorized: any[] = [];
  const authorize = async (b: any) => { authorized.push(b); return { entry: 'SIGNED' }; };
  const ref = '0x' + '01'.repeat(32);
  const r = await stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, readFn, authorize)
    .proposeMove(vaultRow(CVAULT), owner0.secret(), GHOT, 5n, ref, 'REFILL', new Date(1_900_000_000_500));
  expect(seen.contract).toBe(CVAULT);
  // The runner's deadline bounds the envelope: nothing lands after it (unix seconds, rounded down).
  expect(seen.notAfter).toBe(1_900_000_000);
  expect(seen.fn).toBe('propose');
  expect(seen.signers.map((k: Keypair) => k.publicKey())).toEqual([owner0.publicKey()]);
  // propose(a, b, to, amount, salt): a is owner 0, b the vault's owner 1 (the co-signer), the amount in stroops.
  const [a, b, to, amount, salt] = native(seen.args);
  expect([a, b, to, amount]).toEqual([owner0.publicKey(), GCO, GHOT, 50n]);
  expect(Buffer.from(salt).toString('hex')).toBe('01'.repeat(32));
  // The callback posts exactly what services/cosigner/src/server.ts parses at /v1/stellar/authorize.
  await expect(seen.cosign('ENTRY', 160)).resolves.toBe('SIGNED');
  expect(authorized).toEqual([{ entry: 'ENTRY', validUntilLedger: 160, reason: 'REFILL' }]);
  expect(r).toEqual({ readyAt: new Date(1_000_000), signed: '03'.repeat(32), tx: 'h' });
  expect(reads).toEqual(['owners', 'pending']);
});

test('proposeMove: a failure before the vault is invoked certainly sent nothing', async () => {
  const invokeFn = (async () => { throw new Error('must not invoke'); }) as any;
  const readFn = (async () => { throw new Error('rpc down'); }) as any;
  const r = stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, readFn).proposeMove(vaultRow(CVAULT), Keypair.random().secret(), GHOT, 5n, '0x' + '01'.repeat(32), 'REFILL');
  await expect(r).rejects.toThrow(/rpc down/);
  await expect(r).rejects.toBeInstanceOf(NotSent);
});

/** A vault whose transfer_id view answers for (to, amount, salt), and whose pending/spent are set by the test. */
function vaultView(state: { pending?: object | null; spent?: boolean }) {
  const reads: any[] = [];
  const id = Buffer.alloc(32, 7);
  const readFn = (async (_d: any, c: string, fn: string, args: any[]) => {
    reads.push({ c, fn, args: native(args) });
    if (fn === 'transfer_id') return id;
    if (fn === 'pending') return state.pending ?? null;
    if (fn === 'spent') return state.spent ?? false;
    return null;
  }) as any;
  return { reads, readFn, idHex: id.toString('hex') };
}
const recorded = (over: object = {}) => ({ id: 'm', fromVault: 'v', toAddress: GHOT, toVault: null, amount: 5n, reason: 'REFILL' as const, status: 'PROPOSED' as const, readyAt: new Date(0), ref: '0x' + '01'.repeat(32), signed: null, unconfirmed: true, ...over });

test('findProposal derives the id from the vault\'s own transfer_id, with the amount in stroops', async () => {
  const state: { pending?: object | null; spent?: boolean } = {};
  const v = vaultView(state);
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, v.readFn);
  await expect(d.findProposal(vaultRow(CVAULT), recorded())).resolves.toEqual({ state: 'absent' });
  const derive = v.reads.find((r) => r.fn === 'transfer_id');
  expect(derive.c).toBe(CVAULT);
  expect([derive.args[0], derive.args[1], Buffer.from(derive.args[2]).toString('hex')]).toEqual([GHOT, 50n, '01'.repeat(32)]);
  state.pending = { to: GHOT, amount: 50n, ready_at: 2_000n };
  await expect(d.findProposal(vaultRow(CVAULT), recorded())).resolves.toEqual({ state: 'pending', readyAt: new Date(2_000_000), signed: v.idHex });
  state.pending = null; state.spent = true;
  await expect(d.findProposal(vaultRow(CVAULT), recorded())).resolves.toEqual({ state: 'spent', id: v.idHex });
  expect(d.proposalWindowMs).toBe(600_000);
});

test('executeMove of a move whose id was never recorded uses the id the vault derives', async () => {
  const v = vaultView({ spent: false });
  const invoked: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[]) => { invoked.push({ contract, fn, args: native(args) }); return { hash: 'hx', value: null }; }) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, v.readFn);
  await expect(d.executeMove(vaultRow(CVAULT), recorded({ signed: null, unconfirmed: false }))).resolves.toBe('hx');
  expect(invoked).toHaveLength(1);
  expect(invoked[0].fn).toBe('execute');
  expect(Buffer.from(invoked[0].args[0]).toString('hex')).toBe(v.idHex);
  // A custody v1 move's `signed` (a transaction, not an id) is not taken for an id either.
  await d.executeMove(vaultRow(CVAULT), recorded({ signed: 'AAAAAgAAAAB...', unconfirmed: false }));
  expect(Buffer.from(invoked[1].args[0]).toString('hex')).toBe(v.idHex);
});

test('vault balances come back in the rail units, amounts go out in stroops', async () => {
  let sent: any;
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { sent = { contract, fn, args, signers }; return { hash: 'h', value: null }; }) as any;
  const readFn = (async () => 12_349n) as any;
  const r = rail();
  const d = stellarReserveDriver(r, CREG, 6, EXPECTED, invokeFn, readFn);
  // 12_349 stroops is 1_234.9 units: rounded down, never up.
  expect(await d.vaultBalance(CVAULT)).toBe(1_234n);
  await expect(d.park(CVAULT, 5n)).resolves.toBe('h');
  expect(sent.contract).toBe(CASSET);
  expect(sent.fn).toBe('transfer');
  expect(native(sent.args)).toEqual([r.treasury.publicKey(), CVAULT, 50n]);
  expect(sent.signers.map((k: Keypair) => k.publicKey())).toEqual([r.treasury.publicKey()]);
});

test('a rail with 7 decimals moves stroops one for one; more than 7 is refused', async () => {
  let sent: any;
  const invokeFn = (async (_d: any, _c: string, _fn: string, args: any[]) => { sent = args; return { hash: 'h', value: null }; }) as any;
  const d = stellarReserveDriver(rail(), CREG, 7, EXPECTED, invokeFn, (async () => 123n) as any);
  expect(await d.vaultBalance(CVAULT)).toBe(123n);
  await d.park(CVAULT, 5n);
  expect(scValToNative(sent[2])).toBe(5n);
  expect(() => stellarReserveDriver(rail(), CREG, 8, EXPECTED, invokeFn, (async () => 0n) as any)).toThrow(/decimals/);
});

test('executeMove runs the vault transfer by its id, once', async () => {
  const invoked: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { invoked.push({ contract, fn, args, signers }); return { hash: 'hx', value: null }; }) as any;
  let spent = false;
  const readFn = (async (_d: any, _c: string, fn: string) => (fn === 'spent' ? spent : null)) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, readFn);
  const move = { id: 'm', fromVault: 'v', toAddress: GHOT, toVault: null, amount: 1n, reason: 'REFILL' as const, status: 'PROPOSED' as const, readyAt: new Date(0), ref: '0x01', signed: '03'.repeat(32), unconfirmed: false };
  await expect(d.executeMove(vaultRow(CVAULT), move)).resolves.toBe('hx');
  expect(invoked[0]).toMatchObject({ contract: CVAULT, fn: 'execute', signers: [] });
  expect(Buffer.from(native(invoked[0].args)[0]).toString('hex')).toBe('03'.repeat(32));
  spent = true;
  await expect(d.executeMove(vaultRow(CVAULT), move)).resolves.toBe(`already-done:${'03'.repeat(32)}`);
  expect(invoked).toHaveLength(1);
});

test('retire asks the registry, as the creator, and only for a vault it still lists', async () => {
  const invoked: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { invoked.push({ contract, fn, args, signers }); return { hash: 'h', value: null }; }) as any;
  const readFn = (async (_d: any, _c: string, fn: string, args: any[]) => (fn === 'kind_of' ? (scValToNative(args[0]) === CLISTED ? 1 : 0) : null)) as any;
  const r = rail();
  const d = stellarReserveDriver(r, CREG, 6, EXPECTED, invokeFn, readFn);
  await d.retire(vaultRow(CLISTED));
  await d.retire(vaultRow(CGONE));
  expect(invoked).toHaveLength(1);
  expect(invoked[0]).toMatchObject({ contract: CREG, fn: 'retire_vault' });
  expect(native(invoked[0].args)).toEqual([r.sponsor.publicKey(), CLISTED]);
  expect(invoked[0].signers.map((k: Keypair) => k.publicKey())).toEqual([r.sponsor.publicKey()]);
});

test('deposits land in the hot wallet: there is nothing to sweep', async () => {
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, (async () => null) as any);
  await expect(d.sweep(CVAULT, 1n)).rejects.toThrow(/nothing to sweep/);
  await expect(d.inflowBalance()).resolves.toBe(0n);
  expect(d.oneOutflowPerVault).toBe(false);
});

test('whether a vault\'s owner 0 is declared: owners()[0], read once, checked with the registry', async () => {
  const declared = new Set<string>();
  const reads: string[] = [];
  const readFn = (async (_d: any, c: string, fn: string, args: any[]) => {
    const arg = args[0] ? String(scValToNative(args[0])) : '';
    reads.push(`${c === CREG ? 'registry' : c === CVAULT ? 'vault' : c}.${fn}(${arg})`);
    if (c === CVAULT && fn === 'owners') return [GOWNER0, GCO, GCOLD];
    if (c === CREG && fn === 'is_compromised') return declared.has(arg);
    throw new Error(`unexpected ${fn}`);
  }) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, readFn);
  await expect(d.serverKeyDeclared(vaultRow(CVAULT))).resolves.toBe(false);
  // Only owner index 0: the co-signer declared is not the server key.
  declared.add(GCO);
  await expect(d.serverKeyDeclared(vaultRow(CVAULT))).resolves.toBe(false);
  declared.add(GOWNER0);
  await expect(d.serverKeyDeclared(vaultRow(CVAULT))).resolves.toBe(true);
  expect(reads).toEqual(['vault.owners()', `registry.is_compromised(${GOWNER0})`, `registry.is_compromised(${GOWNER0})`, `registry.is_compromised(${GOWNER0})`]);
});

test('whether a vault\'s owner 1 (the co-signer key) is declared: owners()[1], checked with the registry', async () => {
  const declared = new Set<string>([GOWNER0]);
  const reads: string[] = [];
  const readFn = (async (_d: any, c: string, fn: string, args: any[]) => {
    const arg = args[0] ? String(scValToNative(args[0])) : '';
    reads.push(`${c === CREG ? 'registry' : c === CVAULT ? 'vault' : c}.${fn}(${arg})`);
    if (c === CVAULT && fn === 'owners') return [GOWNER0, GCO, GCOLD];
    if (c === CREG && fn === 'is_compromised') return declared.has(arg);
    throw new Error(`unexpected ${fn}`);
  }) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, readFn);
  await expect(d.cosignerKeyDeclared(vaultRow(CVAULT))).resolves.toBe(false);
  declared.add(GCO);
  await expect(d.cosignerKeyDeclared(vaultRow(CVAULT))).resolves.toBe(true);
  // The owners are read once and shared with the owner-0 check.
  await expect(d.serverKeyDeclared(vaultRow(CVAULT))).resolves.toBe(true);
  expect(reads.filter((r) => r.endsWith('owners()'))).toEqual(['vault.owners()']);
});

test('a destination is listed, declared, or no longer a destination; Stellar authorisations expire, so none is kept', async () => {
  const reg = { declared: new Set<string>(), listed: new Set<string>([GHOT]) };
  const readFn = (async (_d: any, c: string, fn: string, args: any[]) => {
    const arg = String(scValToNative(args[0]));
    if (c === CREG && fn === 'is_compromised') return reg.declared.has(arg);
    if (c === CREG && fn === 'is_destination') return reg.listed.has(arg);
    throw new Error(`unexpected ${fn}`);
  }) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, readFn);
  expect(d.keepsCosignature).toBe(false);
  await expect(d.destinationState(GHOT)).resolves.toBe('listed');
  await expect(d.destinationState(G())).resolves.toBe('unlisted');
  reg.declared.add(GHOT);
  await expect(d.destinationState(GHOT)).resolves.toBe('declared');
});

test('a vault is listed while the registry\'s kind_of says vault (1)', async () => {
  const kinds = new Map<string, number>([[CVAULT, 1]]);
  const readFn = (async (_d: any, c: string, fn: string, args: any[]) => {
    if (c === CREG && fn === 'kind_of') return kinds.get(String(scValToNative(args[0]))) ?? 0;
    throw new Error(`unexpected ${fn}`);
  }) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, readFn);
  await expect(d.vaultListed(vaultRow(CVAULT))).resolves.toBe(true);
  kinds.set(CVAULT, 2);
  await expect(d.vaultListed(vaultRow(CVAULT))).resolves.toBe(false);
  kinds.delete(CVAULT);
  await expect(d.vaultListed(vaultRow(CVAULT))).resolves.toBe(false);
});

test('DE:L-3: an owner-0 secret that does not parse is refused as NotSent with only the vault id, and the vault is never invoked', async () => {
  const bad = `S${'A'.repeat(54)}\n`;
  let invoked = 0;
  const invokeFn = (async () => { invoked++; return { hash: 'h', value: Buffer.alloc(32) }; }) as any;
  const readFn = (async () => { invoked++; return [GOWNER0, GCO, GCOLD]; }) as any;
  const e = await stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, readFn)
    .proposeMove(vaultRow(CVAULT), bad, GHOT, 5n, '0x' + '01'.repeat(32), 'REFILL').catch((x) => x);
  expect(e).toBeInstanceOf(NotSent);
  expect(e.message).toBe('owner-0 key for vault v does not parse');
  expect(e.cause).toBeUndefined();
  expect(String(e.stack)).not.toContain('AAAA');
  expect(invoked).toBe(0);
});

test('cancelMove (DE:M-1): cancel(owner 0, id), authorised by owner 0 alone', async () => {
  const invoked: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { invoked.push({ contract, fn, args, signers }); return { hash: 'hc', value: null }; }) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, (async () => null) as any);
  const owner0 = Keypair.random();
  const move = { id: 'm', fromVault: 'v', toAddress: GHOT, toVault: null, amount: 1n, reason: 'REFILL' as const, status: 'PROPOSED' as const, readyAt: new Date(0), ref: '0x01', signed: '04'.repeat(32), unconfirmed: false };
  await expect(d.cancelMove(vaultRow(CVAULT), owner0.secret(), move)).resolves.toBe('hc');
  expect(invoked).toHaveLength(1);
  expect(invoked[0]).toMatchObject({ contract: CVAULT, fn: 'cancel' });
  const [owner, id] = native(invoked[0].args);
  expect(owner).toBe(owner0.publicKey());
  expect(Buffer.from(id).toString('hex')).toBe('04'.repeat(32));
  expect(invoked[0].signers.map((k: Keypair) => k.publicKey())).toEqual([owner0.publicKey()]);
});

test('whether a vault\'s owner 2 (the cold key) is declared: owners()[2], checked with the registry (DE:L-2)', async () => {
  const declared = new Set<string>();
  const readFn = (async (_d: any, c: string, fn: string, args: any[]) => {
    const arg = args[0] ? String(scValToNative(args[0])) : '';
    if (c === CVAULT && fn === 'owners') return [GOWNER0, GCO, GCOLD];
    if (c === CREG && fn === 'is_compromised') return declared.has(arg);
    throw new Error(`unexpected ${fn}`);
  }) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, readFn);
  declared.add(GCO);
  await expect(d.coldKeyDeclared(vaultRow(CVAULT))).resolves.toBe(false);
  declared.add(GCOLD);
  await expect(d.coldKeyDeclared(vaultRow(CVAULT))).resolves.toBe(true);
});

describe('the stamped pair (final review I-1)', () => {
  test('no vault is opened while the registry stamps a pair that is not SettlX\'s: nothing is invoked', async () => {
    const A = G(); const B = G();
    for (const keys of [[A, B], [GCO, B], [A, GCOLD], [GCOLD, GCO]]) {
      const invoked: string[] = [];
      const invokeFn = (async (_d: any, _c: string, fn: string) => { invoked.push(fn); return { hash: 'h', value: CVAULT }; }) as any;
      const readFn = (async (_d: any, c: string, fn: string) => (c === CREG && fn === 'keys' ? keys : null)) as any;
      const e = await stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, readFn).createVault().catch((x) => x);
      expect(e).toBeInstanceOf(ForeignStampedKeys);
      expect(e.message.startsWith(`stellar-testnet: the registry stamps keys that are not SettlX's (${keys[0]}, ${keys[1]}): the multisig changed the keys; `)).toBe(true);
      expect(invoked).toEqual([]);
    }
  });

  test('a registry keys() answer that is not a pair opens nothing', async () => {
    const invoked: string[] = [];
    const invokeFn = (async (_d: any, _c: string, fn: string) => { invoked.push(fn); return { hash: 'h', value: CVAULT }; }) as any;
    const readFn = (async () => null) as any;
    await expect(stellarReserveDriver(rail(), CREG, 6, EXPECTED, invokeFn, readFn).createVault()).rejects.toThrow(/registry.keys/);
    expect(invoked).toEqual([]);
  });

  test('stampedKeys is owners()[1] and owners()[2], read once, as owner 0 is', async () => {
    const reads: string[] = [];
    const readFn = (async (_d: any, c: string, fn: string) => { reads.push(`${fn} ${c === CVAULT ? 'vault' : c}`); return [GOWNER0, GCO, GCOLD]; }) as any;
    const d = stellarReserveDriver(rail(), CREG, 6, EXPECTED, (async () => ({})) as any, readFn);
    expect(d.expectedKeys).toBe(EXPECTED);
    await expect(d.stampedKeys(vaultRow(CVAULT))).resolves.toEqual([GCO, GCOLD]);
    await expect(d.stampedKeys(vaultRow(CVAULT))).resolves.toEqual([GCO, GCOLD]);
    expect(reads).toEqual(['owners vault']);
  });
});

test('vaultAddressOf is the address the registry builds a vault at (the testnet vault of 2026-10-31, transaction 96e4bab3...)', () => {
  expect(vaultAddressOf('Test SDF Network ; September 2015', 'CCCJAYVC4PCPEJYEMXYJHVAUYC5G2M3AUUXCZ4FLYK2YXLJAX3AVX432',
    'c2d02c37a5900ddd32f4c7cd8f10288c6d80e3487028ad977d85b2bed8a9d7b9')).toBe('CAHDWLWIPJNYOC3OMQJZSGOIJLFPIYAIP2XZUMSQD3NTVSC3BAALCM4S');
});

describe('createVault: a creation whose outcome is not known is looked up, never simply sent again with another key', () => {
  const T0 = 1_900_000_000_000;
  let now = T0;
  beforeEach(() => { now = T0; jest.spyOn(Date, 'now').mockImplementation(() => now); });
  afterEach(() => { jest.restoreAllMocks(); });

  /** A registry of its own per test. `answer` is what each create_vault does; `landed` are the vaults it lists. */
  function registry(answer: (n: number) => void) {
    const reg = C();
    const sent: Array<{ owner0: string; address: string; notAfter: number }> = [];
    const landed = new Map<string, string>(); // address -> owner 0
    const broken = new Set<string>(); // reads that fail
    const r = rail();
    const invokeFn = (async (_d: any, _c: string, _fn: string, args: any[], _s: Keypair[], _co: any, notAfter: number) => {
      const [, owner0, salt] = native(args);
      const address = vaultAddressOf(r.passphrase, reg, Buffer.from(salt).toString('hex'));
      sent.push({ owner0, address, notAfter });
      answer(sent.length);
      landed.set(address, owner0);
      return { hash: 'h', value: address };
    }) as any;
    const readFn = (async (_d: any, c: string, fn: string, args: any[]) => {
      if (broken.has(fn)) throw new Error(`${fn}: rpc 502`);
      if (fn === 'keys') return [GCO, GCOLD];
      if (fn === 'delay') return 86400n;
      if (fn === 'kind_of') return landed.has(native(args)[0]) ? 1 : 0;
      if (fn === 'owners' && landed.has(c)) return [landed.get(c), GCO, GCOLD];
      throw new Error(`unexpected read ${fn}`);
    }) as any;
    // A new driver every time, as each pass of the engine builds one.
    return { sent, landed, broken, create: () => stellarReserveDriver(r, reg, 6, EXPECTED, invokeFn, readFn).createVault() };
  }

  test('it landed although its answer could not be read: the next pass takes that vault, with its key, and sends nothing', async () => {
    const g = registry(() => { throw new Error('create_vault: transaction h not confirmed by its time limit'); });
    await expect(g.create()).rejects.toThrow(/not confirmed/);
    g.landed.set(g.sent[0].address, g.sent[0].owner0);
    const v = await g.create();
    expect(v.address).toBe(g.sent[0].address);
    expect(v.owners).toEqual([g.sent[0].owner0, GCO, GCOLD]);
    expect(Keypair.fromSecret(v.serverSecret).publicKey()).toBe(g.sent[0].owner0);
    expect(g.sent).toHaveLength(1);
  });

  test('it landed and a read after it failed: likewise', async () => {
    const g = registry(() => {});
    g.broken.add('owners');
    await expect(g.create()).rejects.toThrow(/rpc 502/);
    g.broken.clear();
    expect((await g.create()).address).toBe(g.sent[0].address);
    expect(g.sent).toHaveLength(1);
  });

  test('while it may still land, or cannot be looked up, nothing is sent; once it no longer can, a new one is', async () => {
    const g = registry((n) => { if (n === 1) throw new Error('socket hang up'); });
    await expect(g.create()).rejects.toThrow(/hang up/);
    const deadline = g.sent[0].notAfter * 1000; // the envelope's maxTime is never later
    expect(deadline).toBeGreaterThan(T0);
    now = deadline;
    await expect(g.create()).rejects.toThrow(/outcome is not known yet/);
    now = deadline + 3600_000;
    g.broken.add('kind_of');
    await expect(g.create()).rejects.toThrow(/rpc 502/);
    expect(g.sent).toHaveLength(1);
    g.broken.clear();
    const v = await g.create();
    expect(g.sent).toHaveLength(2);
    expect(v.address).toBe(g.sent[1].address);
    expect(g.sent[1].owner0).not.toBe(g.sent[0].owner0);
  });

  test('one that certainly never reached the chain is not waited for, and a vault returned is not returned again', async () => {
    const g = registry((n) => { if (n === 1) throw new NotSent('create_vault: simulation failed'); });
    await expect(g.create()).rejects.toBeInstanceOf(NotSent);
    const a = await g.create();
    const b = await g.create();
    expect(g.sent).toHaveLength(3);
    expect([a.address, b.address]).toEqual([g.sent[1].address, g.sent[2].address]);
  });
});
