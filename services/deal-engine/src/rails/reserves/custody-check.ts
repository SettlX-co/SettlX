/**
 * Custody check: a read-only acceptance test of the reserve custody
 * invariants, on both chains. It sends nothing and signs nothing.
 *
 *   corepack pnpm --filter @settlx/deal-engine custody:check
 *
 * Exit 0: every network not skipped was read and every invariant holds.
 * Exit 1: at least one finding, or a network that is not configured.
 * Exit 2: a network could not be read (RPC or database error). A read that
 *         fails, or answers something that is not the expected type, is never
 *         taken as "false": it stops that network's check.
 * The last line is the verdict: PASS, FAIL or ERROR, followed by
 * "REHEARSAL ... not an acceptance result" whenever an opt-in below is set.
 *
 * Checked on both chains (audit rev 2026-10-28-2 section 8, contract-deltas.md):
 *   - the registry and every live vault wait at least a day (and at least
 *     what this deployment asks for);
 *   - a guardian's removal waits at least 14 days and at least three registry
 *     delays (open item 2: an honest guardian keeps its veto past a planted
 *     guardian's seniority and its rescue); on a rehearsal with a lowered
 *     delay floor, at least three registry delays;
 *   - admin: on each EVM chain the multisig (CUSTODY_ADMIN on Sepolia, CUSTODY_<prefix>_ADMIN elsewhere) holds DEFAULT_ADMIN on
 *     each of registry, factory, escrow and payout, and no other key the
 *     check knows of holds it on any of them; on Stellar the registry admin
 *     is CUSTODY_STELLAR_ADMIN; no operator key is admin;
 *   - the admin really is a multisig (open item 5), and no platform key (the
 *     operator / Stellar sponsor, hot wallet and fee account, the co-signer,
 *     the cold key, every live vault's owner 1 and owner 2 (the old pair
 *     while a replacement drains), every server key rail_vault_keys or
 *     rail_vaults records, on Sepolia also each forbidden address) can sign
 *     for it:
 *       Sepolia, CUSTODY_ADMIN: it has code (not an EOA, not an EIP-7702
 *       delegation), and that code is, byte for byte, the runtime code a
 *       canonical Safe proxy factory (CUSTODY_SAFE_PROXY_FACTORIES,
 *       comma-separated; by default SafeProxyFactory 1.4.1 and
 *       GnosisSafeProxyFactory 1.3.0 and 1.3.0 eip155) deploys for its
 *       singleton: the factory's proxyCreationCode() with the singleton
 *       appended, run as a contract creation by eth_call, gives that code;
 *       any listed factory with code on the chain may match. Its storage
 *       slot 0 (the singleton it runs) is a known Safe singleton
 *       (CUSTODY_SAFE_SINGLETONS, comma-separated; by default Safe and SafeL2
 *       1.4.1 and 1.3.0, the latter also in its eip155 deployment) that has
 *       code; no guard is set (slot keccak256("guard_manager.guard.address")
 *       is zero); the fallback handler (slot
 *       keccak256("fallback_manager.handler.address")) is unset or a known
 *       one (CUSTODY_SAFE_FALLBACK_HANDLERS, by default the 1.4.1 and both
 *       1.3.0 compatibility handlers); getThreshold() >=
 *       CUSTODY_MIN_SAFE_THRESHOLD (default 2); getOwners() has at least
 *       threshold + 1 owners; none is a platform key; getModulesPaginated
 *       lists no module (a module acts without the owners). A contract that
 *       reverts on those calls is "not a Safe", a finding;
 *       Stellar, the registry's own admin() (Horizon): a classic account, not
 *       a contract; only ed25519 key signers (any hash-x, pre-auth or signed
 *       payload signer is a finding); medium threshold > 0; no single signer,
 *       the master key included, reaches it alone; the key signers together
 *       do, and still do without the heaviest of them (one lost key must not
 *       lock the admin: three weight-1 signers at 2-of-3); at least two key
 *       signers of weight > 0; high threshold not below
 *       medium; no signer (a signed payload's embedded key included) is a
 *       platform key;
 *   - the co-signer and the cold key are distinct and protected (stamped);
 *   - the pair the factory (Sepolia) or the registry (Stellar) stamps now is
 *     SettlX's own: RAILS_<NET>_COSIGNER and RAILS_<NET>_COLD, or during a
 *     replacement the RAILS_<NET>_NEXT_ pair, as the deal-engine is configured
 *     (stamped-keys.ts). The chain's pair is what the multisig last set, so
 *     it is never what the check compares with (final review I-1);
 *   - guardians: every configured guardian holds the role; at least two, and
 *     two senior; none is the co-signer, the cold key, the admin or an
 *     operator key; and the operator keys, co-signer, cold key and admin are
 *     each asked whether they hold the guardian role (any hit is a finding);
 *   - every live vault: built by the registry, owners [the key kept here,
 *     the co-signer, the cold key], all three healthy, listed once ACTIVE,
 *     and the database holds exactly one key row for it, owner 0's; and its
 *     owner 1 and owner 2 a pair SettlX stamps (as above), so a vault built
 *     after the multisig changed the keys is a finding whatever the factory
 *     says now;
 *   - every retired vault: no key row in the database and no balance.
 * Each EVM chain (the legacy contracts and the governance key exist on
 * Sepolia alone):
 *   - the operator holds no FACTORY_ROLE; the escrow and the payout point at
 *     the registry; maxPayout does not exceed RAILS_SEPOLIA_HOT_CEILING
 *     (RAILS_<prefix>_HOT_CEILING elsewhere);
 *     RAILS_SEPOLIA_GOVERNANCE_KEY is gone from the environment;
 *   - CUSTODY_FORBIDDEN_ADDRESSES (old deployer, old governance: permanent)
 *     hold no role on the v2 contracts: DEFAULT_ADMIN everywhere, registry
 *     FACTORY/GUARDIAN, factory CREATOR, escrow SWEEPER/PAUSER, payout
 *     PAYER/FUNDER/PAUSER;
 *   - migration window only: the legacy Treasury is empty
 *     (RAILS_SEPOLIA_LEGACY_TREASURY) and the legacy escrow and payout and
 *     the previous escrow and payout are paused (R-08:
 *     RAILS_SEPOLIA_LEGACY_ESCROW, RAILS_SEPOLIA_LEGACY_PAYOUT,
 *     RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS,
 *     RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS); and on each of those five, no
 *     forbidden address holds any role the contract defines: DEFAULT_ADMIN,
 *     PAUSER (which could unpause), SWEEPER on an escrow, PAYER and FUNDER
 *     on a payout, EXECUTOR on the Treasury, each role id read from the
 *     contract's own getter.
 *     Each optional check whose variable is unset, and each role a legacy
 *     contract has no getter for, prints "not checked".
 *
 * Not checked: the singleton's code hash (a known singleton address is a
 * canonical deployment; its code is only checked to exist). Nor who else
 * holds a role: neither chain lists role holders or guardians, so keys
 * are asked by name; an unknown holder is the monitor's to report
 * (RoleGranted, grd_add). Also not checked: that each stored secret
 * derives to its recorded owner (the check never decrypts a key).
 *
 * Rehearsal opt-ins (never for acceptance; each prints a WARNING line):
 *   CUSTODY_MIN_DELAY_SECS  lowers the delay floor, honoured only on a test
 *                           chain (Sepolia, Hardhat 31337/31338, Stellar
 *                           testnet); set on any other chain it is a finding.
 *   CUSTODY_SKIP_NETWORKS   comma-separated networks not to check.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Address, Networks, NotFoundError, StrKey, type xdr } from '@stellar/stellar-sdk';
import { DealRepository } from '../../deal.repository';
import { EVM_CHAINS, evmChain, type EvmChainEntry } from '@settlx/shared';
import { evmRail, railVar } from '../evm';
import { assetBalance, stellarRail } from '../stellar';
import { readContract } from '../soroban';
import { vaultDelaySecs } from './delay';
import { describeExpected, expectedKeysFromEnv, isSettlxPair, keyVars, type ExpectedKeys } from './stamped-keys';

const DAY = 86400;
/** The guardian-removal delay an acceptance run requires (the deploy scripts' default). */
const GUARDIAN_REMOVAL_FLOOR = 14 * DAY;
/** Chains where CUSTODY_MIN_DELAY_SECS may lower the floor: every EVM test chain of the registry, and the local Hardhat pair. */
export const EVM_TEST_CHAINS: bigint[] = [...EVM_CHAINS.filter((c) => c.testnet).map((c) => BigInt(c.chainId)), 31337n, 31338n];

/** The variables custody:check reads for one EVM chain. Sepolia keeps its names from before the registry (CUSTODY_ADMIN). */
export function custodyVarsFor(chain: EvmChainEntry) {
  const sepolia = chain.network === 'ethereum-sepolia';
  return {
    admin: sepolia ? 'CUSTODY_ADMIN' : `CUSTODY_${chain.envPrefix}_ADMIN`,
    registry: railVar(chain, 'REGISTRY'), factory: railVar(chain, 'FACTORY'),
    cosigner: railVar(chain, 'COSIGNER'), cold: railVar(chain, 'COLD'), hotCeiling: railVar(chain, 'HOT_CEILING'),
  };
}

/**
 * The EVM chains custody:check reads: Sepolia always (reported as not
 * configured when it is not, as before), every other chain once its rail is
 * configured, so a chain not yet turned on does not fail the check.
 */
