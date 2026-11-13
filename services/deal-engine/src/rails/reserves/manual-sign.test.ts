import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, TransactionBuilder, hash, xdr } from '@stellar/stellar-sdk';
import {
  buildEvmPayload, buildStellarPayload, checkEvmPayload, checkStellarPayload, cli, combineEvm, combineStellarOperation, describe as review,
  evmSignatureFrom, readKeyFile, signEvm, signStellar, stellarEnvelope, stellarPrepared, stellarSignatureFrom,
  stellarSignatureFromRaw, stellarTransferId, type StellarPayload,
} from './manual-sign';
import { stellarReserveDriver } from './stellar-vaults';

/**
 * Vectors recorded from the contracts themselves (task 20, 2026-10-29):
 *
 * EVM: private blockchain contracts/origin/ReserveVault.sol, deployed on the
 * in-process Hardhat network (chain 31337) by deployer nonce 1 with owners
 * [id("owner0"), id("owner1"), id("owner2")] as private keys; its own
 * transferDigest / rescueDigest / adminRescueDigest / cancelDigest /
 * transferId views returned the values below. The same run accepted
 * propose(to, amount, salt, sigA, sigB) built by this tool from owner 0's and
 * owner 2's signatures (event Proposed), and then cancel(id, sig) by owner 2
 * (event Cancelled).
 *
 * Stellar: SettlX contracts/reserve-vault, ReserveVault::transfer_id run in a
 * soroban-sdk 26 test on the two inputs below.
 */
const HARDHAT = {
  chainId: '31337',
  vault: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512',
  owners: ['0xdabE5DCe883D64AF45840E765B26B280F359ad3E', '0xCe9A87013DB006Dde79E7382bf48D45bF891e90D', '0x5a948F7c15e2262715bbd4Dc4A2d8A8b55F6D731'],
  guardian: '0x619d5D1E620c70442e67726b0E4cBf8c6E111b19',
  to: '0x00000000000000000000000000000000000000d1',
  amount: '123456789',
  salt: '0xad7b6b88034155f1e86d31a54d7723ede2183a6538ecab39ce7a7144ff280fcd', // id("salt-1")
  id: '0x44619605d54cd4dfb32bcf46f664d13be5f4460cdc530d0dff11e66b392bc003',
  transferDigest: '0xf1a6161268ec5177b321e826458ba14fe2130433ac0a5b85506084ed088e83e2',
  rescueDigest: '0x6436f18abe4404b4dacf2122c6faf9282c895566447ca571e71bdb8a09b4a2d0',
  adminRescueDigest: '0xbc91e2e3c26f6214cc2b43539cf100cabecd8089956e32221779911379772a7a',
  cancelDigest: '0x951c7fb2e670c0d526e6f5b7df414e913bd9a0c4991c3b5db4ec6d9e56b3a129',
};
const key = (s: string) => new ethers.Wallet(ethers.id(s));
const [o0, o1, o2] = ['owner0', 'owner1', 'owner2'].map(key);
const guardian = key('guardian');
const move = { chainId: HARDHAT.chainId, vault: HARDHAT.vault, to: HARDHAT.to, amount: HARDHAT.amount, salt: HARDHAT.salt, owners: HARDHAT.owners };

