import { ethers } from 'ethers';
import { secretOrUndefined } from '../secrets';

/**
 * The Ethereum side of the rails, on Sepolia.
 *
 * Contracts (deployed by the chain repo's `scripts/deploy-origin-sepolia.ts`):
 *   - DepositEscrow    the buyer deposits here with the deposit's reference;
 *                      0.2% goes to the fee vault on the spot, the rest is
 *                      swept to the treasury;
 *   - RedemptionPayout pays withdrawals from its float, taking 0.2%, once
 *                      per reference;
 *   - the token        SettlX's test USDC on the devnet, which the operator
 *                      key can mint (Circle's test USDC otherwise).
 * One operator key sweeps, pays, and on the devnet mints test USDC.
 */

export const SEPOLIA_CHAIN_ID = 11155111n;

const ESCROW_ABI = [
  'event Deposited(bytes32 indexed depositRef, bytes32 indexed accountRef, address indexed depositor, address token, uint256 gross, uint256 fee, uint256 net)',
  'function deposit(uint256 amount, bytes32 accountRef)',
  'function sweep()',
];
const PAYOUT_ABI = [
  'function redemptionRef(address to, uint256 gross, uint256 nonce) view returns (bytes32)',
  'function paid(bytes32) view returns (bool)',
  'function payout(address to, uint256 gross, uint256 nonce) returns (bytes32)',
  'function maxPayout() view returns (uint256)',
];
const TOKEN_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
];

export interface SepoliaRail {
  network: 'ethereum-sepolia';
  chainId: bigint;
  provider: ethers.JsonRpcProvider;
  operator: ethers.NonceManager;
  /**
   * The governance key: admin of the vault registry, the payout contract and
   * the deposit contract, and a guardian that can declare a wallet
   * compromised. Separate from the operator key, which only pays and sweeps.
   * Production: a multisig of independent holders. Null: the operator does it (older setup).
   */
  governance: ethers.NonceManager | null;
  escrow: ethers.Contract;
  payout: ethers.Contract;
  token: ethers.Contract;
  startBlock: number;
  confirmations: number;
  /** The deployment minted its own test USDC, so the app may hand some out. */
  testToken: boolean;
}

let cached: SepoliaRail | null | undefined;

export function sepoliaRail(): SepoliaRail | null {
  if (cached !== undefined) return cached;
  const key = secretOrUndefined('RAILS_SEPOLIA_KEY');
  const rpc = process.env.RAILS_SEPOLIA_RPC;
  const escrow = process.env.RAILS_SEPOLIA_ESCROW;
  const payout = process.env.RAILS_SEPOLIA_PAYOUT;
  const token = process.env.RAILS_SEPOLIA_TOKEN;
  if (!key || !rpc || !escrow || !payout || !token) {
    cached = null;
    return cached;
  }
  const provider = new ethers.JsonRpcProvider(rpc, Number(SEPOLIA_CHAIN_ID), { staticNetwork: true });
  const operator = new ethers.NonceManager(new ethers.Wallet(key, provider));
  const govKey = secretOrUndefined('RAILS_SEPOLIA_GOVERNANCE_KEY');
  const governance = govKey ? new ethers.NonceManager(new ethers.Wallet(govKey, provider)) : null;
  cached = {
    network: 'ethereum-sepolia',
    chainId: SEPOLIA_CHAIN_ID,
    provider,
    operator,
    governance,
    escrow: new ethers.Contract(escrow, ESCROW_ABI, operator),
    payout: new ethers.Contract(payout, PAYOUT_ABI, operator),
    token: new ethers.Contract(token, TOKEN_ABI, operator),
    startBlock: Number(process.env.RAILS_SEPOLIA_START_BLOCK ?? 0),
    confirmations: Number(process.env.RAILS_SEPOLIA_CONFIRMATIONS ?? 3),
    testToken: process.env.RAILS_SEPOLIA_TEST_TOKEN === '1',
  };
  return cached;
}

/** The Issuer's bucket for an EVM chain: its chain id, as `Issuer.originOf` names it. */
export function evmOriginId(chainId: bigint): string {
  return ethers.zeroPadValue(ethers.toBeHex(chainId), 32);
}

/** Send from the operator; on any failure resync its nonce so the next send is not wedged. */
async function send(rail: SepoliaRail, call: () => Promise<ethers.ContractTransactionResponse>): Promise<string> {
  try {
    const tx = await call();
    const r = await tx.wait();
    if (!r || r.status !== 1) throw new Error(`transaction ${tx.hash} reverted`);
    return tx.hash;
  } catch (e) {
    rail.operator.reset();
    throw e;
  }
}

/**
 * One deposit as its event recorded it. Looked up by its indexed reference,
 * a block range at a time: public RPCs refuse wide log queries.
 */
export async function depositEvent(rail: SepoliaRail, depositRef: string) {
  const head = await rail.provider.getBlockNumber();
  for (let to = head; to >= rail.startBlock; to -= 1000) {
    const from = Math.max(rail.startBlock, to - 999);
    const evs = await rail.escrow.queryFilter(rail.escrow.filters.Deposited(depositRef), from, to);
    const e = evs[0] as ethers.EventLog | undefined;
    if (e) {
      return {
        accountRef: e.args.accountRef as string, gross: e.args.gross as bigint,
        fee: e.args.fee as bigint, net: e.args.net as bigint,
      };
    }
  }
  return null;
}

/** Move what the escrow holds to the treasury. Nothing to sweep is not an error. */
export async function sweepEscrow(rail: SepoliaRail): Promise<string | null> {
  if ((await rail.token.balanceOf(await rail.escrow.getAddress())) === 0n) return null;
  return send(rail, () => rail.escrow.sweep());
}

/** What the payout contract can pay. */
export async function payoutFloat(rail: SepoliaRail): Promise<bigint> {
  return rail.token.balanceOf(await rail.payout.getAddress());
}

/** The reference the payout contract will honour for this withdrawal. */
export async function evmRedemptionRef(rail: SepoliaRail, to: string, gross: bigint, nonce: bigint): Promise<string> {
  return rail.payout.redemptionRef(to, gross, nonce);
}

/** Pay a withdrawal; once per reference. */
export async function payEvmWithdrawal(rail: SepoliaRail, to: string, gross: bigint, nonce: bigint): Promise<string> {
  const ref = await evmRedemptionRef(rail, to, gross, nonce);
  if (await rail.payout.paid(ref)) return `already-paid:${ref}`;
  return send(rail, () => rail.payout.payout(to, gross, nonce));
}

/**
 * DEVNET: make a real Sepolia deposit for the user, from the operator's own
 * freshly minted test USDC. What the buyer would do from their wallet.
 */
export async function devnetDeposit(rail: SepoliaRail, amount: bigint, accountRef: string): Promise<string> {
  if (!rail.testToken) throw new Error('this deployment cannot send test deposits');
  const me = await rail.operator.getAddress();
  await send(rail, () => rail.token.mint(me, amount));
  await send(rail, () => rail.token.approve(rail.escrow.getAddress(), amount));
  return send(rail, () => rail.escrow.deposit(amount, accountRef));
}

/** DEVNET: give a wallet test USDC to deposit with. */
export async function devnetMintTo(rail: SepoliaRail, to: string, amount: bigint): Promise<string> {
  if (!rail.testToken) throw new Error('this deployment cannot hand out test USDC');
  return send(rail, () => rail.token.mint(to, amount));
}