export function evmCheckNetworks(configured: (network: string) => boolean): string[] {
  return EVM_CHAINS.filter((c) => c.network === 'ethereum-sepolia' || configured(c.network)).map((c) => c.network);
}
/** Safe module list: the sentinel that starts and ends it, and how many one page asks for. */
const SAFE_SENTINEL = '0x0000000000000000000000000000000000000001';
const SAFE_MODULE_PAGE = 10;
/**
 * Safe proxy factories by default: SafeProxyFactory 1.4.1, GnosisSafeProxyFactory
 * 1.3.0 and its eip155 deployment (canonical addresses, the same on every
 * chain). The admin's code must be exactly what one of them deploys: a
 * contract that only answers the Safe's views, or a proxy with one extra
 * path for one key, is no Safe (audit DE:M-5).
 */
export const DEFAULT_SAFE_PROXY_FACTORIES = [
  '0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67', '0xa6B71E26C5e0845f74c812102Ca7114b6a896AB2', '0xC22834581EbC8527d974F8a1c97E1bEA4EF910BC',
];
/** Safe singletons by default: Safe and SafeL2 1.4.1, 1.3.0, and 1.3.0 eip155 (the canonical deployments, the same on every chain). */
export const DEFAULT_SAFE_SINGLETONS = [
  '0x41675C099F32341bf84BFc5382aF534df5C7461a', '0x29fcB43b46531BcA003ddC8FCB67FFE91900C762',
  '0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552', '0x3E5c63644E683549055b9Be8653de26E0B4CD36E',
  '0x69f4D1788e39c87893C980c06EdF4b7f686e2938', '0xfb1bffC9d739B8D520DaF37dF666da4C687191EA',
];
/** Fallback handlers by default: CompatibilityFallbackHandler 1.4.1, 1.3.0 and 1.3.0 eip155. */
export const DEFAULT_SAFE_FALLBACK_HANDLERS = [
  '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99', '0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4', '0x017062a1dE2FE6b99BE3d9d37841FeD19F573804',
];
/** Where a Safe keeps its guard and its fallback handler (GuardManager, FallbackManager). */
export const SAFE_GUARD_SLOT = ethers.id('guard_manager.guard.address');
export const SAFE_FALLBACK_HANDLER_SLOT = ethers.id('fallback_manager.handler.address');
const HOLDS = '(guardians and admins asked by name; unknown holders are the monitor\'s job)';

export interface GuardianFact { address: string; guardian: boolean; senior: boolean }
export interface VaultFact {
  address: string; status: string;
  /** On-chain owners, in their fixed order [server, cosigner, cold]. */
  owners: string[];
  /** owners[0] as rail_vaults recorded it: the key the runner signs with. */
  dbOwner0: string;
  /** The owner of every key row rail_vault_keys holds for this vault. */
  keyOwners: string[];
  delay: number; listed: boolean; registryBuilt: boolean; healthyOwners: number;
}
/** A known key holding a role it must not hold. */
export interface RoleHit { who: string; label: string; contract: string; role: string }
export interface CustodyFacts {
  network: string;
  /** What this deployment asks for (vaultDelaySecs). Never taken below a day, unless a rehearsal floor is honoured. */
  requiredDelay: number;
  /** CUSTODY_MIN_DELAY_SECS, and whether this chain is a test chain (only then is it honoured). */
  minDelayOverride?: { secs: number; testnet: boolean };
  registryDelay: number;
  /** How long a scheduled guardian removal waits on the registry. */
  guardianRemovalDelay: number;
  /** DEFAULT_ADMIN holders per contract, among the keys asked (Stellar: the registry's one admin). */
  admins: { contract: string; holders: string[] }[];
  expectedAdmin: string;
  /** Keys the deal-engine host holds (Sepolia operator; Stellar sponsor, hot wallet, fee account). */
  operatorKeys: string[];
  operatorHasFactoryRole: boolean;
  /** The configured guardians and what the registry says of each. */
  guardians: GuardianFact[];
  /** Forbidden addresses holding any role, and known keys holding the guardian role. */
  roleHits: RoleHit[];
  /** The pair the factory (Sepolia) or the registry (Stellar) stamps into a vault built now. */
  cosigner: string; cold: string;
  cosignerProtected: boolean; coldProtected: boolean;
  /** The pairs SettlX stamps, from the deal-engine's own configuration (RAILS_<NET>_COSIGNER, _COLD, _NEXT_*). */
  expected: ExpectedKeys;
  vaults: VaultFact[];
  retired: { address: string; balance: bigint; keyOwners: string[] }[];
  legacyTreasuryBalance: bigint;
  /** R-08: legacy contracts that must be paused. */
  legacyPaused: { what: string; address: string; paused: boolean }[];
  governanceKeyInEnv: boolean;
  /** Contracts that must point at the registry (Sepolia escrow and payout). */
  wiring: { what: string; actual: string; expected: string }[];
  maxPayout?: bigint; hotCeiling?: bigint;
  /** Optional checks skipped because their variable is unset: printed, not failing. */
  notChecked: string[];
  /** Open item 5: what the admin really is (Sepolia: CUSTODY_ADMIN; Stellar: the registry's own admin()). */
  adminMultisig: AdminMultisigFact;
  /** Keys the platform holds or stamps: none may own the admin Safe or sign for the admin account. */
  platformKeys: { label: string; key: string }[];
}

export type AdminMultisigFact =
  | {
      kind: 'evm'; address: string;
      /** eth_getCode: none (an EOA), delegated (an EOA with an EIP-7702 delegation), or contract. */
      code: 'none' | 'delegated' | 'contract';
      /**
       * getThreshold(), getOwners() and the first page of getModulesPaginated
       * (moreModules: the page did not reach the end); null when there is no
       * contract or the calls revert (not a Safe).
       */
      safe: { threshold: number; owners: string[]; modules: string[]; moreModules: boolean } | null;
      /** CUSTODY_MIN_SAFE_THRESHOLD. */
      minThreshold: number;
      /**
       * What the code and storage say of it as a Safe proxy; absent when there
       * is no contract. `singleton` is storage slot 0 as an address, or the
       * raw word when it is none; `guard` and `fallbackHandler` likewise.
       */
      proxy?: {
        /** The listed proxy factories (CUSTODY_SAFE_PROXY_FACTORIES) that have code on this chain. */
        factories: string[];
        /** The first of them that deploys, for `singleton`, exactly the admin's runtime code; null when none does. */
        matchedFactory: string | null;
        singleton: string; singletonHasCode: boolean; guard: string; fallbackHandler: string;
        /** CUSTODY_SAFE_SINGLETONS and CUSTODY_SAFE_FALLBACK_HANDLERS, as checked. */
        knownSingletons: string[]; knownFallbackHandlers: string[];
      };
    }
  | {
      kind: 'stellar'; address: string;
      /** Horizon's thresholds and signers (the master key among them); null with `why` when it is no classic account. */
      account: { thresholds: { low: number; med: number; high: number }; signers: StellarSigner[] } | null;
      why?: string;
    };

/**
 * A signer of a Stellar account. `type` is Horizon's (ed25519_public_key,
 * sha256_hash, preauth_tx, ed25519_signed_payload). `signsAs`: the ed25519 key
 * a signed-payload signer embeds.
 */
export interface StellarSigner { key: string; weight: number; type: string; signsAs?: string }

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const distinct = (xs: string[]) => [...new Map(xs.map((x) => [x.toLowerCase(), x])).values()];

/**
 * Open item 2: a guardian keeps its veto until its removal is final, so the
 * removal must outlast a planted guardian's seniority (one registry delay)
 * plus its rescue (one more). 14 days on an acceptance run; three registry
 * delays when a rehearsal floor is honoured.
 */
function guardianRemovalFloor(f: CustodyFacts): number {
  const thrice = 3 * f.registryDelay;
  return f.minDelayOverride?.testnet ? thrice : Math.max(GUARDIAN_REMOVAL_FLOOR, thrice);
}

/**
 * Open item 5: the admin really is a multisig, and no key the platform holds
 * or stamps can sign for it.
 *   Sepolia: CUSTODY_ADMIN has code that is not an EIP-7702 delegation,
 *     answers getThreshold() >= CUSTODY_MIN_SAFE_THRESHOLD and getOwners()
 *     with at least threshold + 1 owners (one key may be lost), and has no
 *     module enabled (a module executes without the owners' signatures).
 *   Stellar: the registry's admin is a classic account whose medium threshold
 *     (what Soroban auth needs) is above 0, which no single signer (the master
 *     key included) reaches alone, and which the signers together reach even
 *     without the heaviest one; at least two signers; and a high threshold (what changes the signers) not
 *     below the medium one. Only ed25519 key signers count: any other signer
 *     (hash-x, pre-authorized transaction, signed payload) is a finding. A
 *     signer of weight 0 cannot sign, so it is ignored.
 */
