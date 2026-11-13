import { ethers } from 'ethers';
import { evmChainById } from '@settlx/shared';

/**
 * The buyer's own EVM wallet (MetaMask, Core, Rabby...), used for depositing
 * on any EVM chain of the registry and for reading an address to withdraw to.
 *
 * This wallet has nothing to do with the deal key the vault derives. It
 * holds the buyer's USDC on Ethereum and pays the gas; the deposit carries
 * the reference that ties it to the deal.
 *
 * WHICH WALLET. With several wallet extensions installed, `window.ethereum`
 * is whichever one grabbed it last -- often not the one the user means. So
 * the wallets are discovered the standard way (EIP-6963: each announces
 * itself with a name and an icon), the user picks one, and the choice is
 * remembered in this browser. `window.ethereum` is only the fallback for an
 * old wallet that does not announce itself.
 */

declare global {
  interface Window { ethereum?: ethers.Eip1193Provider }
}

export interface WalletChoice {
  /** Stable id, e.g. "io.metamask". */
  rdns: string;
  name: string;
  /** A data: URL. */
  icon: string;
  provider: ethers.Eip1193Provider;
}

export class NoWalletError extends Error {
  constructor() { super('No Ethereum wallet found in this browser. Install MetaMask, or use the devnet test wallet.'); }
}

/** Thrown when the wallet stays on another chain than the one asked for: the screens say it in the user's language (wrongChainText). */
export class WrongChainError extends Error {
  readonly chainId: number;
  constructor(chainId: number) {
    super(`The wallet is not on chain ${chainId}: switch it to the deposit's network and try again.`);
    this.chainId = chainId;
  }
}

/** A WrongChainError in the user's language, naming the chain from the registry; null for any other error. */
export function wrongChainText(e: unknown, t: (key: string, options: Record<string, string>) => string): string | null {
  if (!(e instanceof WrongChainError)) return null;
  return t('rails.wrongChain', { chain: evmChainById(e.chainId)?.label ?? `chain ${e.chainId}` });
}

/** Thrown when more than one wallet is installed and none is chosen yet. */
export class ChooseWalletError extends Error {
  readonly wallets: WalletChoice[];
  constructor(wallets: WalletChoice[]) { super('Choose which wallet to use.'); this.wallets = wallets; }
}

const PICK = 'settlx.evmWallet';
const announced = new Map<string, WalletChoice>();

if (typeof window !== 'undefined') {
  window.addEventListener('eip6963:announceProvider', (e: any) => {
    const { info, provider } = e.detail ?? {};
    if (info?.rdns && provider) announced.set(info.rdns, { rdns: info.rdns, name: info.name, icon: info.icon, provider });
  });
  window.dispatchEvent(new Event('eip6963:requestProvider'));
}

/** Every wallet in this browser. */
export async function listWallets(): Promise<WalletChoice[]> {
  window.dispatchEvent(new Event('eip6963:requestProvider'));
  await new Promise((r) => setTimeout(r, 200));
  const found = [...announced.values()];
  if (!found.length && window.ethereum) {
    found.push({ rdns: 'injected', name: 'Browser wallet', icon: '', provider: window.ethereum });
  }
  return found;
}

export function hasWallet(): boolean {
  return typeof window !== 'undefined' && (announced.size > 0 || !!window.ethereum);
}

function readPick(): string | null {
  try { return localStorage.getItem(PICK); } catch { return null; }
}

/** Use this wallet from now on, in this browser. */
export function chooseWallet(rdns: string): void {
  try { localStorage.setItem(PICK, rdns); } catch { /* the choice lasts this page only */ }
  picked = rdns;
}

let picked: string | null = typeof window !== 'undefined' ? readPick() : null;

/** The chosen wallet's name, if one is chosen and still installed. */
export function chosenWalletName(): string | null {
  return (picked && announced.get(picked)?.name) || null;
}

async function provider(): Promise<ethers.Eip1193Provider> {
  const wallets = await listWallets();
  if (!wallets.length) throw new NoWalletError();
  const mine = wallets.find((w) => w.rdns === picked);
  if (mine) return mine.provider;
  if (wallets.length === 1) return wallets[0].provider;
  throw new ChooseWalletError(wallets);
}

