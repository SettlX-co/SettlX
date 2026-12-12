import { ethers } from 'ethers';
import { mlDsa65FromSeed, signHybrid } from '@settlx/shared';
import { platformSigner, platformAddress, verifyPartySignature, keyAddress, platformPqKey, platformSign, verifyEscrowSignature } from './seats';
import type { TypedPayload } from '@settlx/securex';

const saved = { ...process.env };
afterEach(() => {
  for (const k of ['SECUREX_PLATFORM_KEY', 'SECUREX_REGISTRAR_KEY', 'SECUREX_PLATFORM_PQ_SEED'] as const) {
    if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
  }
});

const payload = (): TypedPayload => ({
  domain: { name: 'DealEscrow', version: '1', chainId: 90210, verifyingContract: '0x' + '11'.repeat(20) },
  types: { Activate: [{ name: 'dealId', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }] },
  value: { dealId: ethers.id('deal'), nonce: 1n },
});

describe('the SettlX seat', () => {
  it('signs with its own key', () => {
    const w = ethers.Wallet.createRandom();
    process.env.SECUREX_PLATFORM_KEY = w.privateKey;
    process.env.SECUREX_REGISTRAR_KEY = ethers.Wallet.createRandom().privateKey;
    expect(platformAddress()).toBe(w.address);
    expect(platformSigner().address).toBe(w.address);
  });

  it('refuses to start without one', () => {
    delete process.env.SECUREX_PLATFORM_KEY;
    expect(() => platformSigner()).toThrow(/SECUREX_PLATFORM_KEY/);
  });

  // The relay puts any transaction on chain. If it could also sign for the
  // SettlX seat, one stolen key would be one of the two signatures every
  // release needs, plus the means to send it.
  it('refuses to be the same key as the relay', () => {
    const k = ethers.Wallet.createRandom().privateKey;
    process.env.SECUREX_PLATFORM_KEY = k;
    process.env.SECUREX_REGISTRAR_KEY = k;
    expect(() => platformSigner()).toThrow(/must not be the relay/);
  });

  it('refuses a malformed key without echoing it', () => {
    process.env.SECUREX_REGISTRAR_KEY = ethers.Wallet.createRandom().privateKey;
    for (const bad of ['0x' + 'zz'.repeat(32), '0x' + 'ab'.repeat(31), 'ab'.repeat(32) + 'cd']) {
      process.env.SECUREX_PLATFORM_KEY = bad;
      let e: any;
      try { platformSigner(); } catch (x) { e = x; }
      expect(e).toBeInstanceOf(Error);
      expect(e.message).toBe('SECUREX_PLATFORM_KEY must be a 32-byte 0x-prefixed hex private key');
      expect(e.cause).toBeUndefined();
      expect(e.message).not.toContain(bad);
      expect(JSON.stringify(e, Object.getOwnPropertyNames(e))).not.toContain(bad.replace(/^0x/, '').slice(0, 16));
    }
  });
});

describe('a party signature', () => {
  it('is accepted from the registered address, whatever its letter case', async () => {
    const w = ethers.Wallet.createRandom();
    const p = payload();
    const sig = await w.signTypedData(p.domain, p.types as any, p.value);
    expect(verifyPartySignature(p, sig, w.address.toLowerCase())).toBe(true);
    expect(verifyPartySignature(p, sig, w.address)).toBe(true);
  });

  it('is refused from anyone else, and when malformed', async () => {
    const w = ethers.Wallet.createRandom();
    const p = payload();
    const sig = await w.signTypedData(p.domain, p.types as any, p.value);
    expect(verifyPartySignature(p, sig, ethers.Wallet.createRandom().address)).toBe(false);
    expect(verifyPartySignature(p, '0x1234', w.address)).toBe(false);
  });
});

describe('a registered deal key', () => {
  it('yields its checksummed address', () => {
    const w = ethers.Wallet.createRandom();
    expect(keyAddress({ crv: 'secp256k1', address: w.address.toLowerCase(), publicKey: w.signingKey.compressedPublicKey }))
      .toBe(w.address);
  });

  // An Ed25519 key is a Stellar key: the escrow can never recover it.
  it('yields nothing for a key the escrow cannot recover', () => {
    expect(keyAddress({ crv: 'ed25519', address: 'GABC', publicKey: 'aa' })).toBeNull();
    expect(keyAddress(null)).toBeNull();
  });
});

describe('the SettlX seat and escrow signatures on a hybrid deal', () => {
  const escrowPayload = {
    domain: { name: 'DealEscrow', version: '1', chainId: 90210n, verifyingContract: '0x' + 'ee'.repeat(20) },
    types: { Refund: [{ name: 'dealId', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }] },
    value: { dealId: ethers.id('d'), nonce: 1n },
  };
  const party = ethers.Wallet.createRandom();
  const key = mlDsa65FromSeed(new Uint8Array(32).fill(5));
  const pub = ethers.hexlify(key.publicKey);

  beforeEach(() => {
    process.env.SECUREX_PLATFORM_KEY = ethers.Wallet.createRandom().privateKey;
    process.env.SECUREX_PLATFORM_PQ_SEED = '0x' + '42'.repeat(32);
  });

  it('derive the seat key from its secret, and refuse a missing or short one', () => {
    expect(platformPqKey().publicKey).toEqual(mlDsa65FromSeed(new Uint8Array(32).fill(0x42)).publicKey);
    process.env.SECUREX_PLATFORM_PQ_SEED = '0x1234';
    expect(() => platformPqKey()).toThrow(/32 bytes/);
    delete process.env.SECUREX_PLATFORM_PQ_SEED;
    expect(() => platformPqKey()).toThrow(/SECUREX_PLATFORM_PQ_SEED/);
  });

  it('refuse a malformed seed without echoing it', () => {
    const bad = '0x' + 'zz'.repeat(32);
    process.env.SECUREX_PLATFORM_PQ_SEED = bad;
    let msg = '';
    try { platformPqKey(); } catch (e: any) { msg = String(e.message); }
    expect(msg).toMatch(/SECUREX_PLATFORM_PQ_SEED/);
    expect(msg).not.toContain(bad);
    expect(msg).not.toContain('zzzz');
  });

  it('sign hybrid on a hybrid deal and plain ECDSA on a legacy one', async () => {
    const h = await platformSign(escrowPayload as any, true);
    expect(ethers.dataLength(h)).toBeGreaterThan(65);
    expect(ethers.dataLength(await platformSign(escrowPayload as any, false))).toBe(65);
  });

  it('accept both halves from the registered keys on a hybrid deal, and a bare ECDSA signature only on a legacy one', async () => {
    const hybrid = await signHybrid(party, escrowPayload as any, key);
    const bare = await party.signTypedData(escrowPayload.domain, escrowPayload.types, escrowPayload.value);
    const me = { address: party.address, pqPublicKey: pub };
    expect(verifyEscrowSignature(escrowPayload as any, hybrid, me, true)).toBe(true);
    expect(verifyEscrowSignature(escrowPayload as any, bare, me, true)).toBe(false);
    expect(verifyEscrowSignature(escrowPayload as any, hybrid, { ...me, pqPublicKey: null }, true)).toBe(false);
    expect(verifyEscrowSignature(escrowPayload as any, bare, { ...me, pqPublicKey: null }, false)).toBe(true);
  });
});
