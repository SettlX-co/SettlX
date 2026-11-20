import { ethers } from 'ethers';
import { platformSigner, platformAddress, verifyPartySignature, keyAddress } from './seats';
import type { TypedPayload } from '@settlx/securex';

const saved = { ...process.env };
afterEach(() => {
  for (const k of ['SECUREX_PLATFORM_KEY', 'SECUREX_REGISTRAR_KEY'] as const) {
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
