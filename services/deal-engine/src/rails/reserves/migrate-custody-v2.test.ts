import { ethers } from 'ethers';
import {
  Account, Address, Keypair, Networks, SorobanDataBuilder, StrKey, nativeToScVal, scValToNative, xdr,
  type FeeBumpTransaction, type Transaction,
} from '@stellar/stellar-sdk';
import { NotSent } from '../outcome';
import {
  DONE_PHASE, legacyStellarTransfer, migrate, newState, previousLegacyWarnings,
  type KeyName, type LegacyKind, type MigrationDeps, type MigrationRepo, type State,
} from './migrate-custody-v2';

/**
 * The migration against a small simulation of the legacy contracts (old
 * registry, v1 vaults, Treasury, payout, escrows: their checks as the
 * Solidity has them), a fake database and a fake Stellar. Nothing here
 * touches a network.
 */

const SEP = 'ethereum-sepolia';
const XLM = 'stellar-testnet';
const ADMIN = ethers.ZeroHash;
const role = (name: string) => (name === 'DEFAULT_ADMIN_ROLE' ? ADMIN : ethers.id(name));
const lc = (a: string) => a.toLowerCase();
const rnd = () => ethers.Wallet.createRandom().address;
const REGISTRY_DELAY = 300;
const VAULT_DELAY = 300;
const TREASURY_DELAY = 86400;
const TRANSFER_TYPES = { Transfer: [{ name: 'to', type: 'address' }, { name: 'amount', type: 'uint256' }, { name: 'salt', type: 'bytes32' }] };
const coder = ethers.AbiCoder.defaultAbiCoder();

class Revert extends Error { code = 'CALL_EXCEPTION'; data = '0x08c379a0'; }

interface Write { as: KeyName; kind: LegacyKind; at: string; fn: string; args: unknown[] }

