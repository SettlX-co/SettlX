import { ethers } from 'ethers';

/**
 * The EIP-712 payloads a counterparty signs.
 *
 * ## Why these are built in one place and not at each call site
 *
 * `DealEscrow` recomputes the digest on chain and recovers a signer from it.
 * If the struct definition here differs from the contract's by so much as a
 * field name, the digest differs, the recovered address is a random one, and
 * the call reverts with "not a party" — which reads like an authorisation bug
 * and is actually a typo. Building them here means one definition to check
 * against the contract, and the integration test checks it against the
 * deployed bytecode rather than against a copy of the source.
 *
 * ## Why these are duplicated from `src/eip712.ts` in the chain repo
 *
 * They are not, in the sense that matters: `@securex/core` exports the same
 * constants and is the source. They are re-stated here **only** as a literal
 * the type checker can see, because the chain repo's package is consumed as a
 * file dependency during development and a build of this package must not
 * depend on that link being present.
 *
 * `assertMatchesCore()` is what keeps that honest: it compares these literals
 * to `@securex/core`'s and throws if they have drifted. It is called by the
 * test suite, so drift fails a build rather than a settlement.
 */

export type TypedField = { name: string; type: string };
export type TypedTypes = Record<string, TypedField[]>;

export const ESCROW_DOMAIN_NAME = 'DealEscrow';
export const ESCROW_DOMAIN_VERSION = '1';

export const ACTIVATE_TYPES: TypedTypes = {
  Activate: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
};

export const RELEASE_TYPES: TypedTypes = {
  Release: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'to', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
};

export const REFUND_TYPES: TypedTypes = {
  Refund: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
};

/** A holder saying they destroyed their share of a closed deal. Two of three, and the deal is shredded. */
export const DESTROY_TYPES: TypedTypes = {
  DestroyShare: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
};

/** A cost paid out of the guaranty fund. The escrow requires the buyer among the signers. */
export const CHARGE_BUFFER_TYPES: TypedTypes = {
  ChargeBuffer: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'to', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
};

/** The buyer adding to a live deal's guaranty fund. The buyer alone signs; the escrow adds it to the buffer only. */
export const TOP_UP_BUFFER_TYPES: TypedTypes = {
  TopUpBuffer: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
};

/** The seller approving a deal's rider (DealEscrow.setRider): a payee and the table of carve-outs, as one hash. */
export const APPROVE_RIDER_TYPES: TypedTypes = {
  ApproveRider: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'payee', type: 'address' },
    { name: 'tableHash', type: 'bytes32' },
    { name: 'nonce', type: 'uint256' },
  ],
};

/** DealEscrow.MAX_RIDER_ENTRIES: the most release nonces a rider may name. */
export const MAX_RIDER_ENTRIES = 99;

/** A rider table the escrow would refuse. Thrown before anything is sent, so a bad table never costs a transaction. */
export class RiderTableError extends Error {
  readonly code = 'RIDER_TABLE';
  constructor(message: string) {
    super(message);
    this.name = 'RiderTableError';
  }
}

/** The escrow's own table rules (setRider), checked ahead of it: 1 to 99 entries, paired, no zero amount, no repeated nonce, a real payee. */
export function assertRiderTable(payee: string, nonces: bigint[], amounts: bigint[]): void {
  if (payee === ethers.ZeroAddress) throw new RiderTableError('the rider needs a payee');
  if (nonces.length !== amounts.length) throw new RiderTableError('the rider names a different number of nonces and amounts');
  if (nonces.length === 0 || nonces.length > MAX_RIDER_ENTRIES) {
    throw new RiderTableError(`a rider has 1 to ${MAX_RIDER_ENTRIES} entries, not ${nonces.length}`);
  }
  if (amounts.some((a) => a <= 0n)) throw new RiderTableError('a rider carve-out must be more than zero');
  if (new Set(nonces).size !== nonces.length) throw new RiderTableError('a rider names a release nonce twice');
}

/** keccak256(abi.encode(uint256[] nonces, uint256[] amounts)): the table as DealEscrow.setRider hashes it. */
export function riderTableHash(nonces: bigint[], amounts: bigint[]): string {
  return ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(['uint256[]', 'uint256[]'], [nonces, amounts]));
}

