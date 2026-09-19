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
  'function create(bytes32 dealId, address buyer, address seller, address platform, address token, uint256 total, uint64 deadline, bytes32 contentHash, bytes32[3] commitments, bytes content)',
  'function fund(bytes32 dealId)',
  'function activate(bytes32 dealId, uint256 nonce, bytes[] sigs)',
  'function release(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)',
  'function getDeal(bytes32 dealId) view returns (tuple(address buyer,address seller,address platform,address token,uint256 total,uint256 released,uint64 deadline,uint8 state,bytes32 contentHash))',
  'event DealCreated(bytes32 indexed dealId, address indexed buyer, address indexed seller, address token, uint256 total)',
  'event Funded(bytes32 indexed dealId, uint256 amount)',
  'event Activated(bytes32 indexed dealId)',
  'event Released(bytes32 indexed dealId, address to, uint256 amount)',
  'event Settled(bytes32 indexed dealId)',
] as const;

export const ERC20_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
] as const;