function fakeEvm() {
  const chainId = 11155111n;
  const keys: Record<KeyName, string> = { gov: rnd(), deployer: rnd(), operator: rnd() };
  const legacy = { registry: rnd(), treasury: rnd(), payout: rnd(), escrow: rnd(), escrowPrevious: rnd(), payoutPrevious: rnd() as string | undefined };
  const token = rnd();
  const balances = new Map<string, bigint>();
  const roles = new Set<string>();
  const paused = new Set<string>();
  const entries = new Map<string, { kind: number; activeAt: number }>();
  const compromised = new Set<string>();
  const escrowRegistry = new Map<string, string>();
  /** A payout's guard; 'none' for a generation without a guard() getter (an empty revert). Unset: the zero address. */
  const payoutGuard = new Map<string, string>();
  const vaults = new Map<string, { owners: string[]; pending: Map<string, { to: string; amount: bigint; readyAt: bigint }>; spent: Set<string> }>();
  const treasuryPending = new Map<string, { token: string; to: string; amount: bigint; readyAt: bigint }>();
  const v2 = new Set<string>();
  const writes: Write[] = [];
  const faults: { fn: string; at?: string; when: 'before' | 'after' }[] = [];
  const w = {
    t: 1_000_000, chainId, keys, legacy, token, balances, paused, entries, compromised, escrowRegistry, payoutGuard, vaults, treasuryPending, v2, writes,
    bal: (a: string) => balances.get(lc(a)) ?? 0n,
    setBal: (a: string, v: bigint) => { balances.set(lc(a), v); },
    grant: (c: string, r: string, who: string) => { roles.add(`${lc(c)}|${role(r)}|${lc(who)}`); },
    revoke: (c: string, r: string, who: string) => { roles.delete(`${lc(c)}|${role(r)}|${lc(who)}`); },
    has: (c: string, id: string, who: string) => roles.has(`${lc(c)}|${id}|${lc(who)}`),
    rolesOf: (c: string, who: string) => [...roles].filter((x) => x.startsWith(`${lc(c)}|`) && x.endsWith(`|${lc(who)}`)),
    addVault: (address: string, owners: string[]) => { vaults.set(lc(address), { owners, pending: new Map(), spent: new Set() }); },
    /** The next write of `fn` (at `at`) fails: before it changes anything, or after (its receipt lost). */
    fault: (fn: string, when: 'before' | 'after', at?: string) => { faults.push({ fn, at, when }); },
    read: async (kind: LegacyKind, at: string, fn: string, args: unknown[] = []): Promise<any> => {
      const a = args as any[];
      if (fn.endsWith('_ROLE')) return role(fn);
      switch (fn) {
        case 'hasRole': return w.has(at, a[0], a[1]);
        case 'paused': return paused.has(lc(at));
        case 'entries': return entries.get(lc(a[0])) ?? { kind: 0, activeAt: 0 };
        case 'compromised': return compromised.has(lc(a[0]));
        case 'isVault': { const e = entries.get(lc(a[0])); return !!e && e.kind === 1 && e.activeAt <= w.t; }
        case 'isDestination': { const e = entries.get(lc(a[0])); return !!e && e.kind !== 0 && e.activeAt <= w.t; }
        case 'owner0': case 'owner1': case 'owner2': return vaults.get(lc(at))!.owners[Number(fn.slice(-1))];
        case 'transferId': return ethers.keccak256(coder.encode(['address', 'uint256', 'bytes32'], a));
        case 'withdrawalId': return ethers.keccak256(coder.encode(['address', 'address', 'uint256', 'uint256'], a));
        case 'pending':
          if (kind === 'vault') return vaults.get(lc(at))!.pending.get(a[0]) ?? { to: ethers.ZeroAddress, amount: 0n, readyAt: 0n };
          return treasuryPending.get(a[0]) ?? { token: ethers.ZeroAddress, to: ethers.ZeroAddress, amount: 0n, readyAt: 0n };
        case 'spent': return vaults.get(lc(at))!.spent.has(a[0]);
        case 'registry': return escrowRegistry.get(lc(at)) ?? ethers.ZeroAddress;
        case 'guard': {
          const g = payoutGuard.get(lc(at));
          if (g === 'none') throw Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION', data: '0x' });
          return g ?? ethers.ZeroAddress;
        }
        default: throw new Error(`fake: no view ${kind}.${fn}`);
      }
    },
    write: async (as: KeyName, kind: LegacyKind, at: string, fn: string, args: unknown[]): Promise<string> => {
      const fi = faults.findIndex((f) => f.fn === fn && (!f.at || lc(f.at) === lc(at)));
      const fault = fi >= 0 ? faults.splice(fi, 1)[0] : undefined;
      if (fault?.when === 'before') throw new Error(`fake: ${fn} failed`);
      writes.push({ as, kind, at, fn, args });
      const who = keys[as];
      const a = args as any[];
      const need = (r: string) => { if (!w.has(at, role(r), who)) throw new Revert(`AccessControlUnauthorizedAccount(${who}, ${r})`); };
      const move = (from: string, to: string, amount: bigint) => {
        if (w.bal(from) < amount) throw new Revert('ERC20InsufficientBalance');
        w.setBal(from, w.bal(from) - amount); w.setBal(to, w.bal(to) + amount);
      };
      const isDest = (x: string) => { const e = entries.get(lc(x)); return !!e && e.kind !== 0 && e.activeAt <= w.t; };
      switch (`${kind}.${fn}`) {
        case 'registry.announce':
          need('DEFAULT_ADMIN_ROLE');
          if (compromised.has(lc(a[0]))) throw new Revert('IsCompromised');
          if ((entries.get(lc(a[0]))?.kind ?? 0) !== 0) throw new Revert('AlreadyListed');
          entries.set(lc(a[0]), { kind: Number(a[1]), activeAt: w.t + REGISTRY_DELAY });
          break;
        case 'registry.remove': need('DEFAULT_ADMIN_ROLE'); entries.delete(lc(a[0])); break;
        case 'treasury.pause': case 'payout.pause': case 'escrow.pause':
          need('PAUSER_ROLE');
          if (paused.has(lc(at))) throw new Revert('EnforcedPause');
          paused.add(lc(at));
          break;
        case 'registry.renounceRole': case 'treasury.renounceRole': case 'payout.renounceRole': case 'escrow.renounceRole':
          if (lc(a[1]) !== lc(who)) throw new Revert('AccessControlBadConfirmation');
          roles.delete(`${lc(at)}|${a[0]}|${lc(who)}`);
          break;
        case 'payout.drain':
          need('DEFAULT_ADMIN_ROLE');
          if (!isDest(a[0])) throw new Revert('NotADestination');
          move(at, a[0], a[1]);
          break;
        case 'escrow.sweepTo': {
          need('SWEEPER_ROLE');
          const e = entries.get(lc(a[0]));
          if (lc(escrowRegistry.get(lc(at)) ?? '') !== lc(legacy.registry) || !e || e.kind !== 1 || e.activeAt > w.t) throw new Revert('NotAVault');
          move(at, a[0], a[1]);
          break;
        }
        case 'vault.propose': {
          const v = vaults.get(lc(at))!;
          const [to, amount, salt, sigA, sigB] = a;
          if (!isDest(to)) throw new Revert('NotADestination');
          const id = ethers.keccak256(coder.encode(['address', 'uint256', 'bytes32'], [to, amount, salt]));
          if (v.spent.has(id) || v.pending.has(id)) throw new Revert('AlreadyUsed');
          const domain = { name: 'SettlX reserve vault', version: '1', chainId, verifyingContract: at };
          const signer = (s: string) => ethers.verifyTypedData(domain, TRANSFER_TYPES, { to, amount, salt }, s);
          const [x, y] = [signer(sigA), signer(sigB)];
          const owner = (s: string) => v.owners.some((o) => lc(o) === lc(s));
          if (lc(x) === lc(y) || !owner(x) || !owner(y)) throw new Revert('NotTwoOwners');
          v.pending.set(id, { to, amount, readyAt: BigInt(w.t + VAULT_DELAY) });
          break;
        }
        case 'vault.execute': {
          const v = vaults.get(lc(at))!;
          const p = v.pending.get(a[0]);
          if (!p) throw new Revert('NotProposed');
          if (BigInt(w.t) < p.readyAt) throw new Revert('NotReady');
          if (!isDest(p.to)) throw new Revert('NotADestination');
          v.pending.delete(a[0]); v.spent.add(a[0]);
          move(at, p.to, p.amount);
          break;
        }
        case 'treasury.propose': {
          need('EXECUTOR_ROLE');
          const id = ethers.keccak256(coder.encode(['address', 'address', 'uint256', 'uint256'], a));
          if (treasuryPending.has(id)) throw new Revert('AlreadyProposed');
          treasuryPending.set(id, { token: a[0], to: a[1], amount: a[2], readyAt: BigInt(w.t + TREASURY_DELAY) });
          break;
        }
        case 'treasury.execute': {
          need('EXECUTOR_ROLE');
          if (paused.has(lc(at))) throw new Revert('EnforcedPause');
          const p = treasuryPending.get(a[0]);
          if (!p) throw new Revert('NotProposed');
          if (BigInt(w.t) < p.readyAt) throw new Revert('NotReady');
          treasuryPending.delete(a[0]);
          move(at, p.to, p.amount);
          break;
        }
        default: throw new Error(`fake: no function ${kind}.${fn}`);
      }
      if (fault?.when === 'after') throw new Error(`fake: ${fn} sent, receipt lost`);
      return `0x${writes.length.toString(16).padStart(64, '0')}`;
    },
  };
  return w;
}

function fakeRepo() {
  const rows: { id: string; network: string; address: string; status: string; owners: string[]; replaces: string | null }[] = [];
  const keyRows = new Map<string, { owner: string; secret: string }[]>();
  const moves: any[] = [];
  let n = 0;
  const r = {
    rows, keyRows, moves, afterAdd: () => {},
    addLegacy(network: string, address: string, owners: string[], secrets: string[], status: string) {
      const id = `legacy-${++n}`;
      rows.push({ id, network, address, status, owners, replaces: null });
      keyRows.set(id, owners.map((owner, i) => ({ owner, secret: secrets[i] })));
      return id;
    },
    repo: {
      railVaults: async (network: string) => rows.filter((x) => x.network === network).map((x) => ({ ...x })),
      railVaultKeyOwners: async (id: string) => (keyRows.get(id) ?? []).map((k) => k.owner),
      legacyRailVaultSecrets: async (id: string) => {
        const row = rows.find((x) => x.id === id)!;
        return row.owners.map((o) => keyRows.get(id)?.find((k) => k.owner === o)?.secret).filter((s): s is string => !!s);
      },
      addRailVault: async (v: { network: string; address: string; owners: string[]; serverSecret: string; activeAt: Date; replaces: string | null; status?: 'ANNOUNCED' | 'QUARANTINED' }) => {
        const id = `v2-${++n}`;
        rows.push({ id, network: v.network, address: v.address, status: v.status ?? 'ANNOUNCED', owners: v.owners, replaces: v.replaces });
        keyRows.set(id, [{ owner: v.owners[0], secret: v.serverSecret }]);
        r.afterAdd();
        return id;
      },
      setRailVaultStatus: async (id: string, status: string) => { rows.find((x) => x.id === id)!.status = status; },
      deleteRailVaultKeys: async (id: string) => { keyRows.delete(id); },
      railVaultMoves: async (network: string, status?: string) => moves.filter((m) => m.network === network && (!status || m.status === status)),
      addRailVaultMove: async (m: any) => { moves.push({ ...m }); },
      setRailVaultMove: async (id: string, patch: any) => { Object.assign(moves.find((m) => m.id === id), patch); },
    } satisfies MigrationRepo,
  };
  return r;
}

