import { ethers } from 'ethers';
import {
  assertRegisteredKey,
  canonical,
  deriveDealIdentity,
  signPayload,
  toRegisteredKey,
  verifyPayload,
  type RegisteredKey,
} from './deal-identity';
import { encodeEd25519PublicKey } from './strkey';
import { accountSalt, dealSalt } from './deal-key';

const PASS = 'correct horse';

describe('deriveDealIdentity', () => {
  it('produces the address of the pinned vector key', async () => {
    // Ties the identity layer to deal-key.test.ts's vector. If the derivation
    // parameters move, both tests fail and it is unmistakable why.
    const { identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    expect(identity.address).toBe('0xb04e4D9c3784865e7e1CB676Ed1A9e6C5A8ABc68');
  });

  it('gives each deal its own address', async () => {
    const one = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const two = await deriveDealIdentity(PASS, dealSalt('deal-2'));
    expect(one.identity.address).not.toBe(two.identity.address);
  });

  it('never puts the private key in the registrable shape', async () => {
    // The registration payload is what leaves the browser. If a private key
    // could ride along in it, one careless spread would send every deal key
    // to the server -- so the type that goes over the wire has nowhere to put
    // one, and this asserts that at runtime too.
    const { identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const serialised = JSON.stringify(toRegisteredKey(identity));
    expect(serialised).not.toMatch(/privateKey|0x77215d/i);
    expect(Object.keys(toRegisteredKey(identity)).sort()).toEqual(['address', 'crv', 'publicKey']);
  });

  it('carries the salt it was derived under', async () => {
    const { identity } = await deriveDealIdentity(PASS, accountSalt('u1'));
    expect(identity.salt).toBe('settlx:account:u1');
  });
});

describe('assertRegisteredKey', () => {
  let good: RegisteredKey;
  beforeAll(async () => {
    good = toRegisteredKey((await deriveDealIdentity(PASS, dealSalt('deal-1'))).identity);
  });

  it('accepts a consistent record and checksums the address', () => {
    const out = assertRegisteredKey({ ...good, address: good.address.toLowerCase() });
    expect(out.address).toBe(ethers.getAddress(good.address));
  });

  it('REFUSES a record whose address is not the address of its public key', () => {
    // The reason both halves are stored and the reason this check exists. A
    // mismatched record would verify app approvals against one key while the
    // escrow checked a different address on chain -- the app's record of who
    // approved and the chain's record disagreeing, silently.
    const other = ethers.Wallet.createRandom().address;
    expect(() => assertRegisteredKey({ ...good, address: other })).toThrow(/not the address of its public key/);
  });

  it('refuses Ed25519, by name and with the reason', () => {
    // The curve SettlX used to derive. Accepting one would register a key that
    // can never satisfy ECDSA.recover, so the deal could be approved in the
    // app and never released on chain.
    expect(() => assertRegisteredKey({ crv: 'Ed25519', x: 'abc' })).toThrow(/secp256k1/);
  });

  it('refuses an uncompressed or malformed point', () => {
    expect(() => assertRegisteredKey({ ...good, publicKey: '0x04' + '11'.repeat(64) })).toThrow(/compressed/);
    expect(() => assertRegisteredKey({ ...good, publicKey: '0x03' + '11'.repeat(31) })).toThrow(/compressed/);
  });

  it('refuses null and non-objects rather than reading through them', () => {
    expect(() => assertRegisteredKey(null)).toThrow(/must be an object/);
    expect(() => assertRegisteredKey('0xdeadbeef')).toThrow(/must be an object/);
  });
});

describe('sign and verify an application payload', () => {
  it('round-trips', async () => {
    const { wallet, identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const payload = { dealId: 'deal-1', sha256: 'abc', docType: 'BILL_OF_LADING' };
    const sig = await signPayload(wallet, payload);
    expect(verifyPayload(toRegisteredKey(identity), payload, sig)).toBe(true);
  });

  it('refuses a signature from a DIFFERENT deal key of the SAME user', async () => {
    // The property that makes per-deal keys worth having. One passphrase, two
    // deals: an approval minted for deal-2 must not approve deal-1, or the
    // deals are one key wearing two addresses.
    const one = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const two = await deriveDealIdentity(PASS, dealSalt('deal-2'));
    const payload = { dealId: 'deal-1', sha256: 'abc' };
    const sig = await signPayload(two.wallet, payload);
    expect(verifyPayload(toRegisteredKey(one.identity), payload, sig)).toBe(false);
  });

  it('refuses a signature over a different payload', async () => {
    const { wallet, identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const sig = await signPayload(wallet, { dealId: 'deal-1', sha256: 'abc' });
    expect(verifyPayload(toRegisteredKey(identity), { dealId: 'deal-1', sha256: 'TAMPERED' }, sig)).toBe(false);
  });

  it('treats key order as irrelevant, because canonical JSON sorts it', async () => {
    const { wallet, identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const sig = await signPayload(wallet, { b: 2, a: 1 });
    expect(verifyPayload(toRegisteredKey(identity), { a: 1, b: 2 }, sig)).toBe(true);
  });

  it('returns false, not a throw, on a malformed signature', async () => {
    const { identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    expect(verifyPayload(toRegisteredKey(identity), { a: 1 }, 'not-a-signature')).toBe(false);
    expect(verifyPayload(toRegisteredKey(identity), { a: 1 }, '0x00')).toBe(false);
  });

  it('cannot have its application signature replayed as an escrow approval', async () => {
    // EIP-191's prefix is the domain separation and this is what it buys. The
    // escrow recovers over a raw EIP-712 digest; an app signature is over
    // "\x19Ethereum Signed Message:\n<len><json>". Feeding one to the other
    // must not recover the signer -- otherwise a "sign to approve this
    // document" prompt could be harvested into a Release.
    const { wallet, identity } = await deriveDealIdentity(PASS, dealSalt('deal-1'));
    const digest = ethers.keccak256(ethers.toUtf8Bytes('some escrow digest'));
    const appSig = await signPayload(wallet, { digest });
    const recovered = ethers.recoverAddress(digest, appSig);
    expect(recovered.toLowerCase()).not.toBe(identity.address.toLowerCase());
  });
});

describe('canonical', () => {
  it('sorts nested keys and preserves array order', () => {
    expect(canonical({ b: [{ z: 1, a: 2 }], a: 1 })).toBe('{"a":1,"b":[{"a":2,"z":1}]}');
  });
});

describe('Ed25519 registered keys', () => {
  const raw = new Uint8Array(32).fill(7);
  const address = encodeEd25519PublicKey(raw);
  const publicKey = Buffer.from(raw).toString('hex');

  it('accepts a well-formed Ed25519 record', () => {
    expect(assertRegisteredKey({ crv: 'ed25519', publicKey, address }))
      .toEqual({ crv: 'ed25519', publicKey, address });
  });

  // The property the validator exists for. The two halves CAN disagree because
  // both are stored, so this is the one place that refuses it: an approval
  // verifying against a key that is not the party on chain is unreleasable.
  it('refuses a record whose address is not its public key', () => {
    const other = encodeEd25519PublicKey(new Uint8Array(32).fill(8));
    expect(() => assertRegisteredKey({ crv: 'ed25519', publicKey, address: other }))
      .toThrow(/is not the address of its public key/);
  });

  it('refuses a malformed public key', () => {
    expect(() => assertRegisteredKey({ crv: 'ed25519', publicKey: 'zz', address }))
      .toThrow(/32 bytes of hex/);
  });

  it('refuses an address that is not a Stellar account', () => {
    expect(() => assertRegisteredKey({ crv: 'ed25519', publicKey, address: '0xabc' }))
      .toThrow(/Stellar account address/);
  });

  it('names both accepted curves when given neither', () => {
    const e = (() => { try { assertRegisteredKey({ crv: 'p256', publicKey, address }); } catch (err) { return (err as Error).message; } })();
    expect(e).toMatch(/secp256k1/);
    expect(e).toMatch(/ed25519/);
  });
});

describe('a registration with a post-quantum key', () => {
  const w = ethers.Wallet.createRandom();
  const base = { crv: 'secp256k1', publicKey: w.signingKey.compressedPublicKey, address: w.address };
  const pq = '0x' + 'ab'.repeat(1952);
  it('keeps an ML-DSA-65 public key, lowercased', () => {
    expect(assertRegisteredKey({ ...base, pq: { scheme: 'ML-DSA-65', publicKey: pq.toUpperCase().replace('0X', '0x') } }))
      .toEqual({ ...base, pq: { scheme: 'ML-DSA-65', publicKey: pq } });
  });
  it('refuses another scheme, a key of the wrong size, and a post-quantum key on a Stellar key', () => {
    expect(() => assertRegisteredKey({ ...base, pq: { scheme: 'SLH-DSA', publicKey: pq } })).toThrow(/ML-DSA-65/);
    expect(() => assertRegisteredKey({ ...base, pq: { scheme: 'ML-DSA-65', publicKey: '0xabcd' } })).toThrow(/1952/);
    expect(() => assertRegisteredKey({ crv: 'ed25519', publicKey: 'ab'.repeat(32), address: 'G', pq: { scheme: 'ML-DSA-65', publicKey: pq } }))
      .toThrow();
  });
  it('carries no pq field when none was given', () => {
    expect('pq' in assertRegisteredKey(base)).toBe(false);
  });
});
