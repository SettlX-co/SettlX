import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { ethers } from 'ethers';
import {
  Address, BASE_FEE, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, type FeeBumpTransaction,
} from '@stellar/stellar-sdk';
import { DealRepository } from '../../deal.repository';
import { secretOrUndefined } from '../../secrets';
import { notSent, NotSent } from '../outcome';
import { sepoliaRail } from '../sepolia';
import { readContract } from '../soroban';
import { stellarRail } from '../stellar';
import { legacyRoleId } from './custody-check';
import { reserveDrivers } from './index';
import type { ReserveDriver } from './runner';
import { isSettlxPair } from './stamped-keys';

/**
 * ONE-OFF: move every SettlX reserve onto custody v2, then retire the legacy set.
 *
 *   corepack pnpm --filter @settlx/deal-engine custody:migrate
 *
 * Run it, read what it says it waits for, run it again later, until it prints
 * `done`. The deal-engine must be stopped for the whole migration. Progress is
 * kept in migrate-custody-v2.state.json (next to .env; no secret in it), saved
 * after every confirmed step, so a run that stops -- on purpose or not -- is
 * simply repeated: every phase reads the chain before it writes, and skips what
 * is already done.
 *
 *   phase 1  open one v2 vault per legacy vault that is live or still holds
 *            anything, through the v2 drivers (factory on Sepolia, registry on
 *            Stellar); the Sepolia one replacing the first legacy vault also
 *            receives the Treasury, the payout float and the escrows ("sink")
 *   phase 2  list the v2 Sepolia vaults on the OLD registry (old governance
 *            key), take the legacy vaults and the legacy payout off it, and
 *            wait its delay: from then on an old vault can send to a v2 vault
 *            and to nothing else
 *   phase 3  drain, until every legacy source holds nothing:
 *            - pause the legacy escrows and payouts (no more money in or out);
 *            - sweep the legacy escrows and drain the payouts' float to the
 *              sink;
 *            - each old Sepolia vault proposes its whole balance to its v2
 *              vault (two of its legacy keys: their last use), and executes
 *              it after the vault delay;
 *            - the Treasury proposes its whole balance to the sink (deployer
 *              key) and executes it after its 24 h;
 *            - each old Stellar vault pays its whole balance to its v2 vault
 *              contract (two of its legacy keys, the sponsor paying the fee)
 *   phase 4  mark the old vaults RETIRED; close the old runner's moves still
 *            PROPOSED from them
 *   phase 5  pause the Treasury; renounce every role the old governance key,
 *            the old deployer key and the operator key hold on the Treasury,
 *            the legacy escrows, the legacy payouts and the old registry
 *            (admin last), each one checked on the chain afterwards
 *
 * The legacy escrows and payouts are RAILS_SEPOLIA_LEGACY_ESCROW and _PAYOUT,
 * and the generation before each, RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS and
 * _PAYOUT_PREVIOUS (audit R-08). Both _PREVIOUS are optional: unset, that
 * generation is left as it is, and the run says so (previousLegacyWarnings).
 *   phase 6  delete every legacy vault's key rows (deleteRailVaultKeys), each
 *            only once its vault is confirmed empty on the chain
 *
 * Nothing a phase does is swallowed: a write that fails, or a precondition
 * that does not hold, stops the run with a message naming the phase, and the
 * next run resumes from it.
 *
 * Money moves only into v2 vaults: every target is one of the vaults phase 1
 * opened, and the v2 registry is asked that it built it before anything is
 * listed for it or sent to it. Each target must also carry SettlX's own
 * stamped pair (RAILS_<NET>_COSIGNER / _COLD, stamped-keys.ts), read from the
 * vault itself: a vault built after the multisig changed the keys may have
 * two owners it holds (final review I-1). The drivers open no vault while the
 * factory or registry would stamp another pair; one that comes back with
 * another pair anyway is recorded QUARANTINED and the run stops.
 */

export const SEPOLIA = 'ethereum-sepolia';
export const STELLAR = 'stellar-testnet';
const ADMIN = ethers.ZeroHash;
const KIND_NONE = 0;
const KIND_VAULT = 1;

export const PHASES = [
  'open the v2 vaults',
  'list them on the old registry',
  'drain every legacy reserve into them',
  'retire the old vaults',
  'pause the legacy contracts and renounce every legacy role',
  'delete the legacy vault keys',
] as const;
export const DONE_PHASE = PHASES.length + 1;

/** The keys this script may sign with on Sepolia; asked in this order whenever a role is needed. */
export type KeyName = 'gov' | 'deployer' | 'operator';
const KEYS: KeyName[] = ['gov', 'deployer', 'operator'];
const KEY_LABEL: Record<KeyName, string> = { gov: 'the old governance key', deployer: 'the old deployer key', operator: 'the operator key' };

export type LegacyKind = 'registry' | 'vault' | 'treasury' | 'payout' | 'escrow';
/** Every role each legacy contract defines (contracts/origin/ in the private blockchain repo, pre-v2), admin last. */
const ROLES: Record<Exclude<LegacyKind, 'vault'>, string[]> = {
  registry: ['GUARDIAN_ROLE', 'DEFAULT_ADMIN_ROLE'],
  treasury: ['EXECUTOR_ROLE', 'PAUSER_ROLE', 'DEFAULT_ADMIN_ROLE'],
  payout: ['PAYER_ROLE', 'FUNDER_ROLE', 'PAUSER_ROLE', 'DEFAULT_ADMIN_ROLE'],
  escrow: ['SWEEPER_ROLE', 'PAUSER_ROLE', 'DEFAULT_ADMIN_ROLE'],
};

const TRANSFER_TYPES = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };

// ---------------------------------------------------------------------------
// State and dependencies
// ---------------------------------------------------------------------------

/** A transfer out of a legacy contract, recorded before it is sent. */
export interface Proposal {
  to: string;
  amount: string;
  /** bytes32 hex; the Treasury reads it as a uint256. */
  salt: string;
  /** The rail_vault_moves row that records it (old vaults only). */
  moveId?: string;
  /** Seen pending on the chain at least once. */
  seen?: boolean;
}

export interface State {
  version: 1;
  /** The phase to run next; DONE_PHASE once finished. */
  phase: number;
  /** Every legacy vault (more than one key row), found in phase 1. */
  legacy: { id: string; network: string; address: string }[];
  /** Legacy vault id -> the v2 vault id that receives its balance. */
  newVaults: Record<string, string>;
  /** The v2 Sepolia vault id receiving the Treasury, payout float and escrows. */
  sink?: string;
  /** Open transfers, by legacy vault id, or 'treasury'. */
  proposals: Record<string, Proposal>;
}

export const newState = (): State => ({ version: 1, phase: 1, legacy: [], newVaults: {}, proposals: {} });

export interface NewVault { address: string; owners: string[]; serverSecret: string; activeAt: Date }
interface VaultRecord { id: string; address: string; status: string; owners: unknown; replaces: string | null }
interface MoveRecord { id: string; fromVault: string; status: string }