function fakeStellar() {
  const stroops = new Map<string, bigint>();
  const built = new Set<string>();
  const paid: { from: string; signers: string[]; to: string; amount: bigint }[] = [];
  const owners = new Map<string, string[]>();
  /** v2 vaults whose stamped pair is not SettlX's (final review I-1), by address. */
  const foreign = new Map<string, [string, string]>();
  let created = 0;
  return {
    stroops, built, paid, owners, foreign, created: () => created,
    deps: {
      decimals: 6,
      foreignKeys: async (a: string) => foreign.get(a) ?? null,
      createVault: async () => {
        created++;
        const address = StrKey.encodeContract(Buffer.from(ethers.randomBytes(32)));
        built.add(address);
        return { address, owners: [Keypair.random().publicKey(), Keypair.random().publicKey(), Keypair.random().publicKey()], serverSecret: Keypair.random().secret(), activeAt: new Date() };
      },
      fromRegistry: async (a: string) => built.has(a),
      stroops: async (a: string) => stroops.get(a) ?? 0n,
      pay: async (from: string, signers: Keypair[], to: string, amount: bigint) => {
        const o = owners.get(from)!;
        const keys = signers.map((k) => k.publicKey());
        if (keys.length !== 2 || keys[0] === keys[1] || !keys.every((k) => o.includes(k))) throw new Error('fake: needs two owners');
        if ((stroops.get(from) ?? 0n) < amount) throw new Error('fake: balance');
        stroops.set(from, (stroops.get(from) ?? 0n) - amount);
        stroops.set(to, (stroops.get(to) ?? 0n) + amount);
        paid.push({ from, signers: keys, to, amount });
        return `stellar-${paid.length}`;
      },
    },
  };
}

function setup() {
  const w = fakeEvm();
  const r = fakeRepo();
  const x = fakeStellar();
  const cosigner = rnd(); const cold = rnd();
  let sepoliaCreated = 0;
  /** v2 Sepolia vaults whose stamped pair is not SettlX's (final review I-1), by lower-case address; `nextForeign` stamps the next one built. */
  const foreign = new Map<string, [string, string]>();
  const stamp = { nextForeign: undefined as [string, string] | undefined };

  // Three legacy Sepolia vaults: two live, one already retired and empty.
  const evm = [0, 1, 2].map(() => {
    const ks = [0, 1, 2].map(() => ethers.Wallet.createRandom());
    const address = rnd();
    w.addVault(address, ks.map((k) => k.address));
    return { address, ks };
  });
  const evmIds = evm.map((v, i) => r.addLegacy(SEP, v.address, v.ks.map((k) => k.address), v.ks.map((k) => k.privateKey), i === 2 ? 'RETIRED' : 'ACTIVE'));
  w.setBal(evm[0].address, 1_000_000n);
  w.setBal(evm[1].address, 2_500_000n);
  for (const v of evm.slice(0, 2)) w.entries.set(lc(v.address), { kind: 1, activeAt: 0 });
  w.entries.set(lc(w.legacy.payout), { kind: 2, activeAt: 0 });
  w.setBal(w.legacy.payout, 300n);
  w.setBal(w.legacy.escrow, 40n);
  w.setBal(w.legacy.payoutPrevious!, 7n);
  w.setBal(w.legacy.treasury, 5_000_000n);
  w.escrowRegistry.set(lc(w.legacy.escrow), w.legacy.registry);
  w.escrowRegistry.set(lc(w.legacy.escrowPrevious), w.legacy.registry);
  // The live roles, as the audit recorded them.
  const { gov, deployer, operator } = w.keys;
  w.grant(w.legacy.registry, 'DEFAULT_ADMIN_ROLE', gov);
  for (const rl of ['DEFAULT_ADMIN_ROLE', 'PAUSER_ROLE']) w.grant(w.legacy.payout, rl, gov);
  w.grant(w.legacy.payout, 'PAYER_ROLE', operator);
  w.grant(w.legacy.payout, 'FUNDER_ROLE', deployer);
  for (const rl of ['DEFAULT_ADMIN_ROLE', 'PAUSER_ROLE']) w.grant(w.legacy.escrow, rl, gov);
  w.grant(w.legacy.escrow, 'SWEEPER_ROLE', operator);
  for (const rl of ['DEFAULT_ADMIN_ROLE', 'PAUSER_ROLE', 'SWEEPER_ROLE']) w.grant(w.legacy.escrowPrevious, rl, deployer);
  // The payout generation before (R-08: 0xd016), administered by the old deployer.
  for (const rl of ['DEFAULT_ADMIN_ROLE', 'PAUSER_ROLE', 'FUNDER_ROLE']) w.grant(w.legacy.payoutPrevious!, rl, deployer);
  for (const rl of ['DEFAULT_ADMIN_ROLE', 'PAUSER_ROLE', 'EXECUTOR_ROLE']) w.grant(w.legacy.treasury, rl, deployer);
  // A refill the old runner left pending.
  r.moves.push({ id: 'old-refill', network: SEP, fromVault: evmIds[0], toAddress: w.legacy.payout, toVault: null, amount: '10', reason: 'REFILL', status: 'PROPOSED', readyAt: new Date(), ref: '0x01', signed: null });

  // One legacy Stellar vault: a classic account with three owner keys.
  const sks = [0, 1, 2].map(() => Keypair.random());
  const stellarVault = Keypair.random().publicKey();
  const stellarId = r.addLegacy(XLM, stellarVault, sks.map((k) => k.publicKey()), sks.map((k) => k.secret()), 'ACTIVE');
  x.owners.set(stellarVault, sks.map((k) => k.publicKey()));
  x.stroops.set(stellarVault, 12_345_679n);

  let persisted = '';
  const saveFaults: number[] = [];
  let saves = 0;
  const log: string[] = [];
  let salt = 0;
  const deps: MigrationDeps = {
    repo: r.repo,
    sepolia: {
      chainId: w.chainId, token: w.token, keys: w.keys, legacy: w.legacy,
      v2: [{ name: 'RAILS_SEPOLIA_REGISTRY', address: rnd() }, { name: 'RAILS_SEPOLIA_PAYOUT', address: rnd() }],
      read: w.read, write: w.write,
      balanceOf: async (a) => w.bal(a),
      now: async () => w.t,
      factoryBuilt: async (a) => w.v2.has(lc(a)),
      foreignKeys: async (a) => foreign.get(lc(a)) ?? null,
      createVault: async () => {
        sepoliaCreated++;
        const address = rnd();
        w.v2.add(lc(address));
        if (stamp.nextForeign) { foreign.set(lc(address), stamp.nextForeign); stamp.nextForeign = undefined; }
        return { address, owners: [rnd(), cosigner, cold], serverSecret: ethers.Wallet.createRandom().privateKey, activeAt: new Date() };
      },
    },
    stellar: x.deps,
    save: (s: State) => {
      saves++;
      if (saveFaults.includes(saves)) throw new Error('fake: disk full');
      persisted = JSON.stringify(s);
    },
    log: (l) => { log.push(l); },
    newSalt: () => ethers.zeroPadValue(ethers.toBeHex(++salt + 0xabc0), 32),
    newId: () => `move-${++salt}`,
  };
  const load = (): State => (persisted ? JSON.parse(persisted) : newState());
  const run = () => migrate(deps, load());
  /** Run, and let every delay pass between runs, until it says done. */
  const drive = async (max = 20) => {
    for (let i = 0; i < max; i++) {
      if ((await run()).done) return i + 1;
      w.t += TREASURY_DELAY + 1;
    }
    throw new Error('never finished');
  };
  return {
    w, r, x, deps, evm, evmIds, stellarVault, stellarId, sks, log, run, drive, load, foreign, stamp,
    persisted: () => persisted, failSave: (nth: number) => saveFaults.push(saves + nth),
    sepoliaCreated: () => sepoliaCreated,
    v2Of: (oldId: string) => { const id = load().newVaults[oldId]; return r.rows.find((x2) => x2.id === id)!; },
    writesOf: (fn: string, at?: string) => w.writes.filter((x2) => x2.fn === fn && (!at || lc(x2.at) === lc(at))),
  };
}

