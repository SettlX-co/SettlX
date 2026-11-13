import { hkdfSync } from 'node:crypto';
import { ethers } from 'ethers';
import {
  EVM_CHAINS, evmChain, MIRROR_DECIMALS, TokenDecimalsRefused, tokenUnits, type EvmChainEntry, type EvmNetwork, type TokenUnits,
} from '@settlx/shared';
import { secretOrUndefined } from '../secrets';

/**
 * The EVM side of the rails: one rail per chain of the registry
 * (@settlx/shared evm-chains.ts) whose environment is complete.
 *
 * Contracts per chain (custody v2, deployed by the chain repo's
 * scripts/deploy-custody-v2.ts):
 *   - DepositEscrow    the buyer deposits here with the deposit's reference;
 *                      0.2% goes to the fee vault on the spot, the rest is
 *                      swept into reserve vaults the registry lists
 *                      (`sweepTo`, rails/reserves/evm-vaults.ts);
 *   - RedemptionPayout pays withdrawals from its float, taking 0.2%, once
 *                      per reference, and parks spare float into listed vaults;
 *   - the token        Circle's test USDC, or SettlX's own test token on the
 *                      devnet, which the operator key can mint.
 * One operator key per chain sweeps, pays, parks, and on the devnet mints
 * test tokens. It needs no admin role: under custody v2 the contracts' admin
 * is a multisig off this host, and guardians act from their own wallets.
 *
 * Environment, per chain, RAILS_<envPrefix>_* (Sepolia: RAILS_SEPOLIA_*):
 *   KEY, RPC, ESCROW, PAYOUT, TOKEN   all five, or the chain is off
 *   START_BLOCK, CONFIRMATIONS        where the deposit watch starts; how deep it waits
 *   TEST_TOKEN=1                      the token is SettlX's own and may be handed out
 *   DEPOSIT_SEED                      seed of the per-deposit receiving addresses
 *   REGISTRY, FACTORY                 the custody v2 vault registry and factory (rails/reserves)
 *
 * Amounts: every function here takes and returns MIRROR units (6 decimals)
 * unless it says token units. The token's own decimals are read from the
 * token once (tokenUnitsOf): what comes in is rounded down to mirror units,
 * what goes out is exact, and a token with fewer than 6 decimals is refused.
 */

const ESCROW_ABI = [
  'event Deposited(bytes32 indexed depositRef, bytes32 indexed accountRef, address indexed depositor, address token, uint256 gross, uint256 fee, uint256 net)',
  'function deposit(uint256 amount, bytes32 accountRef)',
  'function sweep()',
  'function sweepTo(address vault, uint256 amount)',
];
const PAYOUT_ABI = [
  'function redemptionRef(address to, uint256 gross, uint256 nonce) view returns (bytes32)',
  'function paid(bytes32) view returns (bool)',
  'function payout(address to, uint256 gross, uint256 nonce) returns (bytes32)',
  'function maxPayout() view returns (uint256)',
  'function park(address vault, uint256 amount)',
];
const TOKEN_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
];

export interface EvmRail {
  network: EvmNetwork;
  /** The chain's registry entry: label, block time, scan window, gas top-up. */
  chain: EvmChainEntry;
  chainId: bigint;
  provider: ethers.JsonRpcProvider;
  operator: ethers.NonceManager;
  escrow: ethers.Contract;
  payout: ethers.Contract;
  token: ethers.Contract;
  startBlock: number;
  confirmations: number;
  /** The deployment minted its own test token, so the app may hand some out. */
  testToken: boolean;
  /**
   * Seed of the per-deposit receiving addresses (RAILS_<prefix>_DEPOSIT_SEED):
   * an address anyone can pay with a plain transfer, from an exchange or any
   * wallet. Null: deposits are made through the deposit contract only.
   */
  depositSeed: Buffer | null;
  /** The token's units, read once (tokenUnitsOf). */
  units?: Promise<TokenUnits>;
}

/** RAILS_<envPrefix>_<name>: the deal-engine's variable `name` for one chain. */
export function railVar(chain: Pick<EvmChainEntry, 'envPrefix'>, name: string): string {
  return `RAILS_${chain.envPrefix}_${name}`;
}

/**
 * The rail of `chain`, from `env` (its key and deposit seed through
 * `secret`, the secrets provider), or null when its environment is incomplete.
 */