/** What the migration needs of the database (DealRepository has all of it). */
export interface MigrationRepo {
  railVaults(network: string): Promise<VaultRecord[]>;
  railVaultKeyOwners(vaultId: string): Promise<string[]>;
  legacyRailVaultSecrets(vaultId: string): Promise<string[]>;
  addRailVault(v: { network: string; address: string; owners: string[]; serverSecret: string; activeAt: Date; replaces: string | null; status?: 'ANNOUNCED' | 'QUARANTINED' }): Promise<string>;
  setRailVaultStatus(id: string, status: string): Promise<void>;
  deleteRailVaultKeys(vaultId: string): Promise<void>;
  railVaultMoves(network: string, status?: string): Promise<MoveRecord[]>;
  addRailVaultMove(m: {
    id: string; network: string; fromVault: string; toAddress: string; toVault: string | null; amount: string;
    reason: string; status: string; readyAt: Date; ref: string; signed: string | null; proposeTx?: string; executeTx?: string; error?: string | null;
  }): Promise<void>;
  setRailVaultMove(id: string, patch: { status?: string; readyAt?: Date; proposeTx?: string; executeTx?: string; error?: string | null }): Promise<void>;
}

export interface SepoliaMigrationDeps {
  /** The chain's own id, for the old vaults' EIP-712 domain. */
  chainId: bigint;
  token: string;
  keys: Record<KeyName, string>;
  legacy: { registry: string; treasury: string; payout: string; escrow?: string; escrowPrevious?: string; payoutPrevious?: string };
  /** The custody v2 contracts, by env name: no legacy address may be one of them. */
  v2: { name: string; address: string }[];
  read(kind: LegacyKind, at: string, fn: string, args?: unknown[]): Promise<any>;
  /** Send as `as` and wait for the receipt; throws unless the transaction succeeded. Returns its hash. */
  write(as: KeyName, kind: LegacyKind, at: string, fn: string, args: unknown[]): Promise<string>;
  balanceOf(at: string): Promise<bigint>;
  /** The latest block's timestamp (unix seconds): what the contracts compare delays with. */
  now(): Promise<number>;
  /** The v2 registry's factoryBuilt(at). */
  factoryBuilt(at: string): Promise<boolean>;
  /** The v2 driver's createVault (VaultFactory). */
  createVault(): Promise<NewVault>;
  /** A v2 vault's (owner 1, owner 2), read from the vault, when they are not a pair SettlX stamps; null when they are. */
  foreignKeys(at: string): Promise<[string, string] | null>;
}

export interface StellarMigrationDeps {
  /** The rail's units, for the move records. */
  decimals: number;
  /** The v2 driver's createVault (vault registry). */
  createVault(): Promise<NewVault>;
  /** As SepoliaMigrationDeps.foreignKeys. */
  foreignKeys(at: string): Promise<[string, string] | null>;
  /** The v2 registry's from_registry(at). */
  fromRegistry(at: string): Promise<boolean>;
  /** The rail asset held by `at` (account or contract), in stroops. */
  stroops(at: string): Promise<bigint>;
  /** An old vault account pays `stroops` to `to`, signed by two of its owners (legacyStellarTransfer). */
  pay(from: string, owners: Keypair[], to: string, stroops: bigint): Promise<string>;
}

export interface MigrationDeps {
  repo: MigrationRepo;
  sepolia: SepoliaMigrationDeps;
  stellar?: StellarMigrationDeps;
  save(s: State): void;
  log(line: string): void;
  /** A fresh 32-byte salt, 0x-hex. */
  newSalt(): string;
  newId(): string;
}

type Step = { wait?: string };

// ---------------------------------------------------------------------------
// The run
// ---------------------------------------------------------------------------

/**
 * Run every phase that is due, in order, until one has to wait or all are
 * done. A phase that fails throws, naming itself; nothing after it runs.
 */
