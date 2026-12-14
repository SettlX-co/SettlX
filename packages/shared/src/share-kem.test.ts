import * as core from '@securex/core';
import { ethers } from 'ethers';
import {
  decodeKemPublicKey, encodeKemPublicKey, isKemSealed, mlKem768FromSeed, newKemSeed, openShare, sealShare,
  sealVaultShares, ML_KEM_768_PUBLIC_KEY_BYTES,
} from './share-kem';
import { recoverVault, SHARE_KEM_PREFIX, splitVault, VAULT_HOLDERS, type ShareCrypto, type VaultHolder } from './vault-recovery';
import { newVaultSecret, recoveryKemSeedFromVault } from './vault';
import { deviceHolderKemSeed, DEVICE_HOLDER_KEM_STORAGE_KEY, type KeyStore } from './device-holder';

const shareCrypto = core as unknown as ShareCrypto;

function holders() {
  const w = Object.fromEntries(VAULT_HOLDERS.map((h) => [h, ethers.Wallet.createRandom()])) as Record<VaultHolder, ethers.HDNodeWallet>;
  return {
    pub: Object.fromEntries(VAULT_HOLDERS.map((h) => [h, w[h].signingKey.compressedPublicKey])) as Record<VaultHolder, string>,
    priv: Object.fromEntries(VAULT_HOLDERS.map((h) => [h, w[h].privateKey])) as Record<VaultHolder, string>,
  };
}

async function kemHolders() {
  const seeds = Object.fromEntries(VAULT_HOLDERS.map((h) => [h, newKemSeed()])) as Record<VaultHolder, Uint8Array>;
  const keys = {} as Record<VaultHolder, { publicKey: Uint8Array; secretKey: Uint8Array }>;
  for (const h of VAULT_HOLDERS) keys[h] = await mlKem768FromSeed(seeds[h]);
  return keys;
}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

describe('mlKem768FromSeed', () => {
  it('is a pure function of the seed, and different seeds give different keys', async () => {
    const seed = newKemSeed();
    const a = await mlKem768FromSeed(seed);
    const b = await mlKem768FromSeed(new Uint8Array(seed));
    expect(hex(a.publicKey)).toBe(hex(b.publicKey));
    expect(a.publicKey.length).toBe(ML_KEM_768_PUBLIC_KEY_BYTES);
    expect(hex((await mlKem768FromSeed(newKemSeed())).publicKey)).not.toBe(hex(a.publicKey));
  });

  it('pins the derivation with a known answer: seed of 32 0x01 bytes', async () => {
    // A change to the HKDF info, the expansion or the library would strand every sealed platform and device share.
    const { publicKey } = await mlKem768FromSeed(new Uint8Array(32).fill(1));
    const digest = ethers.sha256(publicKey);
    expect(digest).toBe(KNOWN_PUBKEY_SHA256);
  });

  it('refuses a seed that is not 32 bytes', async () => {
    await expect(mlKem768FromSeed(new Uint8Array(31))).rejects.toThrow(/32 bytes/);
  });
});

describe('the public key encoding', () => {
  it('round-trips', async () => {
    const { publicKey } = await mlKem768FromSeed(newKemSeed());
    expect(hex(decodeKemPublicKey(encodeKemPublicKey(publicKey)))).toBe(hex(publicKey));
  });

  it('refuses a key of the wrong length, and one whose coefficients are out of range', async () => {
    const { publicKey } = await mlKem768FromSeed(newKemSeed());
    expect(() => decodeKemPublicKey(Buffer.from(publicKey.subarray(1)).toString('base64'))).toThrow(/1184 bytes/);
    const bad = new Uint8Array(publicKey);
    bad[0] = 0xff; bad[1] = 0xff; // first 12-bit coefficient = 0xfff > q
    expect(() => decodeKemPublicKey(Buffer.from(bad).toString('base64'))).toThrow(/encapsulation key check/);
    expect(() => decodeKemPublicKey('not base64 !!')).toThrow();
  });
});

