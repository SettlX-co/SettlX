import { encodeKemPublicKey, mlKem768FromSeed, sealShare, SHARE_KEM_PREFIX } from '@settlx/shared';
import { parseSeed32, platformKemMatchesSeed, platformKemPublicKey, wellFormedSealedShare } from './vault-kem';
import { BOOT_SECRETS, PLATFORM_SECRETS, TOOL_ONLY_SECRETS } from './secrets';

describe('platformKemPublicKey', () => {
  const saved = process.env.VAULT_HOLDER_PLATFORM_KEM_PUBKEY;
  afterEach(() => {
    if (saved === undefined) delete process.env.VAULT_HOLDER_PLATFORM_KEM_PUBKEY;
    else process.env.VAULT_HOLDER_PLATFORM_KEM_PUBKEY = saved;
  });

  it('serves a valid key in canonical base64', async () => {
    const { publicKey } = await mlKem768FromSeed(new Uint8Array(32).fill(7));
    process.env.VAULT_HOLDER_PLATFORM_KEM_PUBKEY = ` ${encodeKemPublicKey(publicKey)}\n`;
    const r = platformKemPublicKey();
    expect(r).toEqual({ ok: true, key: encodeKemPublicKey(publicKey) });
  });

  it('says what is wrong when the key is unset or malformed, and never serves it', async () => {
    delete process.env.VAULT_HOLDER_PLATFORM_KEM_PUBKEY;
    const unset = platformKemPublicKey();
    expect(unset.ok).toBe(false);
    expect((unset as { error: string }).error).toMatch(/VAULT_HOLDER_PLATFORM_KEM_PUBKEY/);

    process.env.VAULT_HOLDER_PLATFORM_KEM_PUBKEY = Buffer.alloc(1000).toString('base64');
    const short = platformKemPublicKey();
    expect(short.ok).toBe(false);
    expect((short as { error: string }).error).toMatch(/not a valid ML-KEM-768 public key/);
  });
});

describe('wellFormedSealedShare', () => {
  it('accepts a sealed share and refuses a bare ECIES one, a short one and non-strings', async () => {
    const { publicKey } = await mlKem768FromSeed(new Uint8Array(32).fill(9));
    const ecies = Buffer.alloc(113, 1).toString('base64');
    expect(wellFormedSealedShare(await sealShare('platform', ecies, publicKey))).toBe(true);
    expect(wellFormedSealedShare(ecies)).toBe(false);
    expect(wellFormedSealedShare(SHARE_KEM_PREFIX + Buffer.alloc(1100).toString('base64'))).toBe(false);
    expect(wellFormedSealedShare(SHARE_KEM_PREFIX + '!!!!')).toBe(false);
    expect(wellFormedSealedShare(undefined)).toBe(false);
    expect(wellFormedSealedShare(42)).toBe(false);
  });
});

describe('parseSeed32', () => {
  it('takes 64 hex digits with or without 0x, and nothing else', () => {
    const hex = 'ab'.repeat(32);
    expect(Buffer.from(parseSeed32('S', hex)).toString('hex')).toBe(hex);
    expect(Buffer.from(parseSeed32('S', `0x${hex}\n`)).toString('hex')).toBe(hex);
    expect(() => parseSeed32('S', hex.slice(2))).toThrow(/S must be 32 bytes/);
    expect(() => parseSeed32('S', 'zz'.repeat(32))).toThrow(/S must be 32 bytes/);
  });
});

describe('platformKemMatchesSeed', () => {
  it('is true for the key the seed derives and false for any other', async () => {
    const seed = `0x${'07'.repeat(32)}`;
    const own = encodeKemPublicKey((await mlKem768FromSeed(new Uint8Array(32).fill(7))).publicKey);
    const other = encodeKemPublicKey((await mlKem768FromSeed(new Uint8Array(32).fill(8))).publicKey);
    await expect(platformKemMatchesSeed(own, seed)).resolves.toBe(true);
    await expect(platformKemMatchesSeed(other, seed)).resolves.toBe(false);
  });
});

describe('the platform holder keys are tool-only secrets', () => {
  it('are platform secrets, but not loaded at boot', () => {
    for (const name of ['VAULT_HOLDER_PLATFORM_PRIVKEY', 'VAULT_HOLDER_PLATFORM_KEM_SEED']) {
      expect(PLATFORM_SECRETS).toContain(name);
      expect(TOOL_ONLY_SECRETS).toContain(name);
      expect(BOOT_SECRETS).not.toContain(name);
    }
    expect(BOOT_SECRETS).toContain('JWT_SECRET');
  });
});