function adminMultisigFindings(f: CustodyFacts): string[] {
  const out: string[] = [];
  const n = f.network;
  const m = f.adminMultisig;
  const platform = (k: string) => f.platformKeys.find((p) => same(p.key, k));
  if (m.kind === 'evm') {
    const a = m.address;
    if (m.code === 'none') return [`${n}: admin ${a} has no code: an externally owned key, not a Safe multisig`];
    if (m.code === 'delegated') return [`${n}: admin ${a} is an externally owned key delegating its code (EIP-7702), not a Safe multisig`];
    const x = m.proxy;
    if (x) {
      if (x.factories.length === 0) {
        out.push(`${n}: none of the Safe proxy factories (CUSTODY_SAFE_PROXY_FACTORIES) has code on this chain, so admin ${a}'s code cannot be compared with a Safe proxy`);
      } else if (!x.matchedFactory) {
        out.push(`${n}: admin ${a} code matches no Safe proxy factory's proxy for singleton ${x.singleton} (CUSTODY_SAFE_PROXY_FACTORIES): a contract that only answers the Safe's views, or a proxy with a path of its own, can be held by one key`);
      }
      if (!x.knownSingletons.some((s) => same(s, x.singleton))) {
        out.push(`${n}: admin ${a} runs singleton ${x.singleton} (storage slot 0), not a known Safe singleton (CUSTODY_SAFE_SINGLETONS): a modified singleton may accept one signature`);
      }
      if (ethers.isAddress(x.singleton) && !x.singletonHasCode) out.push(`${n}: admin ${a} singleton ${x.singleton} has no code`);
      if (!/^0x0*$/.test(x.guard)) out.push(`${n}: admin Safe ${a} has a guard set (${x.guard}): a guard contract sees, and can refuse, every transaction the owners sign`);
      if (!/^0x0*$/.test(x.fallbackHandler) && !x.knownFallbackHandlers.some((h) => same(h, x.fallbackHandler))) {
        out.push(`${n}: admin Safe ${a} fallback handler ${x.fallbackHandler} is not a known Safe handler (CUSTODY_SAFE_FALLBACK_HANDLERS): it answers every call the Safe does not`);
      }
    }
    if (!m.safe) return [...out, `${n}: admin ${a} is not a Safe multisig (getThreshold/getOwners/getModulesPaginated revert)`];
    const { threshold, owners, modules, moreModules } = m.safe;
    if (threshold < m.minThreshold) out.push(`${n}: admin Safe ${a} threshold ${threshold} < ${m.minThreshold} (CUSTODY_MIN_SAFE_THRESHOLD)`);
    if (owners.length < threshold + 1) out.push(`${n}: admin Safe ${a} has ${owners.length} owner(s); at least threshold + 1 (${threshold + 1}) required`);
    if (modules.length) out.push(`${n}: admin Safe ${a} has module(s) ${modules.join(', ')} enabled: they act without the owners`);
    if (moreModules) out.push(`${n}: admin Safe ${a} has more than ${SAFE_MODULE_PAGE} modules (getModulesPaginated did not reach the end)`);
    for (const o of owners) {
      const p = platform(o);
      if (p) out.push(`${n}: admin Safe ${a} owner ${o} is the ${p.label}`);
    }
    return out;
  }
  const a = m.address;
  if (!m.account) return [`${n}: admin ${a} is not a classic multisig account: ${m.why ?? 'unknown'}`];
  const { med, high } = m.account.thresholds;
  const live = m.account.signers.filter((s) => s.weight > 0);
  const signers = live.filter((s) => s.type === 'ed25519_public_key');
  for (const s of live) {
    if (s.type !== 'ed25519_public_key') out.push(`${n}: admin account ${a} has a non-key signer ${s.key} (${s.type}, weight ${s.weight}); only ed25519 keys may sign for the admin`);
  }
  if (med <= 0) out.push(`${n}: admin account ${a} medium threshold is ${med}; it must be above 0`);
  else {
    for (const s of signers) {
      if (s.weight >= med) out.push(`${n}: admin account ${a} signer ${s.key}${same(s.key, a) ? ' (the master key)' : ''} has weight ${s.weight}, alone reaching the medium threshold ${med}`);
    }
    const total = signers.reduce((t, s) => t + s.weight, 0);
    if (total < med) out.push(`${n}: admin account ${a} signers' total weight ${total} does not reach the medium threshold ${med}`);
    else if (signers.length) {
      // Like the Safe's threshold + 1 owners: one key may be lost, even the heaviest, and the admin can still act.
      const heaviest = Math.max(...signers.map((s) => s.weight));
      if (total - heaviest < med) {
        out.push(`${n}: admin account ${a} signers' total weight ${total} less the heaviest signer's ${heaviest} is ${total - heaviest}, below the medium threshold ${med}: one lost key locks the admin; at least three weight-1 signers at 2-of-3`);
      }
    }
  }
  if (high < med) out.push(`${n}: admin account ${a} high threshold ${high} is below its medium threshold ${med}: fewer signers can change the signers than can act as admin`);
  if (signers.length < 2) out.push(`${n}: admin account ${a} has ${signers.length} signer(s) of weight > 0; at least 3 required (2-of-3)`);
  for (const s of live) {
    const p = platform(s.signsAs ?? s.key);
    if (p) out.push(`${n}: admin account ${a} signer ${s.key}${s.signsAs ? ` (a signed payload of ${s.signsAs})` : ''} is the ${p.label}`);
  }
  return out;
}

