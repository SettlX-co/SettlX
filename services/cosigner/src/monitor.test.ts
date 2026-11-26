import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { Address, Contract, Keypair, nativeToScVal, rpc, StrKey, xdr } from '@stellar/stellar-sdk';
import { AuditLog } from './audit';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  alert, CANCELLED_ADVICE, CHECK_ANNOUNCED_ADVICE, FLOAT_ADVICE, PROPOSED_ADVICE, RESCUE_ADVICE, STALLED_ADVICE, WATCH_ONLY_ADVICE,
  tokenAmount, trimmedUnits, when, UNKNOWN_SENDER_PAGES, unknownSenders, checkPayout, ESCROW_ROLE_CHANGE_ADVICE, EXECUTED_ADVICE, RECEIVED_ADVICE, evmStep, evmTick, headWatch, heartbeat, isOverfull, KEYS_CHANGED_ADVICE, knownVaults, monitorPass,
  payoutAlertProblem, pollEvm, pollStellar, stellarStep, stellarTick, ticker, type EvmWatch, type KnownVaults,
} from './monitor';

const audit = () => AuditLog.open(join(mkdtempSync(join(tmpdir(), 'mon-')), 'a.jsonl'));
type Page = { text: string; urgent: boolean };
/** A head time that is fresh by the wall clock, in seconds. */
const fresh = () => Math.floor(Date.now() / 1000);
const pager = () => { const pages: Page[] = []; return { pages, page: async (text: string, urgent: boolean) => { pages.push({ text, urgent }); } }; };

// ---------------- EVM ----------------

const REG = new ethers.Interface([
  'event Announced(address indexed who, uint8 kind, uint64 activeAt)',
  'event Removed(address indexed who)',
  'event Compromised(address indexed who, address indexed by)',
  'event KeyProtected(address indexed who)',
  'event GuardianRemovalScheduled(address indexed who, uint64 at)',
  'event GuardianRemovalLapsed(address indexed who)',
  'event CompromiseVoted(address indexed who, address indexed by)',
  'event RescueTargetVetoed(address indexed who, address indexed by)',
  'event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)',
]);
const FAC = new ethers.Interface([
  'event KeysChanged(address cosigner, address cold)',
  'event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)',
  'event VaultCreated(address indexed vault, address owner0, address cosigner, address cold, uint64 activeAt)',
]);
const VAULT = new ethers.Interface([
  'event Proposed(bytes32 indexed id, address indexed to, uint256 amount, uint64 readyAt)',
  'event RescueProposed(bytes32 indexed id, address indexed signer)',
  'event AdminRescueCosigned(bytes32 indexed id, address indexed guardian)',
  'event Executed(bytes32 indexed id, address indexed to, uint256 amount)',
  'event Cancelled(bytes32 indexed id)',
]);
const ROLE = [
  'event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleRevoked(bytes32 indexed role, address indexed account, address indexed sender)',
  'event RoleAdminChanged(bytes32 indexed role, bytes32 indexed previousAdminRole, bytes32 indexed newAdminRole)',
  'event Paused(address account)',
  'event Unpaused(address account)',
];
const PAY = new ethers.Interface([
  ...ROLE,
  'event MaxPayoutSet(uint256 previous, uint256 current)',
  'event MaxPayoutScheduled(uint256 value, uint64 at)',
  'event MaxPayoutCancelled(uint256 value)',
  'event RoleChangeScheduled(bytes32 indexed role, address indexed account, bool grant, uint64 at)',
  'event RoleChangeCancelled(bytes32 indexed role, address indexed account, bool grant)',
  'event Drained(address indexed to, uint256 amount)',
  'event GuardSet(address guard)',
  'event Paid(bytes32 indexed redemptionRef, address indexed to, uint256 gross, uint256 fee, uint256 net)',
  'event Funded(address indexed from, uint256 amount)',
  'event Parked(address indexed vault, uint256 amount)',
  'event Surprise(uint256 x)',
]);
const ESC = new ethers.Interface([
  ...ROLE,
  'event RegistrySet(address registry)',
  'event RoleChangeScheduled(bytes32 indexed role, address indexed account, bool grant, uint64 at)',
  'event RoleChangeCancelled(bytes32 indexed role, address indexed account, bool grant)',
  'event Deposited(bytes32 indexed depositRef, bytes32 indexed accountRef, address indexed depositor, address token, uint256 gross, uint256 fee, uint256 net)',
  'event Swept(address indexed to, uint256 amount)',
]);
const ERC20 = new ethers.Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const a = () => ethers.Wallet.createRandom().address;
const registry = a(); const factory = a(); const vault = a(); const stranger = a();
const payout = a(); const escrow = a(); const token = a();
/** The vaults the watch knows the factory built, as read up to block `syncedTo`. */
const known = (vaults: string[] = [vault], syncedTo = 1_000_000): KnownVaults =>
  ({ addresses: new Set(vaults.map((v) => v.toLowerCase())), syncedTo, save: () => undefined });
const W = (p: Partial<EvmWatch> = {}): EvmWatch => ({
  registry, factory, payout, escrow, token, payoutAlertAbove: 1000n, payoutFeeBps: 0n, vaults: known(), ...p,
});

function log(iface: ethers.Interface, address: string, name: string, args: unknown[]): ethers.Log {
  const { data, topics } = iface.encodeEventLog(name, args);
  return { address, data, topics, transactionHash: '0x' + 'ee'.repeat(32), blockNumber: 5 } as unknown as ethers.Log;
}

function evmSource(logs: ethers.Log[]) {
  const filters: ethers.Filter[] = [];
  return {
    filters,
    getLogs: async (f: ethers.Filter) => {
      filters.push(f);
      const addrs = f.address ? (Array.isArray(f.address) ? f.address : [f.address]).map((x) => String(x).toLowerCase()) : null;
      const want = (f.topics ?? []) as (string[] | string | null)[];
      return logs.filter((l) => (!addrs || addrs.includes(l.address.toLowerCase()))
        && want.every((t, i) => t === null || (Array.isArray(t) ? t : [t]).map((x) => x.toLowerCase()).includes(l.topics[i]?.toLowerCase())));
    },
  };
}

