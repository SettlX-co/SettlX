import { ethers } from 'ethers';
import { EVM_CHAINS, isEvmNetwork } from '@settlx/shared';
import { StrKey } from '@stellar/stellar-sdk';

/**
 * The stamped pair SettlX expects in its own vaults: owner 1 (the co-signer)
 * and owner 2 (the cold key). The factory (Sepolia) and the registry
 * (Stellar) stamp whatever pair the admin multisig last set, instantly
 * (setKeys / set_keys). A compromised multisig can therefore set a pair it
 * holds, and every vault built after that is [owner 0, its key, its key]:
 * two of three owners, so an ordinary 2-of-3 transfer empties it after the
 * vault delay, and one guardian's veto (which only stops rescues) does not
 * stop that. The co-signer refuses to sign a move into such a vault, but a
 * sweep or a park needs no co-signature (final review I-1). So the engine
 * knows the pair itself, from its own configuration, and puts money only
 * into vaults that carry it:
 *
 *   RAILS_<prefix>_COSIGNER, RAILS_<prefix>_COLD   owner 1 and owner 2 of every vault on that EVM chain (Sepolia: RAILS_SEPOLIA_*)
 *   RAILS_STELLAR_COSIGNER, RAILS_STELLAR_COLD   the same on Stellar (G... keys)
 *
 * While a planned co-signer replacement runs (runbook §4.9),
 * RAILS_<NET>_NEXT_COSIGNER and, if the cold key changes too,
 * RAILS_<NET>_NEXT_COLD name the incoming pair, mirroring the co-signer's
 * SEPOLIA_/STELLAR_NEXT_COSIGNER and _NEXT_COLD: a vault whose owner 1 is the
 * next co-signer and whose owner 2 is the cold key or the next cold key is
 * SettlX's too. The same rules as the co-signer's config apply: a next cold
 * key needs a next co-signer, the next co-signer is neither the co-signer nor
 * the cold key, and the next cold key is neither co-signer.
 *
 * These are public addresses (the co-signer's `GET /v1/keys` and the cold-key
 * holder's), not secrets, and never come from the chain: the chain's pair is
 * what they are checked against.
 */
export interface ExpectedKeys {
  cosigner: string;
  cold: string;
  nextCosigner?: string;
  nextCold?: string;
}

export const SEPOLIA_NETWORK = 'ethereum-sepolia';
export const STELLAR_NETWORK = 'stellar-testnet';

/** Each network's variable prefix: every EVM chain of the registry (RAILS_<envPrefix>), and Stellar. */
const PREFIX: Record<string, string> = {
  ...Object.fromEntries(EVM_CHAINS.map((c) => [c.network, `RAILS_${c.envPrefix}`])),
  [STELLAR_NETWORK]: 'RAILS_STELLAR',
};

/** The variables naming `network`'s pair, for messages. */
export const keyVars = (network: string) => {
  const p = PREFIX[network];
  if (!p) throw new Error(`no stamped keys are configured for ${network}`);
  return { cosigner: `${p}_COSIGNER`, cold: `${p}_COLD`, nextCosigner: `${p}_NEXT_COSIGNER`, nextCold: `${p}_NEXT_COLD` };
};

/** Addresses compare case-insensitively: EVM checksums vary in case, and a Stellar key is one case only. */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * `network`'s expected pair from `env`. Throws, naming the variable, when the
 * pair is unset or any value is not an address of that chain: the rails
 * refuse to run a network whose vaults' stamped keys they cannot check.
 */
export function expectedKeysFromEnv(network: string, env: Record<string, string | undefined> = process.env): ExpectedKeys {
  const k = keyVars(network);
  const evm = isEvmNetwork(network);
  const parse = (name: string): string | undefined => {
    const v = env[name]?.trim();
    if (!v) return undefined;
    if (evm) {
      try { return ethers.getAddress(v); } catch { throw new Error(`${name} is not an EVM address`); }
    }
    if (!StrKey.isValidEd25519PublicKey(v)) throw new Error(`${name} is not a Stellar public key (G...)`);
    return v;
  };
  const cosigner = parse(k.cosigner);
  const cold = parse(k.cold);
  if (!cosigner || !cold) {
    throw new Error(`${network}: ${k.cosigner} and ${k.cold} are required: the engine puts money only into vaults stamped with SettlX's own co-signer and cold key (runbook §5.6)`);
  }
  if (same(cosigner, cold)) throw new Error(`${k.cold} is ${k.cosigner}`);
  const nextCosigner = parse(k.nextCosigner);
  const nextCold = parse(k.nextCold);
  if (nextCold && !nextCosigner) throw new Error(`${k.nextCold} needs ${k.nextCosigner}: a next cold key alone would change nothing`);
  if (nextCosigner) {
    if (same(nextCosigner, cosigner)) throw new Error(`${k.nextCosigner} is ${k.cosigner}`);
    if (same(nextCosigner, cold)) throw new Error(`${k.nextCosigner} is the cold key`);
  }
  if (nextCold) {
    if (same(nextCold, nextCosigner!)) throw new Error(`${k.nextCold} is ${k.nextCosigner}`);
    if (same(nextCold, cosigner)) throw new Error(`${k.nextCold} is ${k.cosigner}`);
  }
  return { cosigner, cold, ...(nextCosigner ? { nextCosigner } : {}), ...(nextCold ? { nextCold } : {}) };
}