describe('EVM: the digest is the vault\'s own', () => {
  test('the recorded keys are the recorded owners', () => {
    expect([o0, o1, o2].map((w) => w.address)).toEqual(HARDHAT.owners);
    expect(guardian.address).toBe(HARDHAT.guardian);
  });

  test.each([
    ['transfer', 'transferDigest'], ['rescue', 'rescueDigest'], ['admin-rescue', 'adminRescueDigest'],
  ] as const)('%s matches ReserveVault.%s on the recorded vector', (kind, view) => {
    const p = buildEvmPayload({ kind, ...move });
    expect(p.digest).toBe(HARDHAT[view]);
    expect(p.id).toBe(HARDHAT.id);
  });

  test('cancel matches ReserveVault.cancelDigest(id)', () => {
    expect(buildEvmPayload({ kind: 'cancel', chainId: '31337', vault: HARDHAT.vault, id: HARDHAT.id }).digest).toBe(HARDHAT.cancelDigest);
  });

  test('on Sepolia the digest is OpenZeppelin\'s EIP-712 hash, written out by hand', () => {
    const p = buildEvmPayload({ kind: 'rescue', ...move, chainId: '11155111' });
    const enc = ethers.AbiCoder.defaultAbiCoder();
    const domain = ethers.keccak256(enc.encode(['bytes32', 'bytes32', 'bytes32', 'uint256', 'address'], [
      ethers.id('EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)'),
      ethers.id('SettlX reserve vault'), ethers.id('1'), 11155111n, HARDHAT.vault,
    ]));
    const struct = ethers.keccak256(enc.encode(['bytes32', 'address', 'uint256', 'bytes32'], [
      ethers.id('Rescue(address to,uint256 amount,bytes32 salt)'), HARDHAT.to, BigInt(HARDHAT.amount), HARDHAT.salt,
    ]));
    expect(p.digest).toBe(ethers.keccak256(ethers.concat(['0x1901', domain, struct])));
  });

  test('the wallet file is eth_signTypedData_v4 typed data whose hash is the digest', () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    expect(p.typedData.primaryType).toBe('Transfer');
    expect(p.typedData.domain).toEqual({ name: 'SettlX reserve vault', version: '1', chainId: 31337, verifyingContract: HARDHAT.vault });
    const { EIP712Domain, ...types } = p.typedData.types;
    expect(EIP712Domain.map((f) => f.name)).toEqual(['name', 'version', 'chainId', 'verifyingContract']);
    expect(ethers.TypedDataEncoder.hash(p.typedData.domain, types, p.typedData.message)).toBe(p.digest);
  });
});

describe('EVM: a two-signature bundle', () => {
  const abi = new ethers.Interface(JSON.parse(readFileSync(join(__dirname, 'abi', 'ReserveVault.json'), 'utf8')).abi);

  test('verifies: the calldata is propose(to, amount, salt, sigA, sigB) and both signatures recover to two owners', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const sub = combineEvm(p, [await signEvm(p, o0.privateKey), await signEvm(p, o2.privateKey)]);
    expect(sub.fn).toBe('propose');
    expect(sub.signers).toEqual([o0.address, o2.address]);
    const d = abi.decodeFunctionData('propose', sub.calldata);
    expect([d[0], d[1], d[2]]).toEqual([ethers.getAddress(HARDHAT.to), BigInt(HARDHAT.amount), HARDHAT.salt]);
    expect([ethers.recoverAddress(HARDHAT.transferDigest, d[3]), ethers.recoverAddress(HARDHAT.transferDigest, d[4])]).toEqual([o0.address, o2.address]);
  });

  test('the same as a wallet signing the .eip712.json file would give', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const { EIP712Domain: _d, ...types } = p.typedData.types;
    const fromWallet = await o2.signTypedData(p.typedData.domain, types, p.typedData.message);
    expect(evmSignatureFrom(p, fromWallet)).toEqual(await signEvm(p, o2.privateKey));
  });

  test('a signature with v = 0/1 is normalised to the 27/28 the contract takes', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const s = await signEvm(p, o1.privateKey);
    const sig = ethers.Signature.from(s.signature);
    const low = ethers.concat([sig.r, sig.s, sig.v === 27 ? '0x00' : '0x01']);
    expect(evmSignatureFrom(p, low).signature).toBe(s.signature);
  });

  test('rescue, admin rescue and cancel take one signature each, in the vault\'s own function', async () => {
    const r = buildEvmPayload({ kind: 'rescue', ...move });
    expect(abi.decodeFunctionData('proposeRescue', combineEvm(r, [await signEvm(r, o2.privateKey)]).calldata)[0]).toBe(ethers.getAddress(HARDHAT.to));
    const a = buildEvmPayload({ kind: 'admin-rescue', ...move, guardian: guardian.address });
    const sa = combineEvm(a, [await signEvm(a, guardian.privateKey)]);
    expect(sa.fn).toBe('adminRescue');
    expect(sa.sender).toMatch(/Safe/);
    expect(ethers.recoverAddress(HARDHAT.adminRescueDigest, abi.decodeFunctionData('adminRescue', sa.calldata)[3])).toBe(guardian.address);
    const c = buildEvmPayload({ kind: 'cancel', chainId: '31337', vault: HARDHAT.vault, id: HARDHAT.id, owners: HARDHAT.owners });
    expect(abi.decodeFunctionData('cancel', combineEvm(c, [await signEvm(c, o2.privateKey)]).calldata)[0]).toBe(HARDHAT.id);
  });

  test('refuses the same key twice, one signature for a propose, and a signer who is not an owner', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const s0 = await signEvm(p, o0.privateKey);
    expect(() => combineEvm(p, [s0, s0])).toThrow(/same key/);
    expect(() => combineEvm(p, [s0])).toThrow(/takes 2 signatures/);
    await expect(signEvm(p, ethers.Wallet.createRandom().privateKey)).rejects.toThrow(/not an owner of the vault/);
    const stranger = await ethers.Wallet.createRandom().signTypedData(...(() => {
      const { EIP712Domain: _d, ...types } = p.typedData.types; return [p.typedData.domain, types, p.typedData.message] as const;
    })());
    expect(() => evmSignatureFrom(p, stranger)).toThrow(/not an owner/);
  });

  test('an admin rescue is never co-signed by an owner, and only by the guardian the payload names', async () => {
    const a = buildEvmPayload({ kind: 'admin-rescue', ...move, guardian: guardian.address });
    await expect(signEvm(a, o2.privateKey)).rejects.toThrow(/is an owner of the vault/);
    await expect(signEvm(a, ethers.Wallet.createRandom().privateKey)).rejects.toThrow(/not the guardian/);
  });

  test('a signature over another proposal is refused', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const other = buildEvmPayload({ kind: 'transfer', ...move, amount: '1' });
    const s = await signEvm(other, o0.privateKey);
    const good = await signEvm(p, o2.privateKey);
    expect(() => combineEvm(p, [s, good])).toThrow(/another proposal/);
  });
});

