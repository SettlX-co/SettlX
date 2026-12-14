import { encodeKemPublicKey, mlKem768FromSeed, sealShare, SHARE_KEM_PREFIX } from '@settlx/shared';
import { platformKemPublicKey, wellFormedSealedShare } from './vault-kem';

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