/** Every custody invariant as a sentence when it fails. Empty: all hold. */
export function evaluate(f: CustodyFacts): string[] {
  const out: string[] = [];
  const n = f.network;
  const o = f.minDelayOverride;
  if (o && !o.testnet) out.push(`${n}: CUSTODY_MIN_DELAY_SECS is set but ${n}'s chain is not a test network; ignored`);
  const floor = o?.testnet ? o.secs : Math.max(f.requiredDelay, DAY);

  // R-03: delays.
  if (f.registryDelay < floor) out.push(`${n}: registry delay ${f.registryDelay}s < ${floor}s`);
  const removalFloor = guardianRemovalFloor(f);
  if (f.guardianRemovalDelay < removalFloor) out.push(`${n}: guardian-removal delay ${f.guardianRemovalDelay}s < ${removalFloor}s`);

  // R-01: the multisig administers every contract, and nothing else does.
  if (f.admins.length === 0) out.push(`${n}: no contract's admin was checked`);
  for (const a of f.admins) {
    if (!a.holders.some((h) => same(h, f.expectedAdmin))) out.push(`${n}: ${f.expectedAdmin} is not admin of the ${a.contract}`);
    const others = a.holders.filter((h) => !same(h, f.expectedAdmin));
    if (others.length) out.push(`${n}: ${a.contract} admin is also held by ${others.join(', ')}; only ${f.expectedAdmin} may be admin`);
    if (others.some((h) => f.operatorKeys.some((k) => same(k, h)))) out.push(`${n}: the operator key holds an admin role on the ${a.contract}`);
  }
  out.push(...adminMultisigFindings(f));
  if (f.operatorHasFactoryRole) out.push(`${n}: the operator key holds the registry's FACTORY_ROLE`);
  for (const h of f.roleHits) out.push(`${n}: ${h.label} ${h.who} holds ${h.role} on the ${h.contract}`);

  // The stamped pair.
  if (same(f.cosigner, f.cold)) out.push(`${n}: the co-signer and the cold key are the same key`);
  if (!f.cosignerProtected) out.push(`${n}: co-signer ${f.cosigner} is not protected on the registry`);
  if (!f.coldProtected) out.push(`${n}: cold key ${f.cold} is not protected on the registry`);
  // I-1: the pair the chain stamps is whatever the multisig last set; SettlX's own pair is the configuration's.
  if (!isSettlxPair(f.expected, f.cosigner, f.cold)) {
    const vars = keyVars(n);
    out.push(`${n}: the ${n === 'stellar-testnet' ? 'registry' : 'factory'} stamps (${f.cosigner}, ${f.cold}), not SettlX's pair ${describeExpected(f.expected)} (${vars.cosigner}, ${vars.cold}): the multisig changed the keys; every vault built since carries them (runbook §8, KeysChanged / keys)`);
  }

  // R-05: guardians, off this host and distinct from every other role.
  const adminKeys = [f.expectedAdmin, ...f.admins.flatMap((a) => a.holders)];
  for (const g of f.guardians) {
    if (!g.guardian) out.push(`${n}: ${g.address} is configured as a guardian but holds no guardian role`);
    if (same(g.address, f.cosigner)) out.push(`${n}: guardian ${g.address} is the co-signer`);
    if (same(g.address, f.cold)) out.push(`${n}: guardian ${g.address} is the cold key`);
    if (adminKeys.some((k) => same(k, g.address))) out.push(`${n}: guardian ${g.address} is the admin`);
    if (f.operatorKeys.some((k) => same(k, g.address))) out.push(`${n}: guardian ${g.address} is an operator key`);
  }
  const guardians = distinct(f.guardians.filter((g) => g.guardian).map((g) => g.address)).length;
  const seniors = distinct(f.guardians.filter((g) => g.guardian && g.senior).map((g) => g.address)).length;
  if (guardians < 2) out.push(`${n}: ${guardians} guardian(s); at least 2 required`);
  if (seniors < 2) out.push(`${n}: ${seniors} senior guardian(s); at least 2 required`);

  // R-01, R-03: every live vault.
  const live = f.vaults.filter((x) => x.status !== 'RETIRED');
  if (live.length === 0) out.push(`${n}: no live vault to check; the reserves are not in custody v2 vaults`);
  for (const v of live) {
    const owner0 = v.owners[0] ?? '';
    if (v.delay < floor) out.push(`${n}: vault ${v.address} delay ${v.delay}s < ${floor}s`);
    if (v.keyOwners.length !== 1) out.push(`${n}: vault ${v.address} has ${v.keyOwners.length} keys in the database (exactly 1, owner 0's)`);
    for (const k of v.keyOwners) {
      if (!same(k, owner0)) out.push(`${n}: vault ${v.address} holds a key for ${k} in the database; only owner 0 (${owner0}) may be kept here`);
    }
    if (!same(owner0, v.dbOwner0)) out.push(`${n}: vault ${v.address} owner 0 is not the key the database holds`);
    if (!same(v.owners[1] ?? '', f.cosigner)) out.push(`${n}: vault ${v.address} owner 1 is not the co-signer`);
    if (!same(v.owners[2] ?? '', f.cold)) out.push(`${n}: vault ${v.address} owner 2 is not the cold key`);
    if (!isSettlxPair(f.expected, v.owners[1] ?? '', v.owners[2] ?? '')) {
      out.push(`${n}: vault ${v.address} (${v.status}) carries stamped keys that are not SettlX's (${v.owners[1] ?? '?'}, ${v.owners[2] ?? '?'}): the multisig changed the keys`);
    }
    if (v.owners.length !== 3) out.push(`${n}: vault ${v.address} has ${v.owners.length} owners (exactly 3)`);
    if (!v.registryBuilt) out.push(`${n}: vault ${v.address} was not built by the registry`);
    if (v.healthyOwners < 3) out.push(`${n}: vault ${v.address} has ${v.healthyOwners} healthy owner(s); an owner key is declared compromised`);
    if (!v.listed && v.status === 'ACTIVE') out.push(`${n}: vault ${v.address} is ACTIVE but not listed`);
  }

  // R-01, R-04, R-08: what the migration leaves behind.
  const legacyRows = f.retired.reduce((s, r) => s + r.keyOwners.length, 0);
  if (legacyRows > 0) out.push(`${n}: ${legacyRows} legacy vault key row(s) still in the database (retired vaults)`);
  for (const r of f.retired) if (r.balance > 0n) out.push(`${n}: retired vault ${r.address} still holds ${r.balance}`);
  if (f.legacyTreasuryBalance > 0n) out.push(`${n}: legacy Treasury still holds ${f.legacyTreasuryBalance}`);
  for (const p of f.legacyPaused) if (!p.paused) out.push(`${n}: ${p.what} ${p.address} is not paused (R-08)`);
  if (f.governanceKeyInEnv) out.push(`${n}: RAILS_SEPOLIA_GOVERNANCE_KEY (the old governance key) is still in the environment`);

  // O-04 and the audit's live check: the money paths go through the registry.
  for (const w of f.wiring) if (!same(w.actual, w.expected)) out.push(`${n}: ${w.what} is ${w.actual}, expected ${w.expected}`);

  // R-05: the payout cap caps something.
  if (f.maxPayout !== undefined) {
    if (f.hotCeiling === undefined) out.push(`${n}: the hot ceiling is not configured, so maxPayout ${f.maxPayout} cannot be checked`);
    else if (f.maxPayout > f.hotCeiling) out.push(`${n}: maxPayout ${f.maxPayout} exceeds the hot ceiling ${f.hotCeiling}`);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading the facts. Every value is type-checked: an empty or malformed
// answer throws, so it can never pass as "false" or "0".
// ---------------------------------------------------------------------------

function bool(v: unknown, what: string): boolean {
  if (typeof v !== 'boolean') throw new Error(`${what}: expected a boolean, got ${String(v)}`);
  return v;
}
function num(v: unknown, what: string): number {
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  throw new Error(`${what}: expected a number, got ${String(v)}`);
}
function big(v: unknown, what: string): bigint {
  if (typeof v === 'bigint') return v;
  throw new Error(`${what}: expected a bigint, got ${String(v)}`);
}
function str(v: unknown, what: string): string {
  if (typeof v !== 'string' || !v) throw new Error(`${what}: expected an address, got ${String(v)}`);
  return v;
}
function bytes32(v: unknown, what: string): string {
  const s = str(v, what);
  if (!/^0x[0-9a-fA-F]{64}$/.test(s)) throw new Error(`${what}: expected a bytes32 role id, got ${s}`);
  return s;
}
function strs(v: unknown, what: string): string[] {
  if (!Array.isArray(v)) throw new Error(`${what}: expected a list, got ${String(v)}`);
  return v.map((x, i) => str(x, `${what}[${i}]`));
}

/** CUSTODY_MIN_DELAY_SECS: unset, or a positive whole number of seconds. */
export function minDelayFromEnv(env: Record<string, string | undefined>): number | undefined {
  const v = env.CUSTODY_MIN_DELAY_SECS;
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`CUSTODY_MIN_DELAY_SECS=${v} is not a delay`);
  return n;
}

/** CUSTODY_MIN_SAFE_THRESHOLD: the admin Safe's least threshold; 2 when unset, never below 2. */
export function minSafeThresholdFromEnv(env: Record<string, string | undefined>): number {
  const v = env.CUSTODY_MIN_SAFE_THRESHOLD;
  if (v === undefined || v === '') return 2;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 2) throw new Error(`CUSTODY_MIN_SAFE_THRESHOLD=${v} is not a threshold of at least 2`);
  return n;
}

/** A comma-separated address list from `env[k]`, or `fallback` when unset or empty; any entry that is not an address is an error. */
function addressesFromEnv(env: Record<string, string | undefined>, k: string, fallback: string[]): string[] {
  const v = env[k];
  if (v === undefined || v.trim() === '') return [...fallback];
  const xs = v.split(',').map((s) => s.trim()).filter(Boolean);
  for (const x of xs) if (!ethers.isAddress(x)) throw new Error(`${k}: ${x} is not an address`);
  return xs;
}
/** CUSTODY_SAFE_PROXY_FACTORIES: the Safe proxy factories whose proxy the admin's code must be; DEFAULT_SAFE_PROXY_FACTORIES when unset. */
export const safeProxyFactoriesFromEnv = (env: Record<string, string | undefined>) => addressesFromEnv(env, 'CUSTODY_SAFE_PROXY_FACTORIES', DEFAULT_SAFE_PROXY_FACTORIES);
/** CUSTODY_SAFE_SINGLETONS: the Safe singletons the admin proxy may run; DEFAULT_SAFE_SINGLETONS when unset. */
export const safeSingletonsFromEnv = (env: Record<string, string | undefined>) => addressesFromEnv(env, 'CUSTODY_SAFE_SINGLETONS', DEFAULT_SAFE_SINGLETONS);
/** CUSTODY_SAFE_FALLBACK_HANDLERS: the fallback handlers the admin Safe may have set; DEFAULT_SAFE_FALLBACK_HANDLERS when unset. */
export const safeFallbackHandlersFromEnv = (env: Record<string, string | undefined>) => addressesFromEnv(env, 'CUSTODY_SAFE_FALLBACK_HANDLERS', DEFAULT_SAFE_FALLBACK_HANDLERS);

/**
 * Every live vault's owner 1 and owner 2. Normally the stamped co-signer and
 * cold key (listed before these, so they keep their own label); during a
 * co-signer or cold-key replacement (runbook §4.9) the old vaults still carry
 * the old pair, and those keys still move money.
 */
function vaultCustodyKeys(vaults: VaultFact[]): { label: string; key: string }[] {
  const out: { label: string; key: string }[] = [];
  for (const v of vaults) {
    if (v.owners[1]) out.push({ label: `co-signer of vault ${v.address}`, key: v.owners[1] });
    if (v.owners[2]) out.push({ label: `cold key of vault ${v.address}`, key: v.owners[2] });
  }
  return out;
}

/** The server keys the database knows (owner 0 of each vault, and every key row), labelled by vault. */
function serverKeys(rows: { address: string; dbOwner0?: string; keyOwners: string[] }[], vaults: VaultFact[]): { label: string; key: string }[] {
  const out: { label: string; key: string }[] = [];
  for (const r of rows) for (const k of [r.dbOwner0 ?? '', ...r.keyOwners]) if (k) out.push({ label: `server key of vault ${r.address}`, key: k });
  for (const v of vaults) if (v.owners[0]) out.push({ label: `server key of vault ${v.address}`, key: v.owners[0] });
  return out;
}

/** A revert, or an answer that does not decode: the contract is not a Safe. Anything else (RPC) is thrown. */
function notASafe(e: unknown): boolean {
  const code = (e as { code?: string })?.code;
  return code === 'CALL_EXCEPTION' || code === 'BAD_DATA';
}

/** eth_getCode, type-checked: 0x-prefixed whole bytes. */
async function codeOf(d: SepoliaCheckDeps, address: string): Promise<string> {
  const raw = await d.codeAt(address);
  if (typeof raw !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(raw)) throw new Error(`getCode(${address}): expected hex bytes, got ${String(raw)}`);
  return raw;
}

/** Hex bytes, type-checked, lower-cased. */
function hexBytes(v: unknown, what: string): string {
  if (typeof v !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(v)) throw new Error(`${what}: expected hex bytes, got ${String(v)}`);
  return v.toLowerCase();
}