export async function migrate(d: MigrationDeps, s: State): Promise<{ done: boolean; waitingFor?: string }> {
  const steps: ((d: MigrationDeps, s: State) => Promise<Step>)[] = [openVaults, listOnOldRegistry, drain, retireOld, renounceLegacy, forgetLegacyKeys];
  if (s.phase < DONE_PHASE) preflight(d);
  while (s.phase < DONE_PHASE) {
    const n = s.phase;
    const name = `phase ${n} (${PHASES[n - 1]})`;
    let r: Step;
    try {
      r = await steps[n - 1](d, s);
    } catch (e) {
      throw new Error(`${name} stopped: ${String((e as Error)?.message ?? e)}. Nothing after it ran; run again to resume from phase ${n}.`, { cause: e });
    }
    if (r.wait) {
      d.log(`${name}: waiting: ${r.wait}`);
      return { done: false, waitingFor: r.wait };
    }
    d.log(`${name}: done`);
    s.phase = n + 1;
    d.save(s);
  }
  d.log('done. Remove from .env: RAILS_SEPOLIA_GOVERNANCE_KEY, DEPLOYER_KEY_FILE and every RAILS_SEPOLIA_LEGACY_*; shred the deployer key file (runbook). Then run custody:check.');
  return { done: true };
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const iso = (unix: number) => new Date(unix * 1000).toISOString();

/** Legacy addresses well-formed, distinct, and none of them a custody v2 contract. */
function preflight(d: MigrationDeps) {
  const l = d.sepolia.legacy;
  const named: [string, string | undefined][] = [
    ['RAILS_SEPOLIA_LEGACY_REGISTRY', l.registry], ['RAILS_SEPOLIA_LEGACY_TREASURY', l.treasury],
    ['RAILS_SEPOLIA_LEGACY_PAYOUT', l.payout], ['RAILS_SEPOLIA_LEGACY_ESCROW', l.escrow],
    ['RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS', l.escrowPrevious], ['RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS', l.payoutPrevious],
  ];
  const set = named.filter((x): x is [string, string] => !!x[1]);
  for (const [k, a] of set) {
    if (!ethers.isAddress(a)) throw new Error(`${k}=${a} is not an address`);
    const v2 = d.sepolia.v2.find((c) => same(c.address, a));
    if (v2) throw new Error(`${k} ${a} is the custody v2 contract ${v2.name}; the migration only touches legacy contracts`);
    const dup = set.find(([k2, a2]) => k2 !== k && same(a, a2));
    if (dup) throw new Error(`${k} and ${dup[0]} are the same address`);
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function vaultRow(d: MigrationDeps, network: string, id: string): Promise<VaultRecord> {
  const row = (await d.repo.railVaults(network)).find((v) => v.id === id);
  if (!row) throw new Error(`${network}: vault ${id} is not in the database`);
  return row;
}

function chainOf(d: MigrationDeps, network: string) {
  if (network === SEPOLIA) return { createVault: d.sepolia.createVault, isV2: d.sepolia.factoryBuilt, balance: d.sepolia.balanceOf, foreignKeys: d.sepolia.foreignKeys };
  if (network === STELLAR && d.stellar) return { createVault: d.stellar.createVault, isV2: d.stellar.fromRegistry, balance: d.stellar.stroops, foreignKeys: d.stellar.foreignKeys };
  throw new Error(`${network} holds legacy vaults but has no custody v2 driver here (RAILS_SEPOLIA_FACTORY + RAILS_SEPOLIA_REGISTRY, or RAILS_STELLAR_REGISTRY)`);
}

const foreignText = (address: string, [o1, o2]: [string, string]) =>
  `${address} carries stamped keys that are not SettlX's (${o1}, ${o2}): the multisig changed the keys (runbook §8, KeysChanged / keys)`;

/** Refuse any target that is not a v2 vault phase 1 opened, the v2 registry built, and stamped with SettlX's pair. */
async function assertV2Target(d: MigrationDeps, s: State, network: string, address: string) {
  const ours = [...Object.values(s.newVaults), ...(s.sink ? [s.sink] : [])];
  const rows = (await d.repo.railVaults(network)).filter((v) => ours.includes(v.id));
  if (!rows.some((v) => same(v.address, address))) throw new Error(`${address} is not one of the v2 vaults this migration opened; refusing to send to it`);
  const chain = chainOf(d, network);
  if (!(await chain.isV2(address))) throw new Error(`${address} is not a vault the custody v2 registry built; refusing to send to it`);
  const foreign = await chain.foreignKeys(address);
  if (foreign) throw new Error(`${foreignText(address, foreign)}; refusing to send to it`);
}

/**
 * A vault just built, kept only if it carries SettlX's pair. Otherwise it is
 * recorded QUARANTINED (its owner-0 key kept: it can cancel a transfer out of
 * it; in no plan) and the run stops: the drivers checked the pair before the
 * build, so it changed during it.
 */
async function newV2Vault(d: MigrationDeps, network: string, replaces: string | null): Promise<{ id: string; nv: NewVault }> {
  const chain = chainOf(d, network);
  const nv = await chain.createVault();
  const foreign = await chain.foreignKeys(nv.address);
  if (foreign) {
    await d.repo.addRailVault({ network, ...nv, replaces: null, status: 'QUARANTINED' });
    throw new Error(`${network}: v2 vault ${foreignText(nv.address, foreign)}; recorded QUARANTINED and not used`);
  }
  return { id: await d.repo.addRailVault({ network, ...nv, replaces }), nv };
}

/** The first of our keys holding `roleName` on a legacy contract, or null. */
async function holder(d: MigrationDeps, kind: LegacyKind, at: string, roleName: string): Promise<KeyName | null> {
  const id = roleName === 'DEFAULT_ADMIN_ROLE' ? ADMIN : await d.sepolia.read(kind, at, roleName);
  for (const k of KEYS) if (await d.sepolia.read(kind, at, 'hasRole', [id, d.sepolia.keys[k]])) return k;
  return null;
}

async function needHolder(d: MigrationDeps, what: string, kind: LegacyKind, at: string, roleName: string, why: string): Promise<KeyName> {
  const k = await holder(d, kind, at, roleName);
  if (!k) throw new Error(`${what} ${at}: none of ${KEYS.map((x) => KEY_LABEL[x]).join(', ')} holds its ${roleName}, which ${why} needs`);
  return k;
}

/** Paused already: nothing sent. Otherwise paused by a key of ours that holds PAUSER, and read back. */
async function ensurePaused(d: MigrationDeps, what: string, kind: LegacyKind, at: string) {
  if (await d.sepolia.read(kind, at, 'paused')) return;
  const k = await holder(d, kind, at, 'PAUSER_ROLE');
  if (!k) throw new Error(`${what} ${at} is not paused and none of ${KEYS.map((x) => KEY_LABEL[x]).join(', ')} holds its PAUSER_ROLE: pause it by hand, then run again`);
  await d.sepolia.write(k, kind, at, 'pause', []);
  if (!(await d.sepolia.read(kind, at, 'paused'))) throw new Error(`${what} ${at}: paused, yet it does not read paused`);
  d.log(`${what} ${at}: paused (${KEY_LABEL[k]})`);
}

function pausables(d: MigrationDeps): [string, LegacyKind, string][] {
  const l = d.sepolia.legacy;
  return [
    ...(l.escrow ? [['legacy escrow', 'escrow', l.escrow] as [string, LegacyKind, string]] : []),
    ...(l.escrowPrevious ? [['previous escrow', 'escrow', l.escrowPrevious] as [string, LegacyKind, string]] : []),
    ['legacy payout', 'payout', l.payout],
    ...(l.payoutPrevious ? [['previous payout', 'payout', l.payoutPrevious] as [string, LegacyKind, string]] : []),
  ];
}

// ---------------------------------------------------------------------------
// Phase 1: the v2 vaults
// ---------------------------------------------------------------------------

async function openVaults(d: MigrationDeps, s: State): Promise<Step> {
  for (const network of [SEPOLIA, STELLAR]) {
    const rows = await d.repo.railVaults(network);
    const ours = new Set([...Object.values(s.newVaults), ...(s.sink ? [s.sink] : [])]);
    for (const row of rows) {
      if (ours.has(row.id)) continue;
      // A v2 vault keeps owner 0's key only; a legacy vault had all three here.
      if ((await d.repo.railVaultKeyOwners(row.id)).length <= 1) continue;
      const chain = chainOf(d, network);
      if (!s.legacy.some((l) => l.id === row.id)) {
        s.legacy.push({ id: row.id, network, address: row.address });
        d.save(s);
      }
      if (s.newVaults[row.id]) continue;
      // Retired and empty: nothing to move, only its keys to delete (phase 6).
      if (row.status === 'RETIRED' && (await chain.balance(row.address)) === 0n) continue;

      // A run that stopped after storing the replacement but before saving its progress: adopt it.
      let id: string | undefined;
      for (const r of rows.filter((x) => x.replaces === row.id && x.status !== 'RETIRED')) {
        if ((await d.repo.railVaultKeyOwners(r.id)).length === 1 && (await chain.isV2(r.address))) { id = r.id; break; }
      }
      if (id) d.log(`${network}: v2 vault ${id} (stored earlier) replaces ${row.address}`);
      else {
        const made = await newV2Vault(d, network, row.id);
        id = made.id;
        d.log(`${network}: v2 vault ${made.nv.address} replaces ${row.address}`);
      }
      if (row.status !== 'RETIRED' && row.status !== 'ROTATING') await d.repo.setRailVaultStatus(row.id, 'ROTATING');
      s.newVaults[row.id] = id;
      d.save(s);
    }
  }
  if (!s.sink) {
    const first = s.legacy.find((l) => l.network === SEPOLIA && s.newVaults[l.id]);
    if (first) s.sink = s.newVaults[first.id];
    else {
      const { id, nv } = await newV2Vault(d, SEPOLIA, null);
      s.sink = id;
      d.log(`${SEPOLIA}: v2 vault ${nv.address} opened for the Treasury, the payout float and the escrows`);
    }
    d.save(s);
  }
  return {};
}

// ---------------------------------------------------------------------------
// Phase 2: the old registry
// ---------------------------------------------------------------------------

async function sepoliaTargets(d: MigrationDeps, s: State): Promise<VaultRecord[]> {
  const ids = new Set([
    ...s.legacy.filter((l) => l.network === SEPOLIA && s.newVaults[l.id]).map((l) => s.newVaults[l.id]),
    ...(s.sink ? [s.sink] : []),
  ]);
  return (await d.repo.railVaults(SEPOLIA)).filter((v) => ids.has(v.id));
}

async function listOnOldRegistry(d: MigrationDeps, s: State): Promise<Step> {
  const reg = d.sepolia.legacy.registry;
  const entry = async (a: string) => {
    const e = await d.sepolia.read('registry', reg, 'entries', [a]);
    return { kind: Number(e.kind), activeAt: Number(e.activeAt) };
  };
  const targets = await sepoliaTargets(d, s);
  for (const t of targets) {
    const { kind } = await entry(t.address);
    if (kind === KIND_VAULT) continue;
    if (kind !== KIND_NONE) throw new Error(`v2 vault ${t.address} is listed on the old registry as kind ${kind}, not as a vault`);
    await assertV2Target(d, s, SEPOLIA, t.address);
    if (await d.sepolia.read('registry', reg, 'compromised', [t.address])) throw new Error(`v2 vault ${t.address} is declared compromised on the old registry`);
    const k = await needHolder(d, 'old registry', 'registry', reg, 'DEFAULT_ADMIN_ROLE', 'listing a v2 vault');
    await d.sepolia.write(k, 'registry', reg, 'announce', [t.address, KIND_VAULT]);
    d.log(`old registry: v2 vault ${t.address} announced (${KEY_LABEL[k]})`);
  }
  // Off the list: an old vault can then send only to a v2 vault, whatever was proposed before.
  const off: [string, string][] = [
    ...s.legacy.filter((l) => l.network === SEPOLIA).map((l): [string, string] => ['legacy vault', l.address]),
    ['legacy payout', d.sepolia.legacy.payout],
  ];
  for (const [what, a] of off) {
    if ((await entry(a)).kind === KIND_NONE) continue;
    const k = await needHolder(d, 'old registry', 'registry', reg, 'DEFAULT_ADMIN_ROLE', 'delisting the legacy wallets');
    await d.sepolia.write(k, 'registry', reg, 'remove', [a]);
    d.log(`old registry: ${what} ${a} removed (${KEY_LABEL[k]})`);
  }
  let last = 0;
  for (const t of targets) {
    if (!(await d.sepolia.read('registry', reg, 'isVault', [t.address]))) last = Math.max(last, (await entry(t.address)).activeAt);
  }
  if (last) return { wait: `the old registry lists the v2 vaults from ${iso(last)}; run again after that` };
  return {};
}

// ---------------------------------------------------------------------------
// Phase 3: drain
// ---------------------------------------------------------------------------

async function drain(d: MigrationDeps, s: State): Promise<Step> {
  const l = d.sepolia.legacy;
  const sink = await vaultRow(d, SEPOLIA, s.sink!);
  for (const [what, kind, at] of pausables(d)) await ensurePaused(d, what, kind, at);

  for (const [what, , at] of pausables(d).filter((p) => p[1] === 'escrow')) {
    const bal = await d.sepolia.balanceOf(at);
    if (bal === 0n) continue;
    let reg: string;
    try {
      reg = String(await d.sepolia.read('escrow', at, 'registry'));
    } catch (e) {
      throw new Error(`${what} ${at} holds ${bal} and its vault registry cannot be read (${String((e as Error)?.message ?? e)}): sweep it by hand into a v2 vault, then run again`);
    }
    if (!same(reg, l.registry)) throw new Error(`${what} ${at} holds ${bal} but sweeps only to vaults listed on ${reg}, not on the old registry: sweep it by hand into a v2 vault, then run again`);
    await assertV2Target(d, s, SEPOLIA, sink.address);
    const k = await needHolder(d, what, 'escrow', at, 'SWEEPER_ROLE', 'sweeping it');
    await d.sepolia.write(k, 'escrow', at, 'sweepTo', [sink.address, bal]);
    d.log(`${what} ${at}: ${bal} swept into v2 vault ${sink.address}`);
  }

  for (const [what, , at] of pausables(d).filter((p) => p[1] === 'payout')) {
    const float = await d.sepolia.balanceOf(at);
    if (float === 0n) continue;
    // A guarded payout drains only to what its guard lists; the sink is listed on the old registry alone. An
    // older generation has no guard() at all (an empty revert): it drains anywhere.
    let guard: string | null;
    try {
      const raw = await legacyRoleId(() => d.sepolia.read('payout', at, 'guard'));
      guard = raw === null ? null : String(raw);
    } catch (e) {
      throw new Error(`${what} ${at} holds ${float} and its guard cannot be read (${String((e as Error)?.message ?? e)}): drain it by hand into a v2 vault with its admin key, then run again`);
    }
    if (guard !== null && !same(guard, ethers.ZeroAddress) && !same(guard, l.registry)) {
      throw new Error(`${what} ${at} holds ${float} but drains only to wallets listed on its guard ${guard}, not on the old registry: drain it by hand into a v2 vault with its admin key, then run again`);
    }
    await assertV2Target(d, s, SEPOLIA, sink.address);
    const k = await needHolder(d, what, 'payout', at, 'DEFAULT_ADMIN_ROLE', 'draining it');
    await d.sepolia.write(k, 'payout', at, 'drain', [sink.address, float]);
    d.log(`${what} ${at}: ${float} drained into v2 vault ${sink.address}`);
  }

  const waits: string[] = [];
  for (const old of s.legacy.filter((x) => x.network === SEPOLIA && s.newVaults[x.id])) {
    const w = await drainOldVault(d, s, old);
    if (w) waits.push(w);
  }
  const tw = await drainTreasury(d, s, sink);
  if (tw) waits.push(tw);
  for (const old of s.legacy.filter((x) => x.network === STELLAR && s.newVaults[x.id])) await payOldStellarVault(d, s, old);
  if (waits.length) return { wait: waits.join('; ') };

  // Every legacy source, read again: the phase is over only when all are empty.
  const left: string[] = [];
  const check = async (what: string, at: string, bal: Promise<bigint>) => { const b = await bal; if (b > 0n) left.push(`${what} ${at} still holds ${b}`); };
  for (const [what, , at] of pausables(d)) await check(what, at, d.sepolia.balanceOf(at));
  await check('legacy Treasury', l.treasury, d.sepolia.balanceOf(l.treasury));
  for (const old of s.legacy) await check(`${old.network} legacy vault`, old.address, chainOf(d, old.network).balance(old.address));
  if (left.length) return { wait: `${left.join('; ')}; run again` };
  return {};
}

/** One old Sepolia vault: propose its whole balance to its v2 vault, execute when due, repeat until it is empty. */
async function drainOldVault(d: MigrationDeps, s: State, old: State['legacy'][number]): Promise<string | null> {
  const c = d.sepolia;
  const p = s.proposals[old.id];
  if (p) {
    const id = await c.read('vault', old.address, 'transferId', [p.to, BigInt(p.amount), p.salt]);
    const readyAt = Number((await c.read('vault', old.address, 'pending', [id])).readyAt);
    if (readyAt > 0) {
      if (!p.seen) {
        p.seen = true;
        d.save(s);
        if (p.moveId) await d.repo.setRailVaultMove(p.moveId, { readyAt: new Date(readyAt * 1000), error: null });
      }
      if ((await c.now()) < readyAt) return `old vault ${old.address}: ${p.amount} to v2 vault ${p.to} ready at ${iso(readyAt)}`;
      const tx = await c.write('gov', 'vault', old.address, 'execute', [id]);
      if (p.moveId) await d.repo.setRailVaultMove(p.moveId, { status: 'EXECUTED', executeTx: tx, error: null });
      d.log(`old vault ${old.address}: ${p.amount} moved into v2 vault ${p.to}`);
    } else if (await c.read('vault', old.address, 'spent', [id])) {
      // Executed by a run whose receipt was lost (one owner could also have cancelled it: the balance is read below either way).
      if (p.moveId) await d.repo.setRailVaultMove(p.moveId, { status: 'EXECUTED', executeTx: `already-done:${id}`, error: null });
    } else if ((await c.balanceOf(old.address)) >= BigInt(p.amount)) {
      // Never reached the chain: sent again with the same salt, so only one can ever land.
      return proposeFromOldVault(d, s, old, p);
    } else if (p.moveId) {
      await d.repo.setRailVaultMove(p.moveId, { status: 'FAILED', error: 'never reached the chain; the balance changed, so it is planned again' });
    }
    delete s.proposals[old.id];
    d.save(s);
  }

  const bal = await c.balanceOf(old.address);
  if (bal === 0n) return null;
  const target = await vaultRow(d, SEPOLIA, s.newVaults[old.id]);
  await assertV2Target(d, s, SEPOLIA, target.address);
  const np: Proposal = { to: target.address, amount: bal.toString(), salt: d.newSalt(), moveId: d.newId() };
  // Recorded before it is sent: a proposal on the chain is never one the state does not know.
  s.proposals[old.id] = np;
  d.save(s);
  await d.repo.addRailVaultMove({
    id: np.moveId!, network: SEPOLIA, fromVault: old.id, toAddress: target.address, toVault: target.id, amount: np.amount,
    reason: 'ROTATION', status: 'PROPOSED', readyAt: new Date(), ref: np.salt, signed: null, error: 'migrate-custody-v2: proposing',
  });
  return proposeFromOldVault(d, s, old, np);
}

/** The old vault's 2-of-3, signed with two of its legacy keys (their last use), sent and read back. Returns what it waits for. */
async function proposeFromOldVault(d: MigrationDeps, s: State, old: State['legacy'][number], p: Proposal): Promise<string> {
  const c = d.sepolia;
  const owners = [
    String(await c.read('vault', old.address, 'owner0')), String(await c.read('vault', old.address, 'owner1')),
    String(await c.read('vault', old.address, 'owner2')),
  ];
  const signers = (await d.repo.legacyRailVaultSecrets(old.id)).map((k) => new ethers.Wallet(k))
    .filter((w) => owners.some((o) => same(o, w.address)));
  if (signers.length < 2) throw new Error(`old vault ${old.address}: fewer than two of its owner keys are in the database`);
  const domain = { name: 'SettlX reserve vault', version: '1', chainId: c.chainId, verifyingContract: old.address };
  const value = { to: p.to, amount: BigInt(p.amount), salt: p.salt };
  const [a, b] = await Promise.all(signers.slice(0, 2).map((w) => w.signTypedData(domain, TRANSFER_TYPES, value)));
  const tx = await c.write('gov', 'vault', old.address, 'propose', [p.to, BigInt(p.amount), p.salt, a, b]);
  const id = await c.read('vault', old.address, 'transferId', [p.to, BigInt(p.amount), p.salt]);
  const readyAt = Number((await c.read('vault', old.address, 'pending', [id])).readyAt);
  if (readyAt === 0) throw new Error(`old vault ${old.address}: proposed in ${tx}, yet nothing is pending`);
  p.seen = true;
  d.save(s);
  if (p.moveId) await d.repo.setRailVaultMove(p.moveId, { readyAt: new Date(readyAt * 1000), proposeTx: tx, error: null });
  d.log(`old vault ${old.address}: ${p.amount} to v2 vault ${p.to} proposed`);
  return `old vault ${old.address}: ${p.amount} to v2 vault ${p.to} ready at ${iso(readyAt)}`;
}

/** The Treasury: propose its whole balance to the sink, execute after its delay, repeat until it is empty. */
async function drainTreasury(d: MigrationDeps, s: State, sink: VaultRecord): Promise<string | null> {
  const c = d.sepolia;
  const at = c.legacy.treasury;
  const idOf = (p: Proposal) => c.read('treasury', at, 'withdrawalId', [c.token, p.to, BigInt(p.amount), BigInt(p.salt)]);
  const p = s.proposals.treasury;
  if (p) {
    const id = await idOf(p);
    const readyAt = Number((await c.read('treasury', at, 'pending', [id])).readyAt);
    if (readyAt > 0) {
      if (!p.seen) { p.seen = true; d.save(s); }
      if ((await c.now()) < readyAt) return `Treasury: ${p.amount} to v2 vault ${p.to} ready at ${iso(readyAt)}`;
      const k = await needHolder(d, 'legacy Treasury', 'treasury', at, 'EXECUTOR_ROLE', 'executing its withdrawal');
      if (await c.read('treasury', at, 'paused')) throw new Error(`legacy Treasury ${at} is paused, and its execute needs it unpaused: unpause it by hand (PAUSER_ROLE), then run again`);
      await c.write(k, 'treasury', at, 'execute', [id]);
      d.log(`legacy Treasury: ${p.amount} moved into v2 vault ${p.to} (${KEY_LABEL[k]})`);
    } else if (!p.seen && (await c.balanceOf(at)) >= BigInt(p.amount)) {
      // Never reached the chain: sent again with the same salt (the Treasury refuses a pending id twice).
      return proposeFromTreasury(d, s, p);
    }
    // Otherwise it was executed (by a run whose receipt was lost) or cancelled: what is left is planned again.
    delete s.proposals.treasury;
    d.save(s);
  }
  const bal = await c.balanceOf(at);
  if (bal === 0n) return null;
  await assertV2Target(d, s, SEPOLIA, sink.address);
  const np: Proposal = { to: sink.address, amount: bal.toString(), salt: d.newSalt() };
  s.proposals.treasury = np;
  d.save(s);
  return proposeFromTreasury(d, s, np);
}

async function proposeFromTreasury(d: MigrationDeps, s: State, p: Proposal): Promise<string> {
  const c = d.sepolia;
  const at = c.legacy.treasury;
  const k = await needHolder(d, 'legacy Treasury', 'treasury', at, 'EXECUTOR_ROLE', 'proposing its withdrawal');
  await c.write(k, 'treasury', at, 'propose', [c.token, p.to, BigInt(p.amount), BigInt(p.salt)]);
  const id = await c.read('treasury', at, 'withdrawalId', [c.token, p.to, BigInt(p.amount), BigInt(p.salt)]);
  const readyAt = Number((await c.read('treasury', at, 'pending', [id])).readyAt);
  if (readyAt === 0) throw new Error(`legacy Treasury: proposed, yet nothing is pending`);
  p.seen = true;
  d.save(s);
  d.log(`legacy Treasury: ${p.amount} to v2 vault ${p.to} proposed (${KEY_LABEL[k]})`);
  return `Treasury: ${p.amount} to v2 vault ${p.to} ready at ${iso(readyAt)}`;
}

/**
 * One old Stellar vault: its whole balance, in stroops, to its v2 vault
 * contract. Idempotent by the chain itself: the payment spends the vault's
 * sequence number and moves what it holds at the time, so a repeat finds 0.
 */
async function payOldStellarVault(d: MigrationDeps, s: State, old: State['legacy'][number]) {
  const x = d.stellar!;
  const bal = await x.stroops(old.address);
  if (bal === 0n) return;
  const target = await vaultRow(d, STELLAR, s.newVaults[old.id]);
  await assertV2Target(d, s, STELLAR, target.address);
  const owners = ((await vaultRow(d, STELLAR, old.id)).owners as string[]) ?? [];
  const keys = (await d.repo.legacyRailVaultSecrets(old.id)).map((k) => Keypair.fromSecret(k)).filter((k) => owners.includes(k.publicKey()));
  if (keys.length < 2) throw new Error(`old Stellar vault ${old.address}: fewer than two of its owner keys are in the database`);
  const tx = await x.pay(old.address, keys.slice(0, 2), target.address, bal);
  d.log(`old Stellar vault ${old.address}: ${bal} stroops paid into v2 vault ${target.address}`);
  await d.repo.addRailVaultMove({
    id: d.newId(), network: STELLAR, fromVault: old.id, toAddress: target.address, toVault: target.id,
    amount: (bal / 10n ** BigInt(7 - x.decimals)).toString(), reason: 'ROTATION', status: 'EXECUTED',
    readyAt: new Date(), ref: tx, signed: null, executeTx: tx, error: null,
  });
}

// ---------------------------------------------------------------------------
// Phase 4: retire
// ---------------------------------------------------------------------------

async function retireOld(d: MigrationDeps, s: State): Promise<Step> {
  if (Object.keys(s.proposals).length) throw new Error(`transfers still open: ${Object.keys(s.proposals).join(', ')}`);
  for (const old of s.legacy) {
    const row = await vaultRow(d, old.network, old.id);
    if (row.status !== 'RETIRED') {
      await d.repo.setRailVaultStatus(old.id, 'RETIRED');
      d.log(`${old.network}: legacy vault ${old.address} retired`);
    }
  }
  const ids = new Set(s.legacy.map((l) => l.id));
  for (const network of [SEPOLIA, STELLAR]) {
    for (const m of (await d.repo.railVaultMoves(network, 'PROPOSED')).filter((x) => ids.has(x.fromVault))) {
      await d.repo.setRailVaultMove(m.id, { status: 'CANCELLED', error: 'superseded by migrate-custody-v2: its vault was drained into a v2 vault and taken off the old registry' });
    }
  }
  return {};
}

// ---------------------------------------------------------------------------
// Phase 5: pause and renounce
// ---------------------------------------------------------------------------

async function renounceLegacy(d: MigrationDeps, s: State): Promise<Step> {
  const c = d.sepolia;
  const l = c.legacy;
  if (s.proposals.treasury) throw new Error('the Treasury withdrawal is still open');
  const tBal = await c.balanceOf(l.treasury);
  if (tBal > 0n) throw new Error(`the legacy Treasury still holds ${tBal}`);
  await ensurePaused(d, 'legacy Treasury', 'treasury', l.treasury);
  for (const [what, kind, at] of pausables(d)) await ensurePaused(d, what, kind, at);

  const contracts: [string, Exclude<LegacyKind, 'vault'>, string][] = [
    ['legacy Treasury', 'treasury', l.treasury],
    ...pausables(d) as [string, Exclude<LegacyKind, 'vault'>, string][],
    ['old registry', 'registry', l.registry],
  ];
  for (const [what, kind, at] of contracts) {
    for (const roleName of ROLES[kind]) {
      const raw = roleName === 'DEFAULT_ADMIN_ROLE' ? ADMIN : await legacyRoleId(() => c.read(kind, at, roleName));
      if (raw === null) { d.log(`${what} ${at}: defines no ${roleName}`); continue; }
      const id = String(raw);
      for (const k of KEYS) {
        const me = c.keys[k];
        if (!(await c.read(kind, at, 'hasRole', [id, me]))) continue;
        await c.write(k, kind, at, 'renounceRole', [id, me]);
        if (await c.read(kind, at, 'hasRole', [id, me])) throw new Error(`${what} ${at}: ${KEY_LABEL[k]} renounced ${roleName}, yet still holds it`);
        d.log(`${what} ${at}: ${KEY_LABEL[k]} renounced ${roleName}`);
      }
    }
  }
  for (const [what, kind, at] of [['legacy Treasury', 'treasury', l.treasury] as [string, LegacyKind, string], ...pausables(d)]) {
    if (!(await c.read(kind, at, 'paused'))) throw new Error(`${what} ${at} is no longer paused`);
  }
  return {};
}

// ---------------------------------------------------------------------------
// Phase 6: the legacy keys
// ---------------------------------------------------------------------------

async function forgetLegacyKeys(d: MigrationDeps, s: State): Promise<Step> {
  for (const old of s.legacy) {
    if ((await d.repo.railVaultKeyOwners(old.id)).length === 0) continue;
    const row = await vaultRow(d, old.network, old.id);
    if (row.status !== 'RETIRED') throw new Error(`${old.network} legacy vault ${old.address} is ${row.status}, not RETIRED; its keys are kept`);
    if (s.proposals[old.id]) throw new Error(`${old.network} legacy vault ${old.address} has a transfer open; its keys are kept`);
    const bal = await chainOf(d, old.network).balance(old.address);
    if (bal > 0n) throw new Error(`${old.network} legacy vault ${old.address} still holds ${bal}; its keys are kept. Run phase 3 again by setting "phase": 3 in the state file`);
    await d.repo.deleteRailVaultKeys(old.id);
    const left = await d.repo.railVaultKeyOwners(old.id);
    if (left.length) throw new Error(`${old.network} legacy vault ${old.address}: ${left.length} key row(s) still there after deleting`);
    d.log(`${old.network}: legacy vault ${old.address}: its keys are deleted`);
  }
  return {};
}

// ---------------------------------------------------------------------------
// The old Stellar vault's payment
// ---------------------------------------------------------------------------

export interface LegacyStellarDeps {
  server: Pick<rpc.Server, 'getAccount' | 'simulateTransaction' | 'sendTransaction' | 'getTransaction'>;
  passphrase: string;
  /** Pays the fee: the old vault accounts hold no XLM of their own. */
  sponsor: Keypair;
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const ENVELOPE_SECS = 120;
const GRACE_SECS = 10;

/**
 * A pre-v2 vault (a classic account, owners of weight 1, thresholds 1/2/2)
 * transfers `stroops` of the rail asset to `to` through the asset's contract.
 * The vault is the transaction's source, so the transfer's authorisation is
 * the envelope itself, signed by two owners; the sponsor pays through a fee
 * bump. Outcomes as soroban.ts invoke: NotSent when it certainly changed
 * nothing, a plain Error when it is unknown.
 */
export async function legacyStellarTransfer(
  d: LegacyStellarDeps, sac: string, vault: string, owners: Keypair[], to: string, stroops: bigint,
): Promise<string> {
  const clock = d.clock ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const nowS = () => Math.floor(clock() / 1000);
  let bump: FeeBumpTransaction;
  let maxTime: number;
  try {
    if (owners.length < 2) throw new Error('transfer: two owner keys are needed');
    const fee = String(Number(BASE_FEE) * 100);
    maxTime = nowS() + ENVELOPE_SECS;
    const op = Operation.invokeContractFunction({
      contract: sac, function: 'transfer',
      args: [new Address(vault).toScVal(), new Address(to).toScVal(), nativeToScVal(stroops, { type: 'i128' })],
    });
    const tx = new TransactionBuilder(await d.server.getAccount(vault), { fee, networkPassphrase: d.passphrase, timebounds: { minTime: 0, maxTime } })
      .addOperation(op).build();
    const sim = await d.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`transfer: ${sim.error}`);
    for (const e of (sim as rpc.Api.SimulateTransactionSuccessResponse).result?.auth ?? []) {
      if (e.credentials().switch().name !== 'sorobanCredentialsSourceAccount') throw new Error('transfer: asks for an authorisation other than the vault\'s own');
    }
    const inner = rpc.assembleTransaction(tx, sim).build();
    inner.sign(owners[0], owners[1]);
    bump = TransactionBuilder.buildFeeBumpTransaction(d.sponsor, fee, inner, d.passphrase);
    bump.sign(d.sponsor);
  } catch (e) {
    throw notSent(e);
  }
  const sent = await d.server.sendTransaction(bump);
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') throw new NotSent(`transfer: send failed (${sent.status})`);
  for (;;) {
    let r: Awaited<ReturnType<LegacyStellarDeps['server']['getTransaction']>> | null = null;
    try { r = await d.server.getTransaction(sent.hash); } catch { /* a failed read is no answer: keep looking */ }
    if (r?.status === 'SUCCESS') return sent.hash;
    if (r?.status === 'FAILED') throw new NotSent(`transfer: transaction ${sent.hash} failed`);
    if (nowS() > maxTime + GRACE_SECS) throw new Error(`transfer: transaction ${sent.hash} not confirmed by its time limit`);
    await sleep(2000);
  }
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

const ROLE_ABI = ['function hasRole(bytes32,address) view returns (bool)', 'function renounceRole(bytes32,address)'];
const PAUSE_ABI = ['function paused() view returns (bool)', 'function pause()', 'function PAUSER_ROLE() view returns (bytes32)'];
/** The pre-v2 contracts, as deployed (private blockchain contracts/origin/ at 3d6a82d and before). */
const LEGACY_ABI: Record<LegacyKind, string[]> = {
  registry: [
    ...ROLE_ABI, 'function GUARDIAN_ROLE() view returns (bytes32)',
    'function entries(address) view returns (uint8 kind, uint64 activeAt)', 'function compromised(address) view returns (bool)',
    'function isVault(address) view returns (bool)', 'function announce(address who, uint8 kind)', 'function remove(address who)',
  ],
  vault: [
    'function owner0() view returns (address)', 'function owner1() view returns (address)', 'function owner2() view returns (address)',
    'function transferId(address,uint256,bytes32) pure returns (bytes32)',
    'function pending(bytes32) view returns (address to, uint256 amount, uint64 readyAt)', 'function spent(bytes32) view returns (bool)',
    'function propose(address,uint256,bytes32,bytes,bytes) returns (bytes32)', 'function execute(bytes32)',
  ],
  treasury: [
    ...ROLE_ABI, ...PAUSE_ABI, 'function EXECUTOR_ROLE() view returns (bytes32)',
    'function withdrawalId(address,address,uint256,uint256) pure returns (bytes32)',
    'function pending(bytes32) view returns (address token, address to, uint256 amount, uint64 readyAt)',
    'function propose(address token, address to, uint256 amount, uint256 salt) returns (bytes32)', 'function execute(bytes32 id)',
  ],
  payout: [
    ...ROLE_ABI, ...PAUSE_ABI, 'function PAYER_ROLE() view returns (bytes32)', 'function FUNDER_ROLE() view returns (bytes32)',
    'function drain(address to, uint256 amount)', 'function guard() view returns (address)',
  ],
  escrow: [
    ...ROLE_ABI, ...PAUSE_ABI, 'function SWEEPER_ROLE() view returns (bytes32)',
    'function registry() view returns (address)', 'function sweepTo(address vault, uint256 amount)',
  ],
};
const abiFile = (name: string) => JSON.parse(readFileSync(join(__dirname, 'abi', `${name}.json`), 'utf8')).abi;

/** Next to .env (services/deal-engine). MIGRATE_CUSTODY_STATE overrides it (a rehearsal). */
const STATE_FILE = process.env.MIGRATE_CUSTODY_STATE || join(__dirname, '..', '..', '..', 'migrate-custody-v2.state.json');
/** The rail's units. Only the Stellar move records use it (amounts in rail units, as the runner's). */
const DECIMALS = 6;

export function loadState(path: string): State {
  if (!existsSync(path)) return newState();
  const s = JSON.parse(readFileSync(path, 'utf8')) as State;
  if (s.version !== 1 || !Number.isInteger(s.phase)) throw new Error(`${path} is not a migrate-custody-v2 state file`);
  return s;
}

export function saveState(path: string, s: State) {
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2));
  renameSync(tmp, path);
}

async function sendTx(signer: ethers.NonceManager, call: () => Promise<ethers.ContractTransactionResponse>): Promise<string> {
  let tx: ethers.ContractTransactionResponse;
  try {
    tx = await call();
  } catch (e) {
    signer.reset();
    throw e;
  }
  let r: ethers.ContractTransactionReceipt | null;
  try {
    r = await tx.wait();
  } catch (e) {
    signer.reset();
    throw e;
  }
  if (!r || r.status !== 1) { signer.reset(); throw new Error(`transaction ${tx.hash} reverted`); }
  return tx.hash;
}

/**
 * What an unset _PREVIOUS variable leaves behind, in words: an earlier escrow
 * or payout generation, if one exists, stays unpaused and in its deployer's
 * hands (audit R-08). Printed before the run; neither is required, since a
 * deployment may have had no earlier generation.
 */
export function previousLegacyWarnings(env: Record<string, string | undefined>): string[] {
  const out: string[] = [];
  if (!env.RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS) {
    out.push('WARNING: RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS is unset: no previous escrow is paused, swept or renounced. '
      + 'If an earlier DepositEscrow generation exists, it stays unpaused and administered by the key that deployed it, '
      + 'which can still unpause it, sweep what lands in it and grant any role; set it to that escrow, or confirm there is none.');
  }
  if (!env.RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS) {
    out.push('WARNING: RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS is unset: no previous payout is paused, drained or renounced. '
      + 'If an earlier RedemptionPayout generation exists, it stays unpaused and administered by the key that deployed it, '
      + 'which can still drain its float or pay it out to any address; set it to that payout, or confirm there is none.');
  }
  return out;
}

/** A v2 vault's stamped pair through its driver (read from the vault itself), or null when it is SettlX's. */
async function foreignPair(drv: ReserveDriver, address: string): Promise<[string, string] | null> {
  const [o1, o2] = await drv.stampedKeys({ id: address, address, status: 'ACTIVE', activeAt: new Date(0), replaces: null });
  return isSettlxPair(drv.expectedKeys, o1, o2) ? null : [o1, o2];
}

async function main() {
  const env = process.env;
  const required = [
    'RAILS_SEPOLIA_GOVERNANCE_KEY', 'DEPLOYER_KEY_FILE', 'RAILS_SEPOLIA_LEGACY_REGISTRY', 'RAILS_SEPOLIA_LEGACY_TREASURY',
    'RAILS_SEPOLIA_LEGACY_PAYOUT', 'RAILS_SEPOLIA_LEGACY_ESCROW', 'RAILS_SEPOLIA_REGISTRY', 'RAILS_SEPOLIA_FACTORY',
  ];
  const missing = required.filter((k) => !(k === 'RAILS_SEPOLIA_GOVERNANCE_KEY' ? secretOrUndefined(k) : env[k]));
  const rail = sepoliaRail();
  if (!rail) missing.push('the Sepolia rail (RAILS_SEPOLIA_*)');
  if (missing.length || !rail) { console.error(`custody:migrate: missing ${missing.join(', ')}`); process.exit(1); }
  for (const w of previousLegacyWarnings(env)) console.log(w);

  const drivers = reserveDrivers(DECIMALS);
  const sDrv = drivers.find((x) => x.network === SEPOLIA)!;
  const xDrv = drivers.find((x) => x.network === STELLAR);
  const xRail = stellarRail();
  const provider = rail.provider;
  // One nonce manager per address: two names for one key must not count nonces apart.
  const byAddress = new Map<string, ethers.NonceManager>([[(await rail.operator.getAddress()).toLowerCase(), rail.operator]]);
  const managed = (w: ethers.Wallet) => {
    const k = w.address.toLowerCase();
    if (!byAddress.has(k)) byAddress.set(k, new ethers.NonceManager(w));
    return byAddress.get(k)!;
  };
  const gov = managed(new ethers.Wallet(secretOrUndefined('RAILS_SEPOLIA_GOVERNANCE_KEY')!, provider));
  const deployer = managed(new ethers.Wallet(readFileSync(env.DEPLOYER_KEY_FILE!, 'utf8').trim(), provider));
  const signers: Record<KeyName, ethers.NonceManager> = { gov, deployer, operator: rail.operator };
  const v2Registry = new ethers.Contract(env.RAILS_SEPOLIA_REGISTRY!, abiFile('VaultRegistry'), provider);
  const legacyAt = (kind: LegacyKind, at: string, runner: ethers.ContractRunner) => new ethers.Contract(at, LEGACY_ABI[kind], runner);

  const sepolia: SepoliaMigrationDeps = {
    chainId: BigInt(await provider.send('eth_chainId', [])),
    token: rail.token.target as string,
    keys: { gov: await gov.getAddress(), deployer: await deployer.getAddress(), operator: await rail.operator.getAddress() },
    legacy: {
      registry: env.RAILS_SEPOLIA_LEGACY_REGISTRY!, treasury: env.RAILS_SEPOLIA_LEGACY_TREASURY!, payout: env.RAILS_SEPOLIA_LEGACY_PAYOUT!,
      escrow: env.RAILS_SEPOLIA_LEGACY_ESCROW!, escrowPrevious: env.RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS || undefined,
      payoutPrevious: env.RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS || undefined,
    },
    v2: [
      { name: 'RAILS_SEPOLIA_REGISTRY', address: env.RAILS_SEPOLIA_REGISTRY! }, { name: 'RAILS_SEPOLIA_FACTORY', address: env.RAILS_SEPOLIA_FACTORY! },
      { name: 'RAILS_SEPOLIA_ESCROW', address: rail.escrow.target as string }, { name: 'RAILS_SEPOLIA_PAYOUT', address: rail.payout.target as string },
    ],
    read: (kind, at, fn, args = []) => legacyAt(kind, at, provider).getFunction(fn)(...args),
    write: (as, kind, at, fn, args) => sendTx(signers[as], () => legacyAt(kind, at, signers[as]).getFunction(fn)(...args)),
    balanceOf: async (at) => (await rail.token.balanceOf(at)) as bigint,
    now: async () => (await provider.getBlock('latest'))!.timestamp,
    factoryBuilt: async (at) => (await v2Registry.factoryBuilt(at)) === true,
    createVault: () => sDrv.createVault(),
    foreignKeys: (at) => foreignPair(sDrv, at),
  };

  let stellar: StellarMigrationDeps | undefined;
  if (xDrv && xRail) {
    const rd = { server: xRail.soroban, passphrase: xRail.passphrase, source: xRail.sponsor };
    const sac = xRail.asset.contractId(xRail.passphrase);
    stellar = {
      decimals: DECIMALS,
      createVault: () => xDrv.createVault(),
      foreignKeys: (at) => foreignPair(xDrv, at),
      fromRegistry: async (at) => (await readContract(rd, env.RAILS_STELLAR_REGISTRY!, 'from_registry', [new Address(at).toScVal()])) === true,
      stroops: async (at) => BigInt((await readContract(rd, sac, 'balance', [new Address(at).toScVal()])) ?? 0),
      pay: (from, owners, to, amount) => legacyStellarTransfer({ server: xRail.soroban, passphrase: xRail.passphrase, sponsor: xRail.sponsor }, sac, from, owners, to, amount),
    };
  }

  const s = loadState(STATE_FILE);
  console.log(`custody:migrate: state ${STATE_FILE}, next phase ${s.phase < DONE_PHASE ? `${s.phase} (${PHASES[s.phase - 1]})` : 'none: done'}`);
  console.log('The deal-engine must be stopped for the whole migration.');
  await migrate({
    repo: new DealRepository(), sepolia, stellar,
    save: (x) => saveState(STATE_FILE, x),
    log: (l) => console.log(l),
    newSalt: () => `0x${randomBytes(32).toString('hex')}`,
    newId: () => randomUUID(),
  }, s);
  process.exit(0);
}

if (require.main === module) {
  main().catch((e) => { console.error(String((e as Error)?.message ?? e)); process.exit(1); });
}
