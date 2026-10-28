import { randomBytes } from 'node:crypto';
import { Keypair, NotFoundError, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { ethers } from 'ethers';
import {
  evaluate, retiredStellarBalance, runChecks, sepoliaFacts, stellarFacts,
  type CustodyFacts, type CustodyRepo, type SepoliaCheckDeps, type StellarCheckDeps,
} from './custody-check';

const DAY = 86400;

const good = (): CustodyFacts => ({
  network: 'ethereum-sepolia', requiredDelay: DAY, registryDelay: DAY,
  adminHolders: ['0xSAFE'], expectedAdmin: '0xSAFE', operatorHasAdmin: false, operatorHasFactoryRole: false, operatorKeys: ['0xOP'],
  guardians: [{ address: '0xG1', guardian: true, senior: true }, { address: '0xG2', guardian: true, senior: true }],
  cosigner: '0xCO', cold: '0xCOLD', cosignerProtected: true, coldProtected: true,
  vaults: [{ address: '0xV', status: 'ACTIVE', owners: ['0xS', '0xCO', '0xCOLD'], dbOwner0: '0xS', delay: DAY, listed: true, registryBuilt: true, healthyOwners: 3, keysInDb: 1 }],
  retired: [], legacyKeysInDb: 0, legacyTreasuryBalance: 0n, governanceKeyInEnv: false,
  wiring: [{ what: 'payout guard', actual: '0xREG', expected: '0xREG' }],
  maxPayout: 10n, hotCeiling: 100n,
});

test('a correct deployment has no findings', () => {
  expect(evaluate(good())).toEqual([]);
});

test.each<[string, (f: CustodyFacts) => void, RegExp]>([
  // The brief's list.
  ['short registry delay', (f) => { f.registryDelay = 300; }, /registry delay/],
  ['short vault delay', (f) => { f.vaults[0].delay = 300; }, /vault 0xV delay/],
  ['two keys in the database', (f) => { f.vaults[0].keysInDb = 2; }, /0xV.*keys in the database/],
  ['wrong owner 1', (f) => { f.vaults[0].owners[1] = '0xX'; }, /0xV.*co-signer/],
  ['wrong owner 2', (f) => { f.vaults[0].owners[2] = '0xX'; }, /0xV.*cold/],
  ['admin not the multisig', (f) => { f.adminHolders = ['0xSAFE', '0xEOA']; }, /admin/],
  ['operator is admin', (f) => { f.operatorHasAdmin = true; }, /operator/],
  ['one guardian', (f) => { f.guardians = f.guardians.slice(0, 1); }, /guardian/],
  ['legacy keys left', (f) => { f.legacyKeysInDb = 3; }, /legacy/],
  ['treasury not empty', (f) => { f.legacyTreasuryBalance = 5n; }, /Treasury/],
  ['governance key still in env', (f) => { f.governanceKeyInEnv = true; }, /governance/],
  ['payout cap above the hot ceiling', (f) => { f.maxPayout = 1000n; }, /maxPayout/],
  // contract-deltas.md.
  ['co-signer not protected', (f) => { f.cosignerProtected = false; }, /co-signer 0xCO is not protected/],
  ['cold key not protected', (f) => { f.coldProtected = false; }, /cold key 0xCOLD is not protected/],
  ['a guardian is the co-signer', (f) => { f.guardians[1].address = '0xco'; }, /guardian 0xco is the co-signer/],
  ['a guardian is the cold key', (f) => { f.guardians[1].address = '0xCOLD'; }, /guardian 0xCOLD is the cold key/],
  ['a guardian is the admin', (f) => { f.guardians[1].address = '0xSAFE'; }, /guardian 0xSAFE is the admin/],
  ['a guardian is an operator key', (f) => { f.guardians[1].address = '0xOP'; }, /guardian 0xOP is an operator key/],
  ['one senior guardian', (f) => { f.guardians[1].senior = false; }, /1 senior guardian\(s\); at least 2/],
  // The audit's own checks, beyond the brief.
  ['a configured guardian holds no role', (f) => { f.guardians.push({ address: '0xG3', guardian: false, senior: false }); }, /0xG3 is configured as a guardian but holds no guardian role/],
  ['the same guardian listed twice', (f) => { f.guardians[1].address = '0xg1'; }, /at least 2 required/],
  ['short delays allowed by config', (f) => { f.requiredDelay = 300; f.registryDelay = 300; f.vaults[0].delay = 300; }, /registry delay 300s < 86400s[\s\S]*vault 0xV delay 300s < 86400s/],
  ['no key in the database', (f) => { f.vaults[0].keysInDb = 0; }, /0xV has 0 keys in the database \(exactly 1\)/],
  ['owner 0 is not the key kept here', (f) => { f.vaults[0].owners[0] = '0xOTHER'; }, /0xV owner 0 is not the key the database holds/],
  ['vault not built by the registry', (f) => { f.vaults[0].registryBuilt = false; }, /0xV was not built by the registry/],
  ['a vault owner declared compromised', (f) => { f.vaults[0].healthyOwners = 2; }, /0xV has 2 healthy owner\(s\)/],
  ['an ACTIVE vault not listed', (f) => { f.vaults[0].listed = false; }, /0xV is ACTIVE but not listed/],
  ['no live vault at all', (f) => { f.vaults = []; }, /no live vault/],
  ['a retired vault still holds money', (f) => { f.retired = [{ address: '0xOLD', balance: 7n }]; }, /retired vault 0xOLD still holds 7/],
  ['co-signer and cold key the same', (f) => { f.cold = '0xco'; f.vaults[0].owners[2] = '0xco'; }, /co-signer and the cold key are the same key/],
  ['operator holds the factory role', (f) => { f.operatorHasFactoryRole = true; }, /operator key holds the registry's FACTORY_ROLE/],
  ['payout guard not the registry', (f) => { f.wiring[0].actual = ethers.ZeroAddress; }, /payout guard is 0x0+, expected 0xREG/],
  ['hot ceiling not configured', (f) => { f.hotCeiling = undefined; }, /hot ceiling is not configured/],
])('flags %s', (_n, mutate, re) => {
  const f = good(); mutate(f);
  expect(evaluate(f).join('\n')).toMatch(re);
});

test('addresses compare without regard to case', () => {
  const f = good();
  f.adminHolders = ['0xsafe']; f.vaults[0].owners = ['0xs', '0xco', '0xcold'];
  expect(evaluate(f)).toEqual([]);
});

test('a retired vault is not held to the live vault rules', () => {
  const f = good();
  f.vaults.push({ address: '0xR', status: 'RETIRED', owners: [], dbOwner0: '', delay: 0, listed: false, registryBuilt: false, healthyOwners: 0, keysInDb: 0 });
  expect(evaluate(f)).toEqual([]);
});

// ---------------------------------------------------------------------------
// Readers, against stubs only: never a live chain or database.
// ---------------------------------------------------------------------------

const ADMIN_ROLE = ethers.ZeroHash;
const GUARDIAN_ROLE = ethers.id('GUARDIAN_ROLE');
const FACTORY_ROLE = ethers.id('FACTORY_ROLE');
const a = (n: number) => ethers.getAddress('0x' + n.toString(16).padStart(40, '0'));
const SAFE = a(1); const OP = a(2); const CO = a(3); const COLD = a(4); const G1 = a(5); const G2 = a(6);
const REG = a(7); const V1 = a(8); const S1 = a(9); const VOLD = a(10); const TREAS = a(11); const DEPLOYER = a(12);

const repoOf = (rows: { id: string; address: string; status: string; owners: string[] }[], keys: Record<string, number>): CustodyRepo => ({
  railVaults: async () => rows,
  railVaultKeyCount: async (id) => keys[id] ?? 0,
});

/** A Sepolia deployment as the plan leaves it. `roles[contract]` lists [role, holder] pairs. */
function sepoliaWorld() {
  const roles: Record<string, [string, string][]> = {
    registry: [[ADMIN_ROLE, SAFE], [GUARDIAN_ROLE, G1], [GUARDIAN_ROLE, G2]],
    factory: [[ADMIN_ROLE, SAFE]], escrow: [[ADMIN_ROLE, SAFE]], payout: [[ADMIN_ROLE, SAFE]],
  };
  const has = (c: string) => async (role: string, who: string) => roles[c].some(([r, h]) => r === role && h.toLowerCase() === who.toLowerCase());
  const balances: Record<string, bigint> = { [VOLD]: 0n, [TREAS]: 0n };
  const deps: SepoliaCheckDeps = {
    operator: OP,
    registryAddress: REG,
    config: { admin: SAFE, guardians: [G1, G2], legacyDeployers: [DEPLOYER], legacyTreasury: TREAS, hotCeiling: '500000', governanceKeyInEnv: false, requiredDelay: DAY },
    registry: {
      hasRole: has('registry'), GUARDIAN_ROLE: async () => GUARDIAN_ROLE, FACTORY_ROLE: async () => FACTORY_ROLE,
      delay: async () => BigInt(DAY), isVault: async (v: string) => v === V1, factoryBuilt: async (v: string) => v === V1,
      protectedKey: async (k: string) => k === CO || k === COLD, isSeniorGuardian: async (g: string) => g === G1 || g === G2,
    },
    factory: { hasRole: has('factory'), cosigner: async () => CO, cold: async () => COLD },
    escrow: { hasRole: has('escrow'), registry: async () => REG },
    payout: { hasRole: has('payout'), guard: async () => REG, maxPayout: async () => 25_000n * 10n ** 6n },
    vaultAt: (v: string) => ({
      owner0: async () => (v === V1 ? S1 : ethers.ZeroAddress), owner1: async () => CO, owner2: async () => COLD,
      delay: async () => BigInt(DAY), healthyOwners: async () => 3n,
    }),
    balanceOf: async (x: string) => balances[x] ?? 0n,
    tokenDecimals: async () => 6n,
    repo: repoOf([
      { id: 'live', address: V1, status: 'ACTIVE', owners: [S1, CO, COLD] },
      { id: 'old', address: VOLD, status: 'RETIRED', owners: [a(20), a(21), a(22)] },
    ], { live: 1, old: 0 }),
  };
  return { deps, roles, balances };
}

test('sepoliaFacts: a correct deployment reads as no findings', async () => {
  const { deps } = sepoliaWorld();
  const f = await sepoliaFacts(deps);
  expect(f.network).toBe('ethereum-sepolia');
  expect(f.hotCeiling).toBe(500_000n * 10n ** 6n);
  expect(evaluate(f)).toEqual([]);
});

test('sepoliaFacts: an admin held by the operator, a legacy deployer or a guardian is found', async () => {
  const { deps, roles } = sepoliaWorld();
  roles.payout.push([ADMIN_ROLE, OP]);
  roles.escrow.push([ADMIN_ROLE, DEPLOYER]);
  roles.factory.push([ADMIN_ROLE, G2]);
  roles.registry.push([FACTORY_ROLE, OP]);
  const out = evaluate(await sepoliaFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`admin is .*${OP}`));
  expect(out).toMatch(new RegExp(`admin is .*${DEPLOYER}`));
  expect(out).toMatch(new RegExp(`admin is .*${G2}`));
  expect(out).toMatch(/operator key holds an admin role/);
  expect(out).toMatch(/FACTORY_ROLE/);
});

test('sepoliaFacts: retired vault keys and balances, and the legacy Treasury, are counted', async () => {
  const { deps, balances } = sepoliaWorld();
  balances[VOLD] = 3n; balances[TREAS] = 9n;
  deps.repo = repoOf([
    { id: 'live', address: V1, status: 'ACTIVE', owners: [S1, CO, COLD] },
    { id: 'old', address: VOLD, status: 'RETIRED', owners: [a(20), a(21), a(22)] },
  ], { live: 1, old: 3 });
  const out = evaluate(await sepoliaFacts(deps)).join('\n');
  expect(out).toMatch(/3 legacy vault key row/);
  expect(out).toMatch(new RegExp(`retired vault ${VOLD} still holds 3`));
  expect(out).toMatch(/legacy Treasury still holds 9/);
});

test('sepoliaFacts: an RPC failure is thrown, never read as "false"', async () => {
  const { deps } = sepoliaWorld();
  deps.registry.protectedKey = async () => { throw new Error('rpc down'); };
  await expect(sepoliaFacts(deps)).rejects.toThrow('rpc down');
});

test('sepoliaFacts: a malformed answer is thrown, never read as "false"', async () => {
  const { deps } = sepoliaWorld();
  deps.registry.isVault = async () => undefined as any;
  await expect(sepoliaFacts(deps)).rejects.toThrow(/isVault/);
});

// --- Stellar ---------------------------------------------------------------

const G = () => Keypair.random().publicKey();
const C = () => StrKey.encodeContract(randomBytes(32));
const SREG = C(); const SAC = C(); const SV = C(); const SOLD = G();
const SADMIN = G(); const SCO = G(); const SCOLD = G(); const SG1 = G(); const SG2 = G(); const SOWNER0 = G();
const SPONSOR = G(); const HOT = G(); const FEE = G();

function stellarWorld() {
  const state = {
    admin: SADMIN, guardians: new Set([SG1, SG2]), seniors: new Set([SG1, SG2]), protectedKeys: new Set([SCO, SCOLD]),
    listed: new Set([SV]), built: new Set([SV]), healthy: 3, regDelay: BigInt(DAY), vaultDelay: BigInt(DAY),
    nullFor: '' as string,
  };
  const read = async (contract: string, fn: string, args: any[]): Promise<unknown> => {
    if (fn === state.nullFor) return null;
    const x = args.map((v) => scValToNative(v));
    if (contract === SREG) {
      switch (fn) {
        case 'admin': return state.admin;
        case 'keys': return [SCO, SCOLD];
        case 'delay': return state.regDelay;
        case 'is_protected': return state.protectedKeys.has(x[0]);
        case 'is_guardian': return state.guardians.has(x[0]);
        case 'is_senior_guardian': return state.seniors.has(x[0]);
        case 'is_vault': return state.listed.has(x[0]);
        case 'from_registry': return state.built.has(x[0]);
      }
    }
    if (contract === SV) {
      switch (fn) {
        case 'owners': return [SOWNER0, SCO, SCOLD];
        case 'delay': return state.vaultDelay;
        case 'healthy_owners': return state.healthy;
      }
    }
    throw new Error(`unexpected read ${contract}.${fn}`);
  };
  const balances: Record<string, bigint> = { [SOLD]: 0n };
  const deps: StellarCheckDeps = {
    read, registry: SREG, operatorKeys: [SPONSOR, HOT, FEE],
    config: { admin: SADMIN, guardians: [SG1, SG2], requiredDelay: DAY },
    balanceOf: async (x) => balances[x] ?? 0n,
    repo: repoOf([
      { id: 'live', address: SV, status: 'ACTIVE', owners: [SOWNER0, SCO, SCOLD] },
      { id: 'old', address: SOLD, status: 'RETIRED', owners: [G(), G(), G()] },
    ], { live: 1 }),
  };
  return { deps, state, balances };
}

test('stellarFacts: a correct deployment reads as no findings', async () => {
  const { deps } = stellarWorld();
  const f = await stellarFacts(deps);
  expect(f.network).toBe('stellar-testnet');
  expect(evaluate(f)).toEqual([]);
});

test('stellarFacts: the deltas\' invariants are read from the registry', async () => {
  const { deps, state } = stellarWorld();
  state.protectedKeys.delete(SCOLD);
  state.seniors.delete(SG2);
  state.admin = SPONSOR;
  state.built.delete(SV);
  state.healthy = 2;
  const out = evaluate(await stellarFacts(deps)).join('\n');
  expect(out).toMatch(/cold key .* is not protected/);
  expect(out).toMatch(/1 senior guardian/);
  expect(out).toMatch(/operator key holds an admin role/);
  expect(out).toMatch(/was not built by the registry/);
  expect(out).toMatch(/2 healthy owner/);
});

test('stellarFacts: a guardian that is the co-signer or an operator key is found', async () => {
  const { deps, state } = stellarWorld();
  deps.config.guardians = [SG1, SG2, SCO, HOT];
  state.guardians.add(SCO); state.guardians.add(HOT);
  const out = evaluate(await stellarFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`guardian ${SCO} is the co-signer`));
  expect(out).toMatch(new RegExp(`guardian ${HOT} is an operator key`));
});

