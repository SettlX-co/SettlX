/**
 * How long a vault transfer and a new destination wait. One place, so no
 * driver or script can pick its own. A day unless a test network is
 * explicitly allowed to run faster for a demo; the contracts enforce the
 * same floor on every chain that is not a test network.
 */
export const TESTNETS: readonly string[] = ['ethereum-sepolia', 'stellar-testnet'];
const DAY = 86400;

export function vaultDelaySecs(network: string, env: Record<string, string | undefined> = process.env): number {
  const asked = Number(env.RAILS_VAULT_DELAY_SECS ?? DAY);
  if (!Number.isInteger(asked) || asked <= 0) throw new Error(`RAILS_VAULT_DELAY_SECS=${env.RAILS_VAULT_DELAY_SECS} is not a delay`);
  if (asked >= DAY) return asked;
  if (env.RAILS_ALLOW_SHORT_DELAYS === '1' && TESTNETS.includes(network)) return asked;
  throw new Error(`vault delay ${asked}s on ${network} is below 24 h`);
}