export function buildEvmRail(
  chain: EvmChainEntry,
  env: Record<string, string | undefined> = process.env,
  secret: (name: string) => string | undefined = secretOrUndefined,
): EvmRail | null {
  const v = (name: string) => env[railVar(chain, name)];
  const key = secret(railVar(chain, 'KEY'));
  const [rpc, escrow, payout, token] = [v('RPC'), v('ESCROW'), v('PAYOUT'), v('TOKEN')];
  if (!key || !rpc || !escrow || !payout || !token) return null;
  const provider = new ethers.JsonRpcProvider(rpc, chain.chainId, { staticNetwork: true });
  const operator = new ethers.NonceManager(new ethers.Wallet(key, provider));
  const seed = secret(railVar(chain, 'DEPOSIT_SEED'));
  return {
    network: chain.network as EvmNetwork,
    chain,
    chainId: BigInt(chain.chainId),
    provider,
    operator,
    escrow: new ethers.Contract(escrow, ESCROW_ABI, operator),
    payout: new ethers.Contract(payout, PAYOUT_ABI, operator),
    token: new ethers.Contract(token, TOKEN_ABI, operator),
    startBlock: Number(v('START_BLOCK') ?? 0),
    confirmations: Number(v('CONFIRMATIONS') ?? chain.confirmations),
    testToken: v('TEST_TOKEN') === '1',
    depositSeed: seed ? Buffer.from(seed, 'hex') : null,
  };
}

const rails = new Map<string, EvmRail | null>();

/** The rail of `network`, built once; null off the registry or while its environment is incomplete. */
export function evmRail(network: string): EvmRail | null {
  const chain = evmChain(network);
  if (!chain) return null;
  if (!rails.has(network)) rails.set(network, buildEvmRail(chain));
  return rails.get(network) ?? null;
}

/** Every EVM rail this deployment runs, in registry order: Ethereum Sepolia first. */
export function evmRails(): EvmRail[] {
  return EVM_CHAINS.map((c) => evmRail(c.network)).filter((r): r is EvmRail => r !== null);
}

/**
 * The token's units, read from the token once per rail. A token with fewer
 * than 6 decimals is refused (TokenDecimalsRefused) on every call; a read
 * that fails is not kept, so the next call reads again.
 */
export function tokenUnitsOf(rail: EvmRail): Promise<TokenUnits> {
  if (rail.units) return rail.units;
  const p = (async () => tokenUnits(Number(await rail.token.decimals())))();
  rail.units = p;
  p.catch(() => { if (rail.units === p) rail.units = undefined; });
  return p;
}

/** How long the start-up read of one token's decimals may take. */
const START_READ_MS = 10_000;

/** The start-up checks' log: what was found at info, what could not be read at warn. */
export interface StartLog {
  info(msg: string, detail?: unknown): void;
  warn(msg: string, detail?: unknown): void;
}

/**
 * At start-up, before the API listens: each configured chain's token is read,
 * and one with fewer than 6 decimals stops the service, naming the chain. A
 * chain whose RPC does not answer within START_READ_MS is a warning and is
 * read again on first use: an outage at start does not keep the other rails
 * down. Only the wait is cut short: the read itself goes on, and while it
 * hangs every use of the rail waits on it too (tokenUnitsOf keeps the one
 * read in `rail.units`), until ethers' own request timeout fails it and the
 * next use reads again.
 */