/**
 * Whether (owner 1, owner 2) is a pair SettlX stamps: the configured pair,
 * or, during a replacement, the next co-signer with the cold key or the next
 * cold key -- exactly the pairs the co-signer itself accepts as a
 * destination (services/cosigner policy.ts).
 */
export function isSettlxPair(e: ExpectedKeys, owner1: string, owner2: string): boolean {
  if (same(owner1, e.cosigner) && same(owner2, e.cold)) return true;
  return !!e.nextCosigner && same(owner1, e.nextCosigner) && (same(owner2, e.cold) || (!!e.nextCold && same(owner2, e.nextCold)));
}

/**
 * Whether owner 1 is a co-signer key SettlX holds (the co-signer, or the
 * next one): only then can the engine's co-signer sign a move out of the
 * vault at all.
 */
export const isSettlxCosigner = (e: ExpectedKeys, owner1: string) =>
  same(owner1, e.cosigner) || (!!e.nextCosigner && same(owner1, e.nextCosigner));

/**
 * How a vault's stamped pair stands against SettlX's, as plan.ts reads it
 * (`VaultState.stampedPair`): `ours`; `foreign`, whose owner 1 is still
 * SettlX's co-signer, so the engine can still sign a move out of it;
 * `foreign-cosigner`, whose owner 1 is not; and `unknown`, which the runner
 * assigns when the chain read failed (classifyStamped never returns it).
 */
export type StampedPair = 'ours' | 'foreign' | 'foreign-cosigner' | 'unknown';

/** The one classification of a vault's (owner 1, owner 2): the runner and the reserve report both read it here. */
export function classifyStamped(e: ExpectedKeys, owner1: string, owner2: string): Exclude<StampedPair, 'unknown'> {
  if (isSettlxPair(e, owner1, owner2)) return 'ours';
  return isSettlxCosigner(e, owner1) ? 'foreign' : 'foreign-cosigner';
}

/**
 * Whether the engine could move the vault's balance: it is neither RETIRED
 * nor QUARANTINED and carries SettlX's pair. Whatever else a vault holds is
 * not a reserve but a loss to make good (runbook §9.18): the reserve report,
 * the rail limits and the rails map leave it out of what is held.
 */
export const isMovable = (status: string, pair: StampedPair) =>
  status !== 'RETIRED' && status !== 'QUARANTINED' && pair === 'ours';

/**
 * The line logged (at most hourly per network) while money sits in vaults the
 * engine cannot move. `amount` is already formatted; `ids` are the vaults.
 */
export const atRiskLine = (network: string, amount: string, ids: string[]) =>
  `reserves: ${network}: ${amount} sits in vaults SettlX cannot move (${ids.join(', ')}): it is not counted as held; unless the engine drains it into a vault of its own, it is a loss to make good (runbook §9.18)`;

/** The expected pairs, in words, for messages. */
export const describeExpected = (e: ExpectedKeys) =>
  `(${e.cosigner}, ${e.cold})${e.nextCosigner ? `, or (${e.nextCosigner}, ${e.nextCold ? `${e.cold} or ${e.nextCold}` : e.cold}) while the co-signer is replaced` : ''}`;

/**
 * The factory or registry would stamp a pair that is not SettlX's into the
 * next vault: no vault is created. Thrown before anything is sent.
 */
export class ForeignStampedKeys extends Error {
  constructor(readonly network: string, readonly owner1: string, readonly owner2: string, readonly expected: ExpectedKeys, where: string) {
    super(`${network}: the ${where} stamps keys that are not SettlX's (${owner1}, ${owner2}): the multisig changed the keys; `
      + `no vault is opened until it stamps ${describeExpected(expected)} again (runbook §8, KeysChanged / keys)`);
  }
}

/**
 * The line logged (at most hourly per vault) for a vault whose stamped pair
 * is not SettlX's. `drains`: its owner 1 is still SettlX's co-signer, so the
 * engine can still empty it into a replacement.
 */
export const foreignVaultLine = (network: string, id: string, address: string, owner1: string, owner2: string, drains: boolean) =>
  `${network}: vault ${id} carries stamped keys that are not SettlX's (${owner1}, ${owner2}): the multisig changed the keys; `
  + `${address} takes no sweep, park or drain and is no refill source; `
  + (drains
    ? 'its owner 1 is still the co-signer, so the engine replaces it and empties it'
    : 'the co-signer is none of its owners, so whatever it holds is for a human to move')
  + ' (runbook §8 KeysChanged, §9.17)';

/** The line logged for a vault built just now whose stamped pair came back not SettlX's: recorded QUARANTINED. */
export const quarantinedVaultLine = (network: string, id: string, address: string, owner1: string, owner2: string) =>
  `${network}: vault ${id} carries stamped keys that are not SettlX's (${owner1}, ${owner2}): the multisig changed the keys; `
  + `${address} was just built with them and is recorded QUARANTINED: no plan touches it, and it is left for a human (runbook §8 KeysChanged, §9.17)`;