/** A storage slot as an address when its upper 12 bytes are zero, else the raw word (never an address, never a known one). */
async function slotAddress(d: SepoliaCheckDeps, address: string, slot: string, what: string): Promise<string> {
  const raw = await d.storageAt(address, slot);
  if (typeof raw !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new Error(`${address} ${what} (storage ${slot}): expected a 32-byte word, got ${String(raw)}`);
  return /^0x0{24}/.test(raw) ? ethers.getAddress(`0x${raw.slice(26)}`) : raw;
}

/** What the admin's code and storage say of it as a Safe proxy (DE:M-5). */
async function safeProxyFact(d: SepoliaCheckDeps, address: string, code: string): Promise<NonNullable<Extract<AdminMultisigFact, { kind: 'evm' }>['proxy']>> {
  const singleton = await slotAddress(d, address, ethers.toBeHex(0, 32), 'singleton');
  // What each listed factory would deploy for this singleton: its creation code with the singleton as the
  // constructor argument, run as a contract creation (eth_call with no `to`), returns the runtime code.
  const factories: string[] = [];
  let matchedFactory: string | null = null;
  for (const f of d.config.safeProxyFactories) {
    if ((await codeOf(d, f)) === '0x') continue;
    factories.push(f);
    if (matchedFactory || !ethers.isAddress(singleton)) continue;
    const creation = hexBytes(await d.proxyCreationCode(f), `${f}.proxyCreationCode`);
    const arg = ethers.AbiCoder.defaultAbiCoder().encode(['address'], [singleton]).slice(2);
    const runtime = hexBytes(await d.simulateCreation(creation + arg), `eth_call creating ${f}'s proxy`);
    if (runtime === code.toLowerCase()) matchedFactory = f;
  }
  return {
    factories, matchedFactory,
    singleton,
    singletonHasCode: ethers.isAddress(singleton) && (await codeOf(d, singleton)) !== '0x',
    guard: await slotAddress(d, address, SAFE_GUARD_SLOT, 'guard'),
    fallbackHandler: await slotAddress(d, address, SAFE_FALLBACK_HANDLER_SLOT, 'fallback handler'),
    knownSingletons: d.config.safeSingletons, knownFallbackHandlers: d.config.safeFallbackHandlers,
  };
}

async function evmAdminFact(d: SepoliaCheckDeps, address: string): Promise<AdminMultisigFact> {
  const raw = await codeOf(d, address);
  const minThreshold = d.config.minSafeThreshold;
  const base = { kind: 'evm' as const, address, minThreshold };
  if (raw === '0x') return { ...base, code: 'none', safe: null };
  // EIP-7702: an EOA's code is 0xef0100 || delegate; its own key still signs anything.
  if (/^0xef0100[0-9a-f]{40}$/i.test(raw)) return { ...base, code: 'delegated', safe: null };
  const proxy = await safeProxyFact(d, address, raw);
  const s = d.safeAt(address);
  try {
    const threshold = num(await s.getThreshold(), `${address}.getThreshold`);
    const owners = strs(await s.getOwners(), `${address}.getOwners`);
    const page = await s.getModulesPaginated(SAFE_SENTINEL, SAFE_MODULE_PAGE);
    if (!Array.isArray(page) || page.length < 2) throw new Error(`${address}.getModulesPaginated: expected (modules, next), got ${String(page)}`);
    const modules = strs(page[0], `${address}.getModulesPaginated`);
    const next = str(page[1], `${address}.getModulesPaginated next`);
    // The page ends at the sentinel (Safe 1.3 and 1.4) or the zero address.
    const moreModules = !same(next, SAFE_SENTINEL) && !same(next, ethers.ZeroAddress);
    return { ...base, code: 'contract', proxy, safe: { threshold, owners, modules, moreModules } };
  } catch (e) {
    if (notASafe(e)) return { ...base, code: 'contract', proxy, safe: null };
    throw e;
  }
}

/** Horizon's signer types by StrKey prefix, for a signer whose type Horizon leaves out. */
const SIGNER_TYPES: Record<string, string> = { G: 'ed25519_public_key', X: 'sha256_hash', T: 'preauth_tx', P: 'ed25519_signed_payload' };

async function stellarAdminFact(d: StellarCheckDeps, address: string): Promise<AdminMultisigFact> {
  const base = { kind: 'stellar' as const, address };
  if (StrKey.isValidContract(address)) return { ...base, account: null, why: 'it is a contract, whose signers Horizon cannot show' };
  if (!StrKey.isValidEd25519PublicKey(address)) return { ...base, account: null, why: 'not an account id' };
  let raw: any;
  try {
    raw = await d.account(address);
  } catch (e) {
    if (e instanceof NotFoundError) return { ...base, account: null, why: 'Horizon has no such account' };
    throw e;
  }
  const where = `horizon account ${address}`;
  const t = raw?.thresholds;
  if (!t || typeof t !== 'object') throw new Error(`${where}: expected thresholds, got ${String(t)}`);
  const int = (v: unknown, what: string) => {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0) throw new Error(`${what}: expected a weight, got ${String(v)}`);
    return v;
  };
  if (!Array.isArray(raw.signers)) throw new Error(`${where}.signers: expected a list, got ${String(raw.signers)}`);
  const signer = (x: any, i: number): StellarSigner => {
    const at = `${where}.signers[${i}]`;
    const key = str(x?.key, `${at}.key`);
    const weight = int(x?.weight, `${at}.weight`);
    if (x?.type !== undefined && typeof x.type !== 'string') throw new Error(`${at}.type: expected a signer type, got ${String(x.type)}`);
    const type: string = x?.type ?? SIGNER_TYPES[key[0]] ?? 'unknown';
    if (type === 'ed25519_public_key' && !StrKey.isValidEd25519PublicKey(key)) throw new Error(`${at}: ${key} is typed ed25519_public_key but is no G key`);
    if (type !== 'ed25519_signed_payload') return { key, weight, type };
    if (!StrKey.isValidSignedPayload(key)) throw new Error(`${at}: ${key} is typed ed25519_signed_payload but is no P key`);
    // A signed payload is the signer's ed25519 key (32 bytes), then the payload.
    return { key, weight, type, signsAs: StrKey.encodeEd25519PublicKey(StrKey.decodeSignedPayload(key).subarray(0, 32)) };
  };
  return {
    ...base,
    account: {
      thresholds: { low: int(t.low_threshold, `${where}.low_threshold`), med: int(t.med_threshold, `${where}.med_threshold`), high: int(t.high_threshold, `${where}.high_threshold`) },
      signers: raw.signers.map(signer),
    },
  };
}

/** What the check needs from the database. */
export interface CustodyRepo {
  railVaults(network: string): Promise<{ id: string; address: string; status: string; owners: unknown }[]>;
  railVaultKeyOwners(vaultId: string): Promise<string[]>;
}

type Read<A extends unknown[] = any[]> = (...a: A) => Promise<unknown>;
interface Access { hasRole: Read<[string, string]> }

export interface SepoliaCheckDeps {
  /** The chain being checked; Sepolia when unset. */
  network?: string;
  operator: string;
  registryAddress: string;
  /** eth_chainId (bigint or hex), read only when a rehearsal floor is asked for. */
  chainId(): Promise<unknown>;
  config: {
    admin: string; guardians: string[];
    /** CUSTODY_FORBIDDEN_ADDRESSES: must hold no role on any v2 contract. */
    forbidden: string[];
    legacyTreasury?: string;
    /** Whether this chain has legacy (pre-custody v2) contracts to report on: Sepolia only. Unset: true. */
    legacy?: boolean;
    /** R-08: legacy contracts that must be paused and free of forbidden roles; address undefined when its variable is unset. */
    legacyPausable: { what: string; env: string; kind: 'escrow' | 'payout'; address?: string }[];
    /** In whole tokens, as RAILS_SEPOLIA_HOT_CEILING. */
    hotCeiling?: string;
    governanceKeyInEnv: boolean; requiredDelay: number;
    minDelay?: number;
    /** CUSTODY_MIN_SAFE_THRESHOLD (default 2). */
    minSafeThreshold: number;
    /** CUSTODY_SAFE_PROXY_FACTORIES, CUSTODY_SAFE_SINGLETONS and CUSTODY_SAFE_FALLBACK_HANDLERS (defaults: DEFAULT_SAFE_*). */
    safeProxyFactories: string[]; safeSingletons: string[]; safeFallbackHandlers: string[];
    /** RAILS_SEPOLIA_COSIGNER, RAILS_SEPOLIA_COLD (and the _NEXT_ pair): what every vault must carry. */
    expected: ExpectedKeys;
  };
  registry: Access & {
    GUARDIAN_ROLE: Read<[]>; FACTORY_ROLE: Read<[]>; delay: Read<[]>; guardianRemovalDelay: Read<[]>;
    isVault: Read<[string]>; factoryBuilt: Read<[string]>;
    protectedKey: Read<[string]>; isSeniorGuardian: Read<[string]>;
  };
  factory: Access & { CREATOR_ROLE: Read<[]>; cosigner: Read<[]>; cold: Read<[]> };
  escrow: Access & { SWEEPER_ROLE: Read<[]>; PAUSER_ROLE: Read<[]>; registry: Read<[]> };
  payout: Access & { PAYER_ROLE: Read<[]>; FUNDER_ROLE: Read<[]>; PAUSER_ROLE: Read<[]>; guard: Read<[]>; maxPayout: Read<[]> };
  vaultAt(address: string): { owner0: Read<[]>; owner1: Read<[]>; owner2: Read<[]>; delay: Read<[]>; healthyOwners: Read<[]> };
  pausedAt(address: string): Promise<unknown>;
  /** A legacy contract's role id from its own getter (e.g. PAUSER_ROLE()); null when it has no such getter (see legacyRoleId). */
  legacyRoleId(address: string, roleName: string): Promise<unknown>;
  legacyHasRole(address: string, role: string, who: string): Promise<unknown>;
  balanceOf(address: string): Promise<unknown>;
  tokenDecimals(): Promise<unknown>;
  /** eth_getCode. */
  codeAt(address: string): Promise<unknown>;
  /** eth_getStorageAt: the 32-byte word at `slot` (0x-hex). */
  storageAt(address: string, slot: string): Promise<unknown>;
  /** A Safe proxy factory's proxyCreationCode() (bytes). */
  proxyCreationCode(factory: string): Promise<unknown>;
  /** eth_call of a contract creation (no `to`) with `data` as its init code: the runtime code it would deploy. */
  simulateCreation(data: string): Promise<unknown>;
  /** The Safe views at `address` (owners, threshold, modules); a call reverting (CALL_EXCEPTION) or undecodable (BAD_DATA) means "not a Safe". */
  safeAt(address: string): { getThreshold: Read<[]>; getOwners: Read<[]>; getModulesPaginated: Read<[string, number]> };
  repo: CustodyRepo;
}