/**
 * The tag of each operation's nonce domain on DealEscrow: its struct's
 * typehash, keccak256 of the type string, which the contract exposes as a
 * public constant (ACTIVATE_TYPEHASH and so on).
 *
 * The escrow keeps the nonces each operation spent apart, per deal: a number
 * a release spent is still unused for a charge. So a nonce read as used means
 * "this operation happened" only when asked in that operation's domain.
 *
 * Literals rather than computed from the structs above, so the drift test
 * (test/escrow.int.test.ts) can compute them from @securex/core and
 * disagree. A wrong tag does not revert: nonceUsed reads false for a domain
 * nothing ever spent, and a landed charge would read as never sent.
 */
export const ESCROW_OP = {
  Activate: '0x6259cf1e90533503210ab95d2716c68528b591ca504ce3dc528a3ff4669ff9d8',
  Release: '0xb10b06cbdf947a218354f5dc4720af5af6b9313208c08642c845a443dfef1b4d',
  Refund: '0x495862d6d1d8a98b9254c8c02f76f4cc0fa39030c2723335e5f74f734b12c531',
  ChargeBuffer: '0x08e4ff3be0480802e337c29bb52fb20a6ab32ef97b0c1d36262ca7acf833b945',
  TopUpBuffer: '0x8015f852b1beb754b8b06ad4b2d8513fdf89ec3a8e52c49a50b362cede8d8703',
  DestroyShare: '0x5a7649751dfe999bf14e85a0e9fb465639d918de0776153c451a709c81fb808c',
  ApproveRider: '0xcadfd7defcb4b07385ab3897ad352769f16368c61ea156006c24fbcd45542481',
} as const;

/** An operation whose nonces the escrow keeps in a domain of their own, named by its struct. */
export type EscrowOp = keyof typeof ESCROW_OP;

/**
 * EIP-2612, as OpenZeppelin's ERC20Permit hashes it. Not in @securex/core:
 * it is the token standard's struct, not the escrow's, and the token's own
 * domain (its name, version "1") is read from the token at signing time.
 */
