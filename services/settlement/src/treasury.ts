import { server } from './stellar';
import { assets } from './assets';

/**
 * Live balance of the platform fee account (classic Stellar account, not a
 * Soroban contract) in USDC/EURC. Reuses the same Horizon `loadAccount`
 * pattern already used by treasury-sweep.ts, exposed here as a plain query
 * so it can be surfaced through an API route instead of only a standalone script.
 */
export async function platformFeeBalances(): Promise<{ USDC: string; EURC: string }> {
  const pubkey = process.env.FEE_ACCOUNT_PUBKEY;
  if (!pubkey) throw new Error('Missing FEE_ACCOUNT_PUBKEY in environment (.env).');
  const { USDC, EURC } = assets();
  const acc = await server.loadAccount(pubkey);
  const find = (code: string, issuer: string) =>
    acc.balances.find((b: any) => b.asset_code === code && b.asset_issuer === issuer);
  return {
    USDC: find('USDC', USDC.getIssuer() ?? '')?.balance ?? '0',
    EURC: find('EURC', EURC.getIssuer() ?? '')?.balance ?? '0',
  };
}
