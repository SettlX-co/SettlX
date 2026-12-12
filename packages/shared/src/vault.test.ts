import { webcrypto } from 'crypto';
import {
  dealKeyFromVault, newPrfSalt, newVaultSecret, rewrapVault, toHex, unwrapVault,
  pqSeedFromVault, stellarSeedFromVault, unwrapVaultWithPrf, wrapVault, wrapVaultWithPrf,
  type WrappedVault,
} from './vault';
import { dealSalt } from './deal-key';
import { mlDsa65FromSeed } from './pq';

// Node exposes WebCrypto but not the browser globals this module uses.
if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as unknown as Crypto;
if (typeof globalThis.btoa !== 'function') {
  globalThis.btoa = (s: string) => Buffer.from(s, 'binary').toString('base64');
  globalThis.atob = (s: string) => Buffer.from(s, 'base64').toString('binary');
}

const PASS = 'correct horse battery staple';

describe('wrapping a vault under a passphrase', () => {
  it('round-trips', async () => {
    const vault = newVaultSecret();
    const copy = Uint8Array.from(vault);
    const blob = await wrapVault(vault, PASS);
    expect(toHex(await unwrapVault(blob, PASS))).toBe(toHex(copy));
  });

  it('refuses the wrong passphrase rather than returning rubbish', async () => {
    // AES-GCM's tag is the check. If this ever resolved, a wrong passphrase
    // would silently produce a different vault and therefore a different set
    // of addresses -- and the user would be told their deals do not exist.
    const blob = await wrapVault(newVaultSecret(), PASS);
    await expect(unwrapVault(blob, 'not the passphrase')).rejects.toThrow();
  });

  it('gives two users with the SAME passphrase different ciphertext', async () => {
    // The salt is per-blob and random. Without that, identical passphrases
    // would produce identical wrapping keys, and the server -- which stores
    // these -- could see which of its users share one.
    const a = await wrapVault(newVaultSecret(), PASS);
    const b = await wrapVault(newVaultSecret(), PASS);
    expect(a.salt).not.toBe(b.salt);
    expect(a.sealed).not.toBe(b.sealed);
  });

  it('never puts the passphrase or the secret in the stored blob', async () => {
    // This blob goes to the server. If it carried either, the indirection
    // would be decoration.
    const vault = newVaultSecret();
    const hex = toHex(vault);
    const blob = await wrapVault(Uint8Array.from(vault), PASS);
    const json = JSON.stringify(blob);
    expect(json).not.toContain(PASS);
    expect(json).not.toContain(hex.slice(2));
    expect(Object.keys(blob).sort()).toEqual(['iv', 'salt', 'sealed', 'v']);
  });

  it('refuses a blob whose version it does not know', async () => {
    const blob = { ...(await wrapVault(newVaultSecret(), PASS)), v: 2 } as unknown as WrappedVault;
    await expect(unwrapVault(blob, PASS)).rejects.toThrow(/version/);
  });

  it('refuses a vault secret of the wrong length', async () => {
    await expect(wrapVault(new Uint8Array(16), PASS)).rejects.toThrow(/32 bytes/);
  });
});

describe('changing the passphrase', () => {
  it('leaves every deal key exactly as it was', async () => {
    // The entire reason the vault exists. Before this indirection, changing a
    // passphrase changed every key and orphaned every deal already on chain.
    const vault = newVaultSecret();
    const before = toHex(await dealKeyFromVault(vault, dealSalt('deal-1')));

    const blob = await wrapVault(Uint8Array.from(vault), PASS);
    const rewrapped = await rewrapVault(blob, PASS, 'a completely different passphrase');

    const recovered = await unwrapVault(rewrapped, 'a completely different passphrase');
    expect(toHex(await dealKeyFromVault(recovered, dealSalt('deal-1')))).toBe(before);
  });

  it('will not rewrap under the wrong old passphrase', async () => {
    const blob = await wrapVault(newVaultSecret(), PASS);
    await expect(rewrapVault(blob, 'wrong', 'new')).rejects.toThrow();
  });

  it('makes the old passphrase stop working', async () => {
    const blob = await wrapVault(newVaultSecret(), PASS);
    const rewrapped = await rewrapVault(blob, PASS, 'new passphrase');
    await expect(unwrapVault(rewrapped, PASS)).rejects.toThrow();
  });
});

describe('deriving deal keys from the vault', () => {
  it('is deterministic', async () => {
    const vault = newVaultSecret();
    const a = await dealKeyFromVault(vault, dealSalt('deal-1'));
    const b = await dealKeyFromVault(vault, dealSalt('deal-1'));
    expect(toHex(a)).toBe(toHex(b));
  });

  it('gives each deal its own key', async () => {
    const vault = newVaultSecret();
    const one = await dealKeyFromVault(vault, dealSalt('deal-1'));
    const two = await dealKeyFromVault(vault, dealSalt('deal-2'));
    expect(toHex(one)).not.toBe(toHex(two));
  });

  it('gives different vaults different keys for the same deal', async () => {
    const one = await dealKeyFromVault(newVaultSecret(), dealSalt('deal-1'));
    const two = await dealKeyFromVault(newVaultSecret(), dealSalt('deal-1'));
    expect(toHex(one)).not.toBe(toHex(two));
  });

  it('always produces a valid secp256k1 scalar', async () => {
    // Not a formality: an out-of-range scalar is rejected by ethers, so a
    // derivation that can produce one fails for one user, once, with nothing
    // to reproduce.
    const vault = newVaultSecret();
    for (let i = 0; i < 50; i++) {
      const k = await dealKeyFromVault(vault, dealSalt(`d-${i}`));
      expect(k.length).toBe(32);
      const v = BigInt(toHex(k));
      expect(v > 0n).toBe(true);
      expect(v < BigInt('0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141')).toBe(true);
    }
  });

  it('refuses a vault of the wrong length instead of deriving from it', async () => {
    await expect(dealKeyFromVault(new Uint8Array(31), dealSalt('d'))).rejects.toThrow(/32 bytes/);
  });
});

