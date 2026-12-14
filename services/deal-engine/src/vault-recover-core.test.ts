import {
  accountSalt, dealKeyFromVault, dealSalt, ed25519PublicKeyFromSeed, encodeEd25519PublicKey, mlKem768FromSeed,
  newKemSeed, newRecoveryCode, newVaultSecret, sealVaultShares, splitVault, stellarSeedFromVault, toHex,
  userHolderKeysFromCode, VAULT_HOLDERS, type ShareCrypto, type VaultHolder,
} from '@settlx/shared';
import { ethers } from 'ethers';
import { peerHolderKeys, peerHolderOf, proveVault, recoverStoredVault, type HolderKeys } from './vault-recover-core';

/** The real share machinery: a stand-in would prove nothing about whether a vault made this way recovers. */
const core = require('@securex/core') as ShareCrypto;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const USER = '6f9d6a4e-0d55-4b8e-9f3a-2f1b7c1d0e01';

/** A vault made as the web app makes one: the user holder's two keys from a fresh recovery code. */
async function createdVault(userId = USER) {
  const secret = newVaultSecret();
  const code = newRecoveryCode();
  const user = await userHolderKeysFromCode(code, userId);
  const device = ethers.Wallet.createRandom();
  const platform = ethers.Wallet.createRandom();
  const deviceKemSeed = newKemSeed();
  const platformKemSeed = newKemSeed();
  const kem = {
    user: await mlKem768FromSeed(user.kemSeed),
    device: await mlKem768FromSeed(deviceKemSeed),
    platform: await mlKem768FromSeed(platformKemSeed),
  };
  const split = await splitVault(core, Buffer.from(secret), {
    user: user.eciesPublicKey,
    device: device.signingKey.compressedPublicKey,
    platform: platform.signingKey.compressedPublicKey,
  });
  const shares = await sealVaultShares(split.shares, {
    user: kem.user.publicKey, device: kem.device.publicKey, platform: kem.platform.publicKey,
  });
  return {
    secret, code, record: { shares, commitments: split.commitments },
    platform: { holder: 'platform', privateKeyHex: platform.privateKey, kemSecretKey: kem.platform.secretKey } as HolderKeys,
    deviceEnv: {
      RECOVERY_PEER_HOLDER: 'device', RECOVERY_PEER_PRIVKEY: device.privateKey, RECOVERY_PEER_KEM_SEED: hex(deviceKemSeed),
    },
  };
}

describe('which keys the second holder brings', () => {
  it('refuses a holder that is neither user nor device', () => {
    expect(() => peerHolderOf({ RECOVERY_PEER_HOLDER: 'platform' })).toThrow(/"user" or "device"/);
    expect(() => peerHolderOf({})).toThrow(/RECOVERY_PEER_HOLDER/);
    expect(peerHolderOf({ RECOVERY_PEER_HOLDER: ' user ' })).toBe('user');
  });

  it('the user brings the recovery code, and both keys derive from it', async () => {
    const code = newRecoveryCode();
    const keys = await peerHolderKeys({ RECOVERY_PEER_HOLDER: 'user', RECOVERY_CODE: code.toLowerCase() }, USER);
    const want = await userHolderKeysFromCode(code, USER);
    expect(keys.holder).toBe('user');
    expect(keys.privateKeyHex).toBe(toHex(want.eciesPrivateKey));
    expect(hex(keys.kemSecretKey!)).toBe(hex((await mlKem768FromSeed(want.kemSeed)).secretKey));
  });

  it('the user cannot bring raw keys, and needs the code', async () => {
    await expect(peerHolderKeys({ RECOVERY_PEER_HOLDER: 'user' }, USER)).rejects.toThrow(/RECOVERY_CODE/);
    await expect(peerHolderKeys({
      RECOVERY_PEER_HOLDER: 'user', RECOVERY_CODE: newRecoveryCode(), RECOVERY_PEER_PRIVKEY: '0x01',
    }, USER)).rejects.toThrow(/RECOVERY_CODE alone/);
    await expect(peerHolderKeys({ RECOVERY_PEER_HOLDER: 'user', RECOVERY_CODE: 'not-a-code' }, USER))
      .rejects.toThrow(/36 characters/);
  });

  it('the device brings its two stored keys, and a code is refused for it', async () => {
    await expect(peerHolderKeys({ RECOVERY_PEER_HOLDER: 'device' }, USER)).rejects.toThrow(/RECOVERY_PEER_PRIVKEY/);
    await expect(peerHolderKeys({
      RECOVERY_PEER_HOLDER: 'device', RECOVERY_PEER_PRIVKEY: '0x01', RECOVERY_CODE: newRecoveryCode(),
    }, USER)).rejects.toThrow(/RECOVERY_PEER_HOLDER=user/);
  });
});

describe('recovering a stored vault', () => {
  it('with the recovery code and the platform: passkey and browser both gone', async () => {
    const v = await createdVault();
    const peer = await peerHolderKeys({ RECOVERY_PEER_HOLDER: 'user', RECOVERY_CODE: v.code }, USER);
    const out = await recoverStoredVault(core, v.record, v.platform, peer);
    expect(hex(out)).toBe(hex(v.secret));
  });

  it('with the device and the platform: passkey lost, browser kept', async () => {
    const v = await createdVault();
    const peer = await peerHolderKeys(v.deviceEnv, USER);
    const out = await recoverStoredVault(core, v.record, v.platform, peer);
    expect(hex(out)).toBe(hex(v.secret));
  });

  it('not with another code, nor with the right code for another user', async () => {
    const v = await createdVault();
    for (const [code, userId] of [[newRecoveryCode(), USER], [v.code, 'someone-else']] as const) {
      const peer = await peerHolderKeys({ RECOVERY_PEER_HOLDER: 'user', RECOVERY_CODE: code }, userId);
      await expect(recoverStoredVault(core, v.record, v.platform, peer)).rejects.toThrow(/could not open user/);
    }
  });

  it('needs the platform\'s ML-KEM key for its sealed share', async () => {
    const v = await createdVault();
    const peer = await peerHolderKeys(v.deviceEnv, USER);
    await expect(recoverStoredVault(core, v.record, { ...v.platform, kemSecretKey: undefined }, peer))
      .rejects.toThrow(/VAULT_HOLDER_PLATFORM_KEM_SEED/);
  });
});