describe('sealShare / openShare', () => {
  it('round-trips an ECIES share and marks it sealed', async () => {
    const k = await mlKem768FromSeed(newKemSeed());
    const inner = Buffer.from('an ecies ciphertext').toString('base64');
    const sealed = await sealShare('platform', inner, k.publicKey);
    expect(isKemSealed(sealed)).toBe(true);
    expect(sealed.startsWith(SHARE_KEM_PREFIX)).toBe(true);
    expect(isKemSealed(inner)).toBe(false);
    expect(await openShare('platform', sealed, k.secretKey)).toBe(inner);
  });

  it('is randomised: sealing twice gives two ciphertexts', async () => {
    const k = await mlKem768FromSeed(newKemSeed());
    const inner = Buffer.from('x').toString('base64');
    expect(await sealShare('user', inner, k.publicKey)).not.toBe(await sealShare('user', inner, k.publicKey));
  });

  it('does not open with another holder key', async () => {
    const k = await mlKem768FromSeed(newKemSeed());
    const other = await mlKem768FromSeed(newKemSeed());
    const sealed = await sealShare('device', Buffer.from('s').toString('base64'), k.publicKey);
    await expect(openShare('device', sealed, other.secretKey)).rejects.toThrow(/could not open device's ML-KEM layer/);
  });

  it('does not open as another holder: the slot is bound', async () => {
    const k = await mlKem768FromSeed(newKemSeed());
    const sealed = await sealShare('user', Buffer.from('s').toString('base64'), k.publicKey);
    await expect(openShare('platform', sealed, k.secretKey)).rejects.toThrow(/could not open platform's ML-KEM layer/);
  });

  it('refuses a tampered, truncated or unsealed share', async () => {
    const k = await mlKem768FromSeed(newKemSeed());
    const sealed = await sealShare('user', Buffer.from('secret share').toString('base64'), k.publicKey);
    const raw = Buffer.from(sealed.slice(SHARE_KEM_PREFIX.length), 'base64');
    raw[raw.length - 1] ^= 1;
    await expect(openShare('user', SHARE_KEM_PREFIX + raw.toString('base64'), k.secretKey)).rejects.toThrow(/could not open/);
    await expect(openShare('user', SHARE_KEM_PREFIX + raw.subarray(0, 1100).toString('base64'), k.secretKey))
      .rejects.toThrow(/too short/);
    await expect(openShare('user', 'AAAA', k.secretKey)).rejects.toThrow(/no ML-KEM layer/);
    await expect(sealShare('user', sealed, k.publicKey)).rejects.toThrow(/already sealed/);
  });
});

describe('a vault split, sealed and recovered', () => {
  it('recovers from any two holders once each opens its ML-KEM layer', async () => {
    const secret = newVaultSecret();
    const { pub, priv } = holders();
    const kem = await kemHolders();
    const split = await splitVault(shareCrypto, Buffer.from(secret), pub);
    const shares = await sealVaultShares(split.shares, {
      user: kem.user.publicKey, device: kem.device.publicKey, platform: kem.platform.publicKey,
    });
    for (const h of VAULT_HOLDERS) expect(isKemSealed(shares[h])).toBe(true);

    for (const [a, b] of [['user', 'device'], ['user', 'platform'], ['device', 'platform']] as [VaultHolder, VaultHolder][]) {
      const opened = { ...shares };
      opened[a] = await openShare(a, shares[a], kem[a].secretKey);
      opened[b] = await openShare(b, shares[b], kem[b].secretKey);
      const out = await recoverVault(shareCrypto, { shares: opened, commitments: split.commitments }, [
        { holder: a, privateKeyHex: priv[a] },
        { holder: b, privateKeyHex: priv[b] },
      ]);
      expect(hex(out)).toBe(hex(secret));
    }
  });

  it('recoverVault names the missing step when it is handed a sealed share', async () => {
    const { pub, priv } = holders();
    const kem = await kemHolders();
    const split = await splitVault(shareCrypto, Buffer.from(newVaultSecret()), pub);
    const shares = await sealVaultShares(split.shares, {
      user: kem.user.publicKey, device: kem.device.publicKey, platform: kem.platform.publicKey,
    });
    await expect(recoverVault(shareCrypto, { shares, commitments: split.commitments }, [
      { holder: 'user', privateKeyHex: priv.user }, { holder: 'platform', privateKeyHex: priv.platform },
    ])).rejects.toThrow(/sealed with ML-KEM/);
  });

  it('the ECIES key alone does not open a sealed share: both layers are needed', async () => {
    const { pub, priv } = holders();
    const kem = await kemHolders();
    const split = await splitVault(shareCrypto, Buffer.from(newVaultSecret()), pub);
    const sealed = await sealShare('platform', split.shares.platform, kem.platform.publicKey);
    expect(() => shareCrypto.unwrapShare(priv.platform, Buffer.from(sealed, 'base64'))).toThrow();
  });

  it('sealVaultShares refuses a missing holder key', async () => {
    const kem = await kemHolders();
    await expect(sealVaultShares({ user: 'AA==', device: 'AA==', platform: 'AA==' },
      { user: kem.user.publicKey, device: kem.device.publicKey } as never)).rejects.toThrow(/platform/);
  });
});

describe('holder seeds', () => {
  it("the user's ML-KEM seed is a function of the vault and the user, apart from the account key", async () => {
    const v = newVaultSecret();
    const a = await recoveryKemSeedFromVault(v, 'u1');
    expect(hex(await recoveryKemSeedFromVault(new Uint8Array(v), 'u1'))).toBe(hex(a));
    expect(hex(await recoveryKemSeedFromVault(v, 'u2'))).not.toBe(hex(a));
    expect(hex(await recoveryKemSeedFromVault(newVaultSecret(), 'u1'))).not.toBe(hex(a));
  });

  function memoryStore(): KeyStore & { map: Map<string, string> } {
    const map = new Map<string, string>();
    return { map, getItem: (k) => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } };
  }

  it("the device's ML-KEM seed is created once and kept", () => {
    const store = memoryStore();
    const a = deviceHolderKemSeed(store);
    expect(a.length).toBe(32);
    expect(store.map.get(DEVICE_HOLDER_KEM_STORAGE_KEY)).toMatch(/^[0-9a-f]{64}$/);
    expect(hex(deviceHolderKemSeed(store))).toBe(hex(a));
  });

  it('a corrupted or unreadable device seed gives a fresh one rather than an error', () => {
    const store = memoryStore();
    store.map.set(DEVICE_HOLDER_KEM_STORAGE_KEY, 'zz');
    expect(deviceHolderKemSeed(store).length).toBe(32);
    expect(store.map.get(DEVICE_HOLDER_KEM_STORAGE_KEY)).toMatch(/^[0-9a-f]{64}$/);
    const throwing: KeyStore = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); } };
    expect(deviceHolderKemSeed(throwing).length).toBe(32);
  });
});

// Recorded from the first run (noble post-quantum 0.7.1, HKDF-SHA256 via WebCrypto); a regression pin, not an external vector.
const KNOWN_PUBKEY_SHA256 = '0xadfe95a207fd9d02eb754733e69aef26ba4c69908ad853a20dd1fff22878b5e5';