/**
 * EIP-1193 error 4902: the wallet does not know the chain asked for. Wallets
 * and ethers wrap it differently; MetaMask Mobile puts it in
 * data.originalError.
 */
function unknownChain(e: unknown): boolean {
  const x = e as {
    code?: unknown; error?: { code?: unknown }; info?: { error?: { code?: unknown } };
    data?: { originalError?: { code?: unknown } }; message?: unknown;
  } | null;
  return x?.code === 4902 || x?.error?.code === 4902 || x?.info?.error?.code === 4902 || x?.data?.originalError?.code === 4902
    || /4902|unrecognized chain/i.test(String(x?.message ?? ''));
}

/**
 * Put the wallet on `chainId`: switch to it (EIP-3326) and, when the wallet
 * does not know it, offer it from the chain registry (EIP-3085: its name,
 * native token, a public RPC and its explorer), then switch. A chain off the
 * registry is never offered: the switch's own error stands.
 */
async function onChain(p: ethers.BrowserProvider, chainId: number): Promise<void> {
  const hex = `0x${chainId.toString(16)}`;
  try {
    await p.send('wallet_switchEthereumChain', [{ chainId: hex }]);
  } catch (e) {
    const c = evmChainById(chainId);
    if (!c || !unknownChain(e)) throw e;
    await p.send('wallet_addEthereumChain', [{
      chainId: hex, chainName: c.label,
      nativeCurrency: { name: c.nativeSymbol, symbol: c.nativeSymbol, decimals: 18 },
      rpcUrls: [c.publicRpc], blockExplorerUrls: [c.explorerTx.replace(/\/tx\/\{tx\}$/, '')],
    }]);
    await p.send('wallet_switchEthereumChain', [{ chainId: hex }]);
  }
}

/** Connect, and be on the right chain. Returns the signer. */
export async function connectWallet(chainId: number): Promise<ethers.Signer> {
  const eip = await provider();
  const p = new ethers.BrowserProvider(eip);
  await p.send('eth_requestAccounts', []);
  if ((await p.getNetwork()).chainId !== BigInt(chainId)) await onChain(p, chainId);
  // A wallet may resolve the switch without making it: never sign for the wrong chain.
  const fresh = new ethers.BrowserProvider(eip);
  if ((await fresh.getNetwork()).chainId !== BigInt(chainId)) throw new WrongChainError(chainId);
  return fresh.getSigner();
}

export async function walletAddress(chainId: number): Promise<string> {
  return (await connectWallet(chainId)).getAddress();
}

/**
 * Deposit `amountUnits` of the token, in the token's own base units, into the
 * escrow with the deposit's reference: an approval if the allowance is short,
 * then the deposit. Two prompts in the wallet at most.
 */
export async function depositFromWallet(d: {
  chainId: number; token: string; escrow: string; reference: string; amountUnits: string;
  /** The token's decimals, always the deposit's own: no default, a wrong one sends an amount off by a power of ten. */
  decimals: number; chainName?: string;
}): Promise<string> {
  const signer = await connectWallet(d.chainId);
  const me = await signer.getAddress();
  const amount = BigInt(d.amountUnits);
  const token = new ethers.Contract(d.token, [
    'function balanceOf(address) view returns (uint256)',
    'function allowance(address owner, address spender) view returns (uint256)',
    'function approve(address spender, uint256 amount) returns (bool)',
  ], signer);
  if ((await token.balanceOf(me)) < amount) {
    throw new Error(`This wallet holds less than ${ethers.formatUnits(amount, d.decimals)} USDC on ${d.chainName ?? evmChainById(d.chainId)?.label ?? `chain ${d.chainId}`}.`);
  }
  if ((await token.allowance(me, d.escrow)) < amount) {
    await (await token.approve(d.escrow, amount)).wait();
  }
  const escrow = new ethers.Contract(d.escrow, ['function deposit(uint256 amount, bytes32 accountRef)'], signer);
  const tx = await escrow.deposit(amount, d.reference);
  await tx.wait();
  return tx.hash;
}