test('stellarFacts: a retired vault that still holds money is found', async () => {
  const { deps, balances } = stellarWorld();
  balances[SOLD] = 4n;
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(new RegExp(`retired vault ${SOLD} still holds 4`));
});

test.each(['is_protected', 'is_guardian', 'is_vault', 'from_registry', 'delay', 'healthy_owners', 'admin'])(
  'stellarFacts: a %s read that comes back empty is thrown, never read as a value', async (fn) => {
    const { deps, state } = stellarWorld();
    state.nullFor = fn;
    await expect(stellarFacts(deps)).rejects.toThrow(fn);
  });

// --- the run ---------------------------------------------------------------

test('runChecks: exit 0 only when every network was read and holds', async () => {
  const lines: string[] = [];
  const code = await runChecks([
    { network: 'ethereum-sepolia', facts: async () => good() },
    { network: 'stellar-testnet', facts: async () => ({ ...good(), network: 'stellar-testnet' }) },
  ], (l) => lines.push(l));
  expect(code).toBe(0);
  expect(lines.join('\n')).toMatch(/ethereum-sepolia: all custody invariants hold[\s\S]*stellar-testnet: all custody invariants hold/);
});

test('runChecks: a network that is not configured fails the check instead of being skipped', async () => {
  const lines: string[] = [];
  const code = await runChecks([
    { network: 'ethereum-sepolia', facts: async () => good() },
    { network: 'stellar-testnet', facts: async () => ({ missing: ['RAILS_STELLAR_REGISTRY'] }) },
  ], (l) => lines.push(l));
  expect(code).toBe(1);
  expect(lines.join('\n')).toMatch(/stellar-testnet: not configured \(RAILS_STELLAR_REGISTRY\)/);
});