describe('PRF-wrapped vault', () => {
  const prfOf = (fill: number) => new Uint8Array(32).fill(fill);

  it('round-trips under the same PRF output', async () => {
    const vault = newVaultSecret();
    const copy = Uint8Array.from(vault);
    const blob = await wrapVaultWithPrf(vault, prfOf(3), newPrfSalt());
    expect(blob.v).toBe(2);
    expect(toHex(await unwrapVaultWithPrf(blob, prfOf(3)))).toBe(toHex(copy));
  });

  it('refuses a different PRF output', async () => {
    const blob = await wrapVaultWithPrf(newVaultSecret(), prfOf(3), newPrfSalt());
    await expect(unwrapVaultWithPrf(blob, prfOf(4))).rejects.toThrow();
  });

  it('carries the salt so the client can re-evaluate the PRF', async () => {
    const salt = newPrfSalt();
    const blob = await wrapVaultWithPrf(newVaultSecret(), prfOf(3), salt);
    expect(Buffer.from(blob.salt, 'base64')).toEqual(Buffer.from(salt));
  });

  it('rejects a v1 blob rather than deriving a key for it', async () => {
    const v1 = await wrapVault(newVaultSecret(), PASS);
    await expect(unwrapVaultWithPrf(v1 as never, prfOf(3))).rejects.toThrow(/version/);
  });

  it('refuses a PRF output too short to be one', async () => {
    await expect(
      wrapVaultWithPrf(newVaultSecret(), new Uint8Array(8), newPrfSalt()),
    ).rejects.toThrow(/at least 32 bytes/);
  });
});

describe('stellarSeedFromVault', () => {
  it('is deterministic for a vault and salt', async () => {
    const vault = newVaultSecret();
    const a = await stellarSeedFromVault(vault, 'deal:abc');
    const b = await stellarSeedFromVault(vault, 'deal:abc');
    expect(toHex(a)).toBe(toHex(b));
    expect(a).toHaveLength(32);
  });

  it('differs per salt', async () => {
    const vault = newVaultSecret();
    expect(toHex(await stellarSeedFromVault(vault, 'deal:abc')))
      .not.toBe(toHex(await stellarSeedFromVault(vault, 'deal:def')));
  });

  it('differs per vault', async () => {
    expect(toHex(await stellarSeedFromVault(newVaultSecret(), 'deal:abc')))
      .not.toBe(toHex(await stellarSeedFromVault(newVaultSecret(), 'deal:abc')));
  });

  // The separate info string is the whole point: a key leaked on one chain
  // must not be the key on the other.
  it('is independent of the secp256k1 derivation at the same salt', async () => {
    const vault = newVaultSecret();
    expect(toHex(await stellarSeedFromVault(vault, 'deal:abc')))
      .not.toBe(toHex(await dealKeyFromVault(vault, 'deal:abc')));
  });

  it('rejects a wrong-sized vault', async () => {
    await expect(stellarSeedFromVault(new Uint8Array(16), 'x')).rejects.toThrow(/32 bytes/);
  });
});

describe('pqSeedFromVault', () => {
  const vault = new Uint8Array(32).fill(3);
  it('is deterministic, 32 bytes, and apart from the ECDSA and Stellar derivations at the same salt', async () => {
    const a = await pqSeedFromVault(vault, dealSalt('d1'));
    expect(a).toEqual(await pqSeedFromVault(vault, dealSalt('d1')));
    expect(a.length).toBe(32);
    expect(a).not.toEqual(await pqSeedFromVault(vault, dealSalt('d2')));
    expect(a).not.toEqual(await dealKeyFromVault(vault, dealSalt('d1')));
    expect(a).not.toEqual(await stellarSeedFromVault(vault, dealSalt('d1')));
  });

  it('refuses a vault that is not 32 bytes', async () => {
    await expect(pqSeedFromVault(new Uint8Array(16), 'x')).rejects.toThrow(/32 bytes/);
  });

  // The recovery contract, pinned: a recovered vault must re-derive the very post-quantum key every hybrid escrow
  // committed to (pqKeyHash at createHybrid). Any drift in the salt, the HKDF info, the seed or ML-DSA keygen strands
  // every hybrid deal; this vector is never updated to make a change pass.
  it('derives a known answer: vault bytes 0..31, deal 6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', async () => {
    const { pqKeyHash } = require('@securex/core');
    const v = Uint8Array.from({ length: 32 }, (_, i) => i);
    const seed = await pqSeedFromVault(v, dealSalt('6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90'));
    expect(toHex(seed)).toBe('0x6b801a5a2ac50e09f306cba1ed270f12dc52f8fefcf525138ce15f0b6b3eccd1');
    expect(pqKeyHash(mlDsa65FromSeed(seed).publicKey)).toBe('0x48e0abff174544b8560697d908fa6badf7c3c669f0e1fb24d154e6222d4d6568');
  });
});