describe('proving the recovered vault is this user\'s', () => {
  async function registeredFrom(secret: Uint8Array, userId = USER) {
    const account = new ethers.Wallet(toHex(await dealKeyFromVault(secret, accountSalt(userId))));
    const deal = new ethers.Wallet(toHex(await dealKeyFromVault(secret, dealSalt('deal-1'))));
    const ed = await ed25519PublicKeyFromSeed(await stellarSeedFromVault(secret, dealSalt('deal-2')));
    return [
      { dealId: null, publicKeyJwk: { crv: 'secp256k1', publicKey: account.signingKey.compressedPublicKey, address: account.address } },
      { dealId: 'deal-1', publicKeyJwk: { crv: 'secp256k1', publicKey: deal.signingKey.compressedPublicKey, address: deal.address } },
      { dealId: 'deal-2', publicKeyJwk: { crv: 'ed25519', publicKey: hex(ed), address: encodeEd25519PublicKey(ed) } },
    ];
  }

  it('verifies a vault whose account, deal and Stellar keys are the registered ones', async () => {
    const v = await createdVault();
    const peer = await peerHolderKeys({ RECOVERY_PEER_HOLDER: 'user', RECOVERY_CODE: v.code }, USER);
    const out = await recoverStoredVault(core, v.record, v.platform, peer);
    expect(await proveVault(new Uint8Array(out), USER, await registeredFrom(v.secret)))
      .toEqual({ verdict: 'verified', recorded: 'absent', matched: 3, checked: 3 });
  });

  it('flags a self-consistent record that is not the user\'s vault', async () => {
    const theirs = newVaultSecret();
    const v = await createdVault(); // a whole other record: its shares and commitments agree with each other
    const out = await recoverStoredVault(core, v.record, v.platform, await peerHolderKeys(v.deviceEnv, USER));
    expect(await proveVault(new Uint8Array(out), USER, await registeredFrom(theirs)))
      .toEqual({ verdict: 'mismatch', recorded: 'absent', matched: 0, checked: 3 });
  });

  it('one derived key is proof; a key that predates the vault does not undo it', async () => {
    const secret = newVaultSecret();
    const [account] = await registeredFrom(secret);
    const bootstrap = ethers.Wallet.createRandom();
    const rows = [
      { dealId: 'deal-0', publicKeyJwk: { crv: 'secp256k1', publicKey: bootstrap.signingKey.compressedPublicKey, address: bootstrap.address } },
      account,
    ];
    expect(await proveVault(secret, USER, rows)).toEqual({ verdict: 'verified', recorded: 'absent', matched: 1, checked: 2 });
  });

  it('verifies by the account address recorded with the vault, with no key registered', async () => {
    const v = await createdVault();
    const recorded = new ethers.Wallet(toHex(await dealKeyFromVault(v.secret, accountSalt(USER)))).address;
    const out = await recoverStoredVault(core, v.record, v.platform, await peerHolderKeys(
      { RECOVERY_PEER_HOLDER: 'user', RECOVERY_CODE: v.code }, USER,
    ));
    expect(await proveVault(new Uint8Array(out), USER, [], recorded))
      .toEqual({ verdict: 'verified', recorded: 'match', matched: 0, checked: 0 });
  });

  it('a recorded address that does not derive is a mismatch, whatever registered key matches', async () => {
    const secret = newVaultSecret();
    const rows = await registeredFrom(secret);
    const other = new ethers.Wallet(toHex(await dealKeyFromVault(newVaultSecret(), accountSalt(USER)))).address;
    expect(await proveVault(secret, USER, rows, other))
      .toEqual({ verdict: 'mismatch', recorded: 'mismatch', matched: 3, checked: 3 });
  });

  it('a record replaced whole passes its own address and fails on the registered keys', async () => {
    const v = await createdVault();
    const fakeAddress = new ethers.Wallet(toHex(await dealKeyFromVault(v.secret, accountSalt(USER)))).address;
    const out = await recoverStoredVault(core, v.record, v.platform, await peerHolderKeys(v.deviceEnv, USER));
    expect(await proveVault(new Uint8Array(out), USER, await registeredFrom(newVaultSecret()), fakeAddress))
      .toEqual({ verdict: 'mismatch', recorded: 'match', matched: 0, checked: 3 });
  });

  it('says when there is nothing to check against', async () => {
    expect(await proveVault(newVaultSecret(), USER, [])).toEqual({ verdict: 'unproven' });
    expect(await proveVault(newVaultSecret(), USER, [{ dealId: null, publicKeyJwk: { crv: 'rsa' } }]))
      .toEqual({ verdict: 'unproven' });
  });

  it('binds the account key to the user id', async () => {
    const secret = newVaultSecret();
    const [account] = await registeredFrom(secret, USER);
    expect((await proveVault(secret, 'another-user', [account])).verdict).toBe('mismatch');
  });
});

// Every holder appears in a made vault, so a holder list change is caught here too.
test('the made vault has a sealed share for every holder', async () => {
  const v = await createdVault();
  for (const h of VAULT_HOLDERS as readonly VaultHolder[]) expect(v.record.shares[h]).toMatch(/^mlkem768\.v1\./);
});
