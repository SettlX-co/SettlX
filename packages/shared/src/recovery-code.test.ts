import { webcrypto } from 'crypto';
import { ethers } from 'ethers';
import {
  formatRecoveryCode, newRecoveryCode, parseRecoveryCode, RECOVERY_CODE_BYTES, userHolderKeysFromCode,
} from './recovery-code';
import { mlKem768FromSeed, newKemSeed, openShare, sealVaultShares } from './share-kem';
import { recoverVault, splitVault, VAULT_HOLDERS, type ShareCrypto, type VaultHolder } from './vault-recovery';
import { newVaultSecret, toHex } from './vault';

if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as unknown as Crypto;

const core = require('@securex/core') as ShareCrypto;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const FIXED = Uint8Array.from({ length: RECOVERY_CODE_BYTES }, (_, i) => i * 13 + 1);
const SHAPE = /^([0-9A-HJKMNP-TV-Z]{4}-){8}[0-9A-HJKMNP-TV-Z]{4}$/;

describe('the recovery code', () => {
  it('is nine groups of four Crockford base32 characters, fresh every time', () => {
    const a = newRecoveryCode();
    expect(a).toMatch(SHAPE);
    expect(newRecoveryCode()).not.toBe(a);
  });

  it('round-trips, forgiving case, spaces, hyphens and the look-alike letters', () => {
    const code = formatRecoveryCode(FIXED);
    // Computed apart from this module: Python's RFC 4648 base32 mapped to Crockford's alphabet, plus the check.
    expect(code).toBe('0471-PA1N-897N-RTBP-GE89-VANQ-RK8X-XTZR-T0DS');
    expect(hex(parseRecoveryCode(code))).toBe(hex(FIXED));
    const sloppy = code.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l');
    expect(hex(parseRecoveryCode(` ${sloppy} `))).toBe(hex(FIXED));
  });

  it('names a mistyped or transposed character as such', () => {
    const code = formatRecoveryCode(FIXED);
    const at = 5; // a body character, after the first hyphen
    const typo = code.slice(0, at) + (code[at] === 'A' ? 'B' : 'A') + code.slice(at + 1);
    expect(() => parseRecoveryCode(typo)).toThrow(/does not check out/);
    const [g0, g1, ...rest] = code.split('-');
    expect(g0[0]).not.toBe(g0[1]);
    const swapped = [g0[1] + g0[0] + g0.slice(2), g1, ...rest].join('-');
    expect(() => parseRecoveryCode(swapped)).toThrow(/does not check out/);
  });

  it('refuses the wrong length and a letter outside the alphabet', () => {
    const code = formatRecoveryCode(FIXED);
    expect(() => parseRecoveryCode(code.slice(0, -1))).toThrow(/36 characters/);
    expect(() => parseRecoveryCode('U' + code.slice(1))).toThrow(/no letter "U"/);
    expect(() => formatRecoveryCode(new Uint8Array(16))).toThrow(/20 bytes/);
  });
});

