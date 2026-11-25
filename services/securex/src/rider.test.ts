import { ethers } from 'ethers';
import { APPROVE_RIDER_TYPES, ESCROW_OP, riderPayload, riderTableHash } from './typed-data';
import { gasForRider } from './provider';

describe('the rider typed data', () => {
  it("hashes the table as the contract's abi.encode(uint256[], uint256[])", () => {
    const want = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256[]', 'uint256[]'], [[101n, 102n], [5n, 7n]]));
    expect(riderTableHash([101n, 102n], [5n, 7n])).toBe(want);
    expect(riderTableHash([102n, 101n], [7n, 5n])).not.toBe(want);
  });

  it('tags its nonce domain with the typehash of its type string', () => {
    const enc = ethers.TypedDataEncoder.from(APPROVE_RIDER_TYPES as any);
    expect(enc.encodeType('ApproveRider')).toBe('ApproveRider(bytes32 dealId,address payee,bytes32 tableHash,uint256 nonce)');
    expect(ESCROW_OP.ApproveRider).toBe(ethers.id(enc.encodeType('ApproveRider')));
  });

  it("builds the payload the seller signs and the escrow recovers", async () => {
    const w = ethers.Wallet.createRandom();
    const p = riderPayload(90210n, '0x' + 'ee'.repeat(20), ethers.id('d'), '0x' + 'aa'.repeat(20), riderTableHash([101n], [5n]), 1n);
    const sig = await w.signTypedData(p.domain, p.types as any, p.value);
    expect(ethers.verifyTypedData(p.domain, p.types as any, p.value, sig)).toBe(w.address);
  });

  it('sends a rider with gas for each entry', () => {
    expect(gasForRider(2).gasLimit).toBe(320_000);
  });
});
