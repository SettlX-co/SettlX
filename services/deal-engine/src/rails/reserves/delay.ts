import { EVM_CHAINS } from '@settlx/shared';
/**
 * How long a vault transfer and a new destination wait, for every SettlX
 * driver and script. A day unless a test network is explicitly allowed to
 * run faster for a demo. The EVM custody set is deployed from the private
 * blockchain repo (deploy-custody-v2.ts), which applies the same rule to
 * VAULT_DELAY_SECS; the contracts enforce the floor on every chain that is
 * not a test network. TESTNETS is every EVM test chain of the registry and
 * Stellar testnet.
 */
export const TESTNETS: readonly string[] = [...EVM_CHAINS.filter((c) => c.testnet).map((c) => c.network), 'stellar-testnet'];
const DAY = 86400;

export function vaultDelaySecs(network: string, env: Record<string, string | undefined> = process.env): number {
  const asked = Number(env.RAILS_VAULT_DELAY_SECS ?? DAY);
  if (!Number.isInteger(asked) || asked <= 0) throw new Error(`RAILS_VAULT_DELAY_SECS=${env.RAILS_VAULT_DELAY_SECS} is not a delay`);
  if (asked >= DAY) return asked;
  if (env.RAILS_ALLOW_SHORT_DELAYS === '1' && TESTNETS.includes(network)) return asked;
  throw new Error(`vault delay ${asked}s on ${network} is below 24 h`);
}

/**
 * How long a scheduled guardian removal waits: 14 days. A guardian keeps its
 * veto (vetoing a rescue target; declaring an address compromised takes two
 * guardians or the admin) until its removal is final, and the
 * admin's fastest path to a rescue is one delay for a planted guardian's
 * seniority plus one for the rescue itself; 14 days keeps every honest
 * guardian in its role well past that, with every step paging. The registries
 * refuse less than three vault delays anywhere and less than seven days off a
 * test network.
 */
export const GUARDIAN_REMOVAL_DELAY = 1209600;
/** A sanity cap, at deploy time only: a removal delay beyond a year is a typo, and would freeze guardian changes. */
export const MAX_GUARDIAN_REMOVAL_DELAY = 365 * DAY;

/**
 * The guardian-removal delay a deployment uses: 14 days, or
 * GUARDIAN_REMOVAL_DELAY_SECS on a test network only; below 14 days it also
 * needs RAILS_ALLOW_SHORT_DELAYS=1, the same opt-in as a short vault delay.
 */
export function guardianRemovalDelaySecs(network: string, vaultDelay: number, env: Record<string, string | undefined> = process.env): number {
  const v = env.GUARDIAN_REMOVAL_DELAY_SECS;
  let asked = GUARDIAN_REMOVAL_DELAY;
  if (v !== undefined && v !== '') {
    if (!TESTNETS.includes(network)) throw new Error(`GUARDIAN_REMOVAL_DELAY_SECS is accepted only on a test network, not on ${network}`);
    asked = Number(v);
    if (!Number.isInteger(asked) || asked <= 0) throw new Error(`GUARDIAN_REMOVAL_DELAY_SECS=${v} is not a delay`);
    if (asked < GUARDIAN_REMOVAL_DELAY && env.RAILS_ALLOW_SHORT_DELAYS !== '1') {
      throw new Error(`guardian-removal delay ${asked}s on ${network} is below 14 days (needs RAILS_ALLOW_SHORT_DELAYS=1)`);
    }
  }
  if (asked > MAX_GUARDIAN_REMOVAL_DELAY) throw new Error(`guardian-removal delay ${asked}s is above 365 days`);
  if (asked < 3 * vaultDelay) throw new Error(`guardian-removal delay ${asked}s is below three vault delays (${3 * vaultDelay}s)`);
  return asked;
}