describe('phase 1: the v2 vaults', () => {
  test('one v2 vault per legacy vault that still holds or is live, made by the v2 drivers; the old ones are marked ROTATING', async () => {
    const f = setup();
    await f.run();
    const s = f.load();
    expect(s.phase).toBe(2);
    // Two live Sepolia vaults and the Stellar one; the retired empty Sepolia vault needs none.
    expect(f.sepoliaCreated()).toBe(2);
    expect(f.x.created()).toBe(1);
    expect(Object.keys(s.newVaults).sort()).toEqual([f.evmIds[0], f.evmIds[1], f.stellarId].sort());
    for (const old of [f.evmIds[0], f.evmIds[1], f.stellarId]) {
      expect(f.v2Of(old).replaces).toBe(old);
      expect(f.r.keyRows.get(f.v2Of(old).id)).toHaveLength(1);
      expect(f.r.rows.find((x) => x.id === old)!.status).toBe('ROTATING');
    }
    expect(f.r.rows.find((x) => x.id === f.evmIds[2])!.status).toBe('RETIRED');
    // Every legacy vault is remembered (the retired one too: its keys go at the end).
    expect(s.legacy.map((l) => l.id).sort()).toEqual([...f.evmIds, f.stellarId].sort());
    // The Treasury, payout float and escrows go to the first Sepolia v2 vault.
    expect(s.sink).toBe(s.newVaults[f.evmIds[0]]);
  });

  test('a run that died between storing a vault and saving its progress adopts the stored vault on the rerun', async () => {
    const f = setup();
    // The save right after the first vault is stored fails.
    f.r.afterAdd = () => { f.r.afterAdd = () => {}; f.failSave(1); };
    await expect(f.run()).rejects.toThrow(/phase 1 .*run again to resume from phase 1/);
    expect(f.sepoliaCreated()).toBe(1);
    await f.run();
    expect(f.sepoliaCreated()).toBe(2); // not 3: the first one was adopted
    expect(f.r.rows.filter((x) => x.replaces === f.evmIds[0])).toHaveLength(1);
  });

  test('a previous payout that is the legacy payout itself is refused before anything is sent', async () => {
    const f = setup();
    f.deps.sepolia.legacy = { ...f.deps.sepolia.legacy, payoutPrevious: f.deps.sepolia.legacy.payout };
    await expect(f.run()).rejects.toThrow(/RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS and RAILS_SEPOLIA_LEGACY_PAYOUT are the same address|RAILS_SEPOLIA_LEGACY_PAYOUT and RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS are the same address/);
    expect(f.w.writes).toHaveLength(0);
  });

  test('a legacy address that is a custody v2 contract is refused before anything is sent', async () => {
    const f = setup();
    f.deps.sepolia.legacy = { ...f.deps.sepolia.legacy, payout: f.deps.sepolia.v2[1].address };
    await expect(f.run()).rejects.toThrow(/RAILS_SEPOLIA_LEGACY_PAYOUT .* is the custody v2 contract RAILS_SEPOLIA_PAYOUT/);
    expect(f.sepoliaCreated()).toBe(0);
    expect(f.w.writes).toHaveLength(0);
  });
});

describe('phase 2: the old registry', () => {
  test('lists every v2 Sepolia vault with the governance key, delists the old vaults and the old payout, and waits its delay', async () => {
    const f = setup();
    const r = await f.run();
    expect(r.done).toBe(false);
    expect(r.waitingFor).toMatch(/old registry .*run again after/);
    const s = f.load();
    expect(s.phase).toBe(2);
    const announced = f.writesOf('announce');
    expect(announced.map((x) => lc(x.args[0] as string)).sort()).toEqual([f.v2Of(f.evmIds[0]).address, f.v2Of(f.evmIds[1]).address].map(lc).sort());
    expect(announced.every((x) => x.as === 'gov' && x.args[1] === 1)).toBe(true);
    for (const v of f.evm) expect(f.w.entries.has(lc(v.address))).toBe(false);
    expect(f.w.entries.has(lc(f.w.legacy.payout))).toBe(false);
    // Nothing has moved yet.
    expect(f.w.bal(f.evm[0].address)).toBe(1_000_000n);
    expect(f.w.bal(f.w.legacy.treasury)).toBe(5_000_000n);
    expect(f.x.paid).toHaveLength(0);

    // Run again inside the delay: already listed, nothing is sent again.
    const before = f.w.writes.length;
    expect((await f.run()).waitingFor).toMatch(/old registry/);
    expect(f.w.writes).toHaveLength(before);
  });
});

