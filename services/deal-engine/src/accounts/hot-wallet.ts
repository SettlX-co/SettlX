import { ethers } from 'ethers';
import { awaitReceipt, makeProvider } from '@settlx/securex';
import { secretOrUndefined } from '../secrets';
import { securex } from '../securex.service';

/**
 * The platform's SecureX hot wallet: where company accounts' money is.
 *
 * Bridge-in mints land here, deals are funded from here, payouts are swept
 * back here, and account withdrawals burn from here. Each company's share of
 * it is a ledger in the database (accounts/ledger.ts), so the ledger's total
 * must always equal this wallet's balance, less what passes through it as no
 * account's money (the global map checks it: accounts/hot-wallet-check.ts).
 *
 * Its own key (SECUREX_HOT_WALLET_KEY), never the registrar's: the registrar
 * relays signatures and cannot spend; this one holds company balances. Gas is
 * zero on SecureX, so it sends its own transactions.
 */

const TOKEN_ABI = [
  'function transfer(address to, uint256 amount) returns (bool)',
  'function transferFrom(address from, address to, uint256 amount) returns (bool)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address who) view returns (uint256)',
  'function nonces(address owner) view returns (uint256)',
  'function name() view returns (string)',
  'function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];
const GAS = { gasPrice: 0, gasLimit: 250_000 } as const;

export interface HotWallet {
  address: string;
  token: ethers.Contract;
  provider: ethers.JsonRpcProvider;
  chainId: number;
}

let cached: HotWallet | null | undefined;

/**
 * A SecureX wallet in the deployment's USDC mirror from a key: its own
 * NonceManager, zero gas. The hot wallet (SECUREX_HOT_WALLET_KEY) and the
 * lender wallet (SECUREX_LENDER_KEY, loans/lender-wallet.ts) are each one.
 */
export function securexWalletFromKey(key: string | undefined): HotWallet | null {
  const cfg = securex();
  if (!key || !cfg || !process.env.SECUREX_RPC) return null;
  const provider = makeProvider(process.env.SECUREX_RPC, cfg.chainId);
  const wallet = new ethers.Wallet(key, provider);
  const signer = new ethers.NonceManager(wallet);
  return { address: wallet.address, token: new ethers.Contract(cfg.token, TOKEN_ABI, signer), provider, chainId: cfg.chainId };
}

export function hotWallet(): HotWallet | null {
  if (cached !== undefined) return cached;
  return (cached = securexWalletFromKey(secretOrUndefined('SECUREX_HOT_WALLET_KEY')));
}

/**
 * The hot wallet in another token: same address, same signer. The runner is
 * the hot wallet's one `NonceManager`, reused rather than rebuilt, so every
 * token it sends in draws from one nonce counter on the one key.
 */
export function hotWalletFor(hw: HotWallet, token: string): HotWallet {
  return { ...hw, token: new ethers.Contract(token, TOKEN_ABI, hw.token.runner) };
}

let sending: Promise<unknown> = Promise.resolve();

/**
 * One hot-wallet transaction at a time, in this process, from taking its
 * nonce to its broadcast: every sender below goes through here, so two sends
 * can never take one nonce (the node drops the second silently and its sender
 * waits for a receipt that cannot come). Receipts are waited for outside it.
 */
export function oneHotSendAtATime<T>(start: () => Promise<T>): Promise<T> {
  const run = sending.then(start, start);
  sending = run.catch(() => undefined);
  return run;
}

/**
 * A hot-wallet send through the wallet's NonceManager, which moves its counter
 * on before the send is made: a send that fails before it is broadcast (a
 * refused estimate, an RPC error) leaves a nonce no transaction will ever
 * take, and every later send waits behind that gap. So the counter is reset
 * on failure, read again from the node, inside the queue so the next send
 * starts from it. A send that was broadcast after all is counted by the node.
 */
async function sent(hw: HotWallet, call: () => Promise<ethers.ContractTransactionResponse>): Promise<string> {
  const tx = await oneHotSendAtATime(async () => {
    try {
      return await call();
    } catch (e) {
      (hw.token.runner as Partial<ethers.NonceManager> | null)?.reset?.();
      throw e;
    }
  });
  await awaitReceipt(hw.provider, tx.hash);
  return tx.hash;
}

/** Let the Issuer burn from the hot wallet, once: account withdrawals then need no permit. */
export async function ensureIssuerApproval(hw: HotWallet, issuer: string): Promise<void> {
  if (((await hw.token.allowance(hw.address, issuer)) as bigint) > ethers.MaxUint256 / 2n) return;
  await sent(hw, () => hw.token.approve(issuer, ethers.MaxUint256, GAS));
}

export async function hotBalance(hw: HotWallet): Promise<bigint> {
  return (await hw.token.balanceOf(hw.address)) as bigint;
}

export async function transferFromHot(hw: HotWallet, to: string, amount: bigint): Promise<string> {
  return sent(hw, () => hw.token.transfer(to, amount, GAS));
}

/** A hot-wallet transfer as `transferFromHotRecorded` wrote it down: its hash and nonce. */
export interface SentTransfer { tx: string; nonce: number }

/**
 * A transfer from the hot wallet that is written down before it exists
 * anywhere but here: signed, handed to `record` (hash and nonce), and only
 * then broadcast and waited for. A caller that finds the record can always
 * tell whether it may still land (`transferStanding`), so it never sends the
 * same money twice; a record whose broadcast failed is simply one whose nonce
 * the next transfer takes. Signs through the wallet's NonceManager as its own
 * sendTransaction does -- the nonce asked for and the counter moved on before
 * anything is awaited -- inside oneHotSendAtATime, and resets it on any
 * failure, as every send must.
 *
 * `at.nonce` sends a recorded transfer the node never got again AT ITS OWN
 * NONCE (loans/disburse.ts): signing is deterministic, so it is the same
 * transaction, and in any case one nonce is mined once, so only one copy can
 * ever pay. The counter, which did not hand that nonce out, is read again
 * after it.
 */
export async function transferFromHotRecorded(
  hw: HotWallet, to: string, amount: bigint, record: (s: SentTransfer) => Promise<void>, at: { nonce?: number } = {},
): Promise<string> {
  const manager = hw.token.runner as ethers.NonceManager;
  const tx = await oneHotSendAtATime(async () => {
    const asked = at.nonce ?? manager.getNonce('pending');
    if (at.nonce === undefined) manager.increment();
    try {
      const nonce = await asked;
      const populated = await manager.signer.populateTransaction({
        to: await hw.token.getAddress(), data: hw.token.interface.encodeFunctionData('transfer', [to, amount]), nonce, ...GAS,
      });
      const raw = await manager.signer.signTransaction(populated);
      const hash = ethers.Transaction.from(raw).hash!;
      await record({ tx: hash, nonce });
      await hw.provider.broadcastTransaction(raw);
      if (at.nonce !== undefined) manager.reset();
      return hash;
    } catch (e) {
      manager.reset();
      throw e;
    }
  });
  await awaitReceipt(hw.provider, tx);
  return tx;
}

/**
 * How a recorded hot-wallet transfer stands: MINED (it paid), FAILED (it
 * reverted, or another transaction of the hot wallet took its nonce, so it
 * can never be mined), or PENDING (it may still land).
 */
export async function transferStanding(hw: HotWallet, s: SentTransfer): Promise<'MINED' | 'PENDING' | 'FAILED'> {
  let receipt = await hw.provider.getTransactionReceipt(s.tx);
  if (!receipt) {
    if ((await hw.provider.getTransactionCount(hw.address, 'latest')) <= s.nonce) return 'PENDING';
    // Its nonce is used: asked again, in case it was this transfer, mined in between.
    receipt = await hw.provider.getTransactionReceipt(s.tx);
    if (!receipt) return 'FAILED';
  }
  return receipt.status === 1 ? 'MINED' : 'FAILED';
}

/**
 * What one transaction of wallet `w` paid `to`: w's Transfer logs to it, in
 * w's token, in that transaction's own receipt; 0n when it is not mined or
 * reverted. Throws when the node cannot be read. Like transferStanding, it
 * trusts one consistent node (SECUREX_RPC), never a load-balanced set.
 */
export async function walletPaidIn(w: HotWallet, tx: string, to: string): Promise<bigint> {
  const receipt = await w.provider.getTransactionReceipt(tx);
  if (!receipt || receipt.status !== 1) return 0n;
  const token = (await w.token.getAddress()).toLowerCase();
  const sender = w.address.toLowerCase();
  let paid = 0n;
  for (const log of receipt.logs) {
    if (log.address.toLowerCase() !== token) continue;
    let parsed: ethers.LogDescription | null;
    try { parsed = w.token.interface.parseLog({ topics: [...log.topics], data: log.data }); } catch { continue; }
    if (parsed?.name !== 'Transfer') continue;
    const [from, dest, value] = parsed.args as unknown as [string, string, bigint];
    if (from.toLowerCase() === sender && dest.toLowerCase() === to.toLowerCase()) paid += value;
  }
  return paid;
}

/**
 * What a party signs, once per deal address, so the hot wallet may collect
 * what the deal pays to that address (each tranche, a refund, the unused
 * fund) and credit it to their account. Any amount, for as long as the deal
 * can run. It carries the address's CURRENT nonce, so it is applied at once.
 */
export async function returnPermitPayload(hw: HotWallet, owner: string, deadline: bigint) {
  return {
    domain: { name: (await hw.token.name()) as string, version: '1', chainId: hw.chainId, verifyingContract: await hw.token.getAddress() },
    types: {
      Permit: [
        { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
        { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
      ],
    },
    value: { owner, spender: hw.address, value: ethers.MaxUint256, nonce: (await hw.token.nonces(owner)) as bigint, deadline },
  };
}

export async function canCollect(hw: HotWallet, owner: string): Promise<boolean> {
  return ((await hw.token.allowance(owner, hw.address)) as bigint) > ethers.MaxUint256 / 2n;
}

export async function applyReturnPermit(hw: HotWallet, owner: string, deadline: bigint, signature: string): Promise<string | null> {
  if (await canCollect(hw, owner)) return null;
  const s = ethers.Signature.from(signature);
  return sent(hw, () => hw.token.permit(owner, hw.address, ethers.MaxUint256, deadline, s.v, s.r, s.s, GAS));
}

/** Collect a deal address's balance into the hot wallet. */
export async function collect(hw: HotWallet, from: string, amount: bigint): Promise<string> {
  return sent(hw, () => hw.token.transferFrom(from, hw.address, amount, GAS));
}

/**
 * Every transfer from `from` into the hot wallet, with its block: what the ledger must have credited. Up to the head as
 * the node says it now: asked for 'latest', ethers answers a read repeated within 250 ms with the first one's logs, which
 * may be those of before the collection just mined (`send` is not cached, getBlockNumber is).
 */
export async function collectedFrom(hw: HotWallet, from: string) {
  const head = Number(await hw.provider.send('eth_blockNumber', []));
  const logs = await hw.token.queryFilter(hw.token.filters.Transfer(from, hw.address), 0, head);
  return logs.map((l) => ({
    ref: `${l.transactionHash}:${l.index}`, tx: l.transactionHash, amount: (l as ethers.EventLog).args[2] as bigint, block: l.blockNumber,
  }));
}

/**
 * A hot-wallet transaction the node holds and has not mined (its pending nonce is above its latest): a send whose
 * receipt timed out (sent) may still land, so a pass does not decide another collect on top of it.
 */
export async function hotWalletSendPending(hw: HotWallet): Promise<boolean> {
  const [pending, latest] = await Promise.all([
    hw.provider.getTransactionCount(hw.address, 'pending'), hw.provider.getTransactionCount(hw.address, 'latest'),
  ]);
  return pending > latest;
}
