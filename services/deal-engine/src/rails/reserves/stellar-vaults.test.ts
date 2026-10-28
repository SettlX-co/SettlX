import { randomBytes } from 'node:crypto';
import { Keypair, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { stellarReserveDriver } from './stellar-vaults';

// Real-format addresses: the driver encodes every one of them as an ScAddress.
const G = () => Keypair.random().publicKey();
const C = () => StrKey.encodeContract(randomBytes(32));
const CREG = C(); const CASSET = C(); const CVAULT = C(); const CLISTED = C(); const CGONE = C();
const GCO = G(); const GCOLD = G(); const GHOT = G(); const GOWNER0 = G();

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
  const readFn = (async (_d: any, c: string, fn: string) => (c === CVAULT && fn === 'owners' ? [scValToNative(calls[0].args[1]), GCO, GCOLD] : fn === 'delay' ? 86400n : null)) as any;
  const r = rail();
  const before = Date.now();
  const v = await stellarReserveDriver(r, CREG, 6, invokeFn, readFn).createVault();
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
  const readFn = (async (_d: any, _c: string, fn: string) => (fn === 'owners' ? [Keypair.random().publicKey(), GCO, GCOLD] : 86400n)) as any;
  await expect(stellarReserveDriver(rail(), CREG, 6, invokeFn, readFn).createVault()).rejects.toThrow(/owner 0/);
});

test('proposeMove signs as owner 0 and passes the co-signer callback', async () => {
  let seen: any;
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[], cosign: any) => { seen = { contract, fn, args, signers, cosign }; return { hash: 'h', value: Buffer.alloc(32, 3) }; }) as any;
  const reads: string[] = [];
  const readFn = (async (_d: any, _c: string, fn: string) => { reads.push(fn); return fn === 'owners' ? [GOWNER0, GCO, GCOLD] : { ready_at: 1000n }; }) as any;
  const owner0 = Keypair.random();
  const authorized: any[] = [];
  const authorize = async (b: any) => { authorized.push(b); return { entry: 'SIGNED' }; };
  const ref = '0x' + '01'.repeat(32);
  const r = await stellarReserveDriver(rail(), CREG, 6, invokeFn, readFn, authorize)
    .proposeMove(vaultRow(CVAULT), owner0.secret(), GHOT, 5n, ref, 'REFILL');
  expect(seen.contract).toBe(CVAULT);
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

test('vault balances come back in the rail units, amounts go out in stroops', async () => {
  let sent: any;
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { sent = { contract, fn, args, signers }; return { hash: 'h', value: null }; }) as any;
  const readFn = (async () => 12_349n) as any;
  const r = rail();
  const d = stellarReserveDriver(r, CREG, 6, invokeFn, readFn);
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
  const d = stellarReserveDriver(rail(), CREG, 7, invokeFn, (async () => 123n) as any);
  expect(await d.vaultBalance(CVAULT)).toBe(123n);
  await d.park(CVAULT, 5n);
  expect(scValToNative(sent[2])).toBe(5n);
  expect(() => stellarReserveDriver(rail(), CREG, 8, invokeFn, (async () => 0n) as any)).toThrow(/decimals/);
});

test('executeMove runs the vault transfer by its id, once', async () => {
  const invoked: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { invoked.push({ contract, fn, args, signers }); return { hash: 'hx', value: null }; }) as any;
  let spent = false;
  const readFn = (async (_d: any, _c: string, fn: string) => (fn === 'spent' ? spent : null)) as any;
  const d = stellarReserveDriver(rail(), CREG, 6, invokeFn, readFn);
  const move = { id: 'm', fromVault: 'v', toAddress: GHOT, toVault: null, amount: 1n, reason: 'REFILL' as const, status: 'PROPOSED' as const, readyAt: new Date(0), ref: '0x01', signed: '03'.repeat(32) };
  await expect(d.executeMove(vaultRow(CVAULT), move)).resolves.toBe('hx');
  expect(invoked[0]).toMatchObject({ contract: CVAULT, fn: 'execute', signers: [] });
  expect(Buffer.from(native(invoked[0].args)[0]).toString('hex')).toBe('03'.repeat(32));
  spent = true;
  await expect(d.executeMove(vaultRow(CVAULT), move)).resolves.toBe(`already-done:${'03'.repeat(32)}`);
  await expect(d.executeMove(vaultRow(CVAULT), { ...move, signed: null })).rejects.toThrow(/no transfer id/);
  expect(invoked).toHaveLength(1);
});

test('retire asks the registry, as the creator, and only for a vault it still lists', async () => {
  const invoked: any[] = [];
  const invokeFn = (async (_d: any, contract: string, fn: string, args: any[], signers: Keypair[]) => { invoked.push({ contract, fn, args, signers }); return { hash: 'h', value: null }; }) as any;
  const readFn = (async (_d: any, _c: string, fn: string, args: any[]) => (fn === 'kind_of' ? (scValToNative(args[0]) === CLISTED ? 1 : 0) : null)) as any;
  const r = rail();
  const d = stellarReserveDriver(r, CREG, 6, invokeFn, readFn);
  await d.retire(vaultRow(CLISTED));
  await d.retire(vaultRow(CGONE));
  expect(invoked).toHaveLength(1);
  expect(invoked[0]).toMatchObject({ contract: CREG, fn: 'retire_vault' });
  expect(native(invoked[0].args)).toEqual([r.sponsor.publicKey(), CLISTED]);
  expect(invoked[0].signers.map((k: Keypair) => k.publicKey())).toEqual([r.sponsor.publicKey()]);
});

test('deposits land in the hot wallet: there is nothing to sweep', async () => {
  const d = stellarReserveDriver(rail(), CREG, 6, (async () => ({})) as any, (async () => null) as any);
  await expect(d.sweep(CVAULT, 1n)).rejects.toThrow(/nothing to sweep/);
  await expect(d.inflowBalance()).resolves.toBe(0n);
  expect(d.oneOutflowPerVault).toBe(false);
});
