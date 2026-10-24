/**
 * Reading balances straight off SecureX.
 *
 * Separate from `securex-api.ts`, which is the RELAY: everything there goes
 * through `deal-engine` because it needs the registrar's key and its gas.
 * Nothing here does. A balance is a public read, the chain answers it, and
 * routing it through the platform would only add a hop and a reason for the
 * number to be wrong.
 *
 * ## Why this file exists at all
 *
 * The Wallet screen had one balance reader, and it asked Stellar Horizon.
 * That is right for a Stellar deployment and wrong for this one, where the
 * wallet is an EVM address: Horizon answered `400` to every request, on every
 * render, because `0xc43d…` is not an address it can parse. The console said
 * the wallet was broken; what was broken was the question.
 *
 * So the screen now picks a reader by looking at the address, and this is the
 * other one.
 */
import { ethers } from 'ethers';
import { makeProvider } from '@settlx/securex';
import { securexConfig } from './securex-api';

/**
 * Absolute, for the same reason `SecurexSettlement.tsx` resolves it:
 * `new JsonRpcProvider('/rpc')` fails with "unsupported protocol /rpc" at the
 * first chain call, long after the page has loaded looking healthy.
 */
const RPC_URL = new URL(
  import.meta.env.VITE_SECUREX_RPC ?? '/rpc',
  window.location.origin,
).toString();

const ERC20 = [
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
];

/**
 * The mirror token balance, in the shape the Wallet screen already renders.
 *
 * One entry, not a list, because SecureX carries a single mirror token —
 * unlike a Stellar account, which holds a trustline per asset. Returning the
 * same `{ code, balance }` shape keeps the screen's rendering identical
 * whichever chain it is on.
 */
export async function securexBalance(
  address: string,
): Promise<Array<{ code: string; balance: string }>> {
  const cfg = await securexConfig();
  const provider = makeProvider(RPC_URL, cfg.chainId);
  const token = new ethers.Contract(cfg.token, ERC20, provider);

  const [raw, decimals, symbol] = await Promise.all([
    token.balanceOf(address) as Promise<bigint>,
    token.decimals() as Promise<bigint>,
    token.symbol() as Promise<string>,
  ]);

  return [{ code: symbol, balance: ethers.formatUnits(raw, decimals) }];
}