describe('phase 3: draining', () => {
  test('each old vault proposes its whole balance to its own v2 vault with two legacy keys, and executes after the vault delay', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    const r = await f.run();
    expect(r.waitingFor).toMatch(/ready at/);
    for (const [i, amount] of [[0, 1_000_000n], [1, 2_500_000n]] as const) {
      const [p] = [...f.w.vaults.get(lc(f.evm[i].address))!.pending.values()];
      expect(lc(p.to)).toBe(lc(f.v2Of(f.evmIds[i]).address));
      expect(p.amount).toBe(amount);
    }
    expect(f.writesOf('propose').filter((x) => x.kind === 'vault')).toHaveLength(2);

    f.w.t += VAULT_DELAY + 1;
    await f.run();
    expect(f.w.bal(f.evm[0].address)).toBe(0n);
    expect(f.w.bal(f.evm[1].address)).toBe(0n);
    expect(f.w.bal(f.v2Of(f.evmIds[1]).address)).toBe(2_500_000n);
    const ours = f.r.moves.filter((m) => m.id !== 'old-refill' && m.network === SEP);
    expect(ours.map((m) => m.status)).toEqual(['EXECUTED', 'EXECUTED']);
    expect(ours.map((m) => m.reason)).toEqual(['ROTATION', 'ROTATION']);
  });

  test('the escrows and the payouts are paused first, then the escrow and both payouts\' float are swept into the v2 vault', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await f.run();
    const sink = f.v2Of(f.evmIds[0]).address;
    expect(f.w.bal(f.w.legacy.escrow)).toBe(0n);
    expect(f.w.bal(f.w.legacy.payout)).toBe(0n);
    expect(f.w.bal(f.w.legacy.payoutPrevious!)).toBe(0n);
    expect(f.w.bal(sink)).toBe(347n);
    for (const c of [f.w.legacy.escrow, f.w.legacy.escrowPrevious, f.w.legacy.payout, f.w.legacy.payoutPrevious!]) expect(f.w.paused.has(lc(c))).toBe(true);
    const idx = (fn: string, at: string) => f.w.writes.findIndex((x) => x.fn === fn && lc(x.at) === lc(at));
    expect(idx('pause', f.w.legacy.escrow)).toBeLessThan(idx('sweepTo', f.w.legacy.escrow));
    expect(idx('pause', f.w.legacy.payout)).toBeLessThan(idx('drain', f.w.legacy.payout));
    expect(idx('pause', f.w.legacy.payoutPrevious!)).toBeLessThan(idx('drain', f.w.legacy.payoutPrevious!));
    expect(f.writesOf('sweepTo')[0].as).toBe('operator'); // the key holding SWEEPER
    expect(f.writesOf('drain', f.w.legacy.payout)[0].as).toBe('gov');
    expect(f.writesOf('drain', f.w.legacy.payoutPrevious!)[0].as).toBe('deployer'); // its admin
    expect(f.w.paused.has(lc(f.w.legacy.treasury))).toBe(false); // its execute needs it unpaused
  });

  test('the Treasury is proposed by the deployer to the v2 vault, and executed only after its 24 h', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await f.run();
    const [p] = [...f.w.treasuryPending.values()];
    expect(lc(p.to)).toBe(lc(f.v2Of(f.evmIds[0]).address));
    expect(p.amount).toBe(5_000_000n);
    expect(f.writesOf('propose', f.w.legacy.treasury)[0].as).toBe('deployer');

    f.w.t += VAULT_DELAY + 1;
    const r = await f.run();
    expect(r.waitingFor).toMatch(/Treasury: .*ready at/);
    expect(f.w.bal(f.w.legacy.treasury)).toBe(5_000_000n);
    expect(f.load().phase).toBe(3);

    f.w.t += TREASURY_DELAY;
    expect((await f.run()).done).toBe(true);
    expect(f.w.bal(f.w.legacy.treasury)).toBe(0n);
    expect(f.writesOf('propose', f.w.legacy.treasury)).toHaveLength(1);
    expect(f.writesOf('execute', f.w.legacy.treasury)).toHaveLength(1);
  });

  test('the old Stellar vault pays its exact balance, to the stroop, to its v2 vault contract, signed by two of its legacy keys', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await f.run();
    const target = f.v2Of(f.stellarId).address;
    expect(f.x.paid).toEqual([{ from: f.stellarVault, signers: [f.sks[0].publicKey(), f.sks[1].publicKey()], to: target, amount: 12_345_679n }]);
    expect(f.x.stroops.get(f.stellarVault)).toBe(0n);
    const m = f.r.moves.find((x) => x.network === XLM)!;
    expect(m).toMatchObject({ status: 'EXECUTED', fromVault: f.stellarId, toAddress: target, amount: '1234567' }); // rail units (6 places)
  });

  test('nothing is sent to an address the custody v2 registry did not build', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    f.w.v2.delete(lc(f.v2Of(f.evmIds[0]).address));
    await expect(f.run()).rejects.toThrow(/phase 3 .*not a vault the custody v2 registry built/);
    expect(f.w.bal(f.w.legacy.escrow)).toBe(40n);
    expect(f.w.bal(f.w.legacy.payout)).toBe(300n);
    expect(f.w.bal(f.w.legacy.treasury)).toBe(5_000_000n);
    expect(f.writesOf('propose')).toHaveLength(0);
  });

  test('a v2 vault the v2 registry did not build is never listed on the old registry', async () => {
    const f = setup();
    // Built through the driver, but the registry does not know it (as if a driver lied).
    const create = f.deps.sepolia.createVault;
    f.deps.sepolia.createVault = async () => { const v = await create(); f.w.v2.delete(lc(v.address)); return v; };
    await expect(f.run()).rejects.toThrow(/phase 2 .*not a vault the custody v2 registry built/);
    expect(f.writesOf('announce')).toHaveLength(0);
  });
});

