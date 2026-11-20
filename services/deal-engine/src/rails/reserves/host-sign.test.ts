import { ethers } from 'ethers';
import { Keypair, Networks, StrKey } from '@stellar/stellar-sdk';
import { askCosigner, networkOf, signAsOwner0, type HostDeps, type HostVault } from './host-sign';
import { buildEvmPayload, buildStellarPayload, signStellar, type EvmSignature, type StellarSignature } from './manual-sign';

const w = () => ethers.Wallet.createRandom();
const [o0, o1, o2] = [w(), w(), w()];
const VAULT = w().address;
const evmMove = (over: object = {}) => buildEvmPayload({
  kind: 'transfer', chainId: '11155111', vault: VAULT, to: w().address, amount: '5', salt: ethers.id('s'), ...over,
});

const deps = (vault: HostVault, secret: string, cosign: HostDeps['cosign'] = async () => { throw new Error('not asked'); }) => {
  const asked: string[] = [];
  const d: HostDeps = {
    vaults: async (network) => { asked.push(network); return [vault]; },
    serverSecret: async (id) => { asked.push(`secret:${id}`); return secret; },
    cosign,
  };
  return { d, asked };
};
const row = (owners: string[], address = VAULT, status = 'ACTIVE'): HostVault => ({ id: 'v1', address, status, owners });

describe('owner0: the deal-engine signs as the vault\'s owner 0', () => {
  test('an EVM payload, with the key decrypted for that vault and checked against its owner 0', async () => {
    const p = evmMove({ owners: [o0.address, o1.address, o2.address] });
    const { d, asked } = deps(row([o0.address, o1.address, o2.address], VAULT.toLowerCase()), o0.privateKey);
    const s = await signAsOwner0(p, d) as EvmSignature;
    expect(s.signer).toBe(o0.address);
    expect(ethers.recoverAddress(p.digest, s.signature)).toBe(o0.address);
    expect(asked).toEqual(['ethereum-sepolia', 'secret:v1']);
  });

  test('refuses a stored key that is not the recorded owner 0, a payload naming another owner 0, a retired or unknown vault, an admin rescue', async () => {
    const owners = [o0.address, o1.address, o2.address];
    await expect(signAsOwner0(evmMove(), deps(row(owners), o1.privateKey).d)).rejects.toThrow(/not the vault's owner 0/);
    await expect(signAsOwner0(evmMove({ owners: [o1.address, o0.address, o2.address] }), deps(row(owners), o0.privateKey).d)).rejects.toThrow(/payload's owner 0/);
    await expect(signAsOwner0(evmMove(), deps(row(owners, VAULT, 'RETIRED'), o0.privateKey).d)).rejects.toThrow(/retired/);
    await expect(signAsOwner0(evmMove(), deps(row(owners, w().address), o0.privateKey).d)).rejects.toThrow(/not one of this deal-engine's vaults/);
    await expect(signAsOwner0(evmMove({ kind: 'admin-rescue' }), deps(row(owners), o0.privateKey).d)).rejects.toThrow(/senior guardian/);
  });

  test('a Stellar payload: owner 0 signs its own entry', async () => {
    const [k0, kc, kd] = [Keypair.random(), Keypair.random(), Keypair.random()];
    const vault = StrKey.encodeContract(Buffer.alloc(32, 4));
    const p = buildStellarPayload({ kind: 'transfer', passphrase: Networks.TESTNET, vault, validUntilLedger: 99,
      args: { a: k0.publicKey(), b: kd.publicKey(), to: StrKey.encodeContract(Buffer.alloc(32, 5)), amount: '10', salt: '00'.repeat(32) } });
    const { d, asked } = deps(row([k0.publicKey(), kc.publicKey(), kd.publicKey()], vault), k0.secret());
    expect((await signAsOwner0(p, d)).signer).toBe(k0.publicKey());
    expect(asked[0]).toBe('stellar-testnet');
  });

  test('only the networks this deal-engine runs', () => {
    expect(() => networkOf(buildEvmPayload({ kind: 'cancel', chainId: '1', vault: VAULT, id: ethers.id('x') }))).toThrow(/chain id 1/);
  });
});

describe('cosigner: the deal-engine asks the co-signer, and checks its answer', () => {
  test('EVM: the same request a reserve pass makes; the answer must be owner 1\'s signature', async () => {
    const p = evmMove({ owners: [o0.address, o1.address, o2.address] });
    const asked: any[] = [];
    const cosign = (async (path: string, body: object) => {
      asked.push({ path, body });
      const { EIP712Domain: _d, ...types } = p.typedData.types;
      return { signature: await o1.signTypedData(p.typedData.domain, types, p.typedData.message), address: o1.address };
    }) as HostDeps['cosign'];
    const s = await askCosigner(p, 'ROTATION', deps(row([]), '', cosign).d);
    expect(s.signer).toBe(o1.address);
    expect(asked).toEqual([{ path: '/v1/sepolia/transfer-signature', body: { vault: p.vault, to: p.to, amount: p.amount, salt: p.salt, reason: 'ROTATION' } }]);
  });

  test('EVM: refuses an answer by another key, or by a key that is not owner 1', async () => {
    const p = evmMove({ owners: [o0.address, o1.address, o2.address] });
    const { EIP712Domain: _d, ...types } = p.typedData.types;
    const by = (k: ethers.HDNodeWallet, address: string) => (async () => ({ signature: await k.signTypedData(p.typedData.domain, types, p.typedData.message), address })) as HostDeps['cosign'];
    await expect(askCosigner(p, 'ROTATION', deps(row([]), '', by(o1, o2.address)).d)).rejects.toThrow(/not by the address it reports/);
    await expect(askCosigner(p, 'ROTATION', deps(row([]), '', by(o2, o2.address)).d)).rejects.toThrow(/not the vault's owner 1/);
    await expect(askCosigner(p, 'SWEEP', deps(row([]), '').d)).rejects.toThrow(/reason must be/);
    await expect(askCosigner(evmMove({ kind: 'rescue' }), 'ROTATION', deps(row([]), '').d)).rejects.toThrow(/only transfers/);
  });

  test('Stellar: sends b\'s entry with the payload\'s ledger bound, and checks the signed entry it gets back', async () => {
    const [cold, co] = [Keypair.random(), Keypair.random()];
    const vault = StrKey.encodeContract(Buffer.alloc(32, 4));
    const p = buildStellarPayload({ kind: 'transfer', passphrase: Networks.TESTNET, vault, validUntilLedger: 120,
      args: { a: cold.publicKey(), b: co.publicKey(), to: StrKey.encodeContract(Buffer.alloc(32, 5)), amount: '10', salt: '00'.repeat(32) } });
    const asked: any[] = [];
    const cosign = (async (path: string, body: any) => { asked.push({ path, body }); return { entry: (await signStellar(p, co.secret())).entry }; }) as HostDeps['cosign'];
    const s = await askCosigner(p, 'ROTATION', deps(row([]), '', cosign).d) as StellarSignature;
    expect(s.signer).toBe(co.publicKey());
    expect(asked).toEqual([{ path: '/v1/stellar/authorize', body: { entry: p.signers[1].entry, validUntilLedger: 120, reason: 'ROTATION' } }]);
    // An answer signed by the other signer (a) is not the co-signer's.
    const wrong = (async () => ({ entry: (await signStellar(p, cold.secret())).entry })) as HostDeps['cosign'];
    await expect(askCosigner(p, 'ROTATION', deps(row([]), '', wrong).d)).rejects.toThrow(/another signer/);
  });
});