describe('EVM: the co-signature (--cosigner-sig) is owner 1\'s', () => {
  test('the cold-key ceremony: propose(to, amount, ref, sigCold, <co-signature>), the co-signature checked to be owner 1\'s', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const sub = combineEvm(p, [await signEvm(p, o2.privateKey)], { cosigner: await signEvm(p, o1.privateKey) });
    expect(sub.signers).toEqual([o2.address, o1.address]);
    expect(sub.args.find(([k]) => k === 'sigB')![1]).toBe((await signEvm(p, o1.privateKey)).signature);
  });

  test('refuses a co-signature by another owner, without --owners, or on anything but a transfer', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    await expect((async () => combineEvm(p, [await signEvm(p, o2.privateKey)], { cosigner: await signEvm(p, o0.privateKey) }))())
      .rejects.toThrow(/not by owner 1, the co-signer/);
    const bare = buildEvmPayload({ kind: 'transfer', ...move, owners: undefined });
    const o1sig = await signEvm(bare, o1.privateKey);
    const o2sig = await signEvm(bare, o2.privateKey);
    expect(() => combineEvm(bare, [o2sig], { cosigner: o1sig })).toThrow(/needs the vault's owners/);
    expect(() => combineEvm(bare, [o2sig, o1sig])).not.toThrow(); // as plain signatures, no role is claimed
    const c = buildEvmPayload({ kind: 'cancel', chainId: '31337', vault: HARDHAT.vault, id: HARDHAT.id, owners: HARDHAT.owners });
    const sc = await signEvm(c, o1.privateKey);
    expect(() => combineEvm(c, [], { cosigner: sc })).toThrow(/only a transfer/);
  });
});

describe("EVM: the token's decimals in a payload", () => {
  test('are kept, checked, and only for a move', () => {
    expect(checkEvmPayload(JSON.parse(JSON.stringify(buildEvmPayload({ kind: 'transfer', ...move, decimals: 18 })))).decimals).toBe(18);
    for (const decimals of [-1, 78, 6.5]) expect(() => buildEvmPayload({ kind: 'transfer', ...move, decimals })).toThrow(/decimals must be/);
    expect(() => buildEvmPayload({ kind: 'cancel', chainId: HARDHAT.chainId, vault: HARDHAT.vault, id: HARDHAT.id, decimals: 6 }))
      .toThrow(/a cancel takes only the id/);
  });

  test('a payload without them says to read them before signing', () => {
    const lines = review(buildEvmPayload({ kind: 'transfer', ...move }));
    expect(lines).toContain(`amount    ${HARDHAT.amount} token base units; this payload does not say the token's decimals: `
      + 'read its decimals() before signing (at 18 decimals an amount is 10^12 times what it is at 6)');
  });
});