describe('final review I-1: money moves only into v2 vaults stamped with SettlX\'s own pair', () => {
  test('a v2 vault that comes back with another pair is recorded QUARANTINED and the run stops; once the keys are SettlX\'s again it goes on', async () => {
    const f = setup();
    f.stamp.nextForeign = ['0x00000000000000000000000000000000000000aa', '0x00000000000000000000000000000000000000bb'];
    await expect(f.run()).rejects.toThrow(/phase 1 .*carries stamped keys that are not SettlX's \(0x0+aa, 0x0+bb\): the multisig changed the keys .*recorded QUARANTINED and not used/);
    const q = f.r.rows.filter((v) => v.status === 'QUARANTINED');
    expect(q).toHaveLength(1);
    expect(q[0].replaces).toBeNull();
    expect(Object.values(f.load().newVaults)).not.toContain(q[0].id);
    // The rerun builds a vault with SettlX's pair in its place, and the quarantined one is never a target.
    await f.drive();
    expect(f.load().phase).toBe(DONE_PHASE);
    expect(f.w.bal(q[0].address)).toBe(0n);
    expect(f.writesOf('announce').filter((x) => lc(String(x.args[0])) === lc(q[0].address))).toHaveLength(0);
  });

  test('a target whose pair is found not SettlX\'s before phase 3 receives nothing: no sweep, drain or proposal', async () => {
    const f = setup();
    await f.run(); // phase 1 done, phase 2 waits the old registry's delay
    const sink = f.r.rows.find((v) => v.id === f.load().sink)!;
    f.foreign.set(lc(sink.address), ['0x00000000000000000000000000000000000000aa', '0x00000000000000000000000000000000000000bb']);
    f.w.t += REGISTRY_DELAY + 1;
    await expect(f.run()).rejects.toThrow(/carries stamped keys that are not SettlX's .*refusing to send to it/);
    expect(f.w.bal(sink.address)).toBe(0n);
    expect(f.writesOf('sweepTo')).toHaveLength(0);
    expect(f.writesOf('drain')).toHaveLength(0);
    expect(f.writesOf('propose')).toHaveLength(0);
  });

  test('a Stellar v2 target with another pair is refused too', async () => {
    const f = setup();
    await f.run();
    const target = f.v2Of(f.stellarId);
    f.x.foreign.set(target.address, ['GA', 'GB']);
    let refused: Error | undefined;
    for (let i = 0; i < 6 && !refused; i++) {
      f.w.t += TREASURY_DELAY + 1;
      const r = await f.run().catch((e) => e);
      if (r instanceof Error) refused = r;
    }
    expect(refused?.message).toMatch(/phase 3 .*carries stamped keys that are not SettlX's \(GA, GB\)/);
    expect(f.x.paid).toEqual([]);
    expect(f.x.stroops.get(target.address) ?? 0n).toBe(0n);
  });
});

describe('the end', () => {
  test('every legacy role renounced, every legacy contract paused, every legacy key deleted, and done', async () => {
    const f = setup();
    const runs = await f.drive();
    expect(runs).toBeGreaterThan(2);
    const s = f.load();
    expect(s.phase).toBe(DONE_PHASE);
    expect(Object.keys(s.proposals)).toHaveLength(0);
    expect(f.log.some((l) => /^done\. Remove from \.env/.test(l))).toBe(true);

    // Funds: every legacy source empty, everything in v2 vaults.
    for (const v of f.evm) expect(f.w.bal(v.address)).toBe(0n);
    for (const c of [f.w.legacy.treasury, f.w.legacy.payout, f.w.legacy.escrow, f.w.legacy.payoutPrevious!]) expect(f.w.bal(c)).toBe(0n);
    expect(f.w.bal(f.v2Of(f.evmIds[0]).address)).toBe(1_000_000n + 347n + 5_000_000n);

    // Roles: none of the three keys holds any role on any legacy contract; all four pausables paused.
    for (const c of Object.values(f.w.legacy) as string[]) {
      for (const k of Object.values(f.w.keys)) expect(f.w.rolesOf(c, k)).toEqual([]);
    }
    for (const c of [f.w.legacy.treasury, f.w.legacy.payout, f.w.legacy.escrow, f.w.legacy.escrowPrevious, f.w.legacy.payoutPrevious!]) expect(f.w.paused.has(lc(c))).toBe(true);
    // Admin is renounced last on each contract.
    for (const c of Object.values(f.w.legacy) as string[]) {
      const mine = f.writesOf('renounceRole', c);
      expect(mine.length).toBeGreaterThan(0);
      const adminAt = mine.findIndex((x) => x.args[0] === ADMIN);
      expect(adminAt === -1 || mine.slice(adminAt).every((x) => x.args[0] === ADMIN)).toBe(true);
    }

    // Keys: no legacy row left (the retired vault's included); every v2 vault keeps its one owner-0 row.
    for (const id of [...f.evmIds, f.stellarId]) {
      expect(f.r.keyRows.has(id)).toBe(false);
      expect(f.r.rows.find((x) => x.id === id)!.status).toBe('RETIRED');
    }
    for (const id of Object.values(s.newVaults)) expect(f.r.keyRows.get(id)).toHaveLength(1);
    // The old runner's pending refill is closed.
    expect(f.r.moves.find((m) => m.id === 'old-refill')).toMatchObject({ status: 'CANCELLED' });

    // Each old vault and the Treasury proposed and executed exactly once.
    for (const v of f.evm.slice(0, 2)) {
      expect(f.writesOf('propose', v.address)).toHaveLength(1);
      expect(f.writesOf('execute', v.address)).toHaveLength(1);
    }
    expect(f.writesOf('propose', f.w.legacy.treasury)).toHaveLength(1);

    // The state file holds no secret.
    const text = f.persisted();
    for (const v of f.evm) for (const k of v.ks) expect(text).not.toContain(k.privateKey.slice(2));
    for (const k of f.sks) expect(text).not.toContain(k.secret());

    // A run after done does nothing.
    const n = f.w.writes.length;
    expect((await f.run()).done).toBe(true);
    expect(f.w.writes).toHaveLength(n);
  });

  test('"already done" is skipped: a contract already paused and a role already renounced send nothing', async () => {
    const f = setup();
    f.w.paused.add(lc(f.w.legacy.escrow));
    f.w.revoke(f.w.legacy.escrowPrevious, 'SWEEPER_ROLE', f.w.keys.deployer);
    f.w.paused.add(lc(f.w.legacy.payoutPrevious!));
    f.w.revoke(f.w.legacy.payoutPrevious!, 'FUNDER_ROLE', f.w.keys.deployer);
    await f.drive();
    expect(f.writesOf('pause', f.w.legacy.escrow)).toHaveLength(0);
    expect(f.writesOf('pause', f.w.legacy.payoutPrevious!)).toHaveLength(0);
    expect(f.writesOf('renounceRole', f.w.legacy.escrowPrevious).map((x) => x.args[0])).toEqual([role('PAUSER_ROLE'), ADMIN]);
    expect(f.writesOf('renounceRole', f.w.legacy.payoutPrevious!).map((x) => x.args[0])).toEqual([role('PAUSER_ROLE'), ADMIN]);
    // Each pausable paused exactly once over the whole migration, however many runs it took.
    for (const c of [f.w.legacy.treasury, f.w.legacy.payout, f.w.legacy.escrowPrevious]) expect(f.writesOf('pause', c)).toHaveLength(1);
  });
});

describe('failures stop the run, and the rerun resumes', () => {
  test('a failed Treasury proposal stops phase 3; the rerun resumes without resending what was done', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    f.w.fault('propose', 'before', f.w.legacy.treasury);
    await expect(f.run()).rejects.toThrow(/phase 3 \(drain every legacy reserve.*\) stopped: .*propose failed.*run again to resume from phase 3/);
    expect(f.load().phase).toBe(3);
    await f.drive();
    for (const v of f.evm.slice(0, 2)) expect(f.writesOf('propose', v.address)).toHaveLength(1);
    expect(f.writesOf('drain')).toHaveLength(2); // the payout and the previous payout, once each
    expect(f.writesOf('sweepTo')).toHaveLength(1);
    expect(f.x.paid).toHaveLength(1);
    expect(f.w.bal(f.w.legacy.treasury)).toBe(0n);
  });

  test('a vault proposal whose receipt was lost is found pending on the rerun, not proposed again', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    f.w.fault('propose', 'after', f.evm[0].address);
    await expect(f.run()).rejects.toThrow(/receipt lost/);
    expect(f.load().proposals[f.evmIds[0]]).toBeDefined(); // recorded before it was sent
    await f.drive();
    expect(f.writesOf('propose', f.evm[0].address)).toHaveLength(1);
    expect(f.writesOf('execute', f.evm[0].address)).toHaveLength(1);
    expect(f.w.bal(f.v2Of(f.evmIds[0]).address)).toBe(1_000_000n + 347n + 5_000_000n);
  });

  test('a vault proposal that never reached the chain is sent again with the same salt, so it can land only once', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    f.w.fault('propose', 'before', f.evm[1].address);
    await expect(f.run()).rejects.toThrow(/propose failed/);
    const salt = f.load().proposals[f.evmIds[1]].salt;
    await f.run();
    const sent = f.writesOf('propose', f.evm[1].address);
    expect(sent).toHaveLength(1);
    expect(sent[0].args[2]).toBe(salt);
  });

  test('a Treasury execution whose receipt was lost is not proposed again', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await f.run();
    f.w.t += TREASURY_DELAY + 1;
    f.w.fault('execute', 'after', f.w.legacy.treasury);
    await expect(f.run()).rejects.toThrow(/receipt lost/);
    await f.drive();
    expect(f.writesOf('propose', f.w.legacy.treasury)).toHaveLength(1);
    expect(f.w.bal(f.w.legacy.treasury)).toBe(0n);
  });

  test('a legacy contract none of our keys can pause stops the run; nothing is swallowed', async () => {
    const f = setup();
    f.w.revoke(f.w.legacy.payout, 'PAUSER_ROLE', f.w.keys.gov);
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await expect(f.run()).rejects.toThrow(/legacy payout .* is not paused and none of .* holds its PAUSER_ROLE.*pause it by hand/);
    expect(f.load().phase).toBe(3);
    expect(f.w.bal(f.w.legacy.payout)).toBe(300n);
    // Paused by hand: the rerun goes on.
    f.w.paused.add(lc(f.w.legacy.payout));
    await f.drive();
    expect(f.w.bal(f.w.legacy.payout)).toBe(0n);
  });

  test('a Treasury someone paused stops the run with what to do, and resumes once unpaused', async () => {
    const f = setup();
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await f.run();
    f.w.paused.add(lc(f.w.legacy.treasury));
    f.w.t += TREASURY_DELAY + 1;
    await expect(f.run()).rejects.toThrow(/phase 3 .*legacy Treasury .* is paused.*unpause it by hand/);
    expect(f.writesOf('execute', f.w.legacy.treasury)).toHaveLength(0);
    f.w.paused.delete(lc(f.w.legacy.treasury));
    await f.drive();
    expect(f.w.bal(f.w.legacy.treasury)).toBe(0n);
    expect(f.writesOf('propose', f.w.legacy.treasury)).toHaveLength(1);
  });

  test('a failed renounce stops phase 5 before any key is deleted; the rerun finishes', async () => {
    const f = setup();
    f.w.fault('renounceRole', 'before', f.w.legacy.payout);
    await expect(f.drive()).rejects.toThrow(/phase 5 .*renounceRole failed/);
    expect(f.load().phase).toBe(5);
    expect(f.r.keyRows.get(f.evmIds[0])).toHaveLength(3);
    await f.drive();
    expect(f.r.keyRows.has(f.evmIds[0])).toBe(false);
    for (const k of Object.values(f.w.keys)) expect(f.w.rolesOf(f.w.legacy.payout, k)).toEqual([]);
  });

  test('a legacy vault that holds anything again keeps its keys: phase 6 stops', async () => {
    const f = setup();
    f.w.fault('renounceRole', 'before', f.w.legacy.registry);
    await expect(f.drive()).rejects.toThrow(/phase 5/);
    f.w.setBal(f.evm[0].address, 5n); // someone paid an old vault after it was drained
    await expect(f.run()).rejects.toThrow(/phase 6 .*still holds 5.*keys are kept/);
    expect(f.r.keyRows.get(f.evmIds[0])).toHaveLength(3);
  });
});

