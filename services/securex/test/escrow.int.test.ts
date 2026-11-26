import { ethers } from 'ethers';
import { ESCROW_OP, assertMatchesCore } from '../src/typed-data';

/**
 * What can be checked without a chain.
 *
 * The settlement flow itself is `scripts/e2e.ts`, because it talks to a shared
 * live node and takes half a minute -- not because it is unreliable. It used
 * to be, and the cause was ethers reusing a dead HTTP connection rather than
 * anything about the chain or the test runner; `src/provider.ts` carries the
 * fix and `scripts/e2e.ts` carries the diagnosis.
 */
describe('the EIP-712 definitions', () => {
  it('have not drifted from @securex/core', () => {
    // The literals in typed-data.ts must equal the chain repo's source of
    // truth. If they ever do not, every counterparty signature recovers to a
    // random address and DealEscrow reverts with "not a party" -- which reads
    // like an authorisation bug and is a typo in a struct.
    let core;
    try {
      core = require('@securex/core');
    } catch {
      throw new Error(
        '@securex/core is not linked. This check is the only thing standing ' +
          'between a struct typo and an unreleasable deal, so it must not be skipped.',
      );
    }
    expect(() => assertMatchesCore(core)).not.toThrow();
  });

  // Each tag names a nonce domain on DealEscrow, which keys it by the struct's
  // typehash. A wrong tag does not revert: nonceUsed reads false for a domain
  // nothing ever spent, so a landed charge would read as never sent.
  it('give every nonce-domain tag as keccak256 of its struct type string in @securex/core', () => {
    const core = require('@securex/core');
    const types: Record<string, [unknown, string]> = {
      Activate: [core.ACTIVATE_TYPES, 'Activate(bytes32 dealId,uint256 nonce)'],
      Release: [core.RELEASE_TYPES, 'Release(bytes32 dealId,address to,uint256 amount,uint256 nonce)'],
      Refund: [core.REFUND_TYPES, 'Refund(bytes32 dealId,uint256 nonce)'],
      ChargeBuffer: [core.CHARGE_BUFFER_TYPES, 'ChargeBuffer(bytes32 dealId,address to,uint256 amount,uint256 nonce)'],
      TopUpBuffer: [core.TOP_UP_BUFFER_TYPES, 'TopUpBuffer(bytes32 dealId,uint256 amount,uint256 nonce)'],
      ApproveRider: [core.APPROVE_RIDER_TYPES, 'ApproveRider(bytes32 dealId,address payee,bytes32 tableHash,uint256 nonce)'],
      DestroyShare: [core.DESTROY_TYPES, 'DestroyShare(bytes32 dealId,uint256 nonce)'],
    };
    expect(Object.keys(ESCROW_OP).sort()).toEqual(Object.keys(types).sort());
    for (const [op, [coreTypes, typeString]] of Object.entries(types)) {
      expect(ethers.TypedDataEncoder.from(coreTypes as any).encodeType(op)).toBe(typeString);
      expect(ESCROW_OP[op as keyof typeof ESCROW_OP]).toBe(ethers.id(typeString));
    }
    expect(new Set(Object.values(ESCROW_OP)).size).toBe(Object.keys(ESCROW_OP).length);
  });
});