test('every registry and factory event pages the guardians urgently, except routine vault creation', async () => {
  const guardian = ethers.id('GUARDIAN_ROLE');
  const src = evmSource([
    log(REG, registry, 'Announced', [a(), 2, 100]),
    log(REG, registry, 'Removed', [a()]),
    log(REG, registry, 'Compromised', [a(), a()]),
    log(REG, registry, 'KeyProtected', [a()]),
    log(REG, registry, 'GuardianRemovalScheduled', [a(), 100]),
    log(REG, registry, 'RoleGranted', [guardian, a(), a()]),
    log(REG, registry, 'RoleRevoked', [guardian, a(), a()]),
    log(FAC, factory, 'KeysChanged', [a(), a()]),
    log(FAC, factory, 'RoleGranted', [ethers.id('CREATOR_ROLE'), a(), a()]),
    log(FAC, factory, 'VaultCreated', [a(), a(), a(), a(), 100]),
  ]);
  const { pages, page } = pager();
  await pollEvm(src, W(), audit(), page, 1, 10);
  const names = ['Announced', 'Removed', 'Compromised', 'KeyProtected', 'GuardianRemovalScheduled', 'RoleGranted', 'RoleRevoked', 'KeysChanged', 'RoleGranted'];
  expect(pages.filter((p) => p.urgent).map((p) => p.text.match(/ (\w+)\(/)![1])).toEqual(names);
  expect(pages.find((p) => p.text.includes('RoleGranted'))!.text).toContain('GUARDIAN_ROLE');
  expect(pages.filter((p) => !p.urgent).map((p) => p.text)).toEqual([expect.stringContaining('VaultCreated')]);
});

// Final review I-1: a key change says what to do if nobody planned it.
test('a factory KeysChanged page says to stop the deal-engine and have two guardians declare what was built and announced since', async () => {
  const co = a(); const cold = a();
  const { pages, page } = pager();
  await pollEvm(evmSource([log(FAC, factory, 'KeysChanged', [co, cold])]), W(), audit(), page, 1, 10);
  expect(pages).toEqual([{ urgent: true, text: `Sepolia factory KeysChanged(cosigner=${co}, cold=${cold}). ACTION NEEDED: ${KEYS_CHANGED_ADVICE}. (tx ${'0x' + 'ee'.repeat(32)})` }]);
  expect(KEYS_CHANGED_ADVICE).toBe('If this key change was not planned (runbook §4.4, §4.9): stop the deal-engine now, and two guardians declare '
    + 'every vault built since and every address announced since (the new keys are protected: only the admin can declare them) (runbook §8)');
});

// Final review Minor 4: every cancel of a vault transfer pages, saying what an unplanned one means.
test('a Cancelled from a factory-built vault pages urgently, saying an unplanned cancel means a stolen stamped key; a stranger\'s is never read', async () => {
  const id = '0x' + '55'.repeat(32);
  const src = evmSource([log(VAULT, vault, 'Cancelled', [id]), log(VAULT, stranger, 'Cancelled', [id])]);
  const { pages, page } = pager();
  await pollEvm(src, W(), audit(), page, 1, 10);
  expect(pages).toEqual([{ urgent: true, text: `Sepolia: a pending transfer was cancelled in vault ${vault}. ACTION NEEDED: ${CANCELLED_ADVICE}. (proposal id ${id}, tx ${'0x' + 'ee'.repeat(32)})` }]);
  expect(CANCELLED_ADVICE).toMatch(/^a cancel nobody planned means a stolen stamped key/);
});

// Fix wave 2: the registry's new guardian events, and the payout's delayed admin moves.
test.each([
  ['CompromiseVoted', [a(), a()], /CompromiseVoted\(who=0x\w+, by=0x\w+\)/],
  ['RescueTargetVetoed', [a(), a()], /RescueTargetVetoed\(who=0x\w+, by=0x\w+\)/],
  ['GuardianRemovalLapsed', [a()], /GuardianRemovalLapsed\(who=0x\w+\)/],
] as const)('registry %s pages urgently', async (name, args, text) => {
  const { pages, page } = pager();
  await pollEvm(evmSource([log(REG, registry, name, [...args])]), W(), audit(), page, 1, 10);
  expect(pages).toEqual([{ urgent: true, text: expect.stringMatching(new RegExp(`^Sepolia registry ${text.source}`)) }]);
});

test.each([
  ['RoleChangeScheduled', [ethers.id('PAYER_ROLE'), a(), true, 1_700_000_000n], /RoleChangeScheduled\(role=PAYER_ROLE, account=0x\w+, grant=true, at=1700000000\)/],
  ['RoleChangeCancelled', [ethers.ZeroHash, a(), false], /RoleChangeCancelled\(role=DEFAULT_ADMIN_ROLE, account=0x\w+, grant=false\)/],
  ['MaxPayoutScheduled', [50_000n, 1_700_000_000n], /MaxPayoutScheduled\(value=0\.05 USDC \(50000 base units\), at=1700000000\)/],
  ['MaxPayoutCancelled', [50_000n], /MaxPayoutCancelled\(value=0\.05 USDC \(50000 base units\)\)/],
  ['Drained', [a(), 123n], /Drained\(to=0x\w+, amount=0\.000123 USDC \(123 base units\)\)/],
] as const)('payout %s pages urgently', async (name, args, text) => {
  const { pages, page } = pager();
  await pollEvm(evmSource([log(PAY, payout, name, [...args])]), W(), audit(), page, 1, 10);
  expect(pages).toEqual([{ urgent: true, text: expect.stringMatching(new RegExp(`^Sepolia payout ${text.source}`)) }]);
});

test('an escrow RoleChangeScheduled pages urgently, naming the escrow, with what to do while it waits', async () => {
  const { pages, page } = pager();
  const who = a();
  await pollEvm(evmSource([log(ESC, escrow, 'RoleChangeScheduled', [ethers.id('SWEEPER_ROLE'), who, true, 1_700_000_000n])]), W(), audit(), page, 1, 10);
  expect(pages).toEqual([{
    urgent: true,
    text: `Sepolia escrow RoleChangeScheduled(role=SWEEPER_ROLE, account=${who}, grant=true, at=1700000000). ACTION NEEDED: ${ESCROW_ROLE_CHANGE_ADVICE}. (tx ${'0x' + 'ee'.repeat(32)})`,
  }]);
  expect(ESCROW_ROLE_CHANGE_ADVICE).toMatch(/one guardian pauses the escrow now/);
  expect(ESCROW_ROLE_CHANGE_ADVICE).toMatch(/two guardians declare any vault the admin listed/);
});

test("an escrow RoleChangeCancelled pages urgently, naming the escrow; the payout's schedule carries no escrow advice", async () => {
  const { pages, page } = pager();
  await pollEvm(evmSource([
    log(ESC, escrow, 'RoleChangeCancelled', [ethers.id('PAUSER_ROLE'), a(), false]),
    log(PAY, payout, 'RoleChangeScheduled', [ethers.id('PAYER_ROLE'), a(), true, 1_700_000_000n]),
  ]), W(), audit(), page, 1, 10);
  expect(pages.map((x) => x.urgent)).toEqual([true, true]);
  expect(pages[0].text).toMatch(/^Sepolia escrow RoleChangeCancelled\(role=PAUSER_ROLE, account=0x\w+, grant=false\)\. ACTION NEEDED: check that it was planned and announced \(runbook §8\)\. \(tx 0x\w+\)$/);
  expect(pages[0].text).toContain(CHECK_ANNOUNCED_ADVICE);
  expect(pages[1].text).toMatch(/^Sepolia payout RoleChangeScheduled\(/);
  expect(pages[1].text).not.toContain(ESCROW_ROLE_CHANGE_ADVICE);
});

test('a MaxPayoutScheduled that would make the threshold miss a max payout warns the day it is scheduled', async () => {
  const { pages, page } = pager();
  await pollEvm(evmSource([log(PAY, payout, 'MaxPayoutScheduled', [1_100n, 1_700_000_000n])]), W({ payoutFeeBps: 1000n }), audit(), page, 1, 10);
  expect(pages.map((x) => [x.urgent, x.text.split('(')[0].trim()])).toEqual([
    [true, 'Sepolia payout MaxPayoutScheduled'],
    [true, 'Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout: lower it.'],
  ]);
});

test('a vault proposal is paged; one this co-signer did not sign, and every rescue, urgently', async () => {
  const ours = '0x' + '11'.repeat(32); const theirs = '0x' + '22'.repeat(32);
  const log1 = audit();
  log1.append({ at: 1, network: 'ethereum-sepolia', kind: 'evm', reason: 'REFILL', vault, to: a(), amount: '5', id: `${vault.toLowerCase()}:${ours}`, decision: 'signed' });
  const src = evmSource([
    log(VAULT, vault, 'Proposed', [ours, a(), 5n, 1_700_000_000n]),
    log(VAULT, vault, 'Proposed', [theirs, a(), 9n, 1_700_000_000n]),
    log(VAULT, vault, 'RescueProposed', [theirs, a()]),
    log(VAULT, vault, 'AdminRescueCosigned', [theirs, a()]),
    log(VAULT, stranger, 'Proposed', [theirs, a(), 9n, 1_700_000_000n]), // not a factory vault: ignored
  ]);
  const { pages, page } = pager();
  await pollEvm(src, W(), log1, page, 1, 10);
  expect(pages.map((p) => [p.urgent, /Co-signed by us: NO/.test(p.text), p.text.match(/proposed to move|RescueProposed|AdminRescueCosigned/)![0]])).toEqual([
    [false, false, 'proposed to move'],
    [true, true, 'proposed to move'],
    [true, false, 'RescueProposed'],
    [true, false, 'AdminRescueCosigned'],
  ]);
  expect(pages.every((p) => !p.text.includes(stranger))).toBe(true);
});

test('a proposal signed for one vault does not cover the same id on another vault', async () => {
  const id = '0x' + '33'.repeat(32); const other = a();
  const log1 = audit();
  log1.append({ at: 1, network: 'ethereum-sepolia', kind: 'evm', reason: 'REFILL', vault, to: a(), amount: '5', id: `${vault.toLowerCase()}:${id}`, decision: 'signed' });
  const { pages, page } = pager();
  await pollEvm(evmSource([log(VAULT, other, 'Proposed', [id, a(), 5n, 1n])]), W({ vaults: known([vault, other]) }), log1, page, 1, 10);
  expect(pages).toEqual([{ text: expect.stringContaining('Co-signed by us: NO'), urgent: true }]);
});

// Review rr2 M3: vault logs are read by address, and an over-full range is split, never retried whole for ever.

test('vault logs are read only from the known vaults, in batches of at most 100: a junk emitter is never fetched', async () => {
  const vaults = Array.from({ length: 250 }, () => a());
  const src = evmSource([
    log(VAULT, stranger, 'Proposed', ['0x' + '66'.repeat(32), a(), 9n, 1n]),
    log(VAULT, vaults[200], 'RescueProposed', ['0x' + '77'.repeat(32), a()]),
  ]);
  const { pages, page } = pager();
  await pollEvm(src, W({ vaults: known(vaults) }), audit(), page, 1, 10);
  // Every query names its addresses; none of them names the stranger.
  expect(src.filters.every((f) => f.address !== undefined)).toBe(true);
  const vaultQueries = src.filters.filter((f) => f.topics?.length === 1 && Array.isArray(f.topics[0]) && f.topics[0].length === 5);
  expect(vaultQueries.map((f) => (f.address as string[]).length)).toEqual([100, 100, 50]);
  expect(src.filters.some((f) => [f.address].flat().some((x) => String(x).toLowerCase() === stranger.toLowerCase()))).toBe(false);
  expect(pages).toEqual([{ urgent: true, text: expect.stringContaining(`vault ${vaults[200]} RescueProposed`) }]);
});

test('a vault the factory creates in the range being read is watched from that same range', async () => {
  const fresh1 = a();
  const src = evmSource([
    log(FAC, factory, 'VaultCreated', [fresh1, a(), a(), a(), 100]),
    log(VAULT, fresh1, 'Proposed', ['0x' + '88'.repeat(32), a(), 9n, 1n]),
  ]);
  const w = W({ vaults: known([]) });
  const { pages, page } = pager();
  await pollEvm(src, w, audit(), page, 1, 10);
  expect(w.vaults.addresses.has(fresh1.toLowerCase())).toBe(true);
  expect(pages.map((p) => [p.urgent, p.text.match(/VaultCreated|proposed/)![0]])).toEqual([[false, 'VaultCreated'], [true, 'proposed']]);
});

test('a vault the registry lists as built by any factory is watched too; one it announces as a payout wallet is not', async () => {
  const other = a(); const wallet = a();
  const src = evmSource([
    log(REG, registry, 'Announced', [other, 1, 100]), // announceVault: Kind.Vault
    log(REG, registry, 'Announced', [wallet, 2, 100]), // a payout wallet
  ]);
  const w = W({ vaults: known([]) });
  await pollEvm(src, w, audit(), pager().page, 1, 10);
  expect([...w.vaults.addresses]).toEqual([other.toLowerCase()]);
});

test('when the vault list is behind the cursor, the watch first reads the vaults created up to it, then pages their proposals', async () => {
  const old = a();
  const created = { ...log(FAC, factory, 'VaultCreated', [old, a(), a(), a(), 100]), blockNumber: 50 } as ethers.Log;
  const proposed = { ...log(VAULT, old, 'Proposed', ['0x' + '99'.repeat(32), a(), 9n, 1n]), blockNumber: 3_000 } as ethers.Log;
  const base = evmSource([created, proposed]);
  const src = {
    ...base,
    getLogs: async (f: ethers.Filter) => (await base.getLogs(f)).filter((l) => l.blockNumber >= Number(f.fromBlock) && l.blockNumber <= Number(f.toBlock)),
    getBlock: async () => ({ number: 3_012, timestamp: fresh() }),
  };
  let saves = 0;
  const vaults: KnownVaults = { addresses: new Set(), syncedTo: 9, save: () => { saves++; } };
  const cur = { lastDone: 2_500 }; // an upgraded co-signer: its cursor is far ahead of the (new) vault list
  const { pages, page } = pager();
  expect(await evmStep(src, W({ vaults }), audit(), page, cur, () => undefined)).toBe(true);
  expect(vaults.addresses.has(old.toLowerCase())).toBe(true);
  expect([vaults.syncedTo, cur.lastDone]).toEqual([3_000, 3_000]);
  expect(saves).toBeGreaterThan(0);
  expect(pages).toEqual([{ urgent: true, text: expect.stringContaining(`vault ${old} proposed to move 0.000009 USDC (9 base units)`) }]);
});

test('PoC inverted: an over-full block range is split until it can be read, and the watch goes on past it', async () => {
  const DENSE = 1_500;
  const attack = { ...log(REG, registry, 'RoleGranted', [ethers.id('GUARDIAN_ROLE'), a(), a()]), blockNumber: 5_000 } as ethers.Log;
  const base = evmSource([attack]);
  const ranges: string[] = [];
  const src = {
    getBlock: async () => ({ number: 10_000, timestamp: fresh() }),
    getLogs: async (f: ethers.Filter) => {
      const from = Number(f.fromBlock); const to = Number(f.toBlock);
      ranges.push(`${from}-${to}`);
      // The provider's cap: the dense block cannot be read with more than 10 blocks around it.
      if (from <= DENSE && DENSE <= to && to - from >= 10) throw new Error('query returned more than 10000 results');
      return (await base.getLogs(f)).filter((l) => l.blockNumber >= from && l.blockNumber <= to);
    },
  };
  const pages: string[] = [];
  const t = evmTick(src, W(), audit(), async (s) => { pages.push(s); }, 0, () => undefined, 30 * 60_000);
  for (let i = 0; i < 5; i++) await t();
  expect(pages).toEqual([expect.stringContaining('Sepolia registry RoleGranted(role=GUARDIAN_ROLE')]);
  expect(ranges).toContain('1-2000');
  expect(ranges.some((r) => { const [f, to] = r.split('-').map(Number); return f <= DENSE && DENSE <= to && to - f < 10; })).toBe(true);
  expect(ranges.at(-1)!.endsWith(`-${10_000 - 12}`)).toBe(true);
});

test('a single block that still cannot be read stops the cursor just before it and stalls the watch: no block is skipped', async () => {
  const BAD = 1_500;
  const before = { ...log(REG, registry, 'Removed', [a()]), blockNumber: 1_499 } as ethers.Log;
  const after = { ...log(REG, registry, 'Removed', [a()]), blockNumber: 1_501 } as ethers.Log;
  const base = evmSource([before, after]);
  const src = {
    getBlock: async () => ({ number: 10_000, timestamp: fresh() }),
    getLogs: async (f: ethers.Filter) => {
      const from = Number(f.fromBlock); const to = Number(f.toBlock);
      if (from <= BAD && BAD <= to) throw Object.assign(new Error('could not coalesce error'), { error: { code: -32005, message: 'limit exceeded' } });
      return (await base.getLogs(f)).filter((l) => l.blockNumber >= from && l.blockNumber <= to);
    },
  };
  const pages: string[] = [];
  const saved: number[] = [];
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const t = evmTick(src, W(), audit(), async (s) => { pages.push(s); }, 0, (n) => saved.push(n), 30 * 60_000);
  expect(await t()).toBe(false);
  expect(await t()).toBe(false);
  expect(saved).toEqual([BAD - 1]);
  expect(pages).toEqual([
    expect.stringContaining('Sepolia registry Removed'),
    expect.stringMatching(/^Sepolia monitor stalled: the RPC refused the log query \(too many results, or rate limited\) at block 1500; /),
  ]);
  quiet.mockRestore();
});

test('when two queries of a chunk fail at different blocks, the cursor stops just before the earlier one', async () => {
  const early = { ...log(REG, registry, 'Removed', [a()]), blockNumber: 1_100 } as ethers.Log;
  const between = { ...log(REG, registry, 'Removed', [a()]), blockNumber: 1_300 } as ethers.Log;
  const base = evmSource([early, between]);
  const src = {
    getBlock: async () => ({ number: 10_000, timestamp: fresh() }),
    getLogs: async (f: ethers.Filter) => {
      const from = Number(f.fromBlock); const to = Number(f.toBlock);
      const admin = Array.isArray(f.address) && f.address.length === 4;
      const float = f.address === token;
      if ((admin && from <= 1_500 && 1_500 <= to) || (float && from <= 1_200 && 1_200 <= to)) throw new Error('query returned more than 10000 results');
      return (await base.getLogs(f)).filter((l) => l.blockNumber >= from && l.blockNumber <= to);
    },
  };
  const pages: string[] = [];
  const saved: number[] = [];
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const t = evmTick(src, W(), audit(), async (s) => { pages.push(s); }, 0, (n) => saved.push(n), 30 * 60_000);
  expect(await t()).toBe(false);
  expect(saved).toEqual([1_199]);
  expect(pages).toEqual([
    expect.stringContaining('Sepolia registry Removed'), // block 1100, once; 1300 waits behind the cursor
    expect.stringMatching(/stalled: the RPC refused the log query .* at block 1200;/),
  ]);
  quiet.mockRestore();
});

test('a too-many-results or too-large getLogs error is told apart from an RPC that is down', () => {
  for (const m of ['query returned more than 10000 results', 'Log response size exceeded', 'response too large', 'limit exceeded']) {
    expect(isOverfull(new Error(m))).toBe(true);
  }
  expect(isOverfull(Object.assign(new Error('could not coalesce error'), { error: { code: -32005, message: 'x' } }))).toBe(true);
  expect(isOverfull(Object.assign(new Error('bad'), { info: { error: { code: -32005 } } }))).toBe(true);
  expect(isOverfull(new Error('getLogs timed out after 15000 ms'))).toBe(false);
  expect(isOverfull(new Error('connect ECONNREFUSED'))).toBe(false);
});

test('the known vaults survive a restart; a missing, broken or other-deployment file is read again from the start block', () => {
  const p = join(mkdtempSync(join(tmpdir(), 'kv-')), 'audit.log.sepolia-vaults');
  const v1 = a(); const v2 = a();
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const k = knownVaults(p, registry, factory, 100);
  expect([k.addresses.size, k.syncedTo]).toEqual([0, 99]);
  k.addresses.add(v1.toLowerCase()); k.syncedTo = 500; k.save();
  const again = knownVaults(p, registry, factory, 100);
  expect([[...again.addresses], again.syncedTo]).toEqual([[v1.toLowerCase()], 500]);
  // A new factory: its vaults are read again from the start block; the old ones stay watched.
  again.addresses.add(v2.toLowerCase()); again.save();
  const moved = knownVaults(p, registry, a(), 100);
  expect([moved.addresses.size, moved.syncedTo]).toEqual([2, 99]);
  expect(quiet).toHaveBeenCalledWith(expect.stringMatching(/written for another registry or factory/));
  writeFileSync(p, '{"torn');
  expect(knownVaults(p, registry, factory, 100).syncedTo).toBe(99);
  // Review of task 4, m3: a file that parses but has no valid vault list counts as missing.
  const source = `${registry}/${factory}`.toLowerCase();
  const invalid: unknown[] = [
    {}, null, [], 42, 'text', true, // whole files that parse but are not a vault file
    { source, syncedTo: 500 }, // no list
    ...['x', null, 42, {}, [v1, 'junk'], [v1, 7]].map((vaults) => ({ source, syncedTo: 500, vaults })), // a wrong shape
  ];
  for (const content of invalid) {
    quiet.mockClear();
    writeFileSync(p, JSON.stringify(content));
    const k2 = knownVaults(p, registry, factory, 100);
    expect([k2.addresses.size, k2.syncedTo]).toEqual([0, 99]);
    expect(quiet.mock.calls).toEqual([[expect.stringMatching(/no valid vault list; the Sepolia vault list is read again from block 100$/)]]);
  }
  quiet.mockClear();
  writeFileSync(p, '{"torn');
  knownVaults(p, registry, factory, 100);
  expect(quiet.mock.calls).toEqual([[expect.stringMatching(/not readable JSON; the Sepolia vault list is read again from block 100$/)]]);
  quiet.mockRestore();
});

test('payout and escrow admin events page urgently; their routine events do not page', async () => {
  const payer = ethers.id('PAYER_ROLE'); const sweeper = ethers.id('SWEEPER_ROLE');
  const src = evmSource([
    log(PAY, payout, 'RoleGranted', [payer, a(), a()]),
    log(PAY, payout, 'RoleRevoked', [ethers.id('PAUSER_ROLE'), a(), a()]),
    log(PAY, payout, 'RoleAdminChanged', [payer, ethers.ZeroHash, ethers.id('FUNDER_ROLE')]),
    log(PAY, payout, 'MaxPayoutSet', [10n, 10_000_000n]),
    log(PAY, payout, 'Paused', [a()]),
    log(PAY, payout, 'Unpaused', [a()]),
    log(PAY, payout, 'GuardSet', [a()]),
    log(PAY, payout, 'Paid', ['0x' + '11'.repeat(32), a(), 5n, 0n, 5n]),
    log(PAY, payout, 'Funded', [a(), 5n]),
    log(PAY, payout, 'Parked', [a(), 5n]),
    log(ESC, escrow, 'RoleGranted', [sweeper, a(), a()]),
    log(ESC, escrow, 'Paused', [a()]),
    log(ESC, escrow, 'Unpaused', [a()]),
    log(ESC, escrow, 'RegistrySet', [a()]),
    log(ESC, escrow, 'Deposited', ['0x' + '22'.repeat(32), '0x' + '33'.repeat(32), a(), token, 5n, 0n, 5n]),
    log(ESC, escrow, 'Swept', [a(), 5n]),
    log(PAY, payout, 'Surprise', [1n]),
  ]);
  const { pages, page } = pager();
  await pollEvm(src, W(), audit(), page, 1, 10);
  expect(pages.every((p) => p.urgent)).toBe(true);
  expect(pages.map((p) => p.text.split('(')[0].trim())).toEqual([
    'Sepolia payout RoleGranted', 'Sepolia payout RoleRevoked', 'Sepolia payout RoleAdminChanged', 'Sepolia payout MaxPayoutSet',
    'Sepolia payout Paused', 'Sepolia payout Unpaused', 'Sepolia payout GuardSet',
    'Sepolia escrow RoleGranted', 'Sepolia escrow Paused', 'Sepolia escrow Unpaused', 'Sepolia escrow RegistrySet',
    expect.stringMatching(/^Sepolia payout emitted an unrecognised event/),
  ]);
  expect(pages[0].text).toContain('role=PAYER_ROLE');
  expect(pages[2].text).toMatch(/role=PAYER_ROLE, previousAdminRole=DEFAULT_ADMIN_ROLE, newAdminRole=FUNDER_ROLE/);
  expect(pages[3].text).toContain('MaxPayoutSet(previous=0.00001 USDC (10 base units), current=10 USDC (10000000 base units))');
  expect(pages[11].text).toMatch(/^Sepolia payout emitted an unrecognised event \(topic 0x\w+\): this monitor cannot read it\. ACTION NEEDED: look the transaction up on the chain explorer and check what it did\. \(tx 0x\w+\)$/);
  expect(pages[7].text).toContain('role=SWEEPER_ROLE');
});

test('every transfer of the reserve token out of the payout contract above the threshold pages urgently', async () => {
  const to = a(); const other = a();
  const src = evmSource([
    log(ERC20, token, 'Transfer', [payout, to, 1001n]),
    log(ERC20, token, 'Transfer', [payout, to, 1000n]), // at the threshold: not above it
    log(ERC20, token, 'Transfer', [payout, other, 5_000_000n]),
    log(ERC20, token, 'Transfer', [stranger, to, 9_000_000n]), // not out of the payout
    log(ERC20, other, 'Transfer', [payout, to, 9_000_000n]), // another token
    log(ERC20, token, 'Transfer', [to, payout, 9_000_000n]), // into the payout
  ]);
  const { pages, page } = pager();
  await pollEvm(src, W(), audit(), page, 1, 10);
  expect(pages).toEqual([
    { urgent: true, text: `Sepolia: the payout wallet ${payout} sent 0.001001 USDC (1001 base units) to unknown address ${to}, above the PAYOUT_ALERT_ABOVE threshold of 0.001 USDC (1000 base units). ACTION NEEDED: ${FLOAT_ADVICE}. (tx 0x${'ee'.repeat(32)})` },
    { urgent: true, text: expect.stringContaining(`sent 5 USDC (5000000 base units) to unknown address ${other}`) },
  ]);
});

test('a watch-only monitor cannot tell who co-signed a proposal and says so, at low priority', async () => {
  const src = evmSource([log(VAULT, vault, 'Proposed', ['0x' + '44'.repeat(32), a(), 5n, 1n]), log(VAULT, vault, 'RescueProposed', ['0x' + '44'.repeat(32), a()])]);
  const { pages, page } = pager();
  await pollEvm(src, W({ watchOnly: true }), audit(), page, 1, 10);
  expect(pages[0]).toEqual({ urgent: false, text: expect.stringMatching(/proposed to move 0\.000005 USDC \(5 base units\) .* Co-signed by us: not checked \(watch-only\)\./) });
  expect(pages[0].text).toContain(WATCH_ONLY_ADVICE);
  expect(pages[0].text).not.toMatch(/Co-signed by us: NO|Routine/);
  expect(pages[1].urgent).toBe(true);
});

// Task 3: every execution and every receipt on a vault pages, routine or not.
const TX = '0x' + 'ee'.repeat(32);
const signedLog = (kind: 'evm' | 'stellar', id: string) => {
  const l = audit();
  l.append({ at: 1, network: kind === 'evm' ? 'ethereum-sepolia' : 'stellar-testnet', kind, reason: 'REFILL', vault: 'v', to: 't', amount: '5', id, decision: 'signed' } as any);
  return l;
};
const transferTo = (from: string, to: string, value: bigint, at = token) => log(ERC20, at, 'Transfer', [from, to, value]);

test('an EVM Executed of a vault pages: routine when the co-signer signed it, urgent when not, low priority and marked unchecked on a watch-only watcher, like a proposal', async () => {
  const mine = '0x' + '11'.repeat(32); const theirs = '0x' + '22'.repeat(32); const to = a();
  const l = signedLog('evm', `${vault.toLowerCase()}:${mine}`);
  const src = evmSource([log(VAULT, vault, 'Executed', [mine, to, 7n]), log(VAULT, vault, 'Executed', [theirs, to, 8n]), log(VAULT, stranger, 'Executed', [theirs, to, 9n])]);
  const { pages, page } = pager();
  await pollEvm(src, W(), l, page, 1, 10);
  expect(pages).toEqual([
    { urgent: false, text: `Sepolia: vault ${vault} moved 0.000007 USDC (7 base units) to unknown address ${to}. Co-signed by us: yes. Routine: no action needed. (proposal id ${mine}, tx ${TX})` },
    { urgent: true, text: `Sepolia: vault ${vault} moved 0.000008 USDC (8 base units) to unknown address ${to}. Co-signed by us: NO. ACTION NEEDED: ${EXECUTED_ADVICE}. (proposal id ${theirs}, tx ${TX})` },
  ]);
  expect(EXECUTED_ADVICE).toContain('runbook §4.4');
  const w = pager();
  await pollEvm(src, W({ watchOnly: true }), l, w.page, 1, 10);
  expect(w.pages.map((p) => p.urgent)).toEqual([false, false]);
  expect(w.pages[0].text).toBe(`Sepolia: vault ${vault} moved 0.000007 USDC (7 base units) to unknown address ${to}. Co-signed by us: not checked (watch-only). ${WATCH_ONLY_ADVICE} (proposal id ${mine}, tx ${TX})`);
  expect(w.pages.every((p) => !p.text.includes(EXECUTED_ADVICE))).toBe(true);
});

test('an incoming transfer of the rail token to a vault pages: routine from the escrow, the payout or another vault, urgent from anyone else', async () => {
  const other = a(); const sender = a();
  const src = evmSource([
    transferTo(escrow, vault, 10n), transferTo(payout, vault, 20n), transferTo(other, vault, 30n), transferTo(sender, vault, 40n),
  ]);
  const { pages, page } = pager();
  await pollEvm(src, W({ vaults: known([vault, other]) }), audit(), page, 1, 10);
  expect(pages).toEqual([
    { urgent: false, text: `Sepolia: vault ${vault} received 0.00001 USDC (10 base units) from the escrow ${escrow}. Routine: no action needed. (tx ${TX})` },
    { urgent: false, text: `Sepolia: vault ${vault} received 0.00002 USDC (20 base units) from the payout wallet ${payout}. Routine: no action needed. (tx ${TX})` },
    { urgent: false, text: `Sepolia: vault ${vault} received 0.00003 USDC (30 base units) from vault ${other}. Routine: no action needed. (tx ${TX})` },
    { urgent: true, text: `Sepolia: vault ${vault} received 0.00004 USDC (40 base units) from unknown address ${sender}, which is not the escrow, the payout wallet or a watched vault. ACTION NEEDED: ${RECEIVED_ADVICE}. (tx ${TX})` },
  ]);
  const w = pager(); // a watch-only watcher pages receipts the same way
  await pollEvm(src, W({ vaults: known([vault, other]), watchOnly: true }), audit(), w.page, 1, 10);
  expect(w.pages.map((p) => p.urgent)).toEqual([false, false, false, true]);
});

test('a transfer to a non-vault address, or of another token, is not paged; transfers are read by recipient, in chunks of the vault list', async () => {
  const src = evmSource([transferTo(escrow, stranger, 10n), transferTo(escrow, vault, 11n, a())]);
  const { pages, page } = pager();
  await pollEvm(src, W(), audit(), page, 1, 10);
  expect(pages).toEqual([]);
  const many = Array.from({ length: 250 }, a);
  const big = evmSource([transferTo(escrow, many[249], 5n)]);
  const b = pager();
  await pollEvm(big, W({ vaults: known(many) }), audit(), b.page, 1, 10);
  expect(b.pages).toEqual([{ urgent: false, text: `Sepolia: vault ${many[249]} received 0.000005 USDC (5 base units) from the escrow ${escrow}. Routine: no action needed. (tx ${TX})` }]);
  const reads = big.filters.filter((f) => f.address === token && (f.topics ?? [])[2] !== undefined);
  expect(reads).toHaveLength(3); // 250 vaults, 100 per query
  for (const f of reads) {
    const t = f.topics as (string | null | string[])[];
    expect([t[0], t[1], Array.isArray(t[2]) && t[2].length <= 100]).toEqual([ERC20.getEvent('Transfer')!.topicHash, null, true]);
  }
});

test('an over-full range of token transfers to vaults is bisected like any other vault log, and an unreadable block stalls the watch', async () => {
  const tooMany = () => new Error('query returned more than 10000 results');
  const toVaults = (f: ethers.Filter) => f.address === token && (f.topics ?? [])[2] !== undefined;
  const inner = evmSource([transferTo(a(), vault, 3n)]);
  const src = { ...inner, getLogs: async (f: ethers.Filter) => {
    if (toVaults(f) && Number(f.toBlock) > Number(f.fromBlock)) throw tooMany();
    return Number(f.fromBlock) <= 5 && 5 <= Number(f.toBlock) ? inner.getLogs(f) : []; // the log sits in block 5
  } };
  const { pages, page } = pager();
  await pollEvm(src, W(), audit(), page, 1, 8);
  expect(pages).toHaveLength(1);
  const stuck = { ...inner, getLogs: async (f: ethers.Filter) => { if (toVaults(f)) throw tooMany(); return inner.getLogs(f); } };
  await expect(pollEvm(stuck, W(), audit(), pager().page, 1, 8)).rejects.toThrow(/refused the log query/);
});

// ---------------- Stellar ----------------

const C = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const sreg = C(1); const svault = C(2); const sstranger = C(3); const sasset = C(4); const shot = Keypair.random().publicKey();
const sym = (s: string) => nativeToScVal(s, { type: 'symbol' });
const addr = (s: string) => new Address(s).toScVal();

function ev(contract: string, topic: xdr.ScVal[], value: xdr.ScVal, ledger = 10): rpc.Api.EventResponse {
  return {
    id: `${ledger}-${Math.random()}`, type: 'contract', ledger, ledgerClosedAt: '', transactionIndex: 0, operationIndex: 0,
    inSuccessfulContractCall: true, txHash: 'ab'.repeat(32), contractId: new Contract(contract), topic, value,
  } as rpc.Api.EventResponse;
}

/** `backendLatest`: the latestLedger every getEvents answer reports (the ledgers its backend has). */
function stellarSource(events: rpc.Api.EventResponse[], backendLatest = 10_000) {
  const reqs: rpc.Api.GetEventsRequest[] = [];
  const match = (e: rpc.Api.EventResponse, f: rpc.Api.EventFilter) =>
    (!f.contractIds || f.contractIds.includes(e.contractId!.contractId()))
    && (!f.topics || f.topics.some((t) => t[0] === e.topic[0].toXDR('base64')));
  return {
    reqs,
    getEvents: async (r: rpc.Api.GetEventsRequest): Promise<rpc.Api.GetEventsResponse> => {
      reqs.push(r);
      const all = events.filter((e) => r.filters.some((f) => match(e, f)));
      const from = r.cursor ? Number(r.cursor) : all.findIndex((e) => e.ledger >= r.startLedger!);
      const start = from < 0 ? all.length : from;
      const out = all.slice(start, start + (r.limit ?? 100));
      return { events: out, cursor: String(start + out.length), latestLedger: backendLatest, oldestLedger: 1, latestLedgerCloseTime: '', oldestLedgerCloseTime: '' };
    },
  };
}

test('every Stellar registry event pages the guardians urgently', async () => {
  const k = () => Keypair.random().publicKey();
  const names = ['announced', 'removed', 'compromis', 'crt_add', 'crt_rm', 'grd_add', 'grd_rm', 'grd_out', 'veto', 'cmp_vote', 'grd_lapse'];
  const events = names.map((n) => ev(sreg, [sym(n), addr(k())], xdr.ScVal.scvVoid()));
  events.push(ev(sreg, [sym('keys')], nativeToScVal([new Address(k()), new Address(k())])));
  const { pages, page } = pager();
  await pollStellar(stellarSource(events), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), page, 1, 50);
  expect(pages.map((p) => [p.urgent, p.text.split(' ')[2].replace(':', '')])).toEqual([...names, 'keys'].map((n) => [true, n]));
  expect(pages.every((p) => /\(\w[^)]*\)\. ACTION NEEDED: /.test(p.text))).toBe(true); // each says what it means and that someone must check
});