describe('legacyStellarTransfer', () => {
  function server(opts: { authAddress?: string; send?: any } = {}) {
    const sent: FeeBumpTransaction[] = [];
    const sim = {
      _parsed: true, id: '1', latestLedger: 100, minResourceFee: '100', events: [],
      transactionData: new SorobanDataBuilder().setResourceFee(100),
      result: {
        auth: [new xdr.SorobanAuthorizationEntry({
          credentials: opts.authAddress
            ? xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
              address: new Address(opts.authAddress).toScAddress(), nonce: xdr.Int64.fromString('1'), signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid() }))
            : xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation: new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
              contractAddress: new Address(StrKey.encodeContract(Buffer.alloc(32, 1))).toScAddress(), functionName: 'transfer', args: [] })),
            subInvocations: [] }),
        })],
        retval: xdr.ScVal.scvVoid(),
      },
    };
    return {
      sent,
      server: {
        getAccount: async (id: string) => new Account(id, '41'),
        simulateTransaction: async () => sim,
        sendTransaction: async (tx: FeeBumpTransaction) => { sent.push(tx); return opts.send ?? { status: 'PENDING', hash: 'hb' }; },
        getTransaction: async () => ({ status: 'SUCCESS' }),
      } as any,
    };
  }

  test('the vault is the source and its two owners sign; the sponsor pays through a fee bump; the exact stroops go to the target', async () => {
    const vault = Keypair.random().publicKey();
    const owners = [Keypair.random(), Keypair.random()];
    const sponsor = Keypair.random();
    const sac = StrKey.encodeContract(Buffer.alloc(32, 1));
    const to = StrKey.encodeContract(Buffer.alloc(32, 2));
    const f = server();
    const hash = await legacyStellarTransfer({ server: f.server, passphrase: Networks.TESTNET, sponsor }, sac, vault, owners, to, 12_345_679n);
    expect(hash).toBe('hb');
    const bump = f.sent[0];
    expect(bump.feeSource).toBe(sponsor.publicKey());
    expect(sponsor.verify(bump.hash(), bump.signatures[0].signature())).toBe(true);
    const inner = bump.innerTransaction as Transaction;
    expect(inner.source).toBe(vault);
    expect(inner.sequence).toBe('42');
    expect(inner.signatures).toHaveLength(2);
    owners.forEach((k, i) => expect(k.verify(inner.hash(), inner.signatures[i].signature())).toBe(true));
    const call = (inner.operations[0] as any).func.invokeContract();
    expect(Address.fromScAddress(call.contractAddress()).toString()).toBe(sac);
    expect(call.functionName().toString()).toBe('transfer');
    expect(call.args().map((a: xdr.ScVal) => scValToNative(a))).toEqual([vault, to, 12_345_679n]);
  });

  test('refuses an authorisation it cannot give through the envelope, before sending', async () => {
    const f = server({ authAddress: Keypair.random().publicKey() });
    const p = legacyStellarTransfer({ server: f.server, passphrase: Networks.TESTNET, sponsor: Keypair.random() },
      StrKey.encodeContract(Buffer.alloc(32, 1)), Keypair.random().publicKey(), [Keypair.random(), Keypair.random()],
      StrKey.encodeContract(Buffer.alloc(32, 2)), 1n);
    await expect(p).rejects.toThrow(NotSent);
    await expect(p).rejects.toThrow(/other than the vault's own/);
    expect(f.sent).toHaveLength(0);
  });

  test('a send the network refuses is NotSent', async () => {
    const f = server({ send: { status: 'ERROR', hash: 'x' } });
    await expect(legacyStellarTransfer({ server: f.server, passphrase: Networks.TESTNET, sponsor: Keypair.random() },
      StrKey.encodeContract(Buffer.alloc(32, 1)), Keypair.random().publicKey(), [Keypair.random(), Keypair.random()],
      StrKey.encodeContract(Buffer.alloc(32, 2)), 1n)).rejects.toThrow(NotSent);
  });
});

