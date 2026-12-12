import { ethers } from 'ethers';
import {
  ML_DSA_65_PUBLIC_KEY_BYTES, escrowDigest, isEscrowPayload, mlDsa65FromSeed, pqBindingProblem, pqProofMessage,
  signHybrid, signPqProof, verifyHybrid, verifyPqProof, type EscrowPayload,
} from './pq';

const core = require('@securex/core');
const seed = (b: number) => new Uint8Array(32).fill(b);
const wallet = ethers.Wallet.createRandom();
const key = mlDsa65FromSeed(seed(7));
const payload: EscrowPayload = {
  domain: { name: 'DealEscrow', version: '1', chainId: 90210n, verifyingContract: '0x' + 'ee'.repeat(20) },
  types: { Activate: [{ name: 'dealId', type: 'bytes32' }, { name: 'nonce', type: 'uint256' }] },
  value: { dealId: ethers.id('deal'), nonce: 1n },
};

describe('post-quantum deal keys', () => {
  it('derive the same ML-DSA-65 key from the same seed, and another from another', () => {
    expect(mlDsa65FromSeed(seed(7)).publicKey).toEqual(key.publicKey);
    expect(mlDsa65FromSeed(seed(8)).publicKey).not.toEqual(key.publicKey);
    expect(key.publicKey.length).toBe(ML_DSA_65_PUBLIC_KEY_BYTES);
  });

  it('refuse a seed that is not 32 bytes', () => {
    expect(() => mlDsa65FromSeed(new Uint8Array(31))).toThrow(/32 bytes/);
  });
});

describe('hybrid escrow signatures', () => {
  it('sign ECDSA and ML-DSA-65 over the same digest, in the encoding @securex/core builds', async () => {
    const sig = await signHybrid(wallet, payload, key);
    const parts = core.splitHybridSignature(sig);
    expect(ethers.verifyTypedData(payload.domain, payload.types, payload.value, parts.ecdsa)).toBe(wallet.address);
    expect(parts.pqPublicKey).toBe(ethers.hexlify(key.publicKey));
    expect(ethers.hexlify(escrowDigest(payload))).toBe(ethers.TypedDataEncoder.hash(payload.domain, payload.types, payload.value));
    expect(verifyHybrid(payload, sig, wallet.address, ethers.hexlify(key.publicKey))).toBe(true);
  });

  it('refuse to sign anything but an escrow message with a post-quantum key', async () => {
    const permit = { ...payload, domain: { ...payload.domain, name: 'USDCs' } };
    expect(isEscrowPayload(permit)).toBe(false);
    await expect(signHybrid(wallet, permit, key)).rejects.toThrow(/escrow/);
  });

  it('reject another ECDSA signer, another post-quantum key, another message, a bare ECDSA signature and trailing bytes', async () => {
    const sig = await signHybrid(wallet, payload, key);
    const other = mlDsa65FromSeed(seed(9));
    expect(verifyHybrid(payload, sig, ethers.Wallet.createRandom().address, ethers.hexlify(key.publicKey))).toBe(false);
    expect(verifyHybrid(payload, sig, wallet.address, ethers.hexlify(other.publicKey))).toBe(false);
    const moved = { ...payload, value: { ...payload.value, nonce: 2n } };
    expect(verifyHybrid(moved, sig, wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
    const ecdsaOnly = await wallet.signTypedData(payload.domain, payload.types, payload.value);
    expect(verifyHybrid(payload, ecdsaOnly, wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
    expect(verifyHybrid(payload, sig + '00', wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
  });

  it('reject a post-quantum signature made by the right key over another digest', async () => {
    const sig = await signHybrid(wallet, payload, key);
    const parts = core.splitHybridSignature(sig);
    const otherMsg = { ...payload, value: { ...payload.value, nonce: 3n } };
    const forged = core.hybridSignature(parts.ecdsa, key.publicKey,
      require('@noble/post-quantum/ml-dsa.js').ml_dsa65.sign(escrowDigest(otherMsg), key.secretKey));
    expect(verifyHybrid(payload, forged, wallet.address, ethers.hexlify(key.publicKey))).toBe(false);
  });
});

describe('proof of possession', () => {
  it('verifies for the key, the deal and the address it was made for, and nothing else', () => {
    const proof = signPqProof(key, 'deal-1', wallet.address);
    const pub = ethers.hexlify(key.publicKey);
    expect(verifyPqProof(pub, 'deal-1', wallet.address, proof)).toBe(true);
    expect(verifyPqProof(pub, 'deal-2', wallet.address, proof)).toBe(false);
    expect(verifyPqProof(pub, 'deal-1', ethers.Wallet.createRandom().address, proof)).toBe(false);
    expect(verifyPqProof(ethers.hexlify(mlDsa65FromSeed(seed(9)).publicKey), 'deal-1', wallet.address, proof)).toBe(false);
    expect(verifyPqProof(pub, 'deal-1', wallet.address, '0x1234')).toBe(false);
  });

  // The key-use discipline: an escrow digest is 32 bytes, so a message of any other length can never be taken for one.
  it('signs a message that can never be an escrow digest', () => {
    expect(pqProofMessage('d', wallet.address).length).not.toBe(32);
  });
});

describe('the own-seat check', () => {
  const pub = key.publicKey;
  const mine = core.pqKeyHash(pub);
  const binding = { verifier: '0x' + '9d'.repeat(20), commitments: [mine, ethers.id('seller'), ethers.id('platform')] as [string, string, string] };

  it('passes when the escrow holds my key in my seat, under the published verifier', () => {
    expect(pqBindingProblem({ binding, seat: 'BUYER', ownPqPublicKey: pub, expectedVerifier: binding.verifier })).toBeNull();
  });
  it('names a deal created without post-quantum keys', () => {
    expect(pqBindingProblem({ binding: { ...binding, verifier: ethers.ZeroAddress }, seat: 'BUYER', ownPqPublicKey: pub }))
      .toMatch(/without post-quantum/);
  });
  it('names another verifier than the published one', () => {
    expect(pqBindingProblem({ binding, seat: 'BUYER', ownPqPublicKey: pub, expectedVerifier: '0x' + '11'.repeat(20) }))
      .toMatch(/verifier/);
  });
  it('names a seat that does not hold my key', () => {
    expect(pqBindingProblem({ binding, seat: 'SELLER', ownPqPublicKey: pub })).toMatch(/does not hold your post-quantum key/);
  });
});