export const PERMIT_TYPES: TypedTypes = {
  Permit: [
    { name: 'owner', type: 'address' },
    { name: 'spender', type: 'address' },
    { name: 'value', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
};

export interface TypedPayload {
  domain: ethers.TypedDataDomain;
  types: TypedTypes;
  value: Record<string, unknown>;
}

export function escrowDomain(chainId: bigint | number, escrow: string): ethers.TypedDataDomain {
  return {
    name: ESCROW_DOMAIN_NAME,
    version: ESCROW_DOMAIN_VERSION,
    chainId,
    verifyingContract: escrow,
  };
}

export function activatePayload(
  chainId: bigint | number,
  escrow: string,
  dealId: string,
  nonce: bigint,
): TypedPayload {
  return {
    domain: escrowDomain(chainId, escrow),
    types: ACTIVATE_TYPES,
    value: { dealId, nonce },
  };
}

export function releasePayload(
  chainId: bigint | number,
  escrow: string,
  dealId: string,
  to: string,
  amount: bigint,
  nonce: bigint,
): TypedPayload {
  return {
    domain: escrowDomain(chainId, escrow),
    types: RELEASE_TYPES,
    value: { dealId, to, amount, nonce },
  };
}

export function refundPayload(chainId: bigint | number, escrow: string, dealId: string, nonce: bigint): TypedPayload {
  return { domain: escrowDomain(chainId, escrow), types: REFUND_TYPES, value: { dealId, nonce } };
}

export function destroyPayload(chainId: bigint | number, escrow: string, dealId: string, nonce: bigint): TypedPayload {
  return { domain: escrowDomain(chainId, escrow), types: DESTROY_TYPES, value: { dealId, nonce } };
}

export function chargeBufferPayload(
  chainId: bigint | number, escrow: string, dealId: string, to: string, amount: bigint, nonce: bigint,
): TypedPayload {
  return { domain: escrowDomain(chainId, escrow), types: CHARGE_BUFFER_TYPES, value: { dealId, to, amount, nonce } };
}

export function topUpBufferPayload(
  chainId: bigint | number, escrow: string, dealId: string, amount: bigint, nonce: bigint,
): TypedPayload {
  return { domain: escrowDomain(chainId, escrow), types: TOP_UP_BUFFER_TYPES, value: { dealId, amount, nonce } };
}

export function riderPayload(
  chainId: bigint | number, escrow: string, dealId: string, payee: string, tableHash: string, nonce: bigint,
): TypedPayload {
  return { domain: escrowDomain(chainId, escrow), types: APPROVE_RIDER_TYPES, value: { dealId, payee, tableHash, nonce } };
}

export function permitPayload(
  chainId: bigint | number, token: string, tokenName: string,
  owner: string, spender: string, value: bigint, nonce: bigint, deadline: bigint,
): TypedPayload {
  return {
    domain: { name: tokenName, version: '1', chainId, verifyingContract: token },
    types: PERMIT_TYPES,
    value: { owner, spender, value, nonce, deadline },
  };
}

/**
 * Compare these literals against `@securex/core`, the source of truth.
 *
 * Takes the core module as an argument rather than importing it, so this file
 * builds whether or not the file dependency is linked, and the test that calls
 * it is where the link is required.
 */
export function assertMatchesCore(core: {
  ESCROW_DOMAIN_NAME: string;
  ESCROW_DOMAIN_VERSION: string;
  ACTIVATE_TYPES: unknown;
  RELEASE_TYPES: unknown;
  REFUND_TYPES?: unknown;
  CHARGE_BUFFER_TYPES?: unknown;
  DESTROY_TYPES?: unknown;
  TOP_UP_BUFFER_TYPES?: unknown;
  APPROVE_RIDER_TYPES?: unknown;
}): void {
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  if (core.ESCROW_DOMAIN_NAME !== ESCROW_DOMAIN_NAME) {
    throw new Error(`domain name drifted: core says ${core.ESCROW_DOMAIN_NAME}`);
  }
  if (core.ESCROW_DOMAIN_VERSION !== ESCROW_DOMAIN_VERSION) {
    throw new Error(`domain version drifted: core says ${core.ESCROW_DOMAIN_VERSION}`);
  }
  if (!same(core.ACTIVATE_TYPES, ACTIVATE_TYPES)) {
    throw new Error(
      `Activate struct drifted from @securex/core: ${JSON.stringify(core.ACTIVATE_TYPES)}`,
    );
  }
  if (!same(core.RELEASE_TYPES, RELEASE_TYPES)) {
    throw new Error(
      `Release struct drifted from @securex/core: ${JSON.stringify(core.RELEASE_TYPES)}`,
    );
  }
  // Required, not optional: a core build too old to carry these is a link
  // to the wrong commit, and signing a struct nobody checked is the failure
  // this function exists to catch.
  if (!same(core.REFUND_TYPES, REFUND_TYPES)) {
    throw new Error(`Refund struct drifted from @securex/core: ${JSON.stringify(core.REFUND_TYPES)}`);
  }
  if (!same(core.CHARGE_BUFFER_TYPES, CHARGE_BUFFER_TYPES)) {
    throw new Error(`ChargeBuffer struct drifted from @securex/core: ${JSON.stringify(core.CHARGE_BUFFER_TYPES)}`);
  }
  if (!same(core.DESTROY_TYPES, DESTROY_TYPES)) {
    throw new Error(`DestroyShare struct drifted from @securex/core: ${JSON.stringify(core.DESTROY_TYPES)}`);
  }
  if (!same(core.TOP_UP_BUFFER_TYPES, TOP_UP_BUFFER_TYPES)) {
    throw new Error(`TopUpBuffer struct drifted from @securex/core: ${JSON.stringify(core.TOP_UP_BUFFER_TYPES)}`);
  }
  if (!same(core.APPROVE_RIDER_TYPES, APPROVE_RIDER_TYPES)) {
    throw new Error(`ApproveRider struct drifted from @securex/core: ${JSON.stringify(core.APPROVE_RIDER_TYPES)}`);
  }
}