describe('R-08: the previous payout generation (RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS)', () => {
  test('unset, nothing is sent to it, and the rest of the migration still runs to done', async () => {
    const f = setup();
    const prev = f.w.legacy.payoutPrevious!;
    f.deps.sepolia.legacy = { ...f.deps.sepolia.legacy, payoutPrevious: undefined };
    await f.drive();
    expect(f.load().phase).toBe(DONE_PHASE);
    expect(f.w.writes.filter((x) => lc(x.at) === lc(prev))).toEqual([]);
    expect(f.w.bal(prev)).toBe(7n); // left as it was: what the warning says
  });

  test('either _PREVIOUS unset is a warning that names what stays live, and who can still move it', () => {
    const both = previousLegacyWarnings({});
    expect(both).toHaveLength(2);
    expect(both[0]).toMatch(/^WARNING: RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS is unset: no previous escrow is paused, swept or renounced\. If an earlier DepositEscrow generation exists, it stays unpaused and administered by the key that deployed it/);
    expect(both[1]).toMatch(/^WARNING: RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS is unset: no previous payout is paused, drained or renounced\. If an earlier RedemptionPayout generation exists, it stays unpaused and administered by the key that deployed it, which can still drain its float or pay it out to any address/);
    expect(previousLegacyWarnings({ RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS: '0x1' })).toEqual([both[1]]);
    expect(previousLegacyWarnings({ RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS: '0x2' })).toEqual([both[0]]);
    expect(previousLegacyWarnings({ RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS: '0x1', RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS: '0x2' })).toEqual([]);
  });
});

describe('review fix round 1: a payout guarded by another registry is not drained blind', () => {
  test('its guard is not the old registry: phase 3 stops in words before draining it, and resumes once it is drained by hand', async () => {
    const f = setup();
    const prev = f.w.legacy.payoutPrevious!;
    const other = ethers.Wallet.createRandom().address;
    f.w.payoutGuard.set(lc(prev), other);
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await expect(f.run()).rejects.toThrow(new RegExp(`previous payout ${prev} holds 7 but drains only to wallets listed on its guard ${other}, not on the old registry: drain it by hand into a v2 vault with its admin key, then run again`));
    expect(f.writesOf('drain', prev)).toEqual([]);
    expect(f.load().phase).toBe(3);
    f.w.setBal(prev, 0n); // drained by hand
    await f.drive();
    expect(f.load().phase).toBe(DONE_PHASE);
  });

  test('a guard that is the old registry, or no guard() getter at all (an older generation), is drained', async () => {
    for (const g of ['registry', 'none']) {
      const f = setup();
      const prev = f.w.legacy.payoutPrevious!;
      f.w.payoutGuard.set(lc(prev), g === 'registry' ? f.w.legacy.registry : 'none');
      await f.drive();
      expect(f.writesOf('drain', prev)).toHaveLength(1);
      expect(f.w.bal(prev)).toBe(0n);
    }
  });

  test('a guard read that fails otherwise stops the run in words', async () => {
    const f = setup();
    const prev = f.w.legacy.payoutPrevious!;
    const read = f.deps.sepolia.read;
    f.deps.sepolia.read = async (kind, at, fn, args) => {
      if (fn === 'guard' && lc(at) === lc(prev)) throw new Error('rpc timeout');
      return read(kind, at, fn, args);
    };
    await f.run();
    f.w.t += REGISTRY_DELAY + 1;
    await expect(f.run()).rejects.toThrow(/previous payout .* holds 7 and its guard cannot be read \(rpc timeout\): drain it by hand/);
  });
});