describe('userHolderKeysFromCode', () => {
  it('is a function of the code and the user, from text or bytes alike', async () => {
    const a = await userHolderKeysFromCode(formatRecoveryCode(FIXED), 'u1');
    const b = await userHolderKeysFromCode(FIXED, 'u1');
    expect(hex(b.eciesPrivateKey)).toBe(hex(a.eciesPrivateKey));
    expect(hex(b.kemSeed)).toBe(hex(a.kemSeed));
    const other = await userHolderKeysFromCode(FIXED, 'u2');
    expect(hex(other.eciesPrivateKey)).not.toBe(hex(a.eciesPrivateKey));
    expect(hex(other.kemSeed)).not.toBe(hex(a.kemSeed));
    const fresh = await userHolderKeysFromCode(newRecoveryCode(), 'u1');
    expect(hex(fresh.eciesPrivateKey)).not.toBe(hex(a.eciesPrivateKey));
  });

  it('gives an ML-KEM seed apart from the ECIES key, and a public key that is that key\'s', async () => {
    const k = await userHolderKeysFromCode(FIXED, 'u1');
    expect(hex(k.kemSeed)).not.toBe(hex(k.eciesPrivateKey));
    expect(k.kemSeed.length).toBe(32);
    expect(k.eciesPublicKey).toBe(new ethers.SigningKey(toHex(k.eciesPrivateKey)).compressedPublicKey);
  });

  it('pins the derivation with a known answer', async () => {
    // A change to either HKDF label or the code encoding would strand every user share sealed so far.
    const k = await userHolderKeysFromCode(FIXED, 'u1');
    expect(k.eciesPublicKey).toBe(KNOWN_ECIES_PUBKEY);
    expect(ethers.sha256(k.kemSeed)).toBe(KNOWN_KEM_SEED_SHA256);
  });

  it('does not keep the bytes it was given', async () => {
    const bytes = Uint8Array.from(FIXED);
    await userHolderKeysFromCode(bytes, 'u1');
    expect(hex(bytes)).toBe(hex(FIXED));
  });
});

describe('a vault whose user share is held by a recovery code', () => {
  async function created(userId: string) {
    const secret = newVaultSecret();
    const code = newRecoveryCode();
    const user = await userHolderKeysFromCode(code, userId);
    const device = ethers.Wallet.createRandom();
    const platform = ethers.Wallet.createRandom();
    const kemSeeds = { user: user.kemSeed, device: newKemSeed(), platform: newKemSeed() };
    const kem = {} as Record<VaultHolder, { publicKey: Uint8Array; secretKey: Uint8Array }>;
    for (const h of VAULT_HOLDERS) kem[h] = await mlKem768FromSeed(kemSeeds[h]);
    const split = await splitVault(core, Buffer.from(secret), {
      user: user.eciesPublicKey,
      device: device.signingKey.compressedPublicKey,
      platform: platform.signingKey.compressedPublicKey,
    });
    const shares = await sealVaultShares(split.shares, {
      user: kem.user.publicKey, device: kem.device.publicKey, platform: kem.platform.publicKey,
    });
    return { secret, code, shares, commitments: split.commitments, kem, priv: { device: device.privateKey, platform: platform.privateKey } };
  }

  it('recovers with the code and the platform, the pair left when passkey and browser are gone', async () => {
    const v = await created('u1');
    const user = await userHolderKeysFromCode(v.code, 'u1');
    const { secretKey } = await mlKem768FromSeed(user.kemSeed);
    const opened = { ...v.shares };
    opened.user = await openShare('user', v.shares.user, secretKey);
    opened.platform = await openShare('platform', v.shares.platform, v.kem.platform.secretKey);
    const out = await recoverVault(core, { shares: opened, commitments: v.commitments }, [
      { holder: 'user', privateKeyHex: toHex(user.eciesPrivateKey) },
      { holder: 'platform', privateKeyHex: v.priv.platform },
    ]);
    expect(hex(out)).toBe(hex(v.secret));
  });

  it('opens nothing with another user\'s code, nor with the right code bound to another user', async () => {
    const v = await created('u1');
    for (const [code, userId] of [[newRecoveryCode(), 'u1'], [v.code, 'u2']] as const) {
      const k = await userHolderKeysFromCode(code, userId);
      const { secretKey } = await mlKem768FromSeed(k.kemSeed);
      await expect(openShare('user', v.shares.user, secretKey)).rejects.toThrow(/could not open/);
    }
  });
});

// Computed apart from this module, with node:crypto's hkdfSync and the labels in recovery-code.ts.
const KNOWN_ECIES_PUBKEY = '0x0313feea950e5b9b7b017c1d23439e6da8b5e0547c7d460d294da878127cfd9715';
const KNOWN_KEM_SEED_SHA256 = '0xb42191afa7cb5b85023970488eb4944a93b5310a6af4db36f3366942db5f9b3e';
