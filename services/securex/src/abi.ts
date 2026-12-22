/**
 * The fragments this package calls, and no more.
 *
 * Copied from the contract's own surface rather than generated, because a
 * generated ABI carries every method and makes it invisible which ones this
 * adapter actually depends on. The integration test is what proves they match
 * the deployed bytecode -- a wrong fragment reverts or decodes to nonsense,
 * and does so immediately.
 */
export const ESCROW_ABI = [
  'function create(bytes32 dealId, address buyer, address seller, address platform, address token, uint256 total, uint256 buffer, uint256 fee, uint64 deadline, bytes32 contentHash, bytes32[3] commitments, bytes content)',
  'function createHybrid(bytes32 dealId, address buyer, address seller, address platform, address token, uint256 total, uint256 buffer, uint256 fee, uint64 deadline, bytes32 contentHash, bytes32[3] commitments, bytes content, uint8 pqScheme, bytes32[3] pqCommitments)',
  'function pqBindingOf(bytes32 dealId) view returns (address verifier, bytes32[3] pqCommitments)',
  'function fund(bytes32 dealId)',
  'function activate(bytes32 dealId, uint256 nonce, bytes[] sigs)',
  'function release(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)',
  'function getDeal(bytes32 dealId) view returns (tuple(address buyer,address seller,address platform,address token,uint256 total,uint256 released,uint256 buffer,uint256 fee,uint256 bufferSpent,uint64 deadline,uint8 state,bytes32 contentHash))',
  'function chargeBuffer(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)',
  'function topUpBuffer(bytes32 dealId, uint256 amount, uint256 nonce, bytes sig)',
  'function setRider(bytes32 dealId, address payee, uint256[] nonces, uint256[] amounts, uint256 nonce, bytes sig)',
  'function riderOf(bytes32 dealId) view returns (address payee, uint256 outstanding, uint256[] nonces, uint256[] amounts)',
  'function carveOut(bytes32 dealId, uint256 nonce) view returns (uint256)',
  // Per operation: `op` is the operation's typehash (typed-data.ts ESCROW_OP).
  'function nonceUsed(bytes32 dealId, bytes32 op, uint256 nonce) view returns (bool)',
  'function refund(bytes32 dealId, uint256 nonce, bytes[] sigs)',
  'function cancel(bytes32 dealId)',
  'function attestShareDestroyed(bytes32 dealId, uint256 nonce, bytes sig)',
  'function purge(bytes32 dealId)',
  'function partyUsed(address) view returns (bool)',
  // These carry the deal id and nothing that identifies anyone. The escrow
  // used to put the buyer, the seller and the exact total in `DealCreated`
  // and the destination and tranche in `Released`; it no longer does, because
  // a log is permanent and exportable in a way storage is not. The signature
  // here must keep matching contracts/DealEscrow.sol in the chain repo: a
  // stale one computes a different topic0 and silently matches nothing, which
  // is how the previous version of this list sat here unnoticed, declaring an
  // event shape the contract had never emitted.
  'event DealCreated(bytes32 indexed dealId, bytes32 contentHash)',
  'event Funded(bytes32 indexed dealId)',
  'event Activated(bytes32 indexed dealId)',
  'event Released(bytes32 indexed dealId)',
  'event Settled(bytes32 indexed dealId)',
  'event Shredded(bytes32 indexed dealId)',
  'event Purged(bytes32 indexed dealId)',
  'event FeePaid(bytes32 indexed dealId)',
  'event BufferCharged(bytes32 indexed dealId)',
  'event BufferToppedUp(bytes32 indexed dealId)',
  'event BufferReturned(bytes32 indexed dealId)',
  // The rider's events carry the deal id, and for a payment the release nonce; never a payee or an amount.
  'event RiderSet(bytes32 indexed dealId)',
  'event CarveOutPaid(bytes32 indexed dealId, uint256 nonce)',
] as const;

export const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  // EIP-2612. What lets the platform fund a deal for a buyer who never sends
  // a transaction: they sign the allowance, the relay submits it.
  'function name() view returns (string)',
  'function nonces(address owner) view returns (uint256)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
] as const;

/**
 * The Issuer's read surface.
 *
 * `backing` is what makes a split withdrawal safe: the mirror is one fungible
 * balance, but the collateral behind it sits in a specific escrow on a
 * specific chain and cannot move between them. Offering a holder a bucket
 * that chain cannot cover is offering them somebody else's collateral.
 *
 * Read-only here on purpose. Minting and burning are the watcher's and the
 * redeemer's business, on the chain side; this package only needs to answer
 * "how much is available where".
 */
export const ISSUER_ABI = [
  'function backing(address token, bytes32 origin) view returns (uint256)',
  'function originOf(uint256 chainId) pure returns (bytes32)',
  'function depositUsed(bytes32 depositRef) view returns (bool)',
  'function redemptionUsed(bytes32 redemptionRef) view returns (bool)',
] as const;