describe('EVM: a payload is re-derived when read', () => {
  test('an unedited payload reads back the same', () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    expect(checkEvmPayload(JSON.parse(JSON.stringify(p)))).toEqual(p);
  });
  test.each([
    ['the amount', (p: any) => { p.amount = '999'; }, /id is not|digest is not/],
    ['the destination', (p: any) => { p.to = o0.address; }, /id is not|digest is not/],
    ['the digest', (p: any) => { p.digest = HARDHAT.cancelDigest; }, /digest is not/],
    ['the typed data', (p: any) => { p.typedData.message.to = o0.address; }, /typed data is not/],
    ['the format', (p: any) => { p.format = 'x'; }, /not an EVM/],
  ])('an edited payload (%s) is refused', (_name, edit, why) => {
    const p = JSON.parse(JSON.stringify(buildEvmPayload({ kind: 'transfer', ...move })));
    edit(p);
    expect(() => checkEvmPayload(p)).toThrow(why);
  });
  test.each([
    [{ amount: '0' }, /above 0/], [{ amount: '-1' }, /whole number/], [{ salt: '0x12' }, /salt/],
    [{ to: HARDHAT.vault }, /vault itself/], [{ owners: [o0.address, o0.address, o1.address] }, /three different owners/],
    [{ chainId: '0' }, /chain id/], [{ to: 'nope' }, /to is not an EVM address/],
  ])('a bad field is refused: %j', (over, why) => {
    expect(() => buildEvmPayload({ kind: 'transfer', ...move, ...over } as any)).toThrow(why);
  });
});

// ------------------------------------------------------------ Stellar ----

const PASS = Networks.TESTNET;
const VAULT = StrKey.encodeContract(Buffer.alloc(32, 7));
const DEST = StrKey.encodeContract(Buffer.alloc(32, 9));
const server0 = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 21));
const cosigner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 22));
const cold = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 23));
const stellarMove = { to: DEST, amount: '50000000', salt: 'ab'.repeat(32) };
const transfer = (over: Partial<Parameters<typeof buildStellarPayload>[0]> = {}) => buildStellarPayload({
  kind: 'transfer', passphrase: PASS, vault: VAULT, validUntilLedger: 5000, nonces: [11n, 12n],
  args: { a: cold.publicKey(), b: cosigner.publicKey(), ...stellarMove }, ...over,
});

