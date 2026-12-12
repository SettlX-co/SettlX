/**
 * `@settlx/securex` — the chain adapter, against `DealEscrow.sol` on SecureX.
 *
 * This is the sibling of `@settlx/settlement` and replaces it for deals that
 * settle on SecureX. It is deliberately **much smaller**.
 *
 * `@settlx/settlement` exports 23 names. Several are Stellar concepts with no
 * SecureX meaning, and porting them as no-ops would carry Stellar's
 * constraints into a chain that does not have them:
 *
 *   - `ensureTrustline` — an ERC-20 balance needs no setup. Stellar requires a
 *     recipient to establish a trustline before it can hold an asset, which is
 *     the entire reason `provision-buffer-account.ts` exists. That path
 *     deletes; it does not port.
 *   - `loadSponsorAccount`, `sponsorKeypair` — nothing is sponsored. Gas is
 *     zero on SecureX and accounts need no base reserve, so there is no
 *     funding step for any account, ever.
 *   - `toI128Stroops` / `fromI128Stroops` — Stellar's fixed seven decimals.
 *     `MirrorToken` carries its own `decimals()`, which is read, not assumed.
 *
 * ## What has no equivalent, stated rather than discovered
 *
 * `payThirdParty` pays an arbitrary address out of the escrow, and
 * `payPlatformFee` pays the platform. **`DealEscrow.release` refuses both**:
 * it requires `to == d.buyer || to == d.seller`, deliberately. Nothing here
 * implements them. Whether SecureX grows a third-party payout path or SettlX
 * stops needing one is a product decision, and adding a method to the deployed
 * contract is not this package's call to make.
 */

export { connect, type Securex, type SecurexConfig } from './escrow';
export type { CreateArgs, DealState, DealStateName } from './escrow';
export { makeProvider, awaitReceipt, ZERO_GAS, GAS_PURGE, gasForRider, GAS_HYBRID, GAS_CREATE_HYBRID, gasForSignatures, isHybridSignature } from './provider';
// What a guaranty-fund charge took, read from its transaction: the escrow's events carry no amounts.
export { findCharge, type FoundCharge, type ChargeReader } from './charges';
export { ESCROW_ABI, ERC20_ABI, ISSUER_ABI } from './abi';
// What a holder can withdraw and where. The mirror is fungible; its backing
// is not, so these are read from the Issuer's ledger rather than totalled
// from this service's own records.
export { readBuckets, totalAvailable, planLegs, mirrorBalance } from './buckets';
export type { Bucket, BucketQuery } from './buckets';
export {
  escrowDomain,
  activatePayload,
  releasePayload,
  refundPayload,
  chargeBufferPayload,
  topUpBufferPayload,
  riderPayload,
  riderTableHash,
  assertRiderTable,
  RiderTableError,
  MAX_RIDER_ENTRIES,
  permitPayload,
  destroyPayload,
  DESTROY_TYPES,
  ACTIVATE_TYPES,
  RELEASE_TYPES,
  REFUND_TYPES,
  CHARGE_BUFFER_TYPES,
  TOP_UP_BUFFER_TYPES,
  APPROVE_RIDER_TYPES,
  PERMIT_TYPES,
  ESCROW_OP,
  type EscrowOp,
  type TypedPayload,
} from './typed-data';
