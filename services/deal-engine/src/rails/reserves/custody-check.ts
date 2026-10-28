/**
 * Custody check: a read-only acceptance test of every reserve custody
 * invariant, on both chains. It sends nothing and signs nothing.
 *
 *   corepack pnpm --filter @settlx/deal-engine custody:check
 *
 * Exit 0: every configured network was read and every invariant holds.
 * Exit 1: at least one finding, or a network that is not configured.
 * Exit 2: a network could not be read (RPC or database error). A read that
 *         fails, or answers something that is not the expected type, is never
 *         taken as "false": it stops that network's check.
 *
 * What is checked (audit rev 2026-10-28-2, section 8: R-01..R-05, R-08; and
 * contract-deltas.md for Tasks 6b-6d):
 *   - the registry and every live vault wait at least a day (and at least
 *     what this deployment asks for);
 *   - the multisig is the only admin, and the operator key holds no admin
 *     role (nor, on Sepolia, the registry's FACTORY_ROLE);
 *   - at least two guardians and two senior guardians, each distinct from
 *     the co-signer, the cold key, the admin and every operator key; every
 *     configured guardian actually holds the role;
 *   - the co-signer and the cold key are distinct and protected (stamped);
 *   - every live vault: built by the registry, owners [the key kept here,
 *     the co-signer, the cold key], all three healthy, exactly one key in the
 *     database, listed once ACTIVE;
 *   - no retired vault keeps a key row or a balance; the legacy Treasury is
 *     empty; the governance key is gone from the environment;
 *   - Sepolia: the escrow and the payout are wired to the registry, and
 *     maxPayout does not exceed the hot ceiling.
 *
 * Guardians cannot be enumerated from either registry, so the expected list
 * comes from the environment (CUSTODY_GUARDIANS, CUSTODY_STELLAR_GUARDIANS).
 * EVM admin roles likewise cannot be enumerated: every key the check knows
 * of (the multisig, the operator, legacy deployers, guardians, co-signer,
 * cold) is asked; any other holder is the monitor's to report (RoleGranted).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Address, NotFoundError, StrKey, type xdr } from '@stellar/stellar-sdk';
import { DealRepository } from '../../deal.repository';
import { sepoliaRail } from '../sepolia';
import { assetBalance, stellarRail } from '../stellar';
import { readContract } from '../soroban';
import { vaultDelaySecs } from './delay';

const DAY = 86400;

export interface GuardianFact { address: string; guardian: boolean; senior: boolean }
export interface VaultFact {
  address: string; status: string;
  /** On-chain owners, in their fixed order [server, cosigner, cold]. */
  owners: string[];
  /** owners[0] as the database recorded it: the key kept here. */
  dbOwner0: string;
  delay: number; listed: boolean; registryBuilt: boolean; healthyOwners: number; keysInDb: number;
}
export interface CustodyFacts {
  network: string;
  /** What this deployment asks for (vaultDelaySecs). Never taken below a day. */
  requiredDelay: number;
  registryDelay: number;
  /** Who holds DEFAULT_ADMIN on registry/factory/escrow/payout (EVM), or the registry admin (Stellar). */
  adminHolders: string[];
  expectedAdmin: string;
  operatorHasAdmin: boolean;
  operatorHasFactoryRole: boolean;
  /** Keys the deal-engine host holds (Sepolia operator; Stellar sponsor, hot wallet, fee account). */
  operatorKeys: string[];
  /** The configured guardians and what the registry says of each. */
  guardians: GuardianFact[];
  cosigner: string; cold: string;
  cosignerProtected: boolean; coldProtected: boolean;
  vaults: VaultFact[];
  /** RETIRED vaults that still hold a balance. */
  retired: { address: string; balance: bigint }[];
  /** rail_vault_keys rows for RETIRED vaults. */
  legacyKeysInDb: number;
  legacyTreasuryBalance: bigint;
  governanceKeyInEnv: boolean;
  /** Contracts that must point at the registry (Sepolia escrow and payout). */
  wiring: { what: string; actual: string; expected: string }[];
  maxPayout?: bigint; hotCeiling?: bigint;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const distinct = (xs: string[]) => [...new Map(xs.map((x) => [x.toLowerCase(), x])).values()];

/** Every custody invariant as a sentence when it fails. Empty: all hold. */
export function evaluate(f: CustodyFacts): string[] {
  const out: string[] = [];
  const n = f.network;
  const floor = Math.max(f.requiredDelay, DAY);

  // R-03: delays.
  if (f.registryDelay < floor) out.push(`${n}: registry delay ${f.registryDelay}s < ${floor}s`);

  // R-01: the multisig alone administers; the host's keys do not.
  if (f.adminHolders.length !== 1 || !same(f.adminHolders[0], f.expectedAdmin)) {
    out.push(`${n}: admin is ${f.adminHolders.join(', ') || 'nobody'}, expected only ${f.expectedAdmin}`);
  }
  if (f.operatorHasAdmin) out.push(`${n}: the operator key holds an admin role`);
  if (f.operatorHasFactoryRole) out.push(`${n}: the operator key holds the registry's FACTORY_ROLE`);

  // The stamped pair.
  if (same(f.cosigner, f.cold)) out.push(`${n}: the co-signer and the cold key are the same key`);
  if (!f.cosignerProtected) out.push(`${n}: co-signer ${f.cosigner} is not protected on the registry`);
  if (!f.coldProtected) out.push(`${n}: cold key ${f.cold} is not protected on the registry`);

  // R-05: guardians, off this host and distinct from every other role.
  for (const g of f.guardians) {
    if (!g.guardian) out.push(`${n}: ${g.address} is configured as a guardian but holds no guardian role`);
    if (same(g.address, f.cosigner)) out.push(`${n}: guardian ${g.address} is the co-signer`);
    if (same(g.address, f.cold)) out.push(`${n}: guardian ${g.address} is the cold key`);
    if (same(g.address, f.expectedAdmin) || f.adminHolders.some((h) => same(h, g.address))) out.push(`${n}: guardian ${g.address} is the admin`);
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
    if (v.delay < floor) out.push(`${n}: vault ${v.address} delay ${v.delay}s < ${floor}s`);
    if (v.keysInDb !== 1) out.push(`${n}: vault ${v.address} has ${v.keysInDb} keys in the database (exactly 1)`);
    if (!same(v.owners[0] ?? '', v.dbOwner0)) out.push(`${n}: vault ${v.address} owner 0 is not the key the database holds`);
    if (!same(v.owners[1] ?? '', f.cosigner)) out.push(`${n}: vault ${v.address} owner 1 is not the co-signer`);
    if (!same(v.owners[2] ?? '', f.cold)) out.push(`${n}: vault ${v.address} owner 2 is not the cold key`);
    if (v.owners.length !== 3) out.push(`${n}: vault ${v.address} has ${v.owners.length} owners (exactly 3)`);
    if (!v.registryBuilt) out.push(`${n}: vault ${v.address} was not built by the registry`);
    if (v.healthyOwners < 3) out.push(`${n}: vault ${v.address} has ${v.healthyOwners} healthy owner(s); an owner key is declared compromised`);
    if (!v.listed && v.status === 'ACTIVE') out.push(`${n}: vault ${v.address} is ACTIVE but not listed`);
  }

  // R-01, R-04: what the migration leaves behind.
  if (f.legacyKeysInDb > 0) out.push(`${n}: ${f.legacyKeysInDb} legacy vault key row(s) still in the database (retired vaults)`);
  for (const r of f.retired) if (r.balance > 0n) out.push(`${n}: retired vault ${r.address} still holds ${r.balance}`);
  if (f.legacyTreasuryBalance > 0n) out.push(`${n}: legacy Treasury still holds ${f.legacyTreasuryBalance}`);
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
function strs(v: unknown, what: string): string[] {
  if (!Array.isArray(v)) throw new Error(`${what}: expected a list, got ${String(v)}`);
  return v.map((x, i) => str(x, `${what}[${i}]`));
}

/** What the check needs from the database. */
export interface CustodyRepo {
  railVaults(network: string): Promise<{ id: string; address: string; status: string; owners: unknown }[]>;
  railVaultKeyCount(vaultId: string): Promise<number>;
}

type Read<A extends unknown[] = any[]> = (...a: A) => Promise<unknown>;
interface Access { hasRole: Read<[string, string]> }

export interface SepoliaCheckDeps {
  operator: string;
  registryAddress: string;
  config: {
    admin: string; guardians: string[]; legacyDeployers: string[]; legacyTreasury?: string;
    /** In whole tokens, as RAILS_SEPOLIA_HOT_CEILING. */
    hotCeiling?: string;
    governanceKeyInEnv: boolean; requiredDelay: number;
  };
  registry: Access & {
    GUARDIAN_ROLE: Read<[]>; FACTORY_ROLE: Read<[]>; delay: Read<[]>; isVault: Read<[string]>; factoryBuilt: Read<[string]>;
    protectedKey: Read<[string]>; isSeniorGuardian: Read<[string]>;
  };
  factory: Access & { cosigner: Read<[]>; cold: Read<[]> };
  escrow: Access & { registry: Read<[]> };
  payout: Access & { guard: Read<[]>; maxPayout: Read<[]> };
  vaultAt(address: string): { owner0: Read<[]>; owner1: Read<[]>; owner2: Read<[]>; delay: Read<[]>; healthyOwners: Read<[]> };
  balanceOf(address: string): Promise<unknown>;
  tokenDecimals(): Promise<unknown>;
  repo: CustodyRepo;
}

const ADMIN_ROLE = ethers.ZeroHash;

export async function sepoliaFacts(d: SepoliaCheckDeps): Promise<CustodyFacts> {
  const network = 'ethereum-sepolia';
  const c = d.config;
  const cosigner = str(await d.factory.cosigner(), 'factory.cosigner');
  const cold = str(await d.factory.cold(), 'factory.cold');

  // Admin roles cannot be enumerated: ask every key the check knows of.
  const candidates = distinct([c.admin, d.operator, ...c.legacyDeployers, ...c.guardians, cosigner, cold].filter(Boolean));
  const holders: string[] = [];
  let operatorHasAdmin = false;
  for (const [name, contract] of [['registry', d.registry], ['factory', d.factory], ['escrow', d.escrow], ['payout', d.payout]] as const) {
    for (const who of candidates) {
      if (!bool(await contract.hasRole(ADMIN_ROLE, who), `${name}.hasRole(admin, ${who})`)) continue;
      if (!holders.some((h) => same(h, who))) holders.push(who);
      if (same(who, d.operator)) operatorHasAdmin = true;
    }
  }
  const factoryRole = str(await d.registry.FACTORY_ROLE(), 'registry.FACTORY_ROLE');
  const operatorHasFactoryRole = bool(await d.registry.hasRole(factoryRole, d.operator), 'registry.hasRole(factory, operator)');

  const guardianRole = str(await d.registry.GUARDIAN_ROLE(), 'registry.GUARDIAN_ROLE');
  const guardians: GuardianFact[] = [];
  for (const g of c.guardians) {
    guardians.push({
      address: g,
      guardian: bool(await d.registry.hasRole(guardianRole, g), `registry.hasRole(guardian, ${g})`),
      senior: bool(await d.registry.isSeniorGuardian(g), `registry.isSeniorGuardian(${g})`),
    });
  }

  const vaults: VaultFact[] = [];
  const retired: CustodyFacts['retired'] = [];
  let legacyKeysInDb = 0;
  for (const row of await d.repo.railVaults(network)) {
    const keysInDb = await d.repo.railVaultKeyCount(row.id);
    if (row.status === 'RETIRED') {
      legacyKeysInDb += keysInDb;
      retired.push({ address: row.address, balance: big(await d.balanceOf(row.address), `balanceOf(${row.address})`) });
      continue;
    }
    const v = d.vaultAt(row.address);
    vaults.push({
      address: row.address, status: row.status,
      owners: [str(await v.owner0(), `${row.address}.owner0`), str(await v.owner1(), `${row.address}.owner1`), str(await v.owner2(), `${row.address}.owner2`)],
      dbOwner0: String((row.owners as string[] | null)?.[0] ?? ''),
      delay: num(await v.delay(), `${row.address}.delay`),
      listed: bool(await d.registry.isVault(row.address), `registry.isVault(${row.address})`),
      registryBuilt: bool(await d.registry.factoryBuilt(row.address), `registry.factoryBuilt(${row.address})`),
      healthyOwners: num(await v.healthyOwners(), `${row.address}.healthyOwners`),
      keysInDb,
    });
  }

  const decimals = num(await d.tokenDecimals(), 'token.decimals');
  return {
    network, requiredDelay: c.requiredDelay, registryDelay: num(await d.registry.delay(), 'registry.delay'),
    adminHolders: holders, expectedAdmin: c.admin, operatorHasAdmin, operatorHasFactoryRole, operatorKeys: [d.operator],
    guardians, cosigner, cold,
    cosignerProtected: bool(await d.registry.protectedKey(cosigner), 'registry.protectedKey(cosigner)'),
    coldProtected: bool(await d.registry.protectedKey(cold), 'registry.protectedKey(cold)'),
    vaults, retired, legacyKeysInDb,
    legacyTreasuryBalance: c.legacyTreasury ? big(await d.balanceOf(c.legacyTreasury), 'legacy Treasury balance') : 0n,
    governanceKeyInEnv: c.governanceKeyInEnv,
    wiring: [
      { what: 'escrow registry', actual: str(await d.escrow.registry(), 'escrow.registry'), expected: d.registryAddress },
      { what: 'payout guard', actual: str(await d.payout.guard(), 'payout.guard'), expected: d.registryAddress },
    ],
    maxPayout: big(await d.payout.maxPayout(), 'payout.maxPayout'),
    hotCeiling: c.hotCeiling ? ethers.parseUnits(c.hotCeiling, decimals) : undefined,
  };
}

export interface StellarCheckDeps {
  /** readContract, bound to the rail. */
  read(contract: string, fn: string, args: xdr.ScVal[]): Promise<unknown>;
  registry: string;
  /** The keys the deal-engine host holds: sponsor (vault creator), hot wallet, fee account. */
  operatorKeys: string[];
  config: { admin: string; guardians: string[]; requiredDelay: number };
  /** A retired vault's balance: a contract's token balance, or a classic account's (0 once merged). */
  balanceOf(address: string): Promise<bigint>;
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

  const guardians: GuardianFact[] = [];
  for (const g of d.config.guardians) {
    guardians.push({
      address: g,
      guardian: bool(await reg('is_guardian', [a(g)]), `registry.is_guardian(${g})`),
      senior: bool(await reg('is_senior_guardian', [a(g)]), `registry.is_senior_guardian(${g})`),
    });
  }

  const vaults: VaultFact[] = [];
  const retired: CustodyFacts['retired'] = [];
  let legacyKeysInDb = 0;
  for (const row of await d.repo.railVaults(network)) {
    const keysInDb = await d.repo.railVaultKeyCount(row.id);
    if (row.status === 'RETIRED') {
      legacyKeysInDb += keysInDb;
      retired.push({ address: row.address, balance: await d.balanceOf(row.address) });
      continue;
    }
    const at = (fn: string) => d.read(row.address, fn, []);
    vaults.push({
      address: row.address, status: row.status,
      owners: strs(await at('owners'), `${row.address}.owners`),
      dbOwner0: String((row.owners as string[] | null)?.[0] ?? ''),
      delay: num(await at('delay'), `${row.address}.delay`),
      listed: bool(await reg('is_vault', [a(row.address)]), `registry.is_vault(${row.address})`),
      registryBuilt: bool(await reg('from_registry', [a(row.address)]), `registry.from_registry(${row.address})`),
      healthyOwners: num(await at('healthy_owners'), `${row.address}.healthy_owners`),
      keysInDb,
    });
  }

  return {
    network, requiredDelay: d.config.requiredDelay, registryDelay: num(await reg('delay'), 'registry.delay'),
    adminHolders: [admin], expectedAdmin: d.config.admin,
    operatorHasAdmin: d.operatorKeys.some((k) => same(k, admin)), operatorHasFactoryRole: false, operatorKeys: d.operatorKeys,
    guardians, cosigner, cold,
    cosignerProtected: bool(await reg('is_protected', [a(cosigner)]), 'registry.is_protected(cosigner)'),
    coldProtected: bool(await reg('is_protected', [a(cold)]), 'registry.is_protected(cold)'),
    vaults, retired, legacyKeysInDb, legacyTreasuryBalance: 0n, governanceKeyInEnv: false, wiring: [],
  };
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

/** Check every network; 0 all hold, 1 findings or a network not configured, 2 a network could not be read. */
export async function runChecks(sources: CheckSource[], log: (line: string) => void): Promise<number> {
  let code = 0;
  for (const s of sources) {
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
    const findings = evaluate(f);
    log(`${s.network}: ${findings.length ? `${findings.length} finding(s)` : 'all custody invariants hold'}`);
    for (const x of findings) log(`  - ${x}`);
    if (findings.length) code = Math.max(code, 1);
  }
  return code;
}

const list = (env: NodeJS.ProcessEnv, k: string) => (env[k] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const abi = (name: string) => JSON.parse(readFileSync(join(__dirname, 'abi', `${name}.json`), 'utf8')).abi;
/** No DepositEscrow ABI is committed here; these two views are all the check needs. */
const ESCROW_VIEWS = ['function hasRole(bytes32,address) view returns (bool)', 'function registry() view returns (address)'];

async function main() {
  const env = process.env;
  const repo = new DealRepository();

  const sepolia: CheckSource = {
    network: 'ethereum-sepolia',
    async facts() {
      const rail = sepoliaRail();
      const missing = [
        ...(rail ? [] : ['the Sepolia rail (RAILS_SEPOLIA_*)']),
        ...['RAILS_SEPOLIA_REGISTRY', 'RAILS_SEPOLIA_FACTORY', 'CUSTODY_ADMIN'].filter((k) => !env[k]),
      ];
      if (!rail || missing.length) return { missing };
      const p = rail.provider;
      const registry = env.RAILS_SEPOLIA_REGISTRY!;
      const token = new ethers.Contract(rail.token.target as string, ['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)'], p);
      return sepoliaFacts({
        operator: await rail.operator.getAddress(),
        registryAddress: registry,
        config: {
          admin: env.CUSTODY_ADMIN!, guardians: list(env, 'CUSTODY_GUARDIANS'), legacyDeployers: list(env, 'RAILS_SEPOLIA_LEGACY_DEPLOYER'),
          legacyTreasury: env.RAILS_SEPOLIA_LEGACY_TREASURY || undefined, hotCeiling: env.RAILS_SEPOLIA_HOT_CEILING || undefined,
          governanceKeyInEnv: Boolean(env.RAILS_SEPOLIA_GOVERNANCE_KEY), requiredDelay: vaultDelaySecs('ethereum-sepolia', env),
        },
        registry: new ethers.Contract(registry, abi('VaultRegistry'), p) as any,
        factory: new ethers.Contract(env.RAILS_SEPOLIA_FACTORY!, abi('VaultFactory'), p) as any,
        escrow: new ethers.Contract(rail.escrow.target as string, ESCROW_VIEWS, p) as any,
        payout: new ethers.Contract(rail.payout.target as string, abi('RedemptionPayout'), p) as any,
        vaultAt: (v) => new ethers.Contract(v, abi('ReserveVault'), p) as any,
        balanceOf: (x) => token.balanceOf(x),
        tokenDecimals: () => token.decimals(),
        repo,
      });
    },
  };

  const stellar: CheckSource = {
    network: 'stellar-testnet',
    async facts() {
      const rail = stellarRail();
      const missing = [
        ...(rail ? [] : ['the Stellar rail (RAILS_STELLAR_*)']),
        ...['RAILS_STELLAR_REGISTRY', 'CUSTODY_STELLAR_ADMIN'].filter((k) => !env[k]),
      ];
      if (!rail || missing.length) return { missing };
      const d = { server: rail.soroban, passphrase: rail.passphrase, source: rail.sponsor };
      const read = (c: string, fn: string, args: xdr.ScVal[]) => readContract(d, c, fn, args);
      const sac = rail.asset.contractId(rail.passphrase);
      return stellarFacts({
        read, registry: env.RAILS_STELLAR_REGISTRY!,
        operatorKeys: [rail.sponsor.publicKey(), rail.treasury.publicKey(), rail.feeAccount],
        config: { admin: env.CUSTODY_STELLAR_ADMIN!, guardians: list(env, 'CUSTODY_STELLAR_GUARDIANS'), requiredDelay: vaultDelaySecs('stellar-testnet', env) },
        balanceOf: (x) => retiredStellarBalance(x, () => read(sac, 'balance', [new Address(x).toScVal()]), () => assetBalance(rail, x, 7)),
        repo,
      });
    },
  };

  const code = await runChecks([sepolia, stellar], (l) => console.log(l));
  process.exit(code);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(2); });