describe('Stellar: the invocation and its authorisation entries', () => {
  test('transfer_id matches the Soroban vault\'s own, on the recorded vectors', () => {
    expect(stellarTransferId('GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR', 123_456_789n, '11'.repeat(32)))
      .toBe('4c8137880f91a24de04e4be63ceec733cde502f4c64984ca7d47d4e26ed6478d');
    expect(stellarTransferId('CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L', 5_000_000_000n, 'ab'.repeat(32)))
      .toBe('598e76d296b88ee3e37b749f4a1535604b6c540769ff4da778049c561be2329e');
  });

  test('propose(a, b, to, amount, salt) carries exactly the arguments the deal-engine\'s own proposal does', async () => {
    let seen: xdr.ScVal[] = [];
    const invokeFn = (async (_d: any, _c: string, _fn: string, args: xdr.ScVal[]) => { seen = args; return { hash: 'h', value: Buffer.alloc(32) }; }) as any;
    const readFn = (async (_d: any, _c: string, fn: string) => (fn === 'owners' ? [server0.publicKey(), cosigner.publicKey(), cold.publicKey()] : { ready_at: 1n })) as any;
    const rail = { passphrase: PASS, sponsor: Keypair.random(), treasury: Keypair.random(), asset: { contractId: () => VAULT }, soroban: {}, network: 'stellar-testnet' } as any;
    await stellarReserveDriver(rail, VAULT, 7, { cosigner: cosigner.publicKey(), cold: cold.publicKey() }, invokeFn, readFn, async () => ({ entry: '' }))
      .proposeMove({ id: 'v', address: VAULT, status: 'ACTIVE', activeAt: new Date(0), replaces: null }, server0.secret(), DEST, 50_000_000n, `0x${'ab'.repeat(32)}`, 'ROTATION');
    const p = buildStellarPayload({ kind: 'transfer', passphrase: PASS, vault: VAULT, validUntilLedger: 5000, args: { a: server0.publicKey(), b: cosigner.publicKey(), ...stellarMove } });
    const entry = xdr.SorobanAuthorizationEntry.fromXDR(p.signers[0].entry, 'base64');
    const call = entry.rootInvocation().function().contractFn();
    expect(Address.fromScAddress(call.contractAddress()).toString()).toBe(VAULT);
    expect(call.functionName().toString()).toBe('propose');
    expect(call.args().map((a) => a.toXDR('base64'))).toEqual(seen.map((a) => a.toXDR('base64')));
    expect(entry.rootInvocation().subInvocations()).toHaveLength(0);
  });

  test('one unsigned entry per owner who must authorise, in the contract\'s order, with the preimage a Ledger signs', () => {
    const p = transfer();
    expect(p.fn).toBe('propose');
    expect(p.signers.map((s) => s.address)).toEqual([cold.publicKey(), cosigner.publicKey()]);
    for (const s of p.signers) {
      const e = xdr.SorobanAuthorizationEntry.fromXDR(s.entry, 'base64');
      expect(e.credentials().address().signatureExpirationLedger()).toBe(5000);
      expect(e.credentials().address().signature().switch().name).toBe('scvVoid');
      const pre = xdr.HashIdPreimage.fromXDR(s.preimage, 'base64');
      expect(pre.sorobanAuthorization().signatureExpirationLedger()).toBe(5000);
      expect(Buffer.from(pre.sorobanAuthorization().networkId()).toString('hex')).toBe(hash(Buffer.from(PASS)).toString('hex'));
      expect(hash(pre.toXDR()).toString('hex')).toBe(s.hash);
    }
    expect(p.id).toBe(stellarTransferId(DEST, 50_000_000n, 'ab'.repeat(32)));
  });

  test.each([
    ['rescue', { owner: cold.publicKey(), ...stellarMove }, 'rescue', 1],
    ['admin-rescue', { guardian: cold.publicKey(), ...stellarMove }, 'admin_rescue', 1],
    ['cancel', { owner: cold.publicKey(), id: 'cd'.repeat(32) }, 'cancel', 1],
  ] as const)('%s calls %s with its own authorisers', (kind, args, fn, n) => {
    const p = buildStellarPayload({ kind, passphrase: PASS, vault: VAULT, validUntilLedger: 9, args, ...(kind === 'admin-rescue' ? { admin: server0.publicKey() } : {}) });
    expect(p.fn).toBe(fn);
    expect(p.signers).toHaveLength(n);
  });

  test('refuses arguments the function does not take, a rescue to an account, and an admin rescue without its admin', () => {
    expect(() => transfer({ args: { a: cold.publicKey(), b: cosigner.publicKey(), owner: cold.publicKey(), ...stellarMove } })).toThrow(/does not take owner/);
    expect(() => buildStellarPayload({ kind: 'rescue', passphrase: PASS, vault: VAULT, validUntilLedger: 9, args: { owner: cold.publicKey(), ...stellarMove, to: cold.publicKey() } })).toThrow(/rescue goes to another vault/);
    expect(() => buildStellarPayload({ kind: 'admin-rescue', passphrase: PASS, vault: VAULT, validUntilLedger: 9, args: { guardian: cold.publicKey(), ...stellarMove } })).toThrow(/admin/);
    expect(() => transfer({ args: { a: cold.publicKey(), b: cold.publicKey(), ...stellarMove } })).toThrow(/two different owners/);
    expect(() => transfer({ args: { a: cold.publicKey(), b: cosigner.publicKey(), ...stellarMove, to: VAULT } })).toThrow(/vault itself/);
  });

  test('an edited payload is refused: other amount, other entry', () => {
    const p = JSON.parse(JSON.stringify(transfer()));
    expect(checkStellarPayload(JSON.parse(JSON.stringify(p)))).toEqual(transfer());
    expect(() => checkStellarPayload({ ...p, args: { ...p.args, amount: '1' } })).toThrow(/edited|id is not/);
    const other = transfer({ args: { a: cold.publicKey(), b: cosigner.publicKey(), ...stellarMove, amount: '1' } });
    expect(() => checkStellarPayload({ ...p, signers: [other.signers[0], p.signers[1]] })).toThrow(/edited/);
  });
});