test('a Stellar registry keys page says what to do if the change was not planned (final review I-1)', async () => {
  const co = Keypair.random().publicKey(); const cold = Keypair.random().publicKey();
  const { pages, page } = pager();
  await pollStellar(stellarSource([ev(sreg, [sym('keys')], nativeToScVal([new Address(co), new Address(cold)]))]),
    { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), page, 1, 50);
  expect(pages).toEqual([{ urgent: true, text: `Stellar registry keys: [${co}, ${cold}] (the co-signer and cold keys stamped into every new vault were changed). ACTION NEEDED: ${KEYS_CHANGED_ADVICE}. (tx ${'ab'.repeat(32)})` }]);
});

test('a Stellar cancelled from a registry-built vault pages urgently with the same words; one from another contract is not paged (final review Minor 4)', async () => {
  const id = Buffer.alloc(32, 0x44); const owner = Keypair.random().publicKey();
  const { pages, page } = pager();
  await pollStellar(stellarSource([
    ev(svault, [sym('cancelled'), nativeToScVal(id)], addr(owner)),
    ev(sstranger, [sym('cancelled'), nativeToScVal(id)], addr(owner)),
  ]), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => c === svault }, audit(), page, 1, 50);
  expect(pages).toEqual([{ urgent: true, text: `Stellar: vault ${svault}: a pending transfer was cancelled (id ${id.toString('hex')}, by ${owner}). ACTION NEEDED: ${CANCELLED_ADVICE}. (tx ${'ab'.repeat(32)})` }]);
});