const ADMIN_ROLE = ethers.ZeroHash;
/** Every role each legacy contract defines (contracts/origin/ in the private blockchain repo). */
const LEGACY_ROLES = {
  escrow: ['DEFAULT_ADMIN_ROLE', 'SWEEPER_ROLE', 'PAUSER_ROLE'],
  payout: ['DEFAULT_ADMIN_ROLE', 'PAYER_ROLE', 'FUNDER_ROLE', 'PAUSER_ROLE'],
  treasury: ['DEFAULT_ADMIN_ROLE', 'EXECUTOR_ROLE', 'PAUSER_ROLE'],
} as const;

/** The database's key rows and the retired vaults, the same on both chains. */
async function vaultRows(repo: CustodyRepo, network: string, balanceOf: (a: string) => Promise<bigint>) {
  const live: { id: string; address: string; status: string; dbOwner0: string; keyOwners: string[] }[] = [];
  const retired: CustodyFacts['retired'] = [];
  for (const row of await repo.railVaults(network)) {
    const keyOwners = strs(await repo.railVaultKeyOwners(row.id), `rail_vault_keys(${row.address})`);
    if (row.status === 'RETIRED') {
      retired.push({ address: row.address, balance: await balanceOf(row.address), keyOwners });
      continue;
    }
    live.push({ id: row.id, address: row.address, status: row.status, dbOwner0: String((row.owners as string[] | null)?.[0] ?? ''), keyOwners });
  }
  return { live, retired };
}

export async function sepoliaFacts(d: SepoliaCheckDeps): Promise<CustodyFacts> {
  const network = d.network ?? 'ethereum-sepolia';
  const c = d.config;
  const cosigner = str(await d.factory.cosigner(), 'factory.cosigner');
  const cold = str(await d.factory.cold(), 'factory.cold');
  const role = async (get: Read<[]>, what: string) => str(await get(), what);

  // Every role that exists on each contract's ABI, by name.
  const contracts: [string, Access, [string, string][]][] = [
    ['registry', d.registry, [['DEFAULT_ADMIN_ROLE', ADMIN_ROLE],
      ['FACTORY_ROLE', await role(d.registry.FACTORY_ROLE, 'registry.FACTORY_ROLE')],
      ['GUARDIAN_ROLE', await role(d.registry.GUARDIAN_ROLE, 'registry.GUARDIAN_ROLE')]]],
    ['factory', d.factory, [['DEFAULT_ADMIN_ROLE', ADMIN_ROLE], ['CREATOR_ROLE', await role(d.factory.CREATOR_ROLE, 'factory.CREATOR_ROLE')]]],
    ['escrow', d.escrow, [['DEFAULT_ADMIN_ROLE', ADMIN_ROLE],
      ['SWEEPER_ROLE', await role(d.escrow.SWEEPER_ROLE, 'escrow.SWEEPER_ROLE')],
      ['PAUSER_ROLE', await role(d.escrow.PAUSER_ROLE, 'escrow.PAUSER_ROLE')]]],
    ['payout', d.payout, [['DEFAULT_ADMIN_ROLE', ADMIN_ROLE],
      ['PAYER_ROLE', await role(d.payout.PAYER_ROLE, 'payout.PAYER_ROLE')],
      ['FUNDER_ROLE', await role(d.payout.FUNDER_ROLE, 'payout.FUNDER_ROLE')],
      ['PAUSER_ROLE', await role(d.payout.PAUSER_ROLE, 'payout.PAUSER_ROLE')]]],
  ];
  const has = async (contract: string, a: Access, roleName: string, id: string, who: string) =>
    bool(await a.hasRole(id, who), `${contract}.hasRole(${roleName}, ${who})`);

  // Admin, per contract: every key the check knows of is asked.
  const candidates = distinct([c.admin, d.operator, ...c.forbidden, ...c.guardians, cosigner, cold].filter(Boolean));
  const admins: CustodyFacts['admins'] = [];
  for (const [name, a] of contracts) {
    const holders: string[] = [];
    for (const who of candidates) if (await has(name, a, 'DEFAULT_ADMIN_ROLE', ADMIN_ROLE, who)) holders.push(who);
    admins.push({ contract: name, holders });
  }

  const roleHits: RoleHit[] = [];
  // Forbidden addresses: no role at all.
  for (const who of distinct(c.forbidden)) {
    for (const [name, a, roles] of contracts) {
      for (const [roleName, id] of roles) if (await has(name, a, roleName, id, who)) roleHits.push({ who, label: 'forbidden address', contract: name, role: roleName });
    }
  }
  // Known keys that are not guardians, whatever CUSTODY_GUARDIANS says.
  const guardianRole = contracts[0][2][2][1];
  const known: [string, string][] = [['operator key', d.operator], ['co-signer', cosigner], ['cold key', cold], ['admin', c.admin]];
  for (const [label, who] of known) {
    if (await has('registry', d.registry, 'GUARDIAN_ROLE', guardianRole, who)) roleHits.push({ who, label, contract: 'registry', role: 'GUARDIAN_ROLE' });
  }
  const operatorHasFactoryRole = await has('registry', d.registry, 'FACTORY_ROLE', contracts[0][2][1][1], d.operator);

  const guardians: GuardianFact[] = [];
  for (const g of c.guardians) {
    guardians.push({
      address: g,
      guardian: await has('registry', d.registry, 'GUARDIAN_ROLE', guardianRole, g),
      senior: bool(await d.registry.isSeniorGuardian(g), `registry.isSeniorGuardian(${g})`),
    });
  }

  const rows = await vaultRows(d.repo, network, async (x) => big(await d.balanceOf(x), `balanceOf(${x})`));
  const vaults: VaultFact[] = [];
  for (const row of rows.live) {
    const v = d.vaultAt(row.address);
    vaults.push({
      address: row.address, status: row.status, dbOwner0: row.dbOwner0, keyOwners: row.keyOwners,
      owners: [str(await v.owner0(), `${row.address}.owner0`), str(await v.owner1(), `${row.address}.owner1`), str(await v.owner2(), `${row.address}.owner2`)],
      delay: num(await v.delay(), `${row.address}.delay`),
      listed: bool(await d.registry.isVault(row.address), `registry.isVault(${row.address})`),
      registryBuilt: bool(await d.registry.factoryBuilt(row.address), `registry.factoryBuilt(${row.address})`),
      healthyOwners: num(await v.healthyOwners(), `${row.address}.healthyOwners`),
    });
  }

  const notChecked: string[] = [];
  if (c.forbidden.length === 0) notChecked.push('forbidden addresses hold no role (CUSTODY_FORBIDDEN_ADDRESSES unset)');
  if (c.legacy !== false && !c.legacyTreasury) notChecked.push('legacy Treasury is empty and holds no forbidden role (RAILS_SEPOLIA_LEGACY_TREASURY unset)');
  const legacyPaused: CustodyFacts['legacyPaused'] = [];
  for (const p of c.legacyPausable) {
    if (!p.address) { notChecked.push(`${p.what} is paused and holds no forbidden role (${p.env} unset)`); continue; }
    legacyPaused.push({ what: p.what, address: p.address, paused: bool(await d.pausedAt(p.address), `${p.what}.paused`) });
  }

  // R-08: renouncing admin leaves PAUSER (unpause), SWEEPER, PAYER, FUNDER and EXECUTOR in place.
  const legacy: { what: string; kind: keyof typeof LEGACY_ROLES; address: string }[] = [
    ...c.legacyPausable.flatMap((p) => (p.address ? [{ what: p.what, kind: p.kind, address: p.address }] : [])),
    ...(c.legacyTreasury ? [{ what: 'legacy Treasury', kind: 'treasury' as const, address: c.legacyTreasury }] : []),
  ];
  const forbidden = distinct(c.forbidden);
  if (forbidden.length) {
    for (const l of legacy) {
      const where = `${l.what} ${l.address}`;
      for (const roleName of LEGACY_ROLES[l.kind]) {
        const raw = await d.legacyRoleId(l.address, roleName);
        if (raw === null) { notChecked.push(`${where}: ${roleName} (the contract has no ${roleName}() getter)`); continue; }
        const id = bytes32(raw, `${where}.${roleName}`);
        for (const who of forbidden) {
          if (bool(await d.legacyHasRole(l.address, id, who), `${where}.hasRole(${roleName}, ${who})`)) {
            roleHits.push({ who, label: 'forbidden address', contract: where, role: roleName });
          }
        }
      }
    }
  }

  let minDelayOverride: CustodyFacts['minDelayOverride'];
  if (c.minDelay !== undefined) {
    const raw = await d.chainId();
    if (typeof raw !== 'bigint' && typeof raw !== 'string') throw new Error(`eth_chainId: expected a chain id, got ${String(raw)}`);
    minDelayOverride = { secs: c.minDelay, testnet: EVM_TEST_CHAINS.includes(BigInt(raw)) };
  }

  const decimals = num(await d.tokenDecimals(), 'token.decimals');
  return {
    network, requiredDelay: c.requiredDelay, minDelayOverride, registryDelay: num(await d.registry.delay(), 'registry.delay'),
    guardianRemovalDelay: num(await d.registry.guardianRemovalDelay(), 'registry.guardianRemovalDelay'),
    admins, expectedAdmin: c.admin, operatorKeys: [d.operator], operatorHasFactoryRole,
    guardians, roleHits, cosigner, cold,
    cosignerProtected: bool(await d.registry.protectedKey(cosigner), 'registry.protectedKey(cosigner)'),
    coldProtected: bool(await d.registry.protectedKey(cold), 'registry.protectedKey(cold)'),
    expected: c.expected,
    vaults, retired: rows.retired,
    legacyTreasuryBalance: c.legacyTreasury ? big(await d.balanceOf(c.legacyTreasury), 'legacy Treasury balance') : 0n,
    legacyPaused,
    governanceKeyInEnv: c.governanceKeyInEnv,
    wiring: [
      { what: 'escrow registry', actual: str(await d.escrow.registry(), 'escrow.registry'), expected: d.registryAddress },
      { what: 'payout guard', actual: str(await d.payout.guard(), 'payout.guard'), expected: d.registryAddress },
    ],
    maxPayout: big(await d.payout.maxPayout(), 'payout.maxPayout'),
    hotCeiling: c.hotCeiling ? ethers.parseUnits(c.hotCeiling, decimals) : undefined,
    notChecked,
    adminMultisig: await evmAdminFact(d, c.admin),
    // The operator is the only hot key on Sepolia: the hot float sits in the payout contract it drives.
    platformKeys: [
      { label: 'operator key', key: d.operator }, { label: 'co-signer', key: cosigner }, { label: 'cold key', key: cold },
      ...forbidden.map((key) => ({ label: 'forbidden address', key })),
      ...serverKeys([...rows.live, ...rows.retired], vaults),
      ...vaultCustodyKeys(vaults),
    ],
  };
}