describe('Stellar: a two-signature bundle', () => {
  test('verifies, and goes into one InvokeHostFunction with both authorisations', async () => {
    const p = transfer();
    const a = await signStellar(p, cold.secret());
    const b = await signStellar(p, cosigner.secret());
    const op = combineStellarOperation(p, [b, a]);
    const ihf = op.body().invokeHostFunctionOp();
    expect(ihf.auth().map((e) => Address.fromScAddress(e.credentials().address().address()).toString())).toEqual([cold.publicKey(), cosigner.publicKey()]);
    for (const e of ihf.auth()) expect(stellarSignatureFrom(p, e.toXDR('base64')).signer).toBeDefined();
    expect(ihf.hostFunction().invokeContract().functionName().toString()).toBe('propose');
    const env = TransactionBuilder.fromXDR(stellarEnvelope(p, op, server0.publicKey(), '41'), PASS) as any;
    expect(env.source).toBe(server0.publicKey());
    expect(env.sequence).toBe('42');
    expect(env.signatures).toHaveLength(0);
    expect(env.operations[0].auth).toHaveLength(2);
  });

  test('a Ledger\'s raw signature over the printed hash gives exactly the entry the key file gives', async () => {
    const p = transfer();
    const raw = cold.sign(Buffer.from(p.signers[0].hash, 'hex')).toString('hex');
    expect(await stellarSignatureFromRaw(p, cold.publicKey(), raw)).toEqual(await signStellar(p, cold.secret()));
    await expect(stellarSignatureFromRaw(p, cold.publicKey(), cosigner.sign(Buffer.from(p.signers[0].hash, 'hex')).toString('hex'))).rejects.toThrow(/does not verify/);
  });

  test('refuses a missing authorisation, a key that is not asked, another call and another network', async () => {
    const p = transfer();
    const a = await signStellar(p, cold.secret());
    expect(() => combineStellarOperation(p, [a])).toThrow(/missing the authorisation of/);
    await expect(signStellar(p, server0.secret())).rejects.toThrow(/not asked to authorise/);
    const other = transfer({ args: { a: cold.publicKey(), b: cosigner.publicKey(), ...stellarMove, amount: '1' } });
    const mainnet = transfer({ passphrase: Networks.PUBLIC });
    const wrongNet = await signStellar(mainnet, cold.secret());
    expect(() => stellarSignatureFrom(p, wrongNet.entry)).toThrow(/does not verify/);
    const otherCall = await signStellar(other, cold.secret());
    expect(() => stellarSignatureFrom(p, otherCall.entry)).toThrow(/another call/);
  });

  test('an admin rescue carries the admin as the source account, and only the admin may be the source', async () => {
    const admin = Keypair.random().publicKey();
    const p = buildStellarPayload({ kind: 'admin-rescue', passphrase: PASS, vault: VAULT, validUntilLedger: 9, admin, args: { guardian: cold.publicKey(), ...stellarMove } });
    const op = combineStellarOperation(p, [await signStellar(p, cold.secret())]);
    const auth = op.body().invokeHostFunctionOp().auth();
    expect(auth.map((e) => e.credentials().switch().name)).toEqual(['sorobanCredentialsSourceAccount', 'sorobanCredentialsAddress']);
    expect(() => stellarEnvelope(p, op, Keypair.random().publicKey(), '1')).toThrow(/sent by the admin account/);
    expect(() => stellarEnvelope(p, op, admin, '1')).not.toThrow();
  });

  test('with an RPC the envelope is simulated and assembled; nothing is sent, and a failed simulation is refused', async () => {
    const p = transfer();
    const op = combineStellarOperation(p, [await signStellar(p, cold.secret()), await signStellar(p, cosigner.secret())]);
    const calls: string[] = [];
    const ok = {
      getAccount: async (id: string) => { calls.push('getAccount'); return new Account(id, '7'); },
      simulateTransaction: async () => {
        calls.push('simulate');
        return { _parsed: true, id: '1', latestLedger: 1, events: [], minResourceFee: '1000', transactionData: new SorobanDataBuilder(), result: { auth: [], retval: xdr.ScVal.scvVoid() } } as any;
      },
    };
    const tx = TransactionBuilder.fromXDR(await stellarPrepared(p, op, server0.publicKey(), ok as any), PASS) as any;
    expect(calls).toEqual(['getAccount', 'simulate']);
    expect(tx.sequence).toBe('8');
    expect(tx.operations[0].auth).toHaveLength(2); // the signed entries are kept, not replaced by the simulation's
    const bad = { ...ok, simulateTransaction: async () => ({ error: 'HostError: auth', id: '1', latestLedger: 1, events: [], _parsed: true }) as any };
    await expect(stellarPrepared(p, op, server0.publicKey(), bad as any)).rejects.toThrow(/simulation failed/);
  });
});

describe('Stellar: the co-signature (--cosigner-sig) is b\'s', () => {
  test('accepted from b, refused from a', async () => {
    const p = transfer();
    const a = await signStellar(p, cold.secret());
    const b = await signStellar(p, cosigner.secret());
    expect(combineStellarOperation(p, [a], { cosigner: b }).body().invokeHostFunctionOp().auth()).toHaveLength(2);
    expect(() => combineStellarOperation(p, [b], { cosigner: a })).toThrow(/not by b, the co-signer/);
  });
});