// Fix wave 2: topic ("veto" | "cmp_vote", who) -> by, and ("grd_lapse", who) -> ().
test.each([
  ['veto', true, 'a vault was vetoed as a rescue target'],
  ['cmp_vote', true, 'a guardian voted to declare an address compromised; nothing changes until the declaration completes'],
  ['grd_lapse', false, 'a scheduled guardian removal lapsed and was cleared'],
] as const)('Stellar registry %s pages urgently, naming who and by whom', async (name, hasBy, meaning) => {
  const who = Keypair.random().publicKey(); const by = Keypair.random().publicKey();
  const { pages, page } = pager();
  await pollStellar(stellarSource([ev(sreg, [sym(name), addr(who)], hasBy ? addr(by) : xdr.ScVal.scvVoid())]),
    { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), page, 1, 50);
  expect(pages).toEqual([{ urgent: true, text: `Stellar registry ${name}: ${who} ${hasBy ? by : 'null'} (${meaning}). ACTION NEEDED: ${CHECK_ANNOUNCED_ADVICE}. (tx ${'ab'.repeat(32)})` }]);
});

test('Stellar vault proposals and rescues from registry vaults are paged', async () => {
  const ours = Buffer.alloc(32, 0x11); const theirs = Buffer.alloc(32, 0x22);
  const to = Keypair.random().publicKey();
  const log1 = audit();
  log1.append({ at: 1, network: 'stellar-testnet', kind: 'stellar', reason: 'REFILL', vault: svault, to, amount: '5', id: `${svault}:${ours.toString('hex')}`, decision: 'signed' });
  const proposed = (id: Buffer, c = svault) => ev(c, [sym('proposed'), nativeToScVal(id)],
    nativeToScVal([new Address(to), nativeToScVal(5n, { type: 'i128' }), nativeToScVal(1_700_000_000n, { type: 'u64' })]));
  const events = [
    proposed(ours), proposed(theirs),
    ev(svault, [sym('rescue'), nativeToScVal(theirs)], addr(to)),
    ev(svault, [sym('cosigned'), nativeToScVal(theirs)], addr(to)),
    proposed(theirs, sstranger),
  ];
  const { pages, page } = pager();
  await pollStellar(stellarSource(events), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => c === svault }, log1, page, 1, 50);
  expect(pages.map((p) => [p.urgent, /Co-signed by us: NO/.test(p.text), p.text.match(/proposed to move|a rescue was proposed|co-signed an admin rescue/)![0]])).toEqual([
    [false, false, 'proposed to move'],
    [true, true, 'proposed to move'],
    [true, false, 'a rescue was proposed'],
    [true, false, 'co-signed an admin rescue'],
  ]);
  expect(pages[2].text).toBe(`Stellar: vault ${svault}: a rescue was proposed (id ${theirs.toString('hex')}, by ${to}). ACTION NEEDED: ${RESCUE_ADVICE}. (tx ${'ab'.repeat(32)})`);
});

test('a Stellar watch-only monitor marks proposals as not checked, at low priority', async () => {
  const to = Keypair.random().publicKey();
  const e = ev(svault, [sym('proposed'), nativeToScVal(Buffer.alloc(32, 0x55))],
    nativeToScVal([new Address(to), nativeToScVal(5n, { type: 'i128' }), nativeToScVal(1n, { type: 'u64' })]));
  const { pages, page } = pager();
  await pollStellar(stellarSource([e]), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true, watchOnly: true }, audit(), page, 1, 50);
  expect(pages).toEqual([{ urgent: false, text: expect.stringMatching(/proposed to move 0\.0000005 USDC \(5 base units\) to unknown address .* Co-signed by us: not checked \(watch-only\)\./) }]);
});

test('Stellar events are read page by page up to the head, and nothing past it', async () => {
  const k = () => Keypair.random().publicKey();
  const events = Array.from({ length: 7 }, (_, i) => ev(sreg, [sym('grd_add'), addr(k())], xdr.ScVal.scvVoid(), 10 + i));
  const src = stellarSource(events);
  const { pages, page } = pager();
  await pollStellar(src, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), page, 1, 14, 2);
  expect(pages.length).toBe(5); // ledgers 10..14
  expect(src.reqs.some((r) => r.cursor)).toBe(true);
});