export interface StellarCheckDeps {
  /** readContract, bound to the rail. */
  read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown>;
  registry: string;
  /** The keys the deal-engine host holds: sponsor (vault creator), hot wallet, fee account. */
  operatorKeys: string[];
  /** The rail's passphrase is the Stellar testnet's. */
  testnet: boolean;
  /** `expected`: RAILS_STELLAR_COSIGNER, RAILS_STELLAR_COLD (and the _NEXT_ pair): what every vault must carry. */
  config: { admin: string; guardians: string[]; requiredDelay: number; minDelay?: number; expected: ExpectedKeys };
  /** A retired vault's balance: a contract's token balance, or a classic account's (0 once merged). */
  balanceOf(address: string): Promise<bigint>;
  /** Horizon's account record (loadAccount): thresholds and signers. NotFoundError when there is none. */
  account(address: string): Promise<unknown>;
  repo: CustodyRepo;
}

export async function stellarFacts(d: StellarCheckDeps): Promise<CustodyFacts> {
  const network = 'stellar-testnet';
  const reg = (fn: string, args: xdr.ScVal[] = []) => d.read(d.registry, fn, args);
  const a = (s: string) => new Address(s).toScVal();
  const keys = strs(await reg('keys'), 'registry.keys');
  if (keys.length !== 2) throw new Error(`registry.keys: expected (cosigner, cold), got ${keys.length} values`);
  const [cosigner, cold] = keys;
  const admin = str(await reg('admin'), 'registry.admin');
  const isGuardian = async (who: string) => bool(await reg('is_guardian', [a(who)]), `registry.is_guardian(${who})`);

  const guardians: GuardianFact[] = [];
  for (const g of d.config.guardians) {
    guardians.push({
      address: g,
      guardian: await isGuardian(g),
      senior: bool(await reg('is_senior_guardian', [a(g)]), `registry.is_senior_guardian(${g})`),
    });
  }

  // Known keys that are not guardians, whatever CUSTODY_STELLAR_GUARDIANS says.
  const roleHits: RoleHit[] = [];
  const known: [string, string][] = [
    ...d.operatorKeys.map((k): [string, string] => ['operator key', k]),
    ['co-signer', cosigner], ['cold key', cold], ['admin', d.config.admin], ['admin', admin],
  ];
  const asked = new Set<string>();
  for (const [label, who] of known) {
    if (asked.has(who)) continue;
    asked.add(who);
    if (await isGuardian(who)) roleHits.push({ who, label, contract: 'registry', role: 'the guardian role' });
  }

  const rows = await vaultRows(d.repo, network, d.balanceOf);
  const vaults: VaultFact[] = [];
  for (const row of rows.live) {
    const at = (fn: string) => d.read(row.address, fn, []);
    vaults.push({
      address: row.address, status: row.status, dbOwner0: row.dbOwner0, keyOwners: row.keyOwners,
      owners: strs(await at('owners'), `${row.address}.owners`),
      delay: num(await at('delay'), `${row.address}.delay`),
      listed: bool(await reg('is_vault', [a(row.address)]), `registry.is_vault(${row.address})`),
      registryBuilt: bool(await reg('from_registry', [a(row.address)]), `registry.from_registry(${row.address})`),
      healthyOwners: num(await at('healthy_owners'), `${row.address}.healthy_owners`),
    });
  }

  return {
    network, requiredDelay: d.config.requiredDelay, registryDelay: num(await reg('delay'), 'registry.delay'),
    guardianRemovalDelay: num(await reg('guardian_removal_delay'), 'registry.guardian_removal_delay'),
    minDelayOverride: d.config.minDelay !== undefined ? { secs: d.config.minDelay, testnet: d.testnet } : undefined,
    admins: [{ contract: 'registry', holders: [admin] }], expectedAdmin: d.config.admin,
    operatorKeys: d.operatorKeys, operatorHasFactoryRole: false,
    guardians, roleHits, cosigner, cold,
    cosignerProtected: bool(await reg('is_protected', [a(cosigner)]), 'registry.is_protected(cosigner)'),
    coldProtected: bool(await reg('is_protected', [a(cold)]), 'registry.is_protected(cold)'),
    expected: d.config.expected,
    vaults, retired: rows.retired, legacyTreasuryBalance: 0n, legacyPaused: [], governanceKeyInEnv: false, wiring: [],
    notChecked: [],
    adminMultisig: await stellarAdminFact(d, admin),
    platformKeys: [
      ...d.operatorKeys.map((key) => ({ label: 'operator key', key })),
      { label: 'co-signer', key: cosigner }, { label: 'cold key', key: cold },
      ...serverKeys([...rows.live, ...rows.retired], vaults),
      ...vaultCustodyKeys(vaults),
    ],
  };
}

/**
 * A legacy contract's role id, through its own getter. A call that reverts
 * with no data means the contract has no such function: null, reported as
 * "not checked". Any other failure (a revert with data, an RPC error) is thrown.
 */
export async function legacyRoleId(call: () => Promise<unknown>): Promise<unknown> {
  try {
    return await call();
  } catch (e) {
    const err = e as { code?: string; data?: unknown };
    if (err?.code === 'CALL_EXCEPTION' && (err.data === null || err.data === undefined || err.data === '0x')) return null;
    throw e;
  }
}

/**
 * A retired Stellar vault's balance (only > 0 matters, so units do not): a
 * vault contract's token balance, or a pre-v2 vault account's from Horizon.
 * An account Horizon does not know was merged and holds nothing; any other
 * failure is thrown.
 */
export async function retiredStellarBalance(address: string, tokenBalance: () => Promise<unknown>, accountBalance: () => Promise<bigint>): Promise<bigint> {
  if (StrKey.isValidContract(address)) return big(await tokenBalance(), `balance(${address})`);
  try {
    return await accountBalance();
  } catch (e) {
    if (e instanceof NotFoundError) return 0n;
    throw e;
  }
}

// ---------------------------------------------------------------------------
// The run.
// ---------------------------------------------------------------------------

export interface CheckSource { network: string; facts(): Promise<CustodyFacts | { missing: string[] }> }

/**
 * Check every network; 0 all hold, 1 findings or a network not configured,
 * 2 a network could not be read. The last line is the verdict, marked
 * REHEARSAL whenever a rehearsal opt-in was used.
 */
