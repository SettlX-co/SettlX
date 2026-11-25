import { ethers } from 'ethers';
import {
  APPROVE_RIDER_TYPES, ESCROW_OP, MAX_RIDER_ENTRIES, RiderTableError, assertRiderTable, riderPayload, riderTableHash,
} from './typed-data';
import { gasForRider } from './provider';

/**
 * A vector made once by the contract itself, so the client is pinned to it and
 * not to its own reading of the struct. From the chain repo (branch
 * b2b-escrow-carveout), a throwaway hardhat script, not committed: it deployed
 * DealEscrow on the hardhat network (chain 31337), created a deal whose seller
 * is the wallet below, signed ApproveRider with it and called setRider, which
 * the contract accepted. It accepts only a signature over ITS digest, so the
 * digest and the signature here are the contract's. Signatures are
 * deterministic (RFC 6979), so signing the same payload here gives the same bytes.
 */
const VECTOR = {
  chainId: 31337n,
  escrow: '0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512',
  dealId: '0x4031e948d4eca265fb3155af1937506b45cb6bbee728a45319f5b5f4c341c3b2',
  payee: '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa',
  nonces: [101n, 102n],
  amounts: [2_000_000n, 1_500_000n],
  nonce: 1n,
  sellerKey: ethers.id('settlx-rider-vector-seller'),
  sellerAddress: '0xC094A68BB60b047A767e7C36607C3fdCDC68E01d',
  tableHash: '0xe45006c234120a3391a560f1e6574e8744e6141c7a74513a0cfc167b2380dd45',
  digest: '0xdce99286b1ed391a3cc149b4deb22c94e327d906d53859b993db440138092abc',
  sig: '0xb1eb36583162fe8280ee5f619f1d828597d48e77635ea8cf5678acc28c4091e2394ac57e9108f9d016901e1901f4c55338c31e9f3808ccb59df7d685b0d8be311b',
};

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

  it('hashes the table of the contract-made vector to the value the contract hashed', () => {
    expect(new ethers.Wallet(VECTOR.sellerKey).address).toBe(VECTOR.sellerAddress);
    expect(riderTableHash(VECTOR.nonces, VECTOR.amounts)).toBe(VECTOR.tableHash);
  });

  it('builds the payload whose digest and signature are the ones the contract accepted', async () => {
    const p = riderPayload(VECTOR.chainId, VECTOR.escrow, VECTOR.dealId, VECTOR.payee, VECTOR.tableHash, VECTOR.nonce);
    expect(ethers.TypedDataEncoder.hash(p.domain, p.types as any, p.value)).toBe(VECTOR.digest);
    const sig = await new ethers.Wallet(VECTOR.sellerKey).signTypedData(p.domain, p.types as any, p.value);
    expect(sig).toBe(VECTOR.sig);
    expect(ethers.verifyTypedData(p.domain, p.types as any, p.value, sig)).toBe(VECTOR.sellerAddress);
  });

  it('sends a rider with gas for each entry', () => {
    expect(gasForRider(2).gasLimit).toBe(320_000);
    expect(gasForRider(MAX_RIDER_ENTRIES).gasLimit).toBe(200_000 + 60_000 * 99);
  });
});

describe('a table the client refuses before it costs a transaction', () => {
  const payee = ethers.getAddress('0x' + 'aa'.repeat(20));
  const big = (n: number) => Array.from({ length: n }, (_, i) => BigInt(101 + i));
  const refused = (nonces: bigint[], amounts: bigint[], to = payee) => {
    try { assertRiderTable(to, nonces, amounts); } catch (e) { return e; }
    return undefined;
  };

  it('accepts a table of 1 to 99 entries', () => {
    expect(refused([101n], [5n])).toBeUndefined();
    expect(refused(big(99), big(99).map(() => 1n))).toBeUndefined();
  });

  it('refuses an empty table', () => {
    expect(refused([], [])).toBeInstanceOf(RiderTableError);
    expect(() => gasForRider(0)).toThrow(RiderTableError);
  });

  it('refuses more than 99 entries', () => {
    expect(refused(big(100), big(100).map(() => 1n))).toBeInstanceOf(RiderTableError);
    expect(() => gasForRider(100)).toThrow(RiderTableError);
  });

  it('refuses nonces and amounts of different lengths', () => {
    expect(refused([101n, 102n], [5n])).toBeInstanceOf(RiderTableError);
    expect(refused([101n], [5n, 6n])).toBeInstanceOf(RiderTableError);
  });

  it('refuses a zero amount', () => {
    expect(refused([101n, 102n], [5n, 0n])).toBeInstanceOf(RiderTableError);
  });

  it('refuses a nonce listed twice', () => {
    expect(refused([101n, 101n], [5n, 6n])).toBeInstanceOf(RiderTableError);
  });

  it('refuses the zero address as payee', () => {
    expect(refused([101n], [5n], ethers.ZeroAddress)).toBeInstanceOf(RiderTableError);
  });

  it('is a typed error with a code a caller can switch on', () => {
    const e = refused([], []) as RiderTableError;
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe('RIDER_TABLE');
  });
});