// Task 3: Stellar executions, and SAC transfers into registry-built vaults.
const sxfer = (from: string, to: string, amount: bigint, topics: xdr.ScVal[] = [], contract = sasset, ledger = 10) =>
  ev(contract, [sym('transfer'), addr(from), addr(to), ...topics], nativeToScVal(amount, { type: 'i128' }), ledger);

test('a Stellar executed of a registry-built vault pages: routine when the co-signer signed it, urgent when not, low priority and marked unchecked watch-only, like a proposal', async () => {
  const mine = Buffer.alloc(32, 0x11); const theirs = Buffer.alloc(32, 0x22); const to = Keypair.random().publicKey();
  const l = signedLog('stellar', `${svault}:${mine.toString('hex')}`);
  const executed = (id: Buffer, amount: bigint, c = svault) => ev(c, [sym('executed'), nativeToScVal(id)], nativeToScVal([new Address(to), nativeToScVal(amount, { type: 'i128' })]));
  const events = [executed(mine, 7n), executed(theirs, 8n), executed(theirs, 9n, sstranger)];
  const w = (watchOnly = false) => ({ registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c: string) => c === svault, watchOnly });
  const { pages, page } = pager();
  await pollStellar(stellarSource(events), w(), l, page, 1, 50);
  expect(pages).toEqual([
    { urgent: false, text: `Stellar: vault ${svault} moved 0.0000007 USDC (7 base units) to unknown address ${to}. Co-signed by us: yes. Routine: no action needed. (proposal id ${mine.toString('hex')}, tx ${'ab'.repeat(32)})` },
    { urgent: true, text: `Stellar: vault ${svault} moved 0.0000008 USDC (8 base units) to unknown address ${to}. Co-signed by us: NO. ACTION NEEDED: ${EXECUTED_ADVICE}. (proposal id ${theirs.toString('hex')}, tx ${'ab'.repeat(32)})` },
  ]);
  const o = pager();
  await pollStellar(stellarSource(events), w(true), l, o.page, 1, 50);
  expect(o.pages.map((p) => p.urgent)).toEqual([false, false]);
  expect(o.pages[0].text).toContain('Co-signed by us: not checked (watch-only).');
  expect(o.pages.every((x) => !x.text.includes(EXECUTED_ADVICE))).toBe(true);
});

test('a SAC transfer of the rail asset to a registry-built vault pages: routine from the hot wallet or another vault, urgent from anyone else', async () => {
  const vault2 = C(5); const sender = Keypair.random().publicKey(); const csender = C(6);
  const events = [
    sxfer(shot, svault, 10n), sxfer(vault2, svault, 20n, [nativeToScVal('USDC:GABC', { type: 'string' })]),
    sxfer(sender, svault, 30n), sxfer(csender, svault, 40n),
    sxfer(sender, svault, 50n, [], sstranger), // another contract's transfer event: never paged
  ];
  const watch = (watchOnly = false) => ({ registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c: string) => c === svault || c === vault2, watchOnly });
  const tx = 'ab'.repeat(32);
  const { pages, page } = pager();
  await pollStellar(stellarSource(events), watch(), audit(), page, 1, 50);
  expect(pages).toEqual([
    { urgent: false, text: `Stellar: vault ${svault} received 0.000001 USDC (10 base units) from the hot wallet ${shot}. Routine: no action needed. (tx ${tx})` },
    { urgent: false, text: `Stellar: vault ${svault} received 0.000002 USDC (20 base units) from vault ${vault2}. Routine: no action needed. (tx ${tx})` },
    { urgent: true, text: `Stellar: vault ${svault} received 0.000003 USDC (30 base units) from unknown address ${sender}, which is not the hot wallet or a registry-built vault. ACTION NEEDED: ${RECEIVED_ADVICE}. (tx ${tx})` },
    { urgent: true, text: `Stellar: vault ${svault} received 0.000004 USDC (40 base units) from unknown address ${csender}, which is not the hot wallet or a registry-built vault. ACTION NEEDED: ${RECEIVED_ADVICE}. (tx ${tx})` },
  ]);
  const o = pager();
  await pollStellar(stellarSource(events), watch(true), audit(), o.page, 1, 50);
  expect(o.pages.map((p) => p.urgent)).toEqual([false, false, true, true]);
});

test('a SAC transfer to a non-vault contract or an account is not paged, and only contracts are asked of the registry; the filter names the asset and the transfer topic', async () => {
  const asked: string[] = [];
  const dest = Keypair.random().publicKey(); const sender = Keypair.random().publicKey();
  const src = stellarSource([sxfer(shot, sstranger, 10n), sxfer(sender, dest, 11n), sxfer(shot, svault, 12n, [], sasset, 11)]);
  const { pages, page } = pager();
  await pollStellar(src, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => { asked.push(c); return c === svault; } }, audit(), page, 1, 50);
  expect(pages.map((p) => p.text)).toEqual([expect.stringContaining(`vault ${svault} received 0.0000012 USDC (12 base units) from the hot wallet ${shot}`)]);
  expect(asked.every((c) => c.startsWith('C'))).toBe(true);
  expect(asked.filter((c) => c === svault)).toHaveLength(1); // asked once per pass
  const f = src.reqs.flatMap((r) => r.filters).find((x) => x.contractIds?.includes(sasset))!;
  expect(f.topics).toEqual([[sym('transfer').toXDR('base64'), '*', '*'], [sym('transfer').toXDR('base64'), '*', '*', '*']]);
});

test('a SAC transfer whose data is a map holding the amount (a muxed recipient) pages the amount', async () => {
  const e = ev(sasset, [sym('transfer'), addr(shot), addr(svault)], nativeToScVal({ amount: nativeToScVal(77n, { type: 'i128' }), to_muxed_id: nativeToScVal(5n, { type: 'u64' }) }));
  const { pages, page } = pager();
  await pollStellar(stellarSource([e]), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => c === svault }, audit(), page, 1, 50);
  expect(pages).toEqual([{ urgent: false, text: `Stellar: vault ${svault} received 0.0000077 USDC (77 base units) from the hot wallet ${shot}. Routine: no action needed. (tx ${'ab'.repeat(32)})` }]);
});

test('the Stellar vault event filter stays within the 5-topic cap of stellar-rpc', async () => {
  const src = stellarSource([]);
  await pollStellar(src, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), pager().page, 1, 50);
  for (const r of src.reqs) for (const f of r.filters) expect((f.topics ?? []).length).toBeLessThanOrEqual(5);
  expect(src.reqs.flatMap((r) => r.filters).some((f) => (f.topics ?? []).length === 5)).toBe(true);
});

test('a flood of unknown-sender receipts pages the first few, then one urgent summary of the rest, on each chain; routine receipts are never capped', async () => {
  const n = UNKNOWN_SENDER_PAGES + 3;
  const evm = evmSource([
    ...Array.from({ length: n }, (_, i) => transferTo(a(), vault, BigInt(i + 1))),
    ...Array.from({ length: n }, () => transferTo(escrow, vault, 1n)),
    log(VAULT, vault, 'Cancelled', ['0x' + '55'.repeat(32)]),
  ]);
  const e = pager();
  await pollEvm(evm, W(), audit(), e.page, 1, 10);
  const stranger1 = e.pages.filter((p) => p.text.includes('from unknown address'));
  expect(stranger1).toHaveLength(UNKNOWN_SENDER_PAGES);
  expect(e.pages.filter((p) => !p.urgent)).toHaveLength(n); // every routine receipt still pages
  expect(e.pages.filter((p) => p.text.includes('a pending transfer was cancelled'))).toHaveLength(1); // other urgent pages are not buried
  const sum = (UNKNOWN_SENDER_PAGES + 1 + n) * (n - UNKNOWN_SENDER_PAGES) / 2; // amounts 6..8
  expect(e.pages[e.pages.length - 1]).toEqual({ urgent: true, text: `Sepolia: 3 more transfers from unknown senders into watched vaults this pass (only the first ${UNKNOWN_SENDER_PAGES} are paged one by one), totalling 0.000021 USDC (${sum} base units). ACTION NEEDED: ${RECEIVED_ADVICE}. The chain explorer lists every one of these transfers.` });
  const few = pager(); // at the cap, no summary
  await pollEvm(evmSource(Array.from({ length: UNKNOWN_SENDER_PAGES }, () => transferTo(a(), vault, 1n))), W(), audit(), few.page, 1, 10);
  expect(few.pages).toHaveLength(UNKNOWN_SENDER_PAGES);

  const st = pager();
  const events = Array.from({ length: n }, (_, i) => sxfer(Keypair.random().publicKey(), svault, BigInt(i + 1)));
  await pollStellar(stellarSource(events), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => c === svault }, audit(), st.page, 1, 50);
  expect(st.pages).toHaveLength(UNKNOWN_SENDER_PAGES + 1);
  expect(st.pages.every((p) => p.urgent)).toBe(true);
  expect(st.pages[st.pages.length - 1].text).toBe(`Stellar: 3 more transfers from unknown senders into watched vaults this pass (only the first ${UNKNOWN_SENDER_PAGES} are paged one by one), totalling 0.0000021 USDC (${sum} base units). ACTION NEEDED: ${RECEIVED_ADVICE}. The chain explorer lists every one of these transfers.`);
});

test('the unknown-sender cap is per pass on EVM: one step reading several windows pages 5 receipts and one summary, not 5 per window', async () => {
  const at = (n: number, from: string, value: bigint) => ({ ...transferTo(from, vault, value), blockNumber: n }) as ethers.Log;
  const logs = [at(100, a(), 1n), at(101, a(), 2n), at(102, a(), 3n), at(2500, a(), 4n), at(2501, a(), 5n), at(2502, a(), 6n), at(4500, a(), 7n), at(4501, a(), 8n)];
  const inner = evmSource(logs);
  const src = {
    filters: inner.filters,
    getBlock: async () => ({ number: 4600 + 12, timestamp: fresh() }),
    getLogs: async (f: ethers.Filter) => (await inner.getLogs(f)).filter((l) => l.blockNumber >= Number(f.fromBlock) && l.blockNumber <= Number(f.toBlock)),
  };
  const { pages, page } = pager();
  const cur = { lastDone: 0 };
  expect(await evmStep(src, W(), audit(), page, cur, () => undefined)).toBe(true);
  expect(src.filters.filter((f) => f.fromBlock !== undefined && f.address === token && (f.topics ?? [])[2] !== undefined).length).toBeGreaterThanOrEqual(3); // several windows were read
  expect(pages).toHaveLength(UNKNOWN_SENDER_PAGES + 1);
  expect(pages.slice(0, UNKNOWN_SENDER_PAGES).every((p) => p.urgent && p.text.includes('received'))).toBe(true);
  expect(pages[UNKNOWN_SENDER_PAGES].urgent).toBe(true);
  expect(pages[UNKNOWN_SENDER_PAGES].text).toMatch(/^Sepolia: 3 more transfers from unknown senders into watched vaults this pass .*, totalling 0\.000021 USDC \(21 base units\)\. ACTION NEEDED: /);
});

test('an unknown-sender summary that cannot be delivered stays owed and goes out with the next pass; the next pass has a fresh cap', async () => {
  const sent: Page[] = [];
  let down = true;
  const page = async (text: string, urgent: boolean) => {
    if (down && text.includes('more transfer')) throw new Error('webhook down');
    sent.push({ text, urgent });
  };
  const u = unknownSenders(page, 'Sepolia');
  for (let i = 0; i < UNKNOWN_SENDER_PAGES + 1; i++) await u.page(`r${i}`, 1n);
  await expect(u.flush()).rejects.toThrow('webhook down');
  down = false;
  await u.flush();
  expect(sent.map((x) => x.text)).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', `Sepolia: 1 more transfer from unknown senders into watched vaults this pass (only the first ${UNKNOWN_SENDER_PAGES} are paged one by one), totalling 0.000001 USDC (1 base units). ACTION NEEDED: ${RECEIVED_ADVICE}. The chain explorer lists every one of these transfers.`]);
  await u.page('fresh', 1n);
  expect(sent[sent.length - 1].text).toBe('fresh'); // the cap started again
});