export async function runChecks(
  sources: CheckSource[], log: (line: string) => void,
  opts: { skip?: string[]; rehearsal?: string[] } = {},
): Promise<number> {
  let code = 0;
  const rehearsal = new Set(opts.rehearsal ?? []);
  const skip = opts.skip ?? [];
  if (skip.length) rehearsal.add('CUSTODY_SKIP_NETWORKS');
  for (const s of sources) {
    if (skip.includes(s.network)) {
      log(`WARNING: REHEARSAL: ${s.network} NOT CHECKED (CUSTODY_SKIP_NETWORKS)`);
      continue;
    }
    let f: CustodyFacts | { missing: string[] };
    try {
      f = await s.facts();
    } catch (e) {
      log(`${s.network}: could not be read: ${String((e as Error)?.message ?? e)}`);
      code = 2;
      continue;
    }
    if ('missing' in f) {
      log(`${s.network}: not configured (${f.missing.join(', ')})`);
      code = Math.max(code, 1);
      continue;
    }
    if (f.minDelayOverride?.testnet) {
      rehearsal.add('CUSTODY_MIN_DELAY_SECS');
      log(`WARNING: REHEARSAL: ${f.network}: delay floor lowered to ${f.minDelayOverride.secs}s by CUSTODY_MIN_DELAY_SECS`);
      log(`WARNING: REHEARSAL: ${f.network}: guardian-removal floor lowered to three registry delays (${guardianRemovalFloor(f)}s), not 14 days`);
    }
    for (const x of f.notChecked) log(`${f.network}: not checked: ${x}`);
    const findings = evaluate(f);
    log(`${f.network}: ${findings.length ? `${findings.length} finding(s)` : `all custody invariants hold ${HOLDS}`}`);
    for (const x of findings) log(`  - ${x}`);
    if (findings.length) code = Math.max(code, 1);
  }
  const verdict = code === 0 ? 'PASS' : code === 1 ? 'FAIL' : 'ERROR';
  log(`custody check: ${verdict}${rehearsal.size ? ` -- REHEARSAL (${[...rehearsal].join(', ')} set): not an acceptance result` : ''}`);
  return code;
}

const list = (env: NodeJS.ProcessEnv, k: string) => (env[k] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const abi = (name: string) => JSON.parse(readFileSync(join(__dirname, 'abi', `${name}.json`), 'utf8')).abi;
/** No DepositEscrow ABI is committed here; these views are all the check needs (contracts/origin/DepositEscrow.sol). */
const ESCROW_VIEWS = [
  'function hasRole(bytes32,address) view returns (bool)', 'function registry() view returns (address)',
  'function SWEEPER_ROLE() view returns (bytes32)', 'function PAUSER_ROLE() view returns (bytes32)',
];
const PAUSED = ['function paused() view returns (bool)'];
/** Safe (GnosisSafe / Safe v1.x) owner views. */
const SAFE_VIEWS = [
  'function getThreshold() view returns (uint256)', 'function getOwners() view returns (address[])',
  'function getModulesPaginated(address,uint256) view returns (address[],address)',
];
const LEGACY_VIEWS = [
  'function hasRole(bytes32,address) view returns (bool)',
  ...[...new Set(Object.values(LEGACY_ROLES).flat())].map((r) => `function ${r}() view returns (bytes32)`),
];

async function main() {
  const env = process.env;
  const repo = new DealRepository();
  const minDelay = minDelayFromEnv(env);
  const minSafeThreshold = minSafeThresholdFromEnv(env);
  const safeProxyFactories = safeProxyFactoriesFromEnv(env);
  const safeSingletons = safeSingletonsFromEnv(env);
  const safeFallbackHandlers = safeFallbackHandlersFromEnv(env);
  const skip = list(env, 'CUSTODY_SKIP_NETWORKS');

  const evmSource = (chain: EvmChainEntry): CheckSource => ({
    network: chain.network,
    async facts() {
      const sepolia = chain.network === 'ethereum-sepolia';
      const v = custodyVarsFor(chain);
      const rail = evmRail(chain.network);
      const missing = [
        ...(rail ? [] : [sepolia ? 'the Sepolia rail (RAILS_SEPOLIA_*)' : `the ${chain.label} rail (${railVar(chain, '*')})`]),
        ...[v.registry, v.factory, v.admin, v.cosigner, v.cold].filter((k) => !env[k]),
      ];
      if (!rail || missing.length) return { missing };
      const p = rail.provider;
      const registry = env[v.registry]!;
      const token = new ethers.Contract(rail.token.target as string, ['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)'], p);
      const pausable = (what: string, k: string, kind: 'escrow' | 'payout') => ({ what, env: k, kind, address: env[k] || undefined });
      return sepoliaFacts({
        network: chain.network,
        operator: await rail.operator.getAddress(),
        registryAddress: registry,
        chainId: () => p.send('eth_chainId', []),
        config: {
          admin: env[v.admin]!, guardians: list(env, 'CUSTODY_GUARDIANS'), forbidden: list(env, 'CUSTODY_FORBIDDEN_ADDRESSES'),
          // Legacy (pre-custody v2) contracts exist on Sepolia only.
          legacy: sepolia,
          legacyTreasury: sepolia ? env.RAILS_SEPOLIA_LEGACY_TREASURY || undefined : undefined,
          legacyPausable: sepolia ? [
            pausable('legacy escrow', 'RAILS_SEPOLIA_LEGACY_ESCROW', 'escrow'),
            pausable('legacy payout', 'RAILS_SEPOLIA_LEGACY_PAYOUT', 'payout'),
            pausable('previous escrow', 'RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS', 'escrow'),
            pausable('previous payout', 'RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS', 'payout'),
          ] : [],
          hotCeiling: env[v.hotCeiling] || undefined,
          governanceKeyInEnv: sepolia && Boolean(env.RAILS_SEPOLIA_GOVERNANCE_KEY), requiredDelay: vaultDelaySecs(chain.network, env),
          minDelay, minSafeThreshold, safeProxyFactories, safeSingletons, safeFallbackHandlers,
          expected: expectedKeysFromEnv(chain.network, env),
        },
        registry: new ethers.Contract(registry, abi('VaultRegistry'), p) as any,
        factory: new ethers.Contract(env[v.factory]!, abi('VaultFactory'), p) as any,
        escrow: new ethers.Contract(rail.escrow.target as string, ESCROW_VIEWS, p) as any,
        payout: new ethers.Contract(rail.payout.target as string, abi('RedemptionPayout'), p) as any,
        vaultAt: (x) => new ethers.Contract(x, abi('ReserveVault'), p) as any,
        pausedAt: (x) => new ethers.Contract(x, PAUSED, p).paused(),
        legacyRoleId: (x, name) => legacyRoleId(() => new ethers.Contract(x, LEGACY_VIEWS, p).getFunction(name)()),
        legacyHasRole: (x, role, who) => new ethers.Contract(x, LEGACY_VIEWS, p).hasRole(role, who),
        balanceOf: (x) => token.balanceOf(x),
        tokenDecimals: () => token.decimals(),
        codeAt: (x) => p.getCode(x),
        storageAt: (x, slot) => p.getStorage(x, slot),
        proxyCreationCode: (f) => new ethers.Contract(f, ['function proxyCreationCode() pure returns (bytes)'], p).proxyCreationCode(),
        simulateCreation: (data) => p.call({ data }),
        safeAt: (x) => new ethers.Contract(x, SAFE_VIEWS, p) as any,
        repo,
      });
    },
  });
  const evmSources = evmCheckNetworks((n) => evmRail(n) !== null).map((n) => evmSource(evmChain(n)!));

  const stellar: CheckSource = {
    network: 'stellar-testnet',
    async facts() {
      const rail = stellarRail();
      const missing = [
        ...(rail ? [] : ['the Stellar rail (RAILS_STELLAR_*)']),
        ...['RAILS_STELLAR_REGISTRY', 'CUSTODY_STELLAR_ADMIN', 'RAILS_STELLAR_COSIGNER', 'RAILS_STELLAR_COLD'].filter((k) => !env[k]),
      ];
      if (!rail || missing.length) return { missing };
      const d = { server: rail.soroban, passphrase: rail.passphrase, source: rail.sponsor };
      const read = (c: string, fn: string, args: xdr.ScVal[]) => readContract(d, c, fn, args);
      const sac = rail.asset.contractId(rail.passphrase);
      return stellarFacts({
        read, registry: env.RAILS_STELLAR_REGISTRY!,
        operatorKeys: [rail.sponsor.publicKey(), rail.treasury.publicKey(), rail.feeAccount],
        testnet: rail.passphrase === Networks.TESTNET,
        config: {
          admin: env.CUSTODY_STELLAR_ADMIN!, guardians: list(env, 'CUSTODY_STELLAR_GUARDIANS'), requiredDelay: vaultDelaySecs('stellar-testnet', env), minDelay,
          expected: expectedKeysFromEnv('stellar-testnet', env),
        },
        balanceOf: (x) => retiredStellarBalance(x, () => read(sac, 'balance', [new Address(x).toScVal()]), () => assetBalance(rail, x, 7)),
        account: (x) => rail.horizon.loadAccount(x),
        repo,
      });
    },
  };

  const rehearsal = ['CUSTODY_MIN_DELAY_SECS', 'CUSTODY_SKIP_NETWORKS'].filter((k) => env[k]);
  for (const k of rehearsal) console.log(`WARNING: REHEARSAL: ${k} is set; this run is not an acceptance result`);
  const code = await runChecks([...evmSources, stellar], (l) => console.log(l), { skip, rehearsal });
  process.exit(code);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(2); });