describe('key files', () => {
  const dir = mkdtempSync(join(tmpdir(), 'msign-'));
  test('a file others can read is refused on POSIX; the content is never echoed', () => {
    const f = join(dir, 'k'); writeFileSync(f, `${o0.privateKey}\n`);
    if (process.platform === 'win32') {
      // Windows reports 0o666 for any writable file: as a POSIX host would see a world-readable one.
      expect(() => readKeyFile(f, 'linux')).toThrow(/readable by other users \(mode 666\): chmod 600/);
      expect(readKeyFile(f, 'win32')).toBe(o0.privateKey);
    } else {
      chmodSync(f, 0o644);
      expect(() => readKeyFile(f)).toThrow(/readable by other users/);
      chmodSync(f, 0o600);
      expect(readKeyFile(f)).toBe(o0.privateKey);
    }
    let msg = '';
    try { readKeyFile(join(dir, 'none')); } catch (e) { msg = (e as Error).message; }
    expect(msg).toMatch(/cannot read the key file .* \(ENOENT\)/);
  });

  test('a key file that holds something else is refused without echoing it', async () => {
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const junk = 'S' + 'Q'.repeat(55);
    let msg = '';
    try { await signEvm(p, junk); } catch (e) { msg = `${(e as Error).message}${(e as Error).stack}`; }
    expect(msg).toMatch(/does not hold an EVM private key/);
    expect(msg).not.toContain('QQQQQQQQ');
    try { await signStellar(transfer(), o0.privateKey); } catch (e) { msg = `${(e as Error).message}${(e as Error).stack}`; }
    expect(msg).toMatch(/does not hold a Stellar secret key/);
    expect(msg).not.toContain(o0.privateKey.slice(2, 20));
  });
});

