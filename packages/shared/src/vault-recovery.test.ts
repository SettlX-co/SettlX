import { webcrypto } from 'crypto';
import { ethers } from 'ethers';
import {
  recoverVault, splitVault, VAULT_HOLDERS,
  type ShareCrypto, type VaultHolder,
} from './vault-recovery';
import { dealKeyFromVault, newVaultSecret, toHex } from './vault';
import { dealSalt } from './deal-key';

if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as unknown as Crypto;
if (typeof globalThis.btoa !== 'function') {
  globalThis.btoa = (s: string) => Buffer.from(s, 'binary').toString('base64');
  globalThis.atob = (s: string) => Buffer.from(s, 'base64').toString('binary');
}

/**
 * The real `@securex/core`, not a stand-in.
 *
 * A fake secret-sharing scheme here would test the sequencing and prove
 * nothing about whether a vault split by this code can actually be recovered
 * -- which is the only property that matters, and the one whose failure is
 * discovered when a user has already lost their passphrase.
 */
let core: ShareCrypto;
beforeAll(() => {
  try {
    core = require('@securex/core') as ShareCrypto;
  } catch {
    throw new Error(
      '@securex/core is not linked. These tests deliberately use the real ' +
        'share-splitting implementation; a mock would assert the outcome into ' +
        'existence.',
    );
  }
});

function holders(): { pub: Record<VaultHolder, string>; priv: Record<VaultHolder, string> } {
  const pub = {} as Record<VaultHolder, string>;
  const priv = {} as Record<VaultHolder, string>;
  for (const h of VAULT_HOLDERS) {
    const w = ethers.Wallet.createRandom();
    pub[h] = w.publicKey;
    priv[h] = w.privateKey;
  }
  return { pub, priv };
}

describe('splitting and recovering a vault', () => {
  it('any two holders restore the exact secret', async () => {
    const { pub, priv } = holders();
    const secret = Buffer.from(newVaultSecret());
    const expected = secret.toString('hex');

    const record = await splitVault(core, Buffer.from(secret), pub);

    const pairs: Array<[VaultHolder, VaultHolder]> = [
      ['user', 'device'], ['user', 'platform'], ['device', 'platform'],
    ];
    for (const [a, b] of pairs) {
      const out = await recoverVault(core, record, [
        { holder: a, privateKeyHex: priv[a] },
        { holder: b, privateKeyHex: priv[b] },
      ]);
      expect(out.toString('hex')).toBe(expected);
    }
  });

  it('a recovered vault derives the SAME deal keys as before', async () => {
    // The property the whole design turns on. If recovery returned a vault
    // that derived different keys, the user would be handed an account whose
    // deals all belong to someone else's addresses.
    const { pub, priv } = holders();
    const secret = newVaultSecret();
    const before = toHex(await dealKeyFromVault(secret, dealSalt('deal-1')));

    const record = await splitVault(core, Buffer.from(secret), pub);
    const recovered = await recoverVault(core, record, [
      { holder: 'device', privateKeyHex: priv['device'] },
      { holder: 'platform', privateKeyHex: priv['platform'] },
    ]);

    expect(toHex(await dealKeyFromVault(new Uint8Array(recovered), dealSalt('deal-1')))).toBe(before);
  });

  it('refuses one holder, because one share reveals nothing', async () => {
    const { pub, priv } = holders();
    const record = await splitVault(core, Buffer.from(newVaultSecret()), pub);
    await expect(
      recoverVault(core, record, [{ holder: 'user', privateKeyHex: priv.user }]),
    ).rejects.toThrow(/two holders/);
  });

  it('refuses the same holder supplied twice', async () => {
    // Two copies of one share are one share. Shamir would happily take the
    // duplicate points and return a wrong secret -- silently, which is the
    // failure mode this whole file is arranged to prevent.
    const { pub, priv } = holders();
    const record = await splitVault(core, Buffer.from(newVaultSecret()), pub);
    await expect(
      recoverVault(core, record, [
        { holder: 'device', privateKeyHex: priv['device'] },
        { holder: 'device', privateKeyHex: priv['device'] },
      ]),
    ).rejects.toThrow(/same holder/);
  });

  it("refuses a holder's share opened with the wrong private key", async () => {
    const { pub, priv } = holders();
    const record = await splitVault(core, Buffer.from(newVaultSecret()), pub);
    await expect(
      recoverVault(core, record, [
        { holder: 'user', privateKeyHex: priv.user },
        { holder: 'device', privateKeyHex: priv['platform'] },
      ]),
    ).rejects.toThrow(/could not unwrap/);
  });

  it('CATCHES a tampered share instead of reconstructing the wrong vault', async () => {
    // The reason commitments are stored at all. Shamir carries no integrity:
    // swap a share and it reconstructs a different secret perfectly happily,
    // and the user is told their deals do not exist. This turns that into a
    // named holder.
    const { pub, priv } = holders();
    const record = await splitVault(core, Buffer.from(newVaultSecret()), pub);

    // Re-wrap a DIFFERENT share to platform's key: correctly encrypted, opens
    // cleanly, and is simply not the share that was committed to.
    const other = await splitVault(core, Buffer.from(newVaultSecret()), pub);
    const tampered = { ...record, shares: { ...record.shares, 'platform': other.shares['platform'] } };

    await expect(
      recoverVault(core, tampered, [
        { holder: 'user', privateKeyHex: priv.user },
        { holder: 'platform', privateKeyHex: priv['platform'] },
      ]),
    ).rejects.toThrow(/does not match the commitment/);
  });

  it('stores nothing that reveals the secret on its own', async () => {
    const { pub } = holders();
    const secret = newVaultSecret();
    const hex = Buffer.from(secret).toString('hex');
    const record = await splitVault(core, Buffer.from(secret), pub);
    const json = JSON.stringify(record);
    expect(json).not.toContain(hex);
    expect(Object.keys(record.shares).sort()).toEqual(['device', 'platform', 'user']);
    expect(record.commitments).toHaveLength(3);
  });

  it('refuses to split without a key for every holder', async () => {
    const { pub } = holders();
    const missing = { ...pub, 'platform': '' };
    await expect(
      splitVault(core, Buffer.from(newVaultSecret()), missing),
    ).rejects.toThrow(/no public key for vault holder platform/);
  });
});

describe('the holder set', () => {
  it('is user, device, platform — one platform share, not two', () => {
    expect(VAULT_HOLDERS).toEqual(['user', 'device', 'platform']);
    // The point of the change. Two platform-held shares meant two colluding
    // admins could assemble any user's vault silently and hold every deal key
    // that user would ever have.
    expect(VAULT_HOLDERS.filter((h) => h.startsWith('admin'))).toHaveLength(0);
  });

  it('recovers from device + platform when the user share is gone', async () => {
    // The common case: passkey lost, laptop still in hand.
    const { pub, priv } = holders();
    const secret = Buffer.from(newVaultSecret());
    const expected = secret.toString('hex');
    const record = await splitVault(core, Buffer.from(secret), pub);

    const out = await recoverVault(core, record, [
      { holder: 'device', privateKeyHex: priv.device },
      { holder: 'platform', privateKeyHex: priv.platform },
    ]);
    expect(out.toString('hex')).toBe(expected);
  });

  it('cannot be recovered by the platform alone', async () => {
    // The property the split exists for. One share is not two, and the
    // platform holds exactly one.
    const { pub, priv } = holders();
    const record = await splitVault(core, Buffer.from(newVaultSecret()), pub);
    await expect(
      recoverVault(core, record, [{ holder: 'platform', privateKeyHex: priv.platform }]),
    ).rejects.toThrow(/two holders/);
  });
});