test('a Stellar transfer whose amount cannot be read is counted in the summary, which says its total excludes it', async () => {
  const odd = ev(sasset, [sym('transfer'), addr(Keypair.random().publicKey()), addr(svault)], nativeToScVal({ to_muxed_id: nativeToScVal(5n, { type: 'u64' }) }));
  const events = [...Array.from({ length: UNKNOWN_SENDER_PAGES }, (_, i) => sxfer(Keypair.random().publicKey(), svault, BigInt(i + 1))),
    odd, sxfer(Keypair.random().publicKey(), svault, 10n)];
  const { pages, page } = pager();
  await pollStellar(stellarSource(events), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => c === svault }, audit(), page, 1, 50);
  expect(pages[pages.length - 1]).toEqual({ urgent: true,
    text: expect.stringMatching(/^Stellar: 2 more transfers from unknown senders into watched vaults this pass .*, totalling 0\.000001 USDC \(10 base units\) \(excluding 1 transfer whose amount could not be read\)\. ACTION NEEDED: / ) });
});

// ---------------- delivery and stalls ----------------

test('alert throws when the webhook answers non-2xx or cannot be reached', async () => {
  const srv = createServer((_req, res) => { res.writeHead(500); res.end(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  try {
    await expect(alert(`http://127.0.0.1:${port}/hook`, 'x', true)).rejects.toThrow(/500/);
  } finally {
    await new Promise((r) => srv.close(r));
  }
  await expect(alert(`http://127.0.0.1:${port}/hook`, 'x', true)).rejects.toThrow(); // nobody listening now
});

test('a page that cannot be delivered leaves the EVM cursor where it was', async () => {
  const src = { ...evmSource([log(REG, registry, 'Removed', [a()])]), getBlock: async () => ({ number: 100, timestamp: fresh() }) };
  const saved: number[] = [];
  const cur = { lastDone: 10 };
  const failing = async () => { throw new Error('webhook down'); };
  await expect(evmStep(src, W(), audit(), failing, cur, (n) => saved.push(n))).rejects.toThrow('webhook down');
  expect(cur.lastDone).toBe(10);
  expect(saved).toEqual([]);
  const { pages, page } = pager();
  expect(await evmStep(src, W(), audit(), page, cur, (n) => saved.push(n))).toBe(true);
  expect(pages).toHaveLength(1);
  expect(cur.lastDone).toBe(100 - 12);
  expect(saved).toEqual([88]);
});

test('a page that cannot be delivered leaves the Stellar cursor where it was', async () => {
  const k = Keypair.random().publicKey();
  const src = {
    ...stellarSource([ev(sreg, [sym('grd_add'), addr(k)], xdr.ScVal.scvVoid(), 20)]),
    getLatestLedger: async () => ({ sequence: 30, closeTime: String(fresh()) }), getHealth: async () => ({ oldestLedger: 1 }),
  };
  const cur = { lastDone: 10 };
  const saved: number[] = [];
  await expect(stellarStep(src, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), async () => { throw new Error('down'); }, cur, (n) => saved.push(n))).rejects.toThrow();
  expect([cur.lastDone, saved]).toEqual([10, []]);
});

// Review of task 4, m1: getLatestLedger and getEvents can reach different backends.
test('the Stellar cursor never passes the latestLedger the getEvents answer reports, and a lagging backend reads as behind', async () => {
  const k = Keypair.random().publicKey();
  const late = ev(sreg, [sym('grd_add'), addr(k)], xdr.ScVal.scvVoid(), 680); // exists, but the events backend has not got there
  let backend = 650;
  const events = [late];
  const src = {
    getEvents: async (r: rpc.Api.GetEventsRequest) => stellarSource(events.filter((e) => e.ledger <= backend), backend).getEvents(r),
    getLatestLedger: async () => ({ sequence: 700, closeTime: String(fresh()) }), getHealth: async () => ({ oldestLedger: 1 }),
  };
  const cur = { lastDone: 600 };
  const saved: number[] = [];
  const { pages, page } = pager();
  expect(await stellarStep(src, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), page, cur, (n) => saved.push(n))).toBe(false);
  expect([cur.lastDone, saved, pages]).toEqual([650, [650], []]);
  backend = 700; // it catches up: the event at 680 is read, not skipped
  expect(await stellarStep(src, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), page, cur, (n) => saved.push(n))).toBe(true);
  expect(pages.map((p) => p.text)).toEqual([expect.stringContaining('grd_add')]);
  expect(cur.lastDone).toBe(700);
});

test('a Stellar cursor older than the RPC keeps is paged as a gap, then the watch resumes at the oldest ledger', async () => {
  const k = Keypair.random().publicKey();
  const src = {
    ...stellarSource([ev(sreg, [sym('grd_add'), addr(k)], xdr.ScVal.scvVoid(), 600)]),
    getLatestLedger: async () => ({ sequence: 700, closeTime: String(fresh()) }), getHealth: async () => ({ oldestLedger: 500 }),
  };
  const cur = { lastDone: 100 };
  const { pages, page } = pager();
  await stellarStep(src, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true }, audit(), page, cur, () => undefined);
  expect(pages[0]).toEqual({ urgent: true, text: expect.stringMatching(/ledgers 101\.\.499 were never watched .*resumes at ledger 500\. ACTION NEEDED: check those ledgers by hand\.$/) });
  expect(src.reqs[0].startLedger).toBe(500);
  expect(pages[1].text).toContain('grd_add');
  expect(cur.lastDone).toBe(700);
});

test('a failing poll pages a stall once per episode, and once more on recovery', async () => {
  const { pages, page } = pager();
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  let fail = true;
  const tick = ticker('Sepolia', async () => { if (fail) throw new Error('rpc down'); return true; }, page, 30 * 60_000);
  await tick(); await tick(); await tick();
  expect(pages).toEqual([{ urgent: true, text: `Sepolia monitor stalled: poll failed: rpc down. Until it recovers nobody is watching Sepolia, and the heartbeat stops. ACTION NEEDED: ${STALLED_ADVICE}.` }]);
  fail = false;
  await tick(); await tick();
  expect(pages.slice(1)).toEqual([{ urgent: true, text: 'Sepolia monitor recovered: it is watching Sepolia again. The pages that follow cover the gap; read them.' }]);
  fail = true;
  await tick();
  expect(pages).toHaveLength(3); // a new episode pages again
  expect(quiet).toHaveBeenCalledWith('Sepolia watch:', 'poll failed: rpc down');
  quiet.mockRestore();
});

test('a poll that throws a plain object pages what the object says, not [object Object]', async () => {
  const { pages, page } = pager();
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const tick = ticker('Stellar', async () => { throw { code: -32603, message: 'internal error' }; }, page, 30 * 60_000);
  await tick();
  expect(pages).toEqual([{ urgent: true, text: expect.stringMatching(/^Stellar monitor stalled: poll failed: \{"code":-32603,"message":"internal error"\}\. Until it recovers /) }]);
  quiet.mockRestore();
});

test('failing polls page only once they have failed without a break for the grace period', async () => {
  const { pages, page } = pager();
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  let t = 0;
  let fail = true;
  const tick = ticker('Stellar', async () => { if (fail) throw new Error('timed out'); return true; }, page, 30 * 60_000, () => t, 5 * 60_000);
  expect(await tick()).toBe(false); // the heartbeat stops at once
  t = 4 * 60_000;
  expect(await tick()).toBe(false);
  expect(pages).toEqual([]);
  expect(quiet).toHaveBeenCalledTimes(2); // every failure is still logged
  fail = false; // a hiccup that clears inside the grace period pages nothing, not even a recovery
  t = 4.5 * 60_000;
  expect(await tick()).toBe(true);
  fail = true;
  t = 5 * 60_000; await tick();
  t = 9.5 * 60_000; await tick();
  expect(pages).toEqual([]); // the grace period restarted with the new run of failures
  t = 10 * 60_000; await tick();
  expect(pages).toEqual([{ urgent: true, text: expect.stringMatching(/^Stellar monitor stalled: poll failed: timed out \(failing for 5 min\)\. Until it recovers /) }]);
  fail = false;
  t = 11 * 60_000; await tick();
  expect(pages.slice(1)).toEqual([{ urgent: true, text: expect.stringMatching(/^Stellar monitor recovered: /) }]);
  quiet.mockRestore();
});

test('a poll failure inside the grace period does not page a recovery from an earlier stall', async () => {
  const { pages, page } = pager();
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  let t = 0;
  let step: () => Promise<boolean> = async () => false;
  const tick = ticker('Sepolia', () => step(), page, 60_000, () => t, 5 * 60_000);
  t = 2 * 60_000; await tick(); // behind the head for too long
  expect(pages).toEqual([{ urgent: true, text: expect.stringMatching(/^Sepolia monitor stalled: behind the head for more than 1 min\. Until it recovers /) }]);
  step = async () => { throw new Error('rpc down'); };
  t = 3 * 60_000; await tick();
  expect(pages).toHaveLength(1);
  step = async () => true;
  t = 4 * 60_000; await tick();
  expect(pages.slice(1)).toEqual([{ urgent: true, text: expect.stringMatching(/^Sepolia monitor recovered: /) }]);
  quiet.mockRestore();
});

test('a cursor that stays behind the head for longer than the limit pages a stall', async () => {
  const { pages, page } = pager();
  let t = 0;
  let caughtUp = false;
  const tick = ticker('Stellar', async () => caughtUp, page, 30 * 60_000, () => t);
  t = 29 * 60_000; await tick();
  expect(pages).toEqual([]);
  t = 31 * 60_000; await tick(); t = 40 * 60_000; await tick();
  expect(pages).toEqual([{ urgent: true, text: expect.stringMatching(/Stellar monitor stalled: .*behind the head/) }]);
  caughtUp = true; await tick();
  expect(pages[1].text).toMatch(/recovered/);
});

test('a stall page that cannot be delivered is tried again on the next tick', async () => {
  const pages: string[] = [];
  let up = false;
  const page = async (text: string) => { if (!up) throw new Error('webhook down'); pages.push(text); };
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const tick = ticker('Sepolia', async () => { throw new Error('rpc down'); }, page, 1000);
  await tick();
  up = true;
  await tick(); await tick();
  expect(pages).toHaveLength(1);
  quiet.mockRestore();
});

// ---------------- liveness ----------------

test('a tick reports whether its pass was healthy', async () => {
  const { page } = pager();
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  let t = 0;
  let step: () => Promise<boolean> = async () => true;
  const tick = ticker('Sepolia', () => step(), page, 30 * 60_000, () => t);
  expect(await tick()).toBe(true);
  step = async () => { throw new Error('rpc down'); };
  expect(await tick()).toBe(false);
  step = async () => false; t = 10 * 60_000; // behind, within the window
  expect(await tick()).toBe(true);
  t = 40 * 60_000; // behind for longer than the window
  expect(await tick()).toBe(false);
  quiet.mockRestore();
});

test('the heartbeat is pinged after a complete pass, and not after a failed one', async () => {
  const beats: number[] = [];
  const beat = async () => { beats.push(1); };
  await monitorPass([async () => true, async () => true], beat);
  expect(beats).toHaveLength(1);
  await monitorPass([async () => true, async () => false], beat);
  await monitorPass([async () => false, async () => true], beat);
  expect(beats).toHaveLength(1);
  await monitorPass([async () => true], beat);
  expect(beats).toHaveLength(2);
});

test('a failed heartbeat ping is logged, never thrown, and pinged again on the next pass', async () => {
  const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  let up = false; let beats = 0;
  const beat = async () => { if (!up) throw new Error('hc down'); beats++; };
  await expect(monitorPass([async () => true], beat)).resolves.toBeUndefined();
  expect(err).toHaveBeenCalledWith('heartbeat not delivered:', 'hc down');
  up = true;
  await monitorPass([async () => true], beat);
  expect(beats).toBe(1);
  err.mockRestore();
});