describe('the command line', () => {
  const plat = process.platform;
  const keyFile = (dir: string, name: string, secret: string) => {
    const f = join(dir, name); writeFileSync(f, secret, { mode: 0o600 });
    if (plat !== 'win32') chmodSync(f, 0o600);
    return f;
  };

  test('EVM: build, sign twice, combine; never prints a key; never overwrites', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'msign-cli-'));
    const lines: string[] = [];
    const out = (l: string) => lines.push(l);
    const payload = join(dir, 'p.json');
    await cli(['build', '--chain', 'evm', '--chain-id', '31337', '--vault', HARDHAT.vault, '--kind', 'transfer', '--to', HARDHAT.to,
      '--amount', HARDHAT.amount, '--decimals', '6', '--salt', HARDHAT.salt, '--owners', HARDHAT.owners.join(','), '--out', payload], out);
    expect(lines.join('\n')).toContain(HARDHAT.transferDigest);
    expect(existsSync(join(dir, 'p.eip712.json'))).toBe(true);
    await expect(cli(['build', '--chain', 'evm', '--chain-id', '31337', '--vault', HARDHAT.vault, '--kind', 'transfer', '--to', HARDHAT.to,
      '--amount', '1', '--decimals', '6', '--salt', 'new', '--out', payload], out)).rejects.toThrow(/exists/);
    await cli(['sign', '--payload', payload, '--key-file', keyFile(dir, 'k0', o0.privateKey), '--out', join(dir, 's0.json')], out);
    await cli(['sign', '--payload', payload, '--key-file', keyFile(dir, 'k2', o2.privateKey.slice(2)), '--out', join(dir, 's2.json')], out);
    lines.length = 0;
    await cli(['combine', '--payload', payload, '--sig', join(dir, 's0.json'), '--sig', join(dir, 's2.json')], out);
    const text = lines.join('\n');
    expect(text).toContain('function  propose');
    expect(text).toMatch(/calldata {2}0x[0-9a-f]+/);
    expect(text).toContain('nothing has been sent');
    for (const k of [o0, o2]) expect(text).not.toContain(k.privateKey.slice(2));
  });

  test("EVM: a move names the token's decimals, and the review shows the amount in tokens as /v1/rails/reserves does", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'msign-cli-'));
    const args = ['build', '--chain', 'evm', '--chain-id', '97', '--vault', HARDHAT.vault, '--kind', 'transfer', '--to', HARDHAT.to,
      '--amount', '1500000000000000000000', '--salt', 'new'];
    await expect(cli([...args, '--out', join(dir, 'p.json')], () => {})).rejects.toThrow(/--decimals is required/);
    const lines: string[] = [];
    await cli([...args, '--decimals', '18', '--out', join(dir, 'p.json')], (l) => lines.push(l));
    expect(lines).toContain('amount    1500000000000000000000 token base units = 1500.0 tokens at 18 decimals (/v1/rails/reserves shows tokens)');
    lines.length = 0;
    await cli(['show', '--payload', join(dir, 'p.json')], (l) => lines.push(l));
    expect(lines).toContain('amount    1500000000000000000000 token base units = 1500.0 tokens at 18 decimals (/v1/rails/reserves shows tokens)');
    // The same figure on a 6-decimal token reads as what it is: a fortune, off by 10^12.
    lines.length = 0;
    await cli([...args, '--decimals', '6', '--out', join(dir, 'p6.json')], (l) => lines.push(l));
    expect(lines).toContain('amount    1500000000000000000000 token base units = 1500000000000000.0 tokens at 6 decimals (/v1/rails/reserves shows tokens)');
  });

  test('a salt of "new" is a fresh 32 bytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'msign-cli-'));
    await cli(['build', '--chain', 'evm', '--chain-id', '11155111', '--vault', HARDHAT.vault, '--kind', 'rescue', '--to', HARDHAT.to,
      '--amount', '5', '--decimals', '6', '--salt', 'new', '--out', join(dir, 'p.json')], () => {});
    expect(JSON.parse(readFileSync(join(dir, 'p.json'), 'utf8')).salt).toMatch(/^0x[0-9a-f]{64}$/);
  });

  test('EVM: --cosigner-sig must be owner 1\'s', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'msign-cli-'));
    const payload = join(dir, 'p.json');
    await cli(['build', '--chain', 'evm', '--chain-id', '31337', '--vault', HARDHAT.vault, '--kind', 'transfer', '--to', HARDHAT.to,
      '--amount', HARDHAT.amount, '--decimals', '6', '--salt', HARDHAT.salt, '--owners', HARDHAT.owners.join(','), '--out', payload], () => {});
    const p = buildEvmPayload({ kind: 'transfer', ...move });
    const [s0, s1, s2] = await Promise.all([o0, o1, o2].map((k) => signEvm(p, k.privateKey)));
    const lines: string[] = [];
    await cli(['combine', '--payload', payload, '--sig', s2.signature, '--cosigner-sig', s1.signature], (l) => lines.push(l));
    expect(lines.join('\n')).toContain(`sigB        ${s1.signature}`);
    await expect(cli(['combine', '--payload', payload, '--sig', s2.signature, '--cosigner-sig', s0.signature], () => {}))
      .rejects.toThrow(/not by owner 1/);
  });

  test('Stellar: build, sign, a raw Ledger signature, combine into an envelope', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'msign-cli-'));
    const lines: string[] = [];
    const payload = join(dir, 'p.json');
    await cli(['build', '--chain', 'stellar', '--network', 'testnet', '--vault', VAULT, '--kind', 'transfer', '--a', cold.publicKey(),
      '--b', cosigner.publicKey(), '--to', DEST, '--amount', '50000000', '--salt', 'ab'.repeat(32), '--valid-until-ledger', '5000', '--out', payload], (l) => lines.push(l));
    const p = JSON.parse(readFileSync(payload, 'utf8')) as StellarPayload;
    await cli(['sign', '--payload', payload, '--key-file', keyFile(dir, 'cold', cold.secret()), '--out', join(dir, 'cold.json')], (l) => lines.push(l));
    const raw = cosigner.sign(Buffer.from(p.signers[1].hash, 'hex')).toString('hex');
    lines.length = 0;
    await cli(['combine', '--payload', payload, '--sig', join(dir, 'cold.json'), '--sig', `${cosigner.publicKey()}:${raw}`,
      '--source', server0.publicKey(), '--sequence', '100'], (l) => lines.push(l));
    const text = lines.join('\n');
    expect(text).toContain('NOT simulated');
    const env = text.match(/envelope {3}(\S+)/)![1];
    expect((TransactionBuilder.fromXDR(env, PASS) as any).operations[0].auth).toHaveLength(2);
    expect(text).not.toContain(cold.secret());
  });

  test('an unknown command or a missing option prints the usage', async () => {
    await expect(cli(['frobnicate', '--payload', 'x'], () => {})).rejects.toThrow(/custody:sign <build|show|sign|combine>/);
    await expect(cli(['build', '--chain', 'evm'], () => {})).rejects.toThrow(/--out is required/);
  });
});
