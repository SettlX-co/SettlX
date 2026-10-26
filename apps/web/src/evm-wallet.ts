import { ethers } from 'ethers';

/**
 * The buyer's own Ethereum wallet (MetaMask or any injected wallet), used
 * for one thing: depositing on Sepolia into the deal's deposit contract.
 *
 * This wallet has nothing to do with the deal key the vault derives. It
 * holds the buyer's USDC on Ethereum and pays the gas; the deposit carries
 * the reference that ties it to the deal, and the credit goes to the
 * buyer's deal address on SecureX whatever wallet paid.
 */

declare global {
  interface Window { ethereum?: ethers.Eip1193Provider }
}

export class NoWalletError extends Error {
  constructor() { super('No Ethereum wallet found in this browser. Install MetaMask, or use the devnet test wallet.'); }
}

export function hasWallet(): boolean {
  return typeof window !== 'undefined' && !!window.ethereum;
}

/** Connect, and be on the right chain. Returns the signer. */
export async function connectWallet(chainId: number): Promise<ethers.Signer> {
  if (!window.ethereum) throw new NoWalletError();
  const provider = new ethers.BrowserProvider(window.ethereum);
  await provider.send('eth_requestAccounts', []);
  const hex = `0x${chainId.toString(16)}`;
  if ((await provider.getNetwork()).chainId !== BigInt(chainId)) {
    await provider.send('wallet_switchEthereumChain', [{ chainId: hex }]);
  }
  return new ethers.BrowserProvider(window.ethereum).getSigner();
}

export async function walletAddress(chainId: number): Promise<string> {
  return (await connectWallet(chainId)).getAddress();
}

/**
 * Deposit `amountUnits` of the token into the escrow with the deposit's
 * reference: an approval if the allowance is short, then the deposit. Two
 * prompts in the wallet at most.
 */
export async function depositFromWallet(d: {
  chainId: number; token: string; escrow: string; reference: string; amountUnits: string;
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
    throw new Error(`This wallet holds less than ${ethers.formatUnits(amount, 6)} USDC on Sepolia.`);
  }
  if ((await token.allowance(me, d.escrow)) < amount) {
    await (await token.approve(d.escrow, amount)).wait();
  }
  const escrow = new ethers.Contract(d.escrow, ['function deposit(uint256 amount, bytes32 accountRef)'], signer);
  const tx = await escrow.deposit(amount, d.reference);
  await tx.wait();
  return tx.hash;
}
