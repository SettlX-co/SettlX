import { webcrypto } from 'crypto';
import { ed25519PublicKeyFromSeed, stellarAddressFromSeed } from './ed25519';
import { encodeEd25519PublicKey } from './strkey';

if (!globalThis.crypto) (globalThis as { crypto?: Crypto }).crypto = webcrypto as unknown as Crypto;

/**
 * Generated with `@stellar/stellar-sdk`'s `Keypair.fromRawEd25519Seed`, from
 * `sha256('settlx-vector-<i>')` seeds.
 *
 * Pinning against the real SDK is the whole point of this file. Deriving a
 * public key that is merely self-consistent produces party addresses that this
 * platform agrees with and the network has never heard of — and the failure
 * appears as an escrow that cannot be moved, after it has been funded.
 */
const VECTORS = [
  {
    seed: '0835a4cde38ba5a8c4dd4c20ee17619e555acf52334319e35074e6f6d2191d0d',
    pub: 'f81d98e8eb5a215758ddfa10fc8533923ac75cdc62ea299078fac44007b8de14',
    addr: 'GD4B3GHI5NNCCV2Y3X5BB7EFGOJDVR243RROUKMQPD5MIQAHXDPBJK2T',
  },
  {
    seed: 'ceb135b41f6a42ac0fe513ba15798519bb886de4b653f0f517f2403d0dc06cf2',
    pub: '7d78ae9e1964f392adf612cba2fc0a3b961d51fffc8d66aa430bbd237de4a1c2',
    addr: 'GB6XRLU6DFSPHEVN6YJMXIX4BI5ZMHKR776I2ZVKIMF32I354SQ4FYBW',
  },
  {
    seed: '8f06df9f773c8b1607b21a1dc33e44b1f19830f7a4435c0be0d00bc9347a6703',
    pub: '0b1c95a9e2caca69d6c2bf248ad29e3c480f79204bdf1c4ff3daba2a42e2279a',
    addr: 'GAFRZFNJ4LFMU2OWYK7SJCWSTY6EQD3ZEBF56HCP6PNLUKSC4ITZUF3H',
  },
  {
    seed: '96fa6e517fa262f44281cee105f0aef9b18b1a65be0213305fa377b040058ce4',
    pub: '67208487c827674c767e85aabcdd9d50b9b08c5fa800e67dcca34cc8b8548807',
    addr: 'GBTSBBEHZATWOTDWP2C2VPG5TVILTMEML6UABZT5ZSRUZSFYKSEAP5RV',
  },
  {
    seed: '6a3b59fd2acad969448afb9b7a2c8da7137985987cfe40013e007e9f7540529e',
    pub: '2da687b38131b83f2cd82d65a74a30eef77c230d6271900d64bd3c626ef52999',
    addr: 'GAW2NB5TQEY3QPZM3AWWLJ2KGDXPO7BDBVRHDEANMS6TYYTO6UUZSCCI',
  },
];

const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'));

describe('ed25519PublicKeyFromSeed', () => {
  it.each(VECTORS)('matches stellar-sdk for seed $seed', async ({ seed, pub }) => {
    const out = await ed25519PublicKeyFromSeed(bytes(seed));
    expect(Buffer.from(out).toString('hex')).toBe(pub);
  });

  it('is deterministic', async () => {
    const a = await ed25519PublicKeyFromSeed(bytes(VECTORS[0].seed));
    const b = await ed25519PublicKeyFromSeed(bytes(VECTORS[0].seed));
    expect(Buffer.from(a)).toEqual(Buffer.from(b));
  });

  it('rejects a seed that is not 32 bytes', async () => {
    await expect(ed25519PublicKeyFromSeed(new Uint8Array(31))).rejects.toThrow(/32 bytes/);
  });
});

describe('stellarAddressFromSeed', () => {
  it.each(VECTORS)('produces $addr', async ({ seed, addr }) => {
    expect(await stellarAddressFromSeed(bytes(seed))).toBe(addr);
  });

  // The two halves this platform stores must agree, and they are produced by
  // different code paths — this is where that is checked end to end.
  it('agrees with encodeEd25519PublicKey applied to the raw key', async () => {
    for (const v of VECTORS) {
      const raw = await ed25519PublicKeyFromSeed(bytes(v.seed));
      expect(encodeEd25519PublicKey(raw)).toBe(await stellarAddressFromSeed(bytes(v.seed)));
    }
  });
});