test('heartbeat pings the URL, throws on a non-2xx answer or no answer, and does nothing without a URL (dev)', async () => {
  const hits: string[] = [];
  let status = 200;
  const srv = createServer((req, res) => { hits.push(`${req.method} ${req.url}`); res.writeHead(status); res.end(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  try {
    await heartbeat(`http://127.0.0.1:${port}/ping/abc`, [0, 0]);
    expect(hits).toEqual(['GET /ping/abc']);
    status = 503;
    await expect(heartbeat(`http://127.0.0.1:${port}/ping/abc`, [0, 0])).rejects.toThrow(/503/);
  } finally {
    await new Promise((r) => srv.close(r));
  }
  await expect(heartbeat(`http://127.0.0.1:${port}/ping/abc`, [0, 0])).rejects.toThrow();
  await expect(heartbeat(undefined)).resolves.toBeUndefined();
});

test('a heartbeat ping that fails on the network or with a 5xx is retried within the pass, and lands', async () => {
  const answers = [503, 502, 200];
  let hits = 0;
  const srv = createServer((_req, res) => { res.writeHead(answers[hits++] ?? 200); res.end(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  try {
    await expect(heartbeat(`http://127.0.0.1:${port}/ping/abc`, [0, 0])).resolves.toBeUndefined();
    expect(hits).toBe(3);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('a 4xx heartbeat answer is not retried: the URL itself is wrong', async () => {
  let hits = 0;
  const srv = createServer((_req, res) => { hits++; res.writeHead(404); res.end(); });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  try {
    await expect(heartbeat(`http://127.0.0.1:${port}/ping/abc`, [0, 0])).rejects.toThrow(/404/);
    expect(hits).toBe(1);
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('a heartbeat that cannot reach the server says why, not just "fetch failed"', async () => {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  await new Promise((r) => srv.close(r));
  await expect(heartbeat(`http://127.0.0.1:${port}/ping/abc`, [0, 0])).rejects.toThrow(/ECONNREFUSED/);
});

test('a pass with no watch at all never pings the heartbeat', async () => {
  let beats = 0;
  await monitorPass([], async () => { beats++; });
  expect(beats).toBe(0);
});

// Review rr2 M2: a frozen RPC that still answers looks exactly like "caught up".
test.each([false, true])('an RPC whose head never moves pages a stall once per watch and stops the heartbeat (watch-only: %s)', async (watchOnly) => {
  const head = { evm: 1_000, ledger: 5_000, time: 0 }; // frozen at clock 0
  let reads = 0;
  const evmRpc = { getBlock: async () => ({ number: head.evm, timestamp: head.time }), getLogs: async () => { reads++; return []; } };
  const stellarRpc = {
    getLatestLedger: async () => ({ sequence: head.ledger, closeTime: String(head.time) }), getHealth: async () => ({ oldestLedger: 1 }),
    getEvents: async () => { reads++; return { events: [], cursor: '', latestLedger: head.ledger, oldestLedger: 1, latestLedgerCloseTime: '0', oldestLedgerCloseTime: '0' } as any; },
  };
  const pages: string[] = [];
  const page = async (t: string) => { pages.push(t); };
  const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  let clock = 0;
  const realNow = Date.now;
  Date.now = () => clock;
  try {
    const ticks = [
      evmTick(evmRpc, W({ watchOnly }), audit(), page, head.evm - 12, () => undefined, 30 * 60_000, [], 600),
      stellarTick(stellarRpc, { registry: sreg, asset: sasset, hot: shot, fromRegistry: async () => true, watchOnly }, audit(), page, head.ledger, () => undefined, 30 * 60_000, 600),
    ];
    let beats = 0;
    const beat = async () => { beats++; };
    // 48 hours of passes, 30 s apart, while the real chains move on.
    for (let i = 0; i < 48 * 120; i++) { clock += 30_000; await monitorPass(ticks, beat); }
    expect(beats).toBe(20); // only while the head was at most 600 s old
    expect(pages.map((p) => p.split(' Until it recovers')[0]).sort()).toEqual([
      'Sepolia monitor stalled: chain head 1000 is 630 s old by its own time (limit 600 s).',
      'Stellar monitor stalled: chain head 5000 is 630 s old by its own time (limit 600 s).',
    ]);
    // The chains come back: each watch pages its recovery and the heartbeat resumes.
    head.evm += 1; head.ledger += 1; head.time = clock / 1000;
    await monitorPass(ticks, beat);
    expect(pages.filter((p) => /monitor recovered/.test(p))).toHaveLength(2);
    expect(beats).toBe(21);
    expect(reads).toBeGreaterThan(0);
  } finally {
    Date.now = realNow;
    quiet.mockRestore();
  }
});

test('a head is stale when its own time is too old, or when its number has not moved for longer than the limit', () => {
  let t = 1_000_000_000_000; // ms
  const check = headWatch(600, () => t);
  const s = () => t / 1000;
  expect(check(10, s())).toBeNull();
  expect(check(10, s() - 601)).toBe('chain head 10 is 601 s old by its own time (limit 600 s)');
  // A provider that keeps stamping fresh times on a head that never moves.
  t += 600_000; expect(check(10, s())).toBeNull();
  t += 1_000; expect(check(10, s())).toBe('chain head has stayed at 10 for 601 s (limit 600 s)');
  // It moves again: fresh.
  expect(check(11, s())).toBeNull();
  // A head that goes back (a stale backend behind a balancer) does not count as moving.
  t += 300_000; expect(check(9, s())).toBeNull();
  t += 301_000; expect(check(9, s())).toBe('chain head has stayed at 11 for 601 s (limit 600 s)');
  // A head without a usable time is never trusted.
  expect(check(12, Number.NaN)).toBe('the RPC gives no time for its head 12');
});

test('the threshold must be below the NET leg of a max payout: maxPayout less its fee', () => {
  expect(payoutAlertProblem(999n, 1000n, 0n)).toBeNull();
  expect(payoutAlertProblem(1000n, 1000n, 0n)).toMatch(/PAYOUT_ALERT_ABOVE does not catch a max payout: lower it/);
  // 10% fee: a max payout of 10000 sends 9000 to the customer.
  expect(payoutAlertProblem(8999n, 10_000n, 1000n)).toBeNull();
  const p = payoutAlertProblem(9000n, 10_000n, 1000n)!;
  expect(p).toMatch(/does not catch a max payout: lower it/);
  expect(p).toContain('net leg is 9000');
  expect(p).toContain('below 9000');
  // The contract rounds the fee down, so the net leg rounds up: 10001 at 10% pays a fee of 1000 and a net of 9001.
  expect(payoutAlertProblem(9000n, 10_001n, 1000n)).toBeNull();
});

const payoutView = (t: string, max: bigint, bps = 0n) => ({ token: async () => t, maxPayout: async () => max, feeBps: async () => bps });

test('at start, the payout must pay out SEPOLIA_TOKEN; a threshold that misses a max payout is reported, not fatal', async () => {
  await expect(checkPayout(payoutView(token, 1001n), token, 1000n)).resolves.toEqual({ feeBps: 0n, problem: null });
  await expect(checkPayout(payoutView(token.toLowerCase(), 1001n), token, 1000n)).resolves.toEqual({ feeBps: 0n, problem: null });
  await expect(checkPayout(payoutView(stranger, 1001n), token, 1000n)).rejects.toThrow(/SEPOLIA_PAYOUT pays out .*, not SEPOLIA_TOKEN/);
  const r = await checkPayout(payoutView(token, 1100n, 1000n), token, 1000n); // net of a max payout: 990
  expect(r.feeBps).toBe(1000n);
  expect(r.problem).toMatch(/does not catch a max payout: lower it/);
});

test('at start, a payout read that fails or hangs fails the start', async () => {
  await expect(checkPayout({ ...payoutView(token, 5000n), feeBps: async () => { throw new Error('rpc down'); } }, token, 1000n)).rejects.toThrow('rpc down');
  jest.useFakeTimers();
  try {
    const hung = checkPayout({ ...payoutView(token, 5000n), maxPayout: () => new Promise<bigint>(() => undefined) }, token, 1000n);
    const done = expect(hung).rejects.toThrow(/maxPayout timed out/);
    await jest.advanceTimersByTimeAsync(15_000);
    await done;
  } finally {
    jest.useRealTimers();
  }
});

test('a MaxPayoutSet that makes the threshold miss a max payout pages a second, urgent warning', async () => {
  const src = evmSource([
    log(PAY, payout, 'MaxPayoutSet', [10_000n, 5_000n]), // net of max at 10%: 4500, above the threshold: fine
    log(PAY, payout, 'MaxPayoutSet', [5_000n, 1_100n]), // net of max: 990, not above 1000
  ]);
  const { pages, page } = pager();
  await pollEvm(src, W({ payoutFeeBps: 1000n }), audit(), page, 1, 10);
  expect(pages.map((x) => [x.urgent, x.text.split('(')[0].trim()])).toEqual([
    [true, 'Sepolia payout MaxPayoutSet'],
    [true, 'Sepolia payout MaxPayoutSet'],
    [true, 'Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout: lower it.'],
  ]);
});

test('a start-up warning is paged by the first EVM pass, and again on the next if it was not delivered', async () => {
  const src = { ...evmSource([]), getBlock: async () => ({ number: 100, timestamp: fresh() }) };
  const pending = ['threshold warning'];
  const cur = { lastDone: 10 };
  await expect(evmStep(src, W(), audit(), async () => { throw new Error('webhook down'); }, cur, () => undefined, pending)).rejects.toThrow('webhook down');
  expect([pending, cur.lastDone]).toEqual([['threshold warning'], 10]);
  const { pages, page } = pager();
  await evmStep(src, W(), audit(), page, cur, () => undefined, pending);
  expect(pages).toEqual([{ urgent: true, text: 'threshold warning' }]);
  expect(pending).toEqual([]);
  await evmStep(src, W(), audit(), page, cur, () => undefined, pending);
  expect(pages).toHaveLength(1);
});

// ---------------- plain-English pages: amounts, roles, what to do ----------------

describe('amounts in tokens', () => {
  test('trailing zeros are trimmed and the base units stay beside the amount', () => {
    expect(trimmedUnits(60_000_000n, 6)).toBe('60');
    expect(trimmedUnits(50_016_439n, 6)).toBe('50.016439');
    expect(trimmedUnits(50_100_000n, 6)).toBe('50.1');
    expect(trimmedUnits(1n, 6)).toBe('0.000001');
    expect(trimmedUnits(0n, 6)).toBe('0');
    expect(tokenAmount(60_000_000n)).toBe('60 USDC (60000000 base units)');
    expect(tokenAmount(50_016_439n)).toBe('50.016439 USDC (50016439 base units)');
    expect(tokenAmount(3_000_000n)).toBe('3 USDC (3000000 base units)');
  });

  test('18 decimals (Binance-Peg style) and Stellar\'s 7, with another symbol', () => {
    expect(trimmedUnits(10n ** 18n, 18)).toBe('1');
    expect(trimmedUnits(1_500_000_000_000_000_000n, 18)).toBe('1.5');
    expect(trimmedUnits(123_456_789_000_000_000_000n, 18)).toBe('123.456789');
    expect(trimmedUnits(1n, 18)).toBe('0.000000000000000001');
    expect(tokenAmount(2_500_000_000_000_000_000n, { decimals: 18, symbol: 'USDT' })).toBe('2.5 USDT (2500000000000000000 base units)');
    expect(tokenAmount(10_000_000n, { decimals: 7, symbol: 'USDC' })).toBe('1 USDC (10000000 base units)');
    expect(trimmedUnits(7n, 0)).toBe('7');
  });

  test('a time reads as a date and UTC', () => {
    expect(when(BigInt(Date.UTC(2026, 10, 26, 16, 12, 48) / 1000))).toBe('2026-11-26 16:12:48 UTC');
    expect(when(0)).toBe('1970-01-01 00:00:00 UTC');
    expect(when('soon')).toBe('soon');
  });

  test('a chain with 18 decimals and its own symbol shows its pages in those', async () => {
    const to = a();
    const src = evmSource([
      log(ERC20, token, 'Transfer', [payout, to, 2n * 10n ** 18n]),
      transferTo(escrow, vault, 1_500_000_000_000_000_000n),
      log(VAULT, vault, 'Proposed', ['0x' + '12'.repeat(32), to, 10n ** 18n, 1_795_709_568n]),
    ]);
    const { pages, page } = pager();
    await pollEvm(src, W({ decimals: 18, symbol: 'USDT', payoutAlertAbove: 10n ** 18n }), audit(), page, 1, 10);
    expect(pages.map((p) => p.text)).toEqual([
      expect.stringMatching(/sent 2 USDT \(2000000000000000000 base units\) to unknown address .*above the PAYOUT_ALERT_ABOVE threshold of 1 USDT \(1000000000000000000 base units\)/),
      expect.stringContaining('proposed to move 1 USDT (1000000000000000000 base units) to unknown address'),
      expect.stringContaining('received 1.5 USDT (1500000000000000000 base units) from the escrow'),
    ]);
  });

  test('the unknown-sender summary is in tokens too, and says what could not be read', async () => {
    const sent: string[] = [];
    const u = unknownSenders(async (t) => { sent.push(t); }, 'Base Sepolia', { decimals: 18, symbol: 'USDT' });
    for (let i = 0; i < UNKNOWN_SENDER_PAGES + 2; i++) await u.page(`r${i}`, i === UNKNOWN_SENDER_PAGES ? 'unreadable' : 10n ** 18n);
    await u.flush();
    expect(sent[sent.length - 1]).toBe(`Base Sepolia: 2 more transfers from unknown senders into watched vaults this pass (only the first ${UNKNOWN_SENDER_PAGES} are paged one by one), `
      + `totalling 1 USDT (1000000000000000000 base units) (excluding 1 transfer whose amount could not be read). ACTION NEEDED: ${RECEIVED_ADVICE}. The chain explorer lists every one of these transfers.`);
  });
});

describe('addresses named by their role, whole', () => {
  // Real alerts from the devnet: the same two shapes, now spelled out.
  const REAL_VAULT = '0xBaD285724A7c51637568FB479c37db4134089894';
  const REAL_ESCROW = '0x27f8def4aF172001fa70434f287646C064F184Cb';
  const REAL_VAULT2 = '0x0307097918D8836F4C35C91a237F0266ff29d778';
  const REAL_PAYOUT = '0xaEaB1Cb71738da4052f6c49CfAdfc3b6b572c76C';

  test('a receipt from the escrow, and a proposal to the payout wallet, as the devnet alerts read', async () => {
    const real = W({ escrow: REAL_ESCROW, payout: REAL_PAYOUT, vaults: known([REAL_VAULT, REAL_VAULT2]) });
    const id = '0x' + 'b0'.repeat(32);
    const src = evmSource([
      transferTo(REAL_ESCROW, REAL_VAULT, 60_000_000n),
      log(VAULT, REAL_VAULT2, 'Proposed', [id, REAL_PAYOUT, 3_000_000n, BigInt(Date.UTC(2026, 10, 26, 16, 12, 48) / 1000)]),
    ]);
    const l = audit();
    l.append({ at: 1, network: 'ethereum-sepolia', kind: 'evm', reason: 'REFILL', vault: REAL_VAULT2, to: REAL_PAYOUT, amount: '3', id: `${REAL_VAULT2.toLowerCase()}:${id}`, decision: 'signed' });
    const { pages, page } = pager();
    await pollEvm(src, real, l, page, 1, 10);
    expect(pages).toEqual([
      { urgent: false, text: `Sepolia: vault ${REAL_VAULT2} proposed to move 3 USDC (3000000 base units) to the payout wallet ${REAL_PAYOUT}. `
        + `It runs at 2026-11-26 16:12:48 UTC unless it is cancelled before then. Co-signed by us: yes. Routine: no action needed. (proposal id ${id}, tx ${TX})` },
      { urgent: false, text: `Sepolia: vault ${REAL_VAULT} received 60 USDC (60000000 base units) from the escrow ${REAL_ESCROW}. Routine: no action needed. (tx ${TX})` },
    ]);
  });

  test('the escrow, the payout wallet, a watched vault and an unknown address are each named, with the full address', async () => {
    const other = a(); const to = a();
    const w = W({ vaults: known([vault, other]) });
    const proposeTo = (dest: string, n: number) => log(VAULT, vault, 'Proposed', ['0x' + n.toString(16).padStart(2, '0').repeat(32), dest, 1_000_000n, 1_700_000_000n]);
    const src = evmSource([proposeTo(escrow, 1), proposeTo(payout, 2), proposeTo(other, 3), proposeTo(to, 4)]);
    const { pages, page } = pager();
    await pollEvm(src, w, audit(), page, 1, 10);
    const dest = pages.map((p) => p.text.match(/proposed to move 1 USDC \(1000000 base units\) to (.*?)\. It runs at/)![1]);
    expect(dest).toEqual([`the escrow ${escrow}`, `the payout wallet ${payout}`, `vault ${other}`, `unknown address ${to}`]);
  });

  test('a stranger paying a vault is named unknown, and a payout float sent to a vault names it', async () => {
    const sender = a();
    const src = evmSource([transferTo(sender, vault, 5_000_000n), log(ERC20, token, 'Transfer', [payout, vault, 5_000_000n])]);
    const { pages, page } = pager();
    await pollEvm(src, W(), audit(), page, 1, 10);
    const received = pages.find((p) => p.text.includes('from unknown address'))!.text;
    const sent = pages.find((p) => p.text.includes('sent 5 USDC'))!.text;
    expect(received).toContain(`received 5 USDC (5000000 base units) from unknown address ${sender}, which is not the escrow, the payout wallet or a watched vault. ACTION NEEDED: ${RECEIVED_ADVICE}.`);
    expect(sent).toContain(`the payout wallet ${payout} sent 5 USDC (5000000 base units) to vault ${vault}`);
  });

  test('on Stellar the hot wallet, the registry, a registry-built vault and anything else are named', async () => {
    const to = Keypair.random().publicKey();
    const vault2 = C(5);
    const sproposed = (dest: string, n: number) => ev(svault, [sym('proposed'), nativeToScVal(Buffer.alloc(32, n))],
      nativeToScVal([new Address(dest), nativeToScVal(10_000_000n, { type: 'i128' }), nativeToScVal(1_700_000_000n, { type: 'u64' })]));
    const events = [sxfer(Keypair.random().publicKey(), vault2, 1n), sproposed(shot, 1), sproposed(sreg, 2), sproposed(vault2, 3), sproposed(to, 4)];
    const { pages, page } = pager();
    await pollStellar(stellarSource(events), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => c === svault || c === vault2 }, audit(), page, 1, 50);
    const dest = pages.filter((p) => p.text.includes('proposed to move')).map((p) => p.text.match(/proposed to move 1 USDC \(10000000 base units\) to (.*?)\. It runs at/)![1]);
    expect(dest).toEqual([`the hot wallet ${shot}`, `the registry ${sreg}`, `vault ${vault2}`, `unknown address ${to}`]);
  });

  test('a Stellar transfer whose amount cannot be read still names who sent it', async () => {
    const sender = Keypair.random().publicKey();
    const odd = ev(sasset, [sym('transfer'), addr(sender), addr(svault)], nativeToScVal({ to_muxed_id: nativeToScVal(5n, { type: 'u64' }) }));
    const { pages, page } = pager();
    await pollStellar(stellarSource([odd]), { registry: sreg, asset: sasset, hot: shot, fromRegistry: async (c) => c === svault }, audit(), page, 1, 50);
    expect(pages[0].urgent).toBe(true);
    expect(pages[0].text).toContain(`vault ${svault} received an amount this monitor could not read (`);
    expect(pages[0].text).toContain(`from unknown address ${sender}, which is not the hot wallet`);
  });
});

describe('who co-signed, in words', () => {
  const id = '0x' + '77'.repeat(32);
  const dest = a();
  const proposal = log(VAULT, vault, 'Proposed', [id, dest, 3_000_000n, 1_700_000_000n]);
  const execution = log(VAULT, vault, 'Executed', [id, dest, 3_000_000n]);
  const mine = () => signedLog('evm', `${vault.toLowerCase()}:${id}`);
  const when1 = '2023-11-14 22:13:20 UTC'; // 1_700_000_000

  test('a proposal the co-signer signed is routine', async () => {
    const { pages, page } = pager();
    await pollEvm(evmSource([proposal]), W(), mine(), page, 1, 10);
    expect(pages).toEqual([{ urgent: false, text: `Sepolia: vault ${vault} proposed to move 3 USDC (3000000 base units) to unknown address ${dest}. `
      + `It runs at ${when1} unless it is cancelled before then. Co-signed by us: yes. Routine: no action needed. (proposal id ${id}, tx ${TX})` }]);
  });

  test('a proposal the co-signer did not sign is urgent and says what to do', async () => {
    const { pages, page } = pager();
    await pollEvm(evmSource([proposal]), W(), audit(), page, 1, 10);
    expect(pages).toEqual([{ urgent: true, text: `Sepolia: vault ${vault} proposed to move 3 USDC (3000000 base units) to unknown address ${dest}. `
      + `It runs at ${when1} unless it is cancelled before then. Co-signed by us: NO. ACTION NEEDED: ${PROPOSED_ADVICE}. (proposal id ${id}, tx ${TX})` }]);
    expect(PROPOSED_ADVICE).toContain('runbook §4.2');
  });

  test('a watch-only watcher says it did not check, at low priority, and says how to check', async () => {
    const { pages, page } = pager();
    await pollEvm(evmSource([proposal, execution]), W({ watchOnly: true }), mine(), page, 1, 10);
    expect(pages.map((p) => p.urgent)).toEqual([false, false]);
    expect(pages[0].text).toContain(`unless it is cancelled before then. Co-signed by us: not checked (watch-only). ${WATCH_ONLY_ADVICE} (proposal id ${id}`);
    expect(pages[1].text).toBe(`Sepolia: vault ${vault} moved 3 USDC (3000000 base units) to unknown address ${dest}. Co-signed by us: not checked (watch-only). ${WATCH_ONLY_ADVICE} (proposal id ${id}, tx ${TX})`);
    expect(pages.some((p) => /Routine|ACTION NEEDED|Co-signed by us: (yes|NO)/.test(p.text))).toBe(false);
  });

  test('an execution says yes, or NO with what to do', async () => {
    const yes = pager(); const no = pager();
    await pollEvm(evmSource([execution]), W(), mine(), yes.page, 1, 10);
    await pollEvm(evmSource([execution]), W(), audit(), no.page, 1, 10);
    expect(yes.pages).toEqual([{ urgent: false, text: expect.stringContaining('Co-signed by us: yes. Routine: no action needed.') }]);
    expect(no.pages).toEqual([{ urgent: true, text: expect.stringContaining(`Co-signed by us: NO. ACTION NEEDED: ${EXECUTED_ADVICE}.`) }]);
  });
});

describe('the other pages say what they mean', () => {
  test('urgency is what it always was: routine pages are low priority, everything else is urgent', async () => {
    const id = '0x' + '55'.repeat(32);
    const src = evmSource([
      log(FAC, factory, 'VaultCreated', [a(), a(), a(), a(), 100]),
      log(REG, registry, 'Removed', [a()]),
      log(VAULT, vault, 'RescueProposed', [id, a()]),
      log(VAULT, vault, 'AdminRescueCosigned', [id, a()]),
    ]);
    const { pages, page } = pager();
    await pollEvm(src, W(), audit(), page, 1, 10);
    expect(pages.map((p) => [p.urgent, p.text.includes('Routine: no action needed.'), p.text.includes('ACTION NEEDED: ')])).toEqual([
      [false, true, false], [true, false, true], [true, false, true], [true, false, true],
    ]);
    expect(pages[2].text.startsWith(`Sepolia: vault ${vault} RescueProposed(id=0x`)).toBe(true);
    expect(pages[2].text).toMatch(/\)\. ACTION NEEDED: a rescue is a manual incident procedure/);
    expect(pages[2].text).toContain(RESCUE_ADVICE);
  });

  test('the Stellar ledger gap and a stall name what was missed and what to do', async () => {
    expect(STALLED_ADVICE).toMatch(/^check the chain RPC and the co-signer host/);
    const { pages, page } = pager();
    const quiet = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    await ticker('Stellar', async () => { throw new Error('rpc down'); }, page, 1000)();
    expect(pages[0].text).toBe(`Stellar monitor stalled: poll failed: rpc down. Until it recovers nobody is watching Stellar, and the heartbeat stops. ACTION NEEDED: ${STALLED_ADVICE}.`);
    quiet.mockRestore();
  });
});