test('runChecks: findings exit 1, an unreadable network exits 2, and the other network is still checked', async () => {
  const lines: string[] = [];
  const bad = good(); bad.guardians = [];
  const code = await runChecks([
    { network: 'ethereum-sepolia', facts: async () => { throw new Error('rpc down'); } },
    { network: 'stellar-testnet', facts: async () => ({ ...bad, network: 'stellar-testnet' }) },
  ], (l) => lines.push(l));
  expect(code).toBe(2);
  const out = lines.join('\n');
  expect(out).toMatch(/ethereum-sepolia: could not be read: rpc down/);
  expect(out).toMatch(/stellar-testnet: \d+ finding\(s\)/);
});

// --- a retired Stellar vault's balance -------------------------------------

test('retiredStellarBalance: a vault contract is read from the token contract, an account from Horizon', async () => {
  const sac = jest.fn(async () => 5n); const horizon = jest.fn(async () => 7n);
  expect(await retiredStellarBalance(SV, sac, horizon)).toBe(5n);
  expect(await retiredStellarBalance(SOLD, sac, horizon)).toBe(7n);
});

test('retiredStellarBalance: a merged (not found) account is empty; any other error is thrown', async () => {
  const sac = async () => 0n;
  expect(await retiredStellarBalance(SOLD, sac, async () => { throw new NotFoundError('gone', {}); })).toBe(0n);
  await expect(retiredStellarBalance(SOLD, sac, async () => { throw new Error('horizon down'); })).rejects.toThrow('horizon down');
});

test('retiredStellarBalance: a token balance that is not a number is thrown', async () => {
  await expect(retiredStellarBalance(SV, async () => null, async () => 0n)).rejects.toThrow(/balance/);
});