export async function checkEvmTokens(log: StartLog, rails: EvmRail[] = evmRails()): Promise<void> {
  for (const rail of rails) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const u = await Promise.race([
        tokenUnitsOf(rail),
        new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error(`no answer in ${START_READ_MS} ms`)), START_READ_MS); }),
      ]);
      log.info(`${rail.network}: token has ${u.decimals} decimals`);
    } catch (e) {
      if (e instanceof TokenDecimalsRefused) {
        throw new Error(`${rail.network}: ${railVar(rail.chain, 'TOKEN')} ${String(rail.token.target)}: ${e.message}`);
      }
      log.warn(`${rail.network}: the token's decimals could not be read at start; read again on first use`, String(e));
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * At start-up, with any EVM rail: the SecureX mirror token must have
 * MIRROR_DECIMALS, the 6 every conversion here assumes (tokenUnits): with
 * another figure every deposit minted and every payout paid on an EVM chain
 * would be off by a power of ten, so the service refuses to start. A read
 * that fails is a warning: the token's decimals cannot change, and the next
 * start checks again.
 */
export async function checkMirrorDecimals(read: () => Promise<number>, log: StartLog): Promise<void> {
  let decimals: number;
  try {
    decimals = await read();
  } catch (e) {
    log.warn(`the SecureX mirror token's decimals could not be read at start; the EVM rails assume ${MIRROR_DECIMALS}`, String(e));
    return;
  }
  if (decimals !== MIRROR_DECIMALS) {
    throw new Error(`the SecureX mirror token has ${decimals} decimals, not the ${MIRROR_DECIMALS} every EVM rail converts to: refused`);
  }
}

/** The Issuer's bucket for an EVM chain: its chain id, as `Issuer.originOf` names it. */
export function evmOriginId(chainId: bigint): string {
  return ethers.zeroPadValue(ethers.toBeHex(chainId), 32);
}

/** Send from the operator; on any failure resync its nonce so the next send is not wedged. */
async function send(rail: EvmRail, call: () => Promise<ethers.ContractTransactionResponse>): Promise<string> {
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
 * One deposit as its event recorded it, in TOKEN units. Looked up by its
 * indexed reference, the chain's scan window at a time: public RPCs refuse
 * wide log queries.
 */
export async function depositEvent(rail: EvmRail, depositRef: string) {
  const step = rail.chain.maxRange;
  const head = await rail.provider.getBlockNumber();
  for (let to = head; to >= rail.startBlock; to -= step) {
    const from = Math.max(rail.startBlock, to - (step - 1));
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
export async function sweepEscrow(rail: EvmRail): Promise<string | null> {
  if ((await rail.token.balanceOf(await rail.escrow.getAddress())) === 0n) return null;
  return send(rail, () => rail.escrow.sweep());
}

/** What the payout contract can pay, in mirror units (rounded down). */
export async function payoutFloat(rail: EvmRail): Promise<bigint> {
  return (await tokenUnitsOf(rail)).toMirror((await rail.token.balanceOf(await rail.payout.getAddress())) as bigint);
}

/** The most one withdrawal may take on this rail, in mirror units: the payout contract's maxPayout, rounded down. */
export async function maxPayoutOf(rail: EvmRail): Promise<bigint> {
  return (await tokenUnitsOf(rail)).toMirror((await rail.payout.maxPayout()) as bigint);
}

/** The reference the payout contract will honour for a withdrawal of `gross` mirror units. */
export async function evmRedemptionRef(rail: EvmRail, to: string, gross: bigint, nonce: bigint): Promise<string> {
  return rail.payout.redemptionRef(to, (await tokenUnitsOf(rail)).toToken(gross), nonce);
}

/** Pay a withdrawal of `gross` mirror units, exactly that in token units; once per reference. */
export async function payEvmWithdrawal(rail: EvmRail, to: string, gross: bigint, nonce: bigint): Promise<string> {
  const grossToken = (await tokenUnitsOf(rail)).toToken(gross);
  const ref = await rail.payout.redemptionRef(to, grossToken, nonce);
  if (await rail.payout.paid(ref)) return `already-paid:${ref}`;
  return send(rail, () => rail.payout.payout(to, grossToken, nonce));
}

/**
 * DEVNET: make a real deposit of `amount` mirror units for the user, from the
 * operator's own freshly minted test tokens. What the buyer would do from
 * their wallet.
 */
export async function devnetDeposit(rail: EvmRail, amount: bigint, accountRef: string): Promise<string> {
  if (!rail.testToken) throw new Error('this deployment cannot send test deposits');
  const tokens = (await tokenUnitsOf(rail)).toToken(amount);
  const me = await rail.operator.getAddress();
  await send(rail, () => rail.token.mint(me, tokens));
  await send(rail, () => rail.token.approve(rail.escrow.getAddress(), tokens));
  return send(rail, () => rail.escrow.deposit(tokens, accountRef));
}

/** DEVNET: give a wallet `amount` mirror units' worth of test tokens to deposit with. */
export async function devnetMintTo(rail: EvmRail, to: string, amount: bigint): Promise<string> {
  if (!rail.testToken) throw new Error('this deployment cannot hand out test USDC');
  const tokens = (await tokenUnitsOf(rail)).toToken(amount);
  return send(rail, () => rail.token.mint(to, tokens));
}

/**
 * The HKDF info string of a chain's receiving addresses. Sepolia's predates
 * the registry and must never change, or every Sepolia receiving address
 * moves; every other chain has its own, so no address is shared across chains.
 */
export function depositHkdfInfo(network: string): string {
  return network === 'ethereum-sepolia' ? 'settlx-sepolia-deposit' : `settlx-${network}-deposit`;
}

/**
 * The receiving address of one deposit: derived from the seed and the
 * deposit's id, so no key is stored. Paid with a plain transfer from anywhere
 * (an exchange cannot call the deposit contract); the platform then forwards
 * it into the deposit contract with the deposit's reference.
 */
export function depositWallet(rail: EvmRail, depositId: string): ethers.Wallet | null {
  if (!rail.depositSeed) return null;
  const raw = Buffer.from(hkdfSync('sha256', rail.depositSeed, depositHkdfInfo(rail.network), depositId, 32));
  return new ethers.Wallet(ethers.hexlify(raw), rail.provider);
}

/** Plain transfers of the token into a receiving address, in TOKEN units. */
export async function transfersInto(rail: EvmRail, address: string, fromBlock: number, toBlock: number) {
  const evs = await rail.token.queryFilter(rail.token.filters.Transfer(null, address), fromBlock, toBlock);
  return evs.map((e) => ({ tx: e.transactionHash, block: e.blockNumber, amount: (e as ethers.EventLog).args[2] as bigint }));
}

/** How many scan windows a progress read looks back, at most. */
export const PROGRESS_WINDOWS = 5;

/**
 * Logs of `filter` on `contract` in blocks [from, head], read the chain's scan
 * window at a time from the newest back, at most PROGRESS_WINDOWS windows,
 * stopping at the first window that holds any: public RPCs refuse wide log
 * queries, and a fast chain covers thousands of blocks in minutes. A range
 * that fits one window is one query, as before. Within a window, oldest first.
 */
export async function recentLogs(
  rail: EvmRail, contract: ethers.Contract, filter: ethers.ContractEventName, from: number, head: number,
): Promise<ethers.Log[]> {
  const step = rail.chain.maxRange;
  for (let to = head, n = 0; to >= from && n < PROGRESS_WINDOWS; to -= step, n++) {
    const logs = await contract.queryFilter(filter, Math.max(from, to - (step - 1)), to);
    if (logs.length) return logs as ethers.Log[];
  }
  return [];
}

/**
 * Forward what a receiving address holds, once it is `confirmations` deep,
 * into the deposit contract under the deposit's reference: from there the
 * watcher credits it like any deposit. Gives the address the chain's gas
 * top-up first when it holds less than half of it. Nothing confirmed there:
 * null. Safe to rerun: an approval is reused, and a forwarded balance is no
 * longer there to forward. Token units throughout.
 */
export async function forwardReceived(rail: EvmRail, depositId: string, accountRef: string): Promise<string | null> {
  const w = depositWallet(rail, depositId);
  if (!w) return null;
  const head = await rail.provider.getBlockNumber();
  const confirmed = (await rail.token.balanceOf(w.address, { blockTag: head - (rail.confirmations - 1) })) as bigint;
  const now = (await rail.token.balanceOf(w.address)) as bigint;
  const amount = confirmed < now ? confirmed : now;
  if (amount === 0n) return null;
  const escrowAddr = await rail.escrow.getAddress();
  const topUp = ethers.parseEther(rail.chain.gasTopUp);
  if ((await rail.provider.getBalance(w.address)) < topUp / 2n) {
    await (await rail.operator.sendTransaction({ to: w.address, value: topUp })).wait();
  }
  const token = new ethers.Contract(await rail.token.getAddress(), TOKEN_ABI, w);
  if (((await token.allowance(w.address, escrowAddr)) as bigint) < amount) {
    await (await token.approve(escrowAddr, ethers.MaxUint256)).wait();
  }
  const escrow = new ethers.Contract(escrowAddr, ESCROW_ABI, w);
  const tx = await escrow.deposit(amount, accountRef);
  await tx.wait();
  return tx.hash;
}
