import { randomBytes } from 'node:crypto';
import { Keypair, NotFoundError, StrKey, scValToNative } from '@stellar/stellar-sdk';
import { ethers } from 'ethers';
import {
  DEFAULT_SAFE_FALLBACK_HANDLERS, DEFAULT_SAFE_PROXY_FACTORIES, DEFAULT_SAFE_SINGLETONS, SAFE_FALLBACK_HANDLER_SLOT, SAFE_GUARD_SLOT, safeProxyFactoriesFromEnv,
  evaluate, legacyRoleId, minDelayFromEnv, minSafeThresholdFromEnv, retiredStellarBalance, runChecks, safeFallbackHandlersFromEnv, safeSingletonsFromEnv,
  sepoliaFacts, stellarFacts,
  type CustodyFacts, type CustodyRepo, type SepoliaCheckDeps, type StellarCheckDeps,
} from './custody-check';

const DAY = 86400;
const REMOVAL = 14 * DAY;
const EVM_CONTRACTS = ['registry', 'factory', 'escrow', 'payout'];
/** A Stellar admin signer that is an ed25519 key. */
const key = (k: string, weight: number) => ({ key: k, weight, type: 'ed25519_public_key' });

const good = (): CustodyFacts => ({
  network: 'ethereum-sepolia', requiredDelay: DAY, registryDelay: DAY, guardianRemovalDelay: REMOVAL,
  admins: EVM_CONTRACTS.map((contract) => ({ contract, holders: ['0xSAFE'] })), expectedAdmin: '0xSAFE',
  operatorKeys: ['0xOP'], operatorHasFactoryRole: false,
  guardians: [{ address: '0xG1', guardian: true, senior: true }, { address: '0xG2', guardian: true, senior: true }],
  roleHits: [],
  cosigner: '0xCO', cold: '0xCOLD', cosignerProtected: true, coldProtected: true,
  expected: { cosigner: '0xCO', cold: '0xCOLD' },
  vaults: [{ address: '0xV', status: 'ACTIVE', owners: ['0xS', '0xCO', '0xCOLD'], dbOwner0: '0xS', keyOwners: ['0xS'], delay: DAY, listed: true, registryBuilt: true, healthyOwners: 3 }],
  retired: [], legacyTreasuryBalance: 0n, legacyPaused: [], governanceKeyInEnv: false,
  wiring: [{ what: 'payout guard', actual: '0xREG', expected: '0xREG' }],
  maxPayout: 10n, hotCeiling: 100n, notChecked: [],
  adminMultisig: { kind: 'evm', address: '0xSAFE', code: 'contract', safe: { threshold: 2, owners: ['0xK1', '0xK2', '0xK3'], modules: [], moreModules: false }, minThreshold: 2 },
  platformKeys: [
    { label: 'operator key', key: '0xOP' }, { label: 'co-signer', key: '0xCO' }, { label: 'cold key', key: '0xCOLD' },
    { label: 'server key of vault 0xV', key: '0xS' },
  ],
});

type EvmAdmin = Extract<CustodyFacts['adminMultisig'], { kind: 'evm' }>;
type StellarAdmin = Extract<CustodyFacts['adminMultisig'], { kind: 'stellar' }>;
const safeOf = (f: CustodyFacts) => f.adminMultisig as EvmAdmin;
const accountOf = (f: CustodyFacts) => (f.adminMultisig as StellarAdmin).account!;
/** The Stellar admin as the runbook sets it up: 2/2/2, master weight 0, three weight-1 signers. */
const goodStellar = (): CustodyFacts => ({
  ...good(), network: 'stellar-testnet',
  adminMultisig: {
    kind: 'stellar', address: 'GADMIN',
    account: {
      thresholds: { low: 2, med: 2, high: 2 },
      signers: [key('GK1', 1), key('GK2', 1), key('GK3', 1), key('GADMIN', 0)],
    },
  },
  platformKeys: [...good().platformKeys, { label: 'operator key', key: 'GHOT' }],
});

test('a correct deployment has no findings', () => {
  expect(evaluate(good())).toEqual([]);
});

test.each<[string, (f: CustodyFacts) => void, RegExp]>([
  // The brief's list.
  ['short registry delay', (f) => { f.registryDelay = 300; }, /registry delay/],
  ['short vault delay', (f) => { f.vaults[0].delay = 300; }, /vault 0xV delay/],
  ['two keys in the database', (f) => { f.vaults[0].keyOwners = ['0xS', '0xCO']; }, /0xV.*keys in the database/],
  ['wrong owner 1', (f) => { f.vaults[0].owners[1] = '0xX'; }, /0xV.*co-signer/],
  ['wrong owner 2', (f) => { f.vaults[0].owners[2] = '0xX'; }, /0xV.*cold/],
  ['admin not the multisig', (f) => { f.admins[0].holders = ['0xSAFE', '0xEOA']; }, /admin/],
  ['operator is admin', (f) => { f.admins[3].holders.push('0xOP'); }, /operator key holds an admin role on the payout/],
  ['one guardian', (f) => { f.guardians = f.guardians.slice(0, 1); }, /guardian/],
  ['legacy keys left', (f) => { f.retired = [{ address: '0xOLD', balance: 0n, keyOwners: ['a', 'b', 'c'] }]; }, /3 legacy vault key row/],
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
  ['no key in the database', (f) => { f.vaults[0].keyOwners = []; }, /0xV has 0 keys in the database \(exactly 1/],
  ['owner 0 is not the key kept here', (f) => { f.vaults[0].owners[0] = '0xOTHER'; }, /0xV owner 0 is not the key the database holds/],
  ['vault not built by the registry', (f) => { f.vaults[0].registryBuilt = false; }, /0xV was not built by the registry/],
  ['a vault owner declared compromised', (f) => { f.vaults[0].healthyOwners = 2; }, /0xV has 2 healthy owner\(s\)/],
  ['an ACTIVE vault not listed', (f) => { f.vaults[0].listed = false; }, /0xV is ACTIVE but not listed/],
  ['no live vault at all', (f) => { f.vaults = []; }, /no live vault/],
  ['a retired vault still holds money', (f) => { f.retired = [{ address: '0xOLD', balance: 7n, keyOwners: [] }]; }, /retired vault 0xOLD still holds 7/],
  ['co-signer and cold key the same', (f) => { f.cold = '0xco'; f.vaults[0].owners[2] = '0xco'; }, /co-signer and the cold key are the same key/],
  ['operator holds the factory role', (f) => { f.operatorHasFactoryRole = true; }, /operator key holds the registry's FACTORY_ROLE/],
  ['payout guard not the registry', (f) => { f.wiring[0].actual = ethers.ZeroAddress; }, /payout guard is 0x0+, expected 0xREG/],
  ['hot ceiling not configured', (f) => { f.hotCeiling = undefined; }, /hot ceiling is not configured/],
  // Fix round 1.
  ['the one key row is owner 1, not owner 0', (f) => { f.vaults[0].keyOwners = ['0xCO']; }, /0xV holds a key for 0xCO in the database; only owner 0 \(0xS\)/],
  ['the one key row is owner 2, not owner 0', (f) => { f.vaults[0].keyOwners = ['0xCOLD']; }, /0xV holds a key for 0xCOLD/],
  ['the database owner 0 is not the chain owner 0', (f) => { f.vaults[0].dbOwner0 = '0xOTHER'; f.vaults[0].keyOwners = ['0xOTHER']; }, /0xV owner 0 is not the key the database holds/],
  ['the Safe is admin of the registry but not the payout', (f) => { f.admins[3].holders = []; }, /0xSAFE is not admin of the payout/],
  ['a second admin on the factory', (f) => { f.admins[1].holders.push('0xEOA'); }, /factory admin is also held by 0xEOA/],
  ['a forbidden address holds a role', (f) => { f.roleHits = [{ who: '0xDEP', label: 'forbidden address', contract: 'escrow', role: 'SWEEPER_ROLE' }]; }, /forbidden address 0xDEP holds SWEEPER_ROLE on the escrow/],
  ['the co-signer holds the guardian role', (f) => { f.roleHits = [{ who: '0xCO', label: 'co-signer', contract: 'registry', role: 'GUARDIAN_ROLE' }]; }, /co-signer 0xCO holds GUARDIAN_ROLE on the registry/],
  ['a legacy contract is not paused', (f) => { f.legacyPaused = [{ what: 'legacy escrow', address: '0xLE', paused: false }]; }, /legacy escrow 0xLE is not paused/],
  ['a rehearsal delay floor on a chain that is not a testnet', (f) => { f.minDelayOverride = { secs: 120, testnet: false }; }, /CUSTODY_MIN_DELAY_SECS is set but .* is not a test network/],
  // Open item 2: a guardian's removal outlasts a planted guardian's seniority and its rescue.
  ['a guardian-removal delay of seven days (the contract floor, not the deployment\'s)', (f) => { f.guardianRemovalDelay = 7 * DAY; }, /guardian-removal delay 604800s < 1209600s/],
  ['a guardian-removal delay one second under 14 days', (f) => { f.guardianRemovalDelay = REMOVAL - 1; }, /guardian-removal delay 1209599s < 1209600s/],
  ['a guardian-removal delay of 14 days under a five-day registry delay', (f) => { f.registryDelay = 5 * DAY; f.requiredDelay = 5 * DAY; f.vaults[0].delay = 5 * DAY; }, /guardian-removal delay 1209600s < 1296000s/],
  ['a rehearsal guardian-removal delay under three registry delays', (f) => { f.minDelayOverride = { secs: 120, testnet: true }; f.registryDelay = 120; f.vaults[0].delay = 120; f.guardianRemovalDelay = 359; }, /guardian-removal delay 359s < 360s/],
])('flags %s', (_n, mutate, re) => {
  const f = good(); mutate(f);
  expect(evaluate(f).join('\n')).toMatch(re);
});

// Open item 5: the admin really is a multisig.
test.each<[string, (f: CustodyFacts) => void, RegExp]>([
  ['an EOA admin (no code)', (f) => { safeOf(f).code = 'none'; safeOf(f).safe = null; }, /ethereum-sepolia: admin 0xSAFE has no code: an externally owned key, not a Safe multisig/],
  ['an EIP-7702 delegated EOA admin', (f) => { safeOf(f).code = 'delegated'; safeOf(f).safe = null; }, /admin 0xSAFE is an externally owned key delegating its code \(EIP-7702\), not a Safe multisig/],
  ['a contract admin that is not a Safe', (f) => { safeOf(f).safe = null; }, /admin 0xSAFE is not a Safe multisig \(getThreshold\/getOwners\/getModulesPaginated revert\)/],
  ['a Safe of threshold 1', (f) => { safeOf(f).safe!.threshold = 1; }, /admin Safe 0xSAFE threshold 1 < 2 \(CUSTODY_MIN_SAFE_THRESHOLD\)/],
  ['a Safe under a raised CUSTODY_MIN_SAFE_THRESHOLD', (f) => { safeOf(f).minThreshold = 3; safeOf(f).safe!.owners.push('0xK4'); }, /threshold 2 < 3/],
  ['a 2-of-2 Safe (no spare owner)', (f) => { safeOf(f).safe!.owners = ['0xK1', '0xK2']; }, /admin Safe 0xSAFE has 2 owner\(s\); at least threshold \+ 1 \(3\) required/],
  ['a Safe owned by the co-signer', (f) => { safeOf(f).safe!.owners[2] = '0xco'; }, /admin Safe 0xSAFE owner 0xco is the co-signer/],
  ['a Safe owned by the operator', (f) => { safeOf(f).safe!.owners[0] = '0xOP'; }, /owner 0xOP is the operator key/],
  ['a Safe owned by a vault\'s server key', (f) => { safeOf(f).safe!.owners[1] = '0xS'; }, /owner 0xS is the server key of vault 0xV/],
  ['a Safe owned by the cold key', (f) => { safeOf(f).safe!.owners[1] = '0xCOLD'; }, /owner 0xCOLD is the cold key/],
  ['a Safe with a module enabled', (f) => { safeOf(f).safe!.modules = ['0xMOD']; }, /admin Safe 0xSAFE has module\(s\) 0xMOD enabled: they act without the owners/],
  ['a Safe with more modules than one page', (f) => { safeOf(f).safe!.modules = ['0xM1', '0xM2']; safeOf(f).safe!.moreModules = true; }, /admin Safe 0xSAFE has more than 10 modules/],
])('flags %s', (_n, mutate, re) => {
  const f = good(); mutate(f);
  expect(evaluate(f).join('\n')).toMatch(re);
});

test('a Safe of threshold 3 with four owners holds under CUSTODY_MIN_SAFE_THRESHOLD=3', () => {
  const f = good();
  safeOf(f).safe = { threshold: 3, owners: ['0xK1', '0xK2', '0xK3', '0xK4'], modules: [], moreModules: false };
  safeOf(f).minThreshold = 3;
  expect(evaluate(f)).toEqual([]);
});

test('the Stellar admin as the runbook sets it up has no findings', () => {
  expect(evaluate(goodStellar())).toEqual([]);
});

test.each<[string, (f: CustodyFacts) => void, RegExp]>([
  ['an admin that is no classic account', (f) => { f.adminMultisig = { kind: 'stellar', address: 'CADMIN', account: null, why: 'it is a contract' }; }, /stellar-testnet: admin CADMIN is not a classic multisig account: it is a contract/],
  ['a medium threshold of 0', (f) => { accountOf(f).thresholds.med = 0; }, /admin account GADMIN medium threshold is 0; it must be above 0/],
  ['the master key alone reaching the medium threshold', (f) => { accountOf(f).signers[3].weight = 2; }, /admin account GADMIN signer GADMIN \(the master key\) has weight 2, alone reaching the medium threshold 2/],
  ['one signer alone reaching the medium threshold', (f) => { accountOf(f).signers[0].weight = 5; }, /signer GK1 has weight 5, alone reaching the medium threshold 2/],
  ['signers whose total weight misses the medium threshold', (f) => { accountOf(f).thresholds = { low: 4, med: 4, high: 4 }; }, /admin account GADMIN signers' total weight 3 does not reach the medium threshold 4/],
  ['a single signer', (f) => { accountOf(f).signers = [key('GK1', 1), key('GK2', 0), key('GADMIN', 0)]; }, /admin account GADMIN has 1 signer\(s\) of weight > 0; at least 3 required \(2-of-3\)/],
  ['a platform key among the signers', (f) => { accountOf(f).signers[1].key = 'GHOT'; }, /admin account GADMIN signer GHOT is the operator key/],
  ['the co-signer among the signers', (f) => { accountOf(f).signers[2].key = '0xCO'; }, /signer 0xCO is the co-signer/],
  ['a high threshold below the medium one', (f) => { accountOf(f).thresholds.high = 1; }, /admin account GADMIN high threshold 1 is below its medium threshold 2/],
  ['two weight-1 signers at medium 2: losing either locks the admin', (f) => { accountOf(f).signers = [key('GK1', 1), key('GK2', 1), key('GADMIN', 0)]; },
    /admin account GADMIN signers' total weight 2 less the heaviest signer's 1 is 1, below the medium threshold 2: one lost key locks the admin; at least three weight-1 signers at 2-of-3/],
  ['one heavy signer the others cannot do without', (f) => { accountOf(f).thresholds = { low: 3, med: 3, high: 3 }; accountOf(f).signers = [key('GK1', 2), key('GK2', 1), key('GK3', 1), key('GADMIN', 0)]; },
    /total weight 4 less the heaviest signer's 2 is 2, below the medium threshold 3/],
  ['a hash-x signer', (f) => { accountOf(f).signers.push({ key: 'XHASH', weight: 1, type: 'sha256_hash' }); }, /admin account GADMIN has a non-key signer XHASH \(sha256_hash, weight 1\); only ed25519 keys may sign for the admin/],
  ['a pre-authorized transaction signer', (f) => { accountOf(f).signers.push({ key: 'TPRE', weight: 1, type: 'preauth_tx' }); }, /non-key signer TPRE \(preauth_tx, weight 1\)/],
  ['a signed-payload signer', (f) => { accountOf(f).signers.push({ key: 'PPAY', weight: 1, type: 'ed25519_signed_payload', signsAs: 'GK9' }); }, /non-key signer PPAY \(ed25519_signed_payload, weight 1\)/],
  ['a signed-payload signer whose key is a platform key', (f) => { accountOf(f).signers.push({ key: 'PPAY', weight: 1, type: 'ed25519_signed_payload', signsAs: 'GHOT' }); }, /admin account GADMIN signer PPAY \(a signed payload of GHOT\) is the operator key/],
  ['non-key signers making up the medium threshold', (f) => {
    accountOf(f).signers = [key('GK1', 1), key('GADMIN', 0), { key: 'XHASH', weight: 1, type: 'sha256_hash' }];
  }, /total weight 1 does not reach the medium threshold 2[\s\S]*has 1 signer\(s\) of weight > 0; at least 3 required \(2-of-3\)/],
])('Stellar admin: flags %s', (_n, mutate, re) => {
  const f = goodStellar(); mutate(f);
  expect(evaluate(f).join('\n')).toMatch(re);
});

test('Stellar admin: a weight-0 signer is not a signer, even when it is a platform key', () => {
  const f = goodStellar();
  accountOf(f).signers.push(key('GHOT', 0));
  expect(evaluate(f)).toEqual([]);
});

test('Stellar admin: a weight-0 non-key signer is not a signer either', () => {
  const f = goodStellar();
  accountOf(f).signers.push({ key: 'XHASH', weight: 0, type: 'sha256_hash' }, { key: 'PPAY', weight: 0, type: 'ed25519_signed_payload', signsAs: 'GHOT' });
  expect(evaluate(f)).toEqual([]);
});

test('minSafeThresholdFromEnv: 2 by default, a whole number of at least 2, or an error', () => {
  expect(minSafeThresholdFromEnv({})).toBe(2);
  expect(minSafeThresholdFromEnv({ CUSTODY_MIN_SAFE_THRESHOLD: '' })).toBe(2);
  expect(minSafeThresholdFromEnv({ CUSTODY_MIN_SAFE_THRESHOLD: '3' })).toBe(3);
  expect(() => minSafeThresholdFromEnv({ CUSTODY_MIN_SAFE_THRESHOLD: '1' })).toThrow(/CUSTODY_MIN_SAFE_THRESHOLD/);
  expect(() => minSafeThresholdFromEnv({ CUSTODY_MIN_SAFE_THRESHOLD: 'two' })).toThrow(/CUSTODY_MIN_SAFE_THRESHOLD/);
  expect(() => minSafeThresholdFromEnv({ CUSTODY_MIN_SAFE_THRESHOLD: '2.5' })).toThrow(/CUSTODY_MIN_SAFE_THRESHOLD/);
});

test('addresses compare without regard to case', () => {
  const f = good();
  f.admins.forEach((a) => { a.holders = ['0xsafe']; });
  f.vaults[0].owners = ['0xs', '0xco', '0xcold'];
  f.vaults[0].keyOwners = ['0XS'];
  expect(evaluate(f)).toEqual([]);
});

describe("final review I-1: the stamped pair is checked against SettlX's own, not the chain's", () => {
  it('the factory stamping a pair that is not the configured one is a finding', () => {
    const f = good();
    f.cosigner = '0xA'; f.cold = '0xB';
    expect(evaluate(f)).toContainEqual("ethereum-sepolia: the factory stamps (0xA, 0xB), not SettlX's pair (0xCO, 0xCOLD) (RAILS_SEPOLIA_COSIGNER, RAILS_SEPOLIA_COLD): the multisig changed the keys; every vault built since carries them (runbook §8, KeysChanged / keys)");
    const s = goodStellar();
    s.cold = 'GB';
    expect(evaluate(s).filter((x) => x.includes('registry stamps'))).toEqual([
      "stellar-testnet: the registry stamps (0xCO, GB), not SettlX's pair (0xCO, 0xCOLD) (RAILS_STELLAR_COSIGNER, RAILS_STELLAR_COLD): the multisig changed the keys; every vault built since carries them (runbook §8, KeysChanged / keys)",
    ]);
  });

  it("a live vault, of any status, carrying a pair that is not SettlX's is a finding, even when the factory stamps that same pair", () => {
    const f = good();
    f.cosigner = '0xA'; f.cold = '0xB';
    f.vaults[0].owners = ['0xS', '0xA', '0xB'];
    f.vaults.push({ ...f.vaults[0], address: '0xQ', status: 'QUARANTINED', owners: ['0xS2', '0xA', '0xB'], dbOwner0: '0xS2', keyOwners: ['0xS2'] });
    const out = evaluate(f);
    expect(out.filter((x) => x.includes('carries stamped keys'))).toEqual([
      "ethereum-sepolia: vault 0xV (ACTIVE) carries stamped keys that are not SettlX's (0xA, 0xB): the multisig changed the keys",
      "ethereum-sepolia: vault 0xQ (QUARANTINED) carries stamped keys that are not SettlX's (0xA, 0xB): the multisig changed the keys",
    ]);
    // Compared with the chain's own pair alone, that vault had looked right.
    expect(out.some((x) => x.includes('0xV owner 1 is not the co-signer'))).toBe(false);
  });

  it("during a co-signer replacement the next pair is SettlX's: the factory stamping it, and vaults of either pair, are no I-1 finding", () => {
    const f = good();
    f.expected = { cosigner: '0xCO', cold: '0xCOLD', nextCosigner: '0xN' };
    f.cosigner = '0xN';
    f.vaults.push({ ...f.vaults[0], address: '0xV2', owners: ['0xS2', '0xN', '0xCOLD'], dbOwner0: '0xS2', keyOwners: ['0xS2'] });
    const out = evaluate(f);
    expect(out.filter((x) => x.includes('carries stamped keys') || x.includes('stamps ('))).toEqual([]);
    // The old vault still differs from what the factory stamps now (runbook §4.9: expected in that window).
    expect(out).toContainEqual('ethereum-sepolia: vault 0xV owner 1 is not the co-signer');
  });

  it("sepoliaFacts and stellarFacts carry the configured pair, and read the chain's", async () => {
    const w = sepoliaWorld();
    w.deps.factory.cosigner = async () => a(77);
    const f = await sepoliaFacts(w.deps);
    expect(f.expected).toEqual({ cosigner: CO, cold: COLD });
    expect(evaluate(f).some((x) => x.startsWith(`ethereum-sepolia: the factory stamps (${a(77)}, ${COLD}), not SettlX's pair`))).toBe(true);
    // Its vault was built with SettlX's pair, before the change: no finding of its own.
    expect(evaluate(f).filter((x) => x.includes('carries stamped keys'))).toEqual([]);
    const x = stellarWorld();
    const A = G();
    x.state.keys = [A, SCOLD];
    x.state.vaultOwners = [SOWNER0, A, SCOLD];
    const s = await stellarFacts(x.deps);
    expect(s.expected).toEqual({ cosigner: SCO, cold: SCOLD });
    expect(evaluate(s).filter((y) => y.includes('stamps (') || y.includes('carries stamped keys'))).toEqual([
      `stellar-testnet: the registry stamps (${A}, ${SCOLD}), not SettlX's pair (${SCO}, ${SCOLD}) (RAILS_STELLAR_COSIGNER, RAILS_STELLAR_COLD): the multisig changed the keys; every vault built since carries them (runbook §8, KeysChanged / keys)`,
      `stellar-testnet: vault ${SV} (ACTIVE) carries stamped keys that are not SettlX's (${A}, ${SCOLD}): the multisig changed the keys`,
    ]);
  });
});

test('a retired vault is not held to the live vault rules', () => {
  const f = good();
  f.vaults.push({ address: '0xR', status: 'RETIRED', owners: [], dbOwner0: '', keyOwners: [], delay: 0, listed: false, registryBuilt: false, healthyOwners: 0 });
  expect(evaluate(f)).toEqual([]);
});

test('a rehearsal delay floor is honoured only on a test network', () => {
  const f = good();
  f.registryDelay = 120; f.vaults[0].delay = 120;
  f.minDelayOverride = { secs: 120, testnet: true };
  expect(evaluate(f)).toEqual([]);
  // the guardian-removal floor then is three registry delays, not 14 days
  f.guardianRemovalDelay = 360;
  expect(evaluate(f)).toEqual([]);
  f.minDelayOverride = { secs: 120, testnet: false };
  expect(evaluate(f).join('\n')).toMatch(/guardian-removal delay 360s < 1209600s/);
  f.minDelayOverride = { secs: 120, testnet: true };
  f.guardianRemovalDelay = REMOVAL;
  f.vaults[0].delay = 60;
  expect(evaluate(f).join('\n')).toMatch(/vault 0xV delay 60s < 120s/);
});

test('minDelayFromEnv: unset, a positive integer, or an error', () => {
  expect(minDelayFromEnv({})).toBeUndefined();
  expect(minDelayFromEnv({ CUSTODY_MIN_DELAY_SECS: '120' })).toBe(120);
  expect(() => minDelayFromEnv({ CUSTODY_MIN_DELAY_SECS: 'soon' })).toThrow(/CUSTODY_MIN_DELAY_SECS/);
  expect(() => minDelayFromEnv({ CUSTODY_MIN_DELAY_SECS: '0' })).toThrow(/CUSTODY_MIN_DELAY_SECS/);
});

// ---------------------------------------------------------------------------
// Readers, against stubs only: never a live chain or database.
// ---------------------------------------------------------------------------

const ADMIN_ROLE = ethers.ZeroHash;
const ROLE = (name: string) => ethers.id(name);
const a = (n: number) => ethers.getAddress('0x' + n.toString(16).padStart(40, '0'));
const SAFE = a(1); const OP = a(2); const CO = a(3); const COLD = a(4); const G1 = a(5); const G2 = a(6);
const REG = a(7); const V1 = a(8); const S1 = a(9); const VOLD = a(10); const TREAS = a(11); const DEPLOYER = a(12);
const GOV = a(13); const LESC = a(14); const LPAY = a(15); const LPREV = a(16); const LPPREV = a(17);
const SENTINEL = '0x0000000000000000000000000000000000000001';

const repoOf = (rows: { id: string; address: string; status: string; owners: string[] }[], keys: Record<string, string[]>): CustodyRepo => ({
  railVaults: async () => rows,
  railVaultKeyOwners: async (id) => keys[id] ?? [],
});

/**
 * A Safe proxy's runtime code (GnosisSafeProxy 1.3.0, 171 bytes): it answers
 * masterCopy() (a619486e) from slot 0 and DELEGATECALLs (f4) all else there.
 */
const SAFE_PROXY_CODE = '0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e0000000000000000000000000000000000000000000000000000000060003514156050578060005260206000f35b3660008037600080366000845af43d6000803e60008114156070573d6000fd5b3d6000f3fea2646970667358221220d1429297349653a4918076d650332de1a1068c5f3e07c5c82360c277770b955264736f6c63430007060033';
const SAFE_141 = '0x41675C099F32341bf84BFc5382aF534df5C7461a';
const HANDLER_141 = '0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99';
const SLOT0 = ethers.toBeHex(0, 32);
/** The canonical proxy factories 1.4.1 and 1.3.0 (the 1.3.0 eip155 one is not deployed in this fixture). */
const [F141, F130] = DEFAULT_SAFE_PROXY_FACTORIES;
/** The 1.4.1 factory's proxy runtime, as the simulated creation returns it (any code other than the 1.3.0 one does here). */
const SAFE_PROXY_141_CODE = '0x608060405273ffffffffffffffffffffffffffffffffffffffff600054167fa619486e000000000000000000000000000000000000000000000000000000006000351415604e57' + '00'.repeat(20);
const word = (addr: string) => ethers.zeroPadValue(addr, 32);

/** A Sepolia deployment as the plan leaves it. `roles[contract]` lists [role, holder] pairs. */
function sepoliaWorld() {
  const roles: Record<string, [string, string][]> = {
    registry: [[ADMIN_ROLE, SAFE], [ROLE('GUARDIAN_ROLE'), G1], [ROLE('GUARDIAN_ROLE'), G2], [ROLE('FACTORY_ROLE'), a(30)]],
    factory: [[ADMIN_ROLE, SAFE], [ROLE('CREATOR_ROLE'), OP]],
    escrow: [[ADMIN_ROLE, SAFE], [ROLE('SWEEPER_ROLE'), OP], [ROLE('PAUSER_ROLE'), G1]],
    payout: [[ADMIN_ROLE, SAFE], [ROLE('PAYER_ROLE'), OP], [ROLE('PAUSER_ROLE'), G1]],
  };
  const has = (c: string) => async (role: string, who: string) => roles[c].some(([r, h]) => r === role && h.toLowerCase() === who.toLowerCase());
  const named = (...names: string[]) => Object.fromEntries(names.map((n) => [n, async () => ROLE(n)]));
  const balances: Record<string, bigint> = { [VOLD]: 0n, [TREAS]: 0n };
  const paused: Record<string, boolean> = { [LESC]: true, [LPAY]: true, [LPREV]: true, [LPPREV]: true };
  // The legacy contracts' own role getters (null: no such getter), and who holds what there.
  const escrowRoles = () => ({ DEFAULT_ADMIN_ROLE: ADMIN_ROLE, SWEEPER_ROLE: ROLE('SWEEPER_ROLE'), PAUSER_ROLE: ROLE('PAUSER_ROLE') }) as Record<string, string | null>;
  const payoutRoles = () => ({ DEFAULT_ADMIN_ROLE: ADMIN_ROLE, PAYER_ROLE: ROLE('PAYER_ROLE'), FUNDER_ROLE: ROLE('FUNDER_ROLE'), PAUSER_ROLE: ROLE('PAUSER_ROLE') }) as Record<string, string | null>;
  const legacyRoles: Record<string, Record<string, string | null>> = {
    [LESC]: escrowRoles(), [LPREV]: escrowRoles(),
    [LPAY]: payoutRoles(), [LPPREV]: payoutRoles(),
    [TREAS]: { DEFAULT_ADMIN_ROLE: ADMIN_ROLE, EXECUTOR_ROLE: ROLE('EXECUTOR_ROLE'), PAUSER_ROLE: ROLE('PAUSER_ROLE') },
  };
  // After the migration: the old deployer and governance renounced everything; a guardian still pauses.
  const legacyHeld: [string, string, string][] = [[LPAY, ROLE('PAUSER_ROLE'), G1]];
  // The admin Safe: a Safe 1.4.1 proxy, 2 of 3 named key holders. `fail` makes getThreshold/getOwners throw it.
  const safe = {
    code: SAFE_PROXY_CODE as unknown, singletonCode: '0x608060405260043610' as unknown,
    // The proxy factories on the chain: each one's proxyCreationCode(), and the runtime a creation from it returns.
    // The 1.3.0 eip155 one is not deployed here. `created`: the init code of every simulated creation.
    factories: {
      [F141]: { creation: '0x60aa0141', runtime: SAFE_PROXY_141_CODE },
      [F130]: { creation: '0x60aa0130', runtime: SAFE_PROXY_CODE },
    } as Record<string, { creation: unknown; runtime: unknown }>,
    created: [] as string[],
    storage: { [SLOT0]: word(SAFE_141), [SAFE_GUARD_SLOT]: ethers.ZeroHash, [SAFE_FALLBACK_HANDLER_SLOT]: word(HANDLER_141) } as Record<string, unknown>,
    threshold: 2n as unknown, owners: [a(40), a(41), a(42)] as unknown, modules: [] as unknown, next: '0x0000000000000000000000000000000000000001' as unknown, fail: undefined as unknown };
  const deps: SepoliaCheckDeps = {
    operator: OP,
    registryAddress: REG,
    chainId: async () => 11155111n,
    config: {
      admin: SAFE, guardians: [G1, G2], forbidden: [DEPLOYER, GOV], legacyTreasury: TREAS, hotCeiling: '500000', governanceKeyInEnv: false, requiredDelay: DAY,
      minSafeThreshold: 2, safeProxyFactories: DEFAULT_SAFE_PROXY_FACTORIES, safeSingletons: DEFAULT_SAFE_SINGLETONS, safeFallbackHandlers: DEFAULT_SAFE_FALLBACK_HANDLERS,
      expected: { cosigner: CO, cold: COLD },
      legacyPausable: [{ what: 'legacy escrow', env: 'RAILS_SEPOLIA_LEGACY_ESCROW', kind: 'escrow', address: LESC }, { what: 'legacy payout', env: 'RAILS_SEPOLIA_LEGACY_PAYOUT', kind: 'payout', address: LPAY }, { what: 'previous escrow', env: 'RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS', kind: 'escrow', address: LPREV }, { what: 'previous payout', env: 'RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS', kind: 'payout', address: LPPREV }],
    },
    registry: {
      hasRole: has('registry'), ...named('GUARDIAN_ROLE', 'FACTORY_ROLE') as any,
      delay: async () => BigInt(DAY), guardianRemovalDelay: async () => BigInt(REMOVAL),
      isVault: async (v: string) => v === V1, factoryBuilt: async (v: string) => v === V1,
      protectedKey: async (k: string) => k === CO || k === COLD, isSeniorGuardian: async (g: string) => g === G1 || g === G2,
    },
    factory: { hasRole: has('factory'), ...named('CREATOR_ROLE') as any, cosigner: async () => CO, cold: async () => COLD },
    escrow: { hasRole: has('escrow'), ...named('SWEEPER_ROLE', 'PAUSER_ROLE') as any, registry: async () => REG },
    payout: { hasRole: has('payout'), ...named('PAYER_ROLE', 'FUNDER_ROLE', 'PAUSER_ROLE') as any, guard: async () => REG, maxPayout: async () => 25_000n * 10n ** 6n },
    vaultAt: (v: string) => ({
      owner0: async () => (v === V1 ? S1 : ethers.ZeroAddress), owner1: async () => CO, owner2: async () => COLD,
      delay: async () => BigInt(DAY), healthyOwners: async () => 3n,
    }),
    pausedAt: async (x: string) => paused[x],
    legacyRoleId: async (x: string, name: string) => {
      if (!(name in legacyRoles[x])) throw new Error(`unexpected getter ${x}.${name}`);
      return legacyRoles[x][name];
    },
    legacyHasRole: async (x: string, role: string, who: string) => legacyHeld.some(([c, r, h]) => c === x && r === role && h === who),
    balanceOf: async (x: string) => balances[x] ?? 0n,
    tokenDecimals: async () => 6n,
    // The singleton is whatever slot 0 names.
    codeAt: async (x: string) => (x === SAFE ? safe.code : x in safe.factories ? '0x6080' : String(safe.storage[SLOT0]).toLowerCase() === word(x).toLowerCase() ? safe.singletonCode : '0x'),
    proxyCreationCode: async (f: string) => {
      if (!(f in safe.factories)) throw new Error(`unexpected factory ${f}`);
      return safe.factories[f].creation;
    },
    // A real node runs the init code; here each factory's creation code (with its 32-byte argument) returns that factory's runtime.
    simulateCreation: async (data: string) => {
      safe.created.push(data);
      const f = Object.values(safe.factories).find((x) => data.startsWith(String(x.creation)) && data.length === String(x.creation).length + 64);
      if (!f) throw new Error(`unexpected creation ${data}`);
      return f.runtime;
    },
    storageAt: async (x: string, slot: string) => {
      if (x !== SAFE) throw new Error(`unexpected storage read at ${x}`);
      if (!(slot in safe.storage)) throw new Error(`unexpected slot ${slot}`);
      return safe.storage[slot];
    },
    safeAt: (x: string) => {
      if (x !== SAFE) throw new Error(`unexpected Safe ${x}`);
      const answer = (v: () => unknown) => async () => { if (safe.fail) throw safe.fail; return v(); };
      return { getThreshold: answer(() => safe.threshold), getOwners: answer(() => safe.owners), getModulesPaginated: async (start: string, size: unknown) => { if (start !== SENTINEL || size !== 10) throw new Error(`unexpected page ${start} ${String(size)}`); return answer(() => [safe.modules, safe.next])(); } };
    },
    repo: repoOf([
      { id: 'live', address: V1, status: 'ACTIVE', owners: [S1, CO, COLD] },
      { id: 'old', address: VOLD, status: 'RETIRED', owners: [a(20), a(21), a(22)] },
    ], { live: [S1] }),
  };
  return { deps, roles, balances, paused, legacyRoles, legacyHeld, safe };
}

test('sepoliaFacts: a correct deployment reads as no findings', async () => {
  const { deps } = sepoliaWorld();
  const f = await sepoliaFacts(deps);
  expect(f.network).toBe('ethereum-sepolia');
  expect(f.hotCeiling).toBe(500_000n * 10n ** 6n);
  expect(f.notChecked).toEqual([]);
  expect(evaluate(f)).toEqual([]);
});

test('sepoliaFacts: admin is recorded per contract; the Safe missing on one contract is a finding', async () => {
  const { deps, roles } = sepoliaWorld();
  roles.payout = roles.payout.filter(([r]) => r !== ADMIN_ROLE);
  const f = await sepoliaFacts(deps);
  expect(f.admins.map((x) => x.contract)).toEqual(EVM_CONTRACTS);
  expect(f.admins.find((x) => x.contract === 'payout')!.holders).toEqual([]);
  expect(evaluate(f).join('\n')).toMatch(new RegExp(`${SAFE} is not admin of the payout`));
});

test('sepoliaFacts: an admin held by the operator, a forbidden address or a guardian is found', async () => {
  const { deps, roles } = sepoliaWorld();
  roles.payout.push([ADMIN_ROLE, OP]);
  roles.escrow.push([ADMIN_ROLE, DEPLOYER]);
  roles.factory.push([ADMIN_ROLE, G2]);
  roles.registry.push([ROLE('FACTORY_ROLE'), OP]);
  const out = evaluate(await sepoliaFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`payout admin is also held by ${OP}`));
  expect(out).toMatch(new RegExp(`escrow admin is also held by ${DEPLOYER}`));
  expect(out).toMatch(new RegExp(`factory admin is also held by ${G2}`));
  expect(out).toMatch(/operator key holds an admin role on the payout/);
  expect(out).toMatch(/FACTORY_ROLE/);
});

test.each<[string, string]>([
  ['registry', 'FACTORY_ROLE'], ['registry', 'GUARDIAN_ROLE'], ['factory', 'CREATOR_ROLE'],
  ['escrow', 'SWEEPER_ROLE'], ['escrow', 'PAUSER_ROLE'], ['payout', 'PAYER_ROLE'], ['payout', 'FUNDER_ROLE'], ['payout', 'PAUSER_ROLE'],
])('sepoliaFacts: a forbidden address holding %s %s is found', async (contract, role) => {
  const { deps, roles } = sepoliaWorld();
  roles[contract].push([ROLE(role), GOV]);
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`forbidden address ${GOV} holds ${role} on the ${contract}`));
});

test.each<[string, () => string]>([
  ['operator key', () => OP], ['co-signer', () => CO], ['cold key', () => COLD], ['admin', () => SAFE],
])('sepoliaFacts: the %s holding the guardian role is found, whatever CUSTODY_GUARDIANS says', async (label, who) => {
  const { deps, roles } = sepoliaWorld();
  roles.registry.push([ROLE('GUARDIAN_ROLE'), who()]);
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`${label} ${who()} holds GUARDIAN_ROLE on the registry`));
});

test('sepoliaFacts: the one key row must be owner 0\'s; retired vaults must hold none', async () => {
  const { deps, balances } = sepoliaWorld();
  balances[VOLD] = 3n; balances[TREAS] = 9n;
  deps.repo = repoOf([
    { id: 'live', address: V1, status: 'ACTIVE', owners: [S1, CO, COLD] },
    { id: 'old', address: VOLD, status: 'RETIRED', owners: [a(20), a(21), a(22)] },
  ], { live: [CO], old: [a(20), a(21), a(22)] });
  const out = evaluate(await sepoliaFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`${V1} holds a key for ${CO} in the database`));
  expect(out).toMatch(/3 legacy vault key row/);
  expect(out).toMatch(new RegExp(`retired vault ${VOLD} still holds 3`));
  expect(out).toMatch(/legacy Treasury still holds 9/);
});

test.each<[string, () => string]>([['previous escrow', () => LPREV], ['previous payout', () => LPPREV]])('sepoliaFacts: R-08, a legacy contract that is not paused is found (%s)', async (what, at) => {
  const { deps, paused } = sepoliaWorld();
  paused[at()] = false;
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`${what} ${at()} is not paused`));
});

test('sepoliaFacts: optional checks whose env is unset are listed as not checked', async () => {
  const { deps } = sepoliaWorld();
  deps.config.forbidden = [];
  deps.config.legacyTreasury = undefined;
  deps.config.legacyPausable = deps.config.legacyPausable.map((p) => (p.what === 'legacy payout' || p.what === 'previous payout' ? { ...p, address: undefined } : p));
  const f = await sepoliaFacts(deps);
  expect(f.notChecked).toEqual([
    'forbidden addresses hold no role (CUSTODY_FORBIDDEN_ADDRESSES unset)',
    'legacy Treasury is empty and holds no forbidden role (RAILS_SEPOLIA_LEGACY_TREASURY unset)',
    'legacy payout is paused and holds no forbidden role (RAILS_SEPOLIA_LEGACY_PAYOUT unset)',
    'previous payout is paused and holds no forbidden role (RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS unset)',
  ]);
  expect(evaluate(f)).toEqual([]);
});

test('sepoliaFacts: R-08, the legacy contracts are clean once the forbidden addresses hold no role there', async () => {
  const { deps } = sepoliaWorld();
  const f = await sepoliaFacts(deps);
  expect(f.notChecked).toEqual([]);
  expect(evaluate(f)).toEqual([]);
});

test('sepoliaFacts: R-08, a forbidden address still holding PAUSER on the legacy payout is found (it could unpause)', async () => {
  const { deps, legacyHeld } = sepoliaWorld();
  legacyHeld.push([LPAY, ROLE('PAUSER_ROLE'), DEPLOYER]);
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`forbidden address ${DEPLOYER} holds PAUSER_ROLE on the legacy payout ${LPAY}`));
});

test.each<[string, () => string, string]>([
  ['legacy escrow', () => LESC, 'SWEEPER_ROLE'], ['previous escrow', () => LPREV, 'DEFAULT_ADMIN_ROLE'],
  ['legacy payout', () => LPAY, 'FUNDER_ROLE'], ['legacy payout', () => LPAY, 'PAYER_ROLE'],
  ['previous payout', () => LPPREV, 'DEFAULT_ADMIN_ROLE'], ['previous payout', () => LPPREV, 'PAYER_ROLE'],
  ['legacy Treasury', () => TREAS, 'EXECUTOR_ROLE'], ['legacy Treasury', () => TREAS, 'PAUSER_ROLE'],
])('sepoliaFacts: R-08, a forbidden address holding a role on the %s is found (%#)', async (what, at, role) => {
  const { deps, legacyHeld, legacyRoles } = sepoliaWorld();
  legacyHeld.push([at(), legacyRoles[at()][role]!, GOV]);
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`forbidden address ${GOV} holds ${role} on the ${what} ${at()}`));
});

test('sepoliaFacts: R-08, a role the legacy contract has no getter for is listed as not checked', async () => {
  const { deps, legacyRoles } = sepoliaWorld();
  legacyRoles[LPAY].FUNDER_ROLE = null;
  const f = await sepoliaFacts(deps);
  expect(f.notChecked).toEqual([`legacy payout ${LPAY}: FUNDER_ROLE (the contract has no FUNDER_ROLE() getter)`]);
  expect(evaluate(f)).toEqual([]);
});

test('sepoliaFacts: R-08, a legacy role id that is not a bytes32 is thrown', async () => {
  const { deps, legacyRoles } = sepoliaWorld();
  legacyRoles[TREAS].EXECUTOR_ROLE = '0x1234';
  await expect(sepoliaFacts(deps)).rejects.toThrow(/legacy Treasury.*EXECUTOR_ROLE/);
});

test('sepoliaFacts: R-08, a legacy hasRole answer that is not a boolean is thrown', async () => {
  const { deps } = sepoliaWorld();
  deps.legacyHasRole = async () => undefined;
  await expect(sepoliaFacts(deps)).rejects.toThrow(/hasRole/);
});

test('legacyRoleId: an empty revert means no such getter; any other failure is thrown', async () => {
  const id = ethers.id('PAUSER_ROLE');
  expect(await legacyRoleId(async () => id)).toBe(id);
  const revert = (data: unknown) => Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', data });
  expect(await legacyRoleId(async () => { throw revert('0x'); })).toBeNull();
  expect(await legacyRoleId(async () => { throw revert(null); })).toBeNull();
  await expect(legacyRoleId(async () => { throw revert('0x08c379a0'); })).rejects.toThrow('execution reverted');
  await expect(legacyRoleId(async () => { throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }); })).rejects.toThrow('timeout');
});

test('sepoliaFacts: the rehearsal floor knows whether the chain is a test network', async () => {
  const { deps } = sepoliaWorld();
  deps.config.minDelay = 120;
  expect((await sepoliaFacts(deps)).minDelayOverride).toEqual({ secs: 120, testnet: true });
  deps.chainId = async () => 31337n;
  expect((await sepoliaFacts(deps)).minDelayOverride).toEqual({ secs: 120, testnet: true });
  deps.chainId = async () => 1n;
  expect((await sepoliaFacts(deps)).minDelayOverride).toEqual({ secs: 120, testnet: false });
});

test('sepoliaFacts: the guardian-removal delay is read from the registry', async () => {
  const { deps } = sepoliaWorld();
  expect((await sepoliaFacts(deps)).guardianRemovalDelay).toBe(REMOVAL);
  deps.registry.guardianRemovalDelay = async () => BigInt(3 * DAY);
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(/ethereum-sepolia: guardian-removal delay 259200s < 1209600s/);
});

test('sepoliaFacts: the admin Safe is read from CUSTODY_ADMIN\'s code, storage, getThreshold and getOwners', async () => {
  const { deps } = sepoliaWorld();
  const f = await sepoliaFacts(deps);
  expect(f.adminMultisig).toEqual({
    kind: 'evm', address: SAFE, code: 'contract', safe: { threshold: 2, owners: [a(40), a(41), a(42)], modules: [], moreModules: false }, minThreshold: 2,
    proxy: {
      factories: [F141, F130], matchedFactory: F130, singleton: SAFE_141, singletonHasCode: true, guard: ethers.ZeroAddress, fallbackHandler: HANDLER_141,
      knownSingletons: DEFAULT_SAFE_SINGLETONS, knownFallbackHandlers: DEFAULT_SAFE_FALLBACK_HANDLERS,
    },
  });
});

test('sepoliaFacts: an EOA admin is a finding, and is never asked for a threshold', async () => {
  const { deps, safe } = sepoliaWorld();
  safe.code = '0x';
  safe.fail = new Error('must not be called');
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`admin ${SAFE} has no code: an externally owned key, not a Safe multisig`));
});

test('sepoliaFacts: an EIP-7702 delegated EOA admin is a finding, even if its delegate answers like a Safe', async () => {
  const { deps, safe } = sepoliaWorld();
  safe.code = '0xEF0100' + 'AB'.repeat(20);
  const f = await sepoliaFacts(deps);
  expect(f.adminMultisig).toMatchObject({ code: 'delegated', safe: null });
  expect(evaluate(f).join('\n')).toMatch(/EIP-7702/);
});

test.each<[string, unknown]>([
  ['reverts', Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', data: '0x' })],
  ['reverts with data', Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', data: '0x08c379a0' })],
  ['answers nothing decodable', Object.assign(new Error('could not decode result data'), { code: 'BAD_DATA', value: '0x' })],
])('sepoliaFacts: a contract admin that %s on getThreshold is "not a Safe", not a crash', async (_n, err) => {
  const { deps, safe } = sepoliaWorld();
  safe.fail = err;
  const f = await sepoliaFacts(deps);
  expect(f.adminMultisig).toMatchObject({ kind: 'evm', code: 'contract', safe: null });
  expect(evaluate(f).join('\n')).toMatch(new RegExp(`admin ${SAFE} is not a Safe multisig`));
});

test('sepoliaFacts: a Safe with a module enabled is found (a module acts without the owners)', async () => {
  const { deps, safe } = sepoliaWorld();
  safe.modules = [a(50)];
  const f = await sepoliaFacts(deps);
  expect(f.adminMultisig).toMatchObject({ safe: { modules: [a(50)], moreModules: false } });
  expect(evaluate(f).join('\n')).toMatch(new RegExp(`admin Safe ${SAFE} has module\\(s\\) ${a(50)} enabled: they act without the owners`));
});

test('sepoliaFacts: a module page that does not reach the end is found; a zero "next" is the end', async () => {
  const { deps, safe } = sepoliaWorld();
  safe.next = ethers.ZeroAddress;
  expect(evaluate(await sepoliaFacts(deps))).toEqual([]);
  safe.modules = Array.from({ length: 10 }, (_, i) => a(60 + i));
  safe.next = a(69);
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`admin Safe ${SAFE} has more than 10 modules`));
});

test('sepoliaFacts: a contract that answers getThreshold and getOwners but reverts on getModulesPaginated is "not a Safe"', async () => {
  const { deps } = sepoliaWorld();
  const real = deps.safeAt;
  deps.safeAt = (x) => ({ ...real(x), getModulesPaginated: async () => { throw Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', data: '0x' }); } });
  const f = await sepoliaFacts(deps);
  expect(f.adminMultisig).toMatchObject({ code: 'contract', safe: null });
  expect(evaluate(f).join('\n')).toMatch(new RegExp(`admin ${SAFE} is not a Safe multisig`));
});

test('sepoliaFacts: a malformed module page is thrown', async () => {
  const { deps, safe } = sepoliaWorld();
  safe.modules = undefined;
  await expect(sepoliaFacts(deps)).rejects.toThrow(/getModulesPaginated/);
});

test('sepoliaFacts: an RPC failure on the Safe is thrown, never read as "not a Safe"', async () => {
  const { deps, safe } = sepoliaWorld();
  safe.fail = Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
  await expect(sepoliaFacts(deps)).rejects.toThrow('timeout');
});

test.each<[string, (s: ReturnType<typeof sepoliaWorld>['safe']) => void, RegExp]>([
  ['code', (s) => { s.code = undefined; }, /getCode/],
  ['getThreshold', (s) => { s.threshold = undefined; }, /getThreshold/],
  ['getOwners', (s) => { s.owners = [a(40), '']; }, /getOwners/],
])('sepoliaFacts: a malformed %s answer is thrown, never read as a value', async (_n, mutate, re) => {
  const { deps, safe } = sepoliaWorld();
  mutate(safe);
  await expect(sepoliaFacts(deps)).rejects.toThrow(re);
});

test.each<[string, () => string, () => string]>([
  ['operator key', () => OP, () => 'operator key'], ['co-signer', () => CO, () => 'co-signer'], ['cold key', () => COLD, () => 'cold key'],
  ['server key', () => S1, () => `server key of vault ${V1}`], ['forbidden address', () => GOV, () => 'forbidden address'],
])('sepoliaFacts: a Safe owned by the %s is found', async (_n, who, label) => {
  const { deps, safe } = sepoliaWorld();
  safe.owners = [a(40), a(41), who()];
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`admin Safe ${SAFE} owner ${who()} is the ${label()}`));
});

test('sepoliaFacts: the Safe threshold and owner count are checked against CUSTODY_MIN_SAFE_THRESHOLD', async () => {
  const { deps, safe } = sepoliaWorld();
  deps.config.minSafeThreshold = 3;
  safe.threshold = 3n;
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`admin Safe ${SAFE} has 3 owner\\(s\\); at least threshold \\+ 1 \\(4\\)`));
  safe.threshold = 2n;
  expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(/threshold 2 < 3/);
});

test('sepoliaFacts: an RPC failure is thrown, never read as "false"', async () => {
  const { deps } = sepoliaWorld();
  deps.registry.protectedKey = async () => { throw new Error('rpc down'); };
  await expect(sepoliaFacts(deps)).rejects.toThrow('rpc down');
});

test.each<[string, (d: SepoliaCheckDeps) => void, RegExp]>([
  ['isVault', (d) => { d.registry.isVault = async () => undefined as any; }, /isVault/],
  ['hasRole', (d) => { d.payout.hasRole = async () => null as any; }, /payout.hasRole/],
  ['paused', (d) => { d.pausedAt = async () => undefined as any; }, /paused/],
  ['guardianRemovalDelay', (d) => { d.registry.guardianRemovalDelay = async () => undefined as any; }, /guardianRemovalDelay/],
])('sepoliaFacts: a malformed %s answer is thrown, never read as "false"', async (_n, mutate, re) => {
  const { deps } = sepoliaWorld();
  mutate(deps);
  await expect(sepoliaFacts(deps)).rejects.toThrow(re);
});

// --- Stellar ---------------------------------------------------------------

const G = () => Keypair.random().publicKey();
const C = () => StrKey.encodeContract(randomBytes(32));
const SREG = C(); const SV = C(); const SOLD = G();
const SADMIN = G(); const SCO = G(); const SCOLD = G(); const SG1 = G(); const SG2 = G(); const SOWNER0 = G();
const SPONSOR = G(); const HOT = G(); const FEE = G();
const SK1 = G(); const SK2 = G(); const SK3 = G();

function stellarWorld() {
  const state = {
    admin: SADMIN, guardians: new Set([SG1, SG2]), seniors: new Set([SG1, SG2]), protectedKeys: new Set([SCO, SCOLD]),
    listed: new Set([SV]), built: new Set([SV]), healthy: 3, regDelay: BigInt(DAY), vaultDelay: BigInt(DAY), removalDelay: BigInt(REMOVAL),
    nullFor: '' as string, vaultOwners: [SOWNER0, SCO, SCOLD], keys: [SCO, SCOLD],
  };
  const read = async (contract: string, fn: string, args: any[]): Promise<unknown> => {
    if (fn === state.nullFor) return null;
    const x = args.map((v) => scValToNative(v));
    if (contract === SREG) {
      switch (fn) {
        case 'admin': return state.admin;
        case 'keys': return state.keys;
        case 'delay': return state.regDelay;
        case 'guardian_removal_delay': return state.removalDelay;
        case 'is_protected': return state.protectedKeys.has(x[0]);
        case 'is_guardian': return state.guardians.has(x[0]);
        case 'is_senior_guardian': return state.seniors.has(x[0]);
        case 'is_vault': return state.listed.has(x[0]);
        case 'from_registry': return state.built.has(x[0]);
      }
    }
    if (contract === SV) {
      switch (fn) {
        case 'owners': return state.vaultOwners;
        case 'delay': return state.vaultDelay;
        case 'healthy_owners': return state.healthy;
      }
    }
    throw new Error(`unexpected read ${contract}.${fn}`);
  };
  const balances: Record<string, bigint> = { [SOLD]: 0n };
  // Horizon: the admin account as the runbook sets it up, 2/2/2, master weight 0, three weight-1 signers.
  const ed = (key: string, weight: number) => ({ key, weight, type: 'ed25519_public_key' });
  const horizon = {
    accounts: {
      [SADMIN]: { id: SADMIN, thresholds: { low_threshold: 2, med_threshold: 2, high_threshold: 2 }, signers: [ed(SK1, 1), ed(SK2, 1), ed(SK3, 1), ed(SADMIN, 0)] },
    } as Record<string, any>,
    fail: undefined as unknown,
  };
  const deps: StellarCheckDeps = {
    read, registry: SREG, operatorKeys: [SPONSOR, HOT, FEE], testnet: true,
    account: async (x: string) => {
      if (horizon.fail) throw horizon.fail;
      if (!(x in horizon.accounts)) throw new NotFoundError('Resource Missing', {});
      return horizon.accounts[x];
    },
    config: { admin: SADMIN, guardians: [SG1, SG2], requiredDelay: DAY, expected: { cosigner: SCO, cold: SCOLD } },
    balanceOf: async (x) => balances[x] ?? 0n,
    repo: repoOf([
      { id: 'live', address: SV, status: 'ACTIVE', owners: [SOWNER0, SCO, SCOLD] },
      { id: 'old', address: SOLD, status: 'RETIRED', owners: [G(), G(), G()] },
    ], { live: [SOWNER0] }),
  };
  return { deps, state, balances, horizon };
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
  expect(out).toMatch(/operator key holds an admin role on the registry/);
  expect(out).toMatch(new RegExp(`${SADMIN} is not admin of the registry`));
  expect(out).toMatch(/was not built by the registry/);
  expect(out).toMatch(/2 healthy owner/);
});

test('stellarFacts: the registry admin\'s thresholds and signers are read from Horizon', async () => {
  const { deps } = stellarWorld();
  expect((await stellarFacts(deps)).adminMultisig).toEqual({
    kind: 'stellar', address: SADMIN,
    account: { thresholds: { low: 2, med: 2, high: 2 }, signers: [key(SK1, 1), key(SK2, 1), key(SK3, 1), key(SADMIN, 0)] },
  });
});

test('stellarFacts: the account checked is the registry\'s own admin, not CUSTODY_STELLAR_ADMIN', async () => {
  const { deps, state, horizon } = stellarWorld();
  const other = G();
  state.admin = other;
  horizon.accounts[other] = { thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 }, signers: [{ key: other, weight: 1 }] };
  const out = evaluate(await stellarFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`${SADMIN} is not admin of the registry`));
  expect(out).toMatch(new RegExp(`admin account ${other} medium threshold is 0`));
});

test('stellarFacts: a contract admin is "not a classic multisig account", and Horizon is not asked', async () => {
  const { deps, state, horizon } = stellarWorld();
  const contract = C();
  state.admin = contract;
  horizon.fail = new Error('must not be called');
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(new RegExp(`admin ${contract} is not a classic multisig account: it is a contract`));
});

test('stellarFacts: an admin account Horizon does not know is a finding', async () => {
  const { deps, horizon } = stellarWorld();
  delete horizon.accounts[SADMIN];
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(new RegExp(`admin ${SADMIN} is not a classic multisig account: Horizon has no such account`));
});

test('stellarFacts: any other Horizon failure is thrown, never read as "not an account"', async () => {
  const { deps, horizon } = stellarWorld();
  horizon.fail = new Error('horizon down');
  await expect(stellarFacts(deps)).rejects.toThrow('horizon down');
});

test.each<[string, (acc: any) => void, RegExp]>([
  ['thresholds', (acc) => { delete acc.thresholds; }, /thresholds/],
  ['med_threshold', (acc) => { acc.thresholds.med_threshold = '2'; }, /med_threshold/],
  ['signers', (acc) => { acc.signers = null; }, /signers/],
  ['signer weight', (acc) => { acc.signers[0].weight = undefined; }, /horizon account G[A-Z0-9]+\.signers\[0\]\.weight/],
  ['signer key', (acc) => { acc.signers[1].key = ''; }, /signers\[1\]/],
])('stellarFacts: a malformed %s from Horizon is thrown', async (_n, mutate, re) => {
  const { deps, horizon } = stellarWorld();
  mutate(horizon.accounts[SADMIN]);
  await expect(stellarFacts(deps)).rejects.toThrow(re);
});

test.each<[string, () => string, () => string]>([
  ['the hot wallet', () => HOT, () => 'operator key'], ['the sponsor', () => SPONSOR, () => 'operator key'],
  ['the co-signer', () => SCO, () => 'co-signer'], ['the cold key', () => SCOLD, () => 'cold key'],
  ['a vault\'s server key', () => SOWNER0, () => `server key of vault ${SV}`],
])('stellarFacts: %s among the admin\'s signers is found', async (_n, who, label) => {
  const { deps, horizon } = stellarWorld();
  horizon.accounts[SADMIN].signers[2].key = who();
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(new RegExp(`admin account ${SADMIN} signer ${who()} is the ${label()}`));
});

test.each<[string, () => string, string]>([
  ['sha256_hash', () => StrKey.encodeSha256Hash(randomBytes(32)), 'sha256_hash'],
  ['preauth_tx', () => StrKey.encodePreAuthTx(randomBytes(32)), 'preauth_tx'],
  ['ed25519_signed_payload', () => StrKey.encodeSignedPayload(Buffer.concat([StrKey.decodeEd25519PublicKey(G()), Buffer.from([0, 0, 0, 4]), randomBytes(4)])), 'ed25519_signed_payload'],
])('stellarFacts: a %s signer on the admin account is found', async (_n, mk, type) => {
  const { deps, horizon } = stellarWorld();
  const k = mk();
  horizon.accounts[SADMIN].signers.push({ key: k, weight: 1, type });
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(new RegExp(`admin account ${SADMIN} has a non-key signer ${k} \\(${type}, weight 1\\)`));
});

test('stellarFacts: a signed-payload signer is decoded to its ed25519 key and compared with the platform keys', async () => {
  const { deps, horizon } = stellarWorld();
  const p = StrKey.encodeSignedPayload(Buffer.concat([StrKey.decodeEd25519PublicKey(HOT), Buffer.from([0, 0, 0, 4]), randomBytes(4)]));
  horizon.accounts[SADMIN].signers.push({ key: p, weight: 1, type: 'ed25519_signed_payload' });
  const f = await stellarFacts(deps);
  expect((f.adminMultisig as StellarAdmin).account!.signers.at(-1)).toEqual({ key: p, weight: 1, type: 'ed25519_signed_payload', signsAs: HOT });
  expect(evaluate(f).join('\n')).toMatch(new RegExp(`admin account ${SADMIN} signer ${p} \\(a signed payload of ${HOT}\\) is the operator key`));
});

test('stellarFacts: a signer whose type Horizon omits is typed from its key', async () => {
  const { deps, horizon } = stellarWorld();
  const x = StrKey.encodeSha256Hash(randomBytes(32));
  horizon.accounts[SADMIN].signers = horizon.accounts[SADMIN].signers.map(({ key: k, weight }: any) => ({ key: k, weight }));
  horizon.accounts[SADMIN].signers.push({ key: x, weight: 1 });
  const out = evaluate(await stellarFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`non-key signer ${x} \\(sha256_hash, weight 1\\)`));
  expect(out).not.toMatch(new RegExp(`non-key signer ${SK1}`));
});

test('stellarFacts: an ed25519_public_key signer whose key is not a G key is thrown', async () => {
  const { deps, horizon } = stellarWorld();
  horizon.accounts[SADMIN].signers[0].key = StrKey.encodeSha256Hash(randomBytes(32));
  await expect(stellarFacts(deps)).rejects.toThrow(/signers\[0\]/);
});

test('stellarFacts: a master key that alone reaches the medium threshold is found', async () => {
  const { deps, horizon } = stellarWorld();
  horizon.accounts[SADMIN].signers[3].weight = 2;
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(/\(the master key\) has weight 2, alone reaching the medium threshold 2/);
});

test('stellarFacts: the guardian-removal delay is read from the registry', async () => {
  const { deps, state } = stellarWorld();
  expect((await stellarFacts(deps)).guardianRemovalDelay).toBe(REMOVAL);
  state.removalDelay = BigInt(7 * DAY);
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(/stellar-testnet: guardian-removal delay 604800s < 1209600s/);
});

test('stellarFacts: a configured guardian that is the co-signer or an operator key is found', async () => {
  const { deps, state } = stellarWorld();
  deps.config.guardians = [SG1, SG2, SCO, HOT];
  state.guardians.add(SCO); state.guardians.add(HOT);
  const out = evaluate(await stellarFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`guardian ${SCO} is the co-signer`));
  expect(out).toMatch(new RegExp(`guardian ${HOT} is an operator key`));
});

test.each<[string, () => string]>([
  ['operator key', () => SPONSOR], ['operator key', () => FEE], ['co-signer', () => SCO], ['cold key', () => SCOLD], ['admin', () => SADMIN],
])('stellarFacts: the %s holding the guardian role is found, whatever CUSTODY_STELLAR_GUARDIANS says', async (label, who) => {
  const { deps, state } = stellarWorld();
  state.guardians.add(who());
  expect(evaluate(await stellarFacts(deps)).join('\n')).toMatch(new RegExp(`${label} ${who()} holds the guardian role on the registry`));
});

test('stellarFacts: the one key row must be owner 0\'s; a retired vault\'s rows and balance are found', async () => {
  const { deps, balances } = stellarWorld();
  balances[SOLD] = 4n;
  deps.repo = repoOf([
    { id: 'live', address: SV, status: 'ACTIVE', owners: [SOWNER0, SCO, SCOLD] },
    { id: 'old', address: SOLD, status: 'RETIRED', owners: [G(), G(), G()] },
  ], { live: [SCOLD], old: ['x'] });
  const out = evaluate(await stellarFacts(deps)).join('\n');
  expect(out).toMatch(new RegExp(`${SV} holds a key for ${SCOLD} in the database`));
  expect(out).toMatch(/1 legacy vault key row/);
  expect(out).toMatch(new RegExp(`retired vault ${SOLD} still holds 4`));
});

test('stellarFacts: the rehearsal floor knows whether the network is a testnet', async () => {
  const { deps } = stellarWorld();
  deps.config.minDelay = 120;
  expect((await stellarFacts(deps)).minDelayOverride).toEqual({ secs: 120, testnet: true });
  deps.testnet = false;
  expect((await stellarFacts(deps)).minDelayOverride).toEqual({ secs: 120, testnet: false });
});

test.each(['keys', 'owners', 'is_protected', 'is_guardian', 'is_senior_guardian', 'is_vault', 'from_registry', 'delay', 'guardian_removal_delay', 'healthy_owners', 'admin'])(
  'stellarFacts: a %s read that comes back empty is thrown, never read as a value', async (fn) => {
    const { deps, state } = stellarWorld();
    state.nullFor = fn;
    await expect(stellarFacts(deps)).rejects.toThrow(fn);
  });

// --- the run ---------------------------------------------------------------

const both = (f: () => CustodyFacts = good) => [
  { network: 'ethereum-sepolia', facts: async () => f() },
  { network: 'stellar-testnet', facts: async () => ({ ...f(), network: 'stellar-testnet' }) },
];

test('runChecks: exit 0 only when every network was read and holds, and says how admins and guardians were found', async () => {
  const lines: string[] = [];
  const code = await runChecks(both(), (l) => lines.push(l));
  expect(code).toBe(0);
  const out = lines.join('\n');
  expect(out).toMatch(/ethereum-sepolia: all custody invariants hold \(guardians and admins asked by name; unknown holders are the monitor's job\)/);
  expect(out).toMatch(/stellar-testnet: all custody invariants hold/);
  expect(lines[lines.length - 1]).toBe('custody check: PASS');
});

test('runChecks: a network that is not configured fails the check instead of being skipped', async () => {
  const lines: string[] = [];
  const code = await runChecks([
    { network: 'ethereum-sepolia', facts: async () => good() },
    { network: 'stellar-testnet', facts: async () => ({ missing: ['RAILS_STELLAR_REGISTRY'] }) },
  ], (l) => lines.push(l));
  expect(code).toBe(1);
  expect(lines.join('\n')).toMatch(/stellar-testnet: not configured \(RAILS_STELLAR_REGISTRY\)/);
  expect(lines[lines.length - 1]).toBe('custody check: FAIL');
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
  expect(lines[lines.length - 1]).toBe('custody check: ERROR');
});

test('runChecks: every optional check that was skipped is printed', async () => {
  const lines: string[] = [];
  const f = () => ({ ...good(), notChecked: ['legacy Treasury is empty (RAILS_SEPOLIA_LEGACY_TREASURY unset)'] });
  expect(await runChecks(both(f), (l) => lines.push(l))).toBe(0);
  expect(lines).toContain('ethereum-sepolia: not checked: legacy Treasury is empty (RAILS_SEPOLIA_LEGACY_TREASURY unset)');
});

test('runChecks: a skipped network warns loudly and the summary says REHEARSAL', async () => {
  const lines: string[] = [];
  const stellar = jest.fn(async () => good());
  const code = await runChecks([
    { network: 'ethereum-sepolia', facts: async () => good() },
    { network: 'stellar-testnet', facts: stellar },
  ], (l) => lines.push(l), { skip: ['stellar-testnet'], rehearsal: ['CUSTODY_SKIP_NETWORKS'] });
  expect(code).toBe(0);
  expect(stellar).not.toHaveBeenCalled();
  expect(lines).toContain('WARNING: REHEARSAL: stellar-testnet NOT CHECKED (CUSTODY_SKIP_NETWORKS)');
  expect(lines[lines.length - 1]).toMatch(/^custody check: PASS -- REHEARSAL \(CUSTODY_SKIP_NETWORKS set\): not an acceptance result$/);
});

test('runChecks: a lowered delay floor warns loudly and the summary says REHEARSAL', async () => {
  const lines: string[] = [];
  const f = () => ({ ...good(), registryDelay: 120, guardianRemovalDelay: 360, minDelayOverride: { secs: 120, testnet: true }, vaults: good().vaults.map((v) => ({ ...v, delay: 120 })) });
  expect(await runChecks(both(f), (l) => lines.push(l), { rehearsal: ['CUSTODY_MIN_DELAY_SECS'] })).toBe(0);
  expect(lines).toContain('WARNING: REHEARSAL: ethereum-sepolia: delay floor lowered to 120s by CUSTODY_MIN_DELAY_SECS');
  expect(lines).toContain('WARNING: REHEARSAL: ethereum-sepolia: guardian-removal floor lowered to three registry delays (360s), not 14 days');
  expect(lines[lines.length - 1]).toMatch(/REHEARSAL \(CUSTODY_MIN_DELAY_SECS set\)/);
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

describe('the keys a live vault actually has as owner 1 and owner 2 are platform keys too (a co-signer or cold-key replacement under way)', () => {
  test('sepoliaFacts: a Safe owner that is owner 1 or owner 2 of a live vault, other than the stamped pair, is found', async () => {
    const OLDCO = a(50); const OLDCOLD = a(51);
    for (const [slot, who, label] of [[1, OLDCO, 'co-signer'], [2, OLDCOLD, 'cold key']] as const) {
      const { deps, safe } = sepoliaWorld();
      const at = deps.vaultAt;
      deps.vaultAt = (v: string) => ({ ...at(v), ...(slot === 1 ? { owner1: async () => OLDCO } : { owner2: async () => OLDCOLD }) });
      (safe.owners as string[])[2] = who;
      const f = await sepoliaFacts(deps);
      expect(f.platformKeys).toContainEqual({ label: `${label} of vault ${V1}`, key: who });
      expect(evaluate(f).join('\n')).toMatch(new RegExp(`admin Safe ${SAFE} owner ${who} is the ${label} of vault ${V1}`));
    }
  });

  test('stellarFacts: an admin signer that is owner 1 or owner 2 of a live vault, other than the stamped pair, is found', async () => {
    const OLDCO = G(); const OLDCOLD = G();
    for (const [slot, who, label] of [[1, OLDCO, 'co-signer'], [2, OLDCOLD, 'cold key']] as const) {
      const { deps, state, horizon } = stellarWorld();
      state.vaultOwners = slot === 1 ? [SOWNER0, OLDCO, SCOLD] : [SOWNER0, SCO, OLDCOLD];
      horizon.accounts[SADMIN].signers[2].key = who;
      const f = await stellarFacts(deps);
      expect(f.platformKeys).toContainEqual({ label: `${label} of vault ${SV}`, key: who });
      expect(evaluate(f).join('\n')).toMatch(new RegExp(`admin account ${SADMIN} signer ${who} is the ${label} of vault ${SV}`));
    }
  });

  test('the stamped pair keeps its own label when the vaults carry it', async () => {
    const { deps, safe } = sepoliaWorld();
    (safe.owners as string[])[2] = CO;
    expect(evaluate(await sepoliaFacts(deps)).join('\n')).toMatch(new RegExp(`admin Safe ${SAFE} owner ${CO} is the co-signer$`, 'm'));
  });
});

describe('DE:M-5: the admin really runs as a Safe proxy over a known singleton', () => {
  /**
   * The rr2 PoC: runtime code of a one-key contract (`execute(target, data)`
   * for one EOA) that also answers getThreshold() 2, three getOwners() and no
   * modules as constant views. It used to pass as a Safe multisig.
   */
  const ONE_KEY_ADMIN_CODE = '0x6080604052348015600f57600080fd5b50600436106040577f' + 'de'.repeat(40);

  const NO_MATCH = `ethereum-sepolia: admin ${SAFE} code matches no Safe proxy factory's proxy for singleton ${SAFE_141} (CUSTODY_SAFE_PROXY_FACTORIES): a contract that only answers the Safe's views, or a proxy with a path of its own, can be held by one key`;

  test('the PoC: a single-key contract faking the Safe views is a finding', async () => {
    const { deps, safe } = sepoliaWorld();
    safe.code = ONE_KEY_ADMIN_CODE;
    const f = await sepoliaFacts(deps);
    expect(f.adminMultisig).toEqual(expect.objectContaining({ kind: 'evm', code: 'contract' }));
    expect(evaluate(f)).toEqual([NO_MATCH]);
  });

  /**
   * The review's backdoored proxy, 89 bytes: it carries masterCopy()'s
   * selector and a DELEGATECALL to slot 0 (so the Safe views answer
   * truthfully through the real singleton), but a CALL from one hard-coded
   * key runs any call it likes. It passed the old byte heuristic; it is no
   * factory's proxy.
   */
  const ATTACKER = 'ab'.repeat(20);
  const BACKDOORED_PROXY = '0x' + [
    '63a619486e50', // PUSH4 masterCopy() selector, POP
    `73${ATTACKER}3314`, '61004557', // CALLER == attacker ? jump to 0x45
    '366000600037600060003660006000545af4', // calldata -> DELEGATECALL to slot 0
    '3d6000803e', '00', '00'.repeat(12), // return data copied; stop (the fixture need not run)
    '5b36600060003760006000366000600035', '5af1', '00', // 0x45 JUMPDEST: CALL the target the calldata names
  ].join('');

  test('the review\'s 89-byte backdoored proxy, over the real singleton, is a finding', async () => {
    expect((BACKDOORED_PROXY.length - 2) / 2).toBe(89);
    const { deps, safe } = sepoliaWorld();
    safe.code = BACKDOORED_PROXY;
    expect(evaluate(await sepoliaFacts(deps))).toEqual([NO_MATCH]);
  });

  test('code equal to what a listed factory deploys for slot 0\'s singleton holds, whichever listed factory; the creation is asked with that singleton', async () => {
    for (const code of [SAFE_PROXY_CODE, SAFE_PROXY_141_CODE]) {
      const { deps, safe } = sepoliaWorld();
      safe.code = code;
      const f = await sepoliaFacts(deps);
      expect(evaluate(f)).toEqual([]);
      expect((f.adminMultisig as EvmAdmin).proxy!.matchedFactory).toBe(code === SAFE_PROXY_CODE ? F130 : F141);
      // proxyCreationCode() followed by abi.encode(singleton).
      expect(safe.created[0]).toBe(`0x60aa0141${ethers.zeroPadValue(SAFE_141, 32).slice(2).toLowerCase()}`);
    }
  });

  test('one byte off the factory\'s proxy is a finding', async () => {
    const { deps, safe } = sepoliaWorld();
    safe.code = (SAFE_PROXY_CODE as string).replace(/33$/, '34');
    expect(evaluate(await sepoliaFacts(deps))).toEqual([NO_MATCH]);
  });

  test('no listed factory with code on the chain: the code cannot be compared, a finding', async () => {
    const { deps, safe } = sepoliaWorld();
    safe.factories = {};
    expect(evaluate(await sepoliaFacts(deps))).toEqual([
      `ethereum-sepolia: none of the Safe proxy factories (CUSTODY_SAFE_PROXY_FACTORIES) has code on this chain, so admin ${SAFE}'s code cannot be compared with a Safe proxy`,
    ]);
    expect(safe.created).toEqual([]);
  });

  test('a factory that cannot be read, or a creation that does not return bytes, is thrown (exit 2), never a pass', async () => {
    const one = sepoliaWorld();
    one.deps.proxyCreationCode = async () => { throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' }); };
    await expect(sepoliaFacts(one.deps)).rejects.toThrow('timeout');
    const two = sepoliaWorld();
    two.safe.factories[F141].runtime = undefined;
    await expect(sepoliaFacts(two.deps)).rejects.toThrow(/creating .* proxy: expected hex bytes/);
  });

  test('slot 0 not an address: no proxy can be built for it, and it is no known singleton', async () => {
    const { deps, safe } = sepoliaWorld();
    safe.storage[SLOT0] = '0x' + 'ff'.repeat(12) + SAFE_141.slice(2);
    const findings = evaluate(await sepoliaFacts(deps));
    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatch(/code matches no Safe proxy factory's proxy for singleton 0xffffffffffffffffffffffff41675c09/i);
    expect(findings[1]).toMatch(/runs singleton 0xffffffffffffffffffffffff41675c09.* not a known Safe singleton/i);
    expect(safe.created).toEqual([]);
  });

  test.each<[string, (s: ReturnType<typeof sepoliaWorld>['safe']) => void, RegExp]>([
    ['an unknown singleton', (s) => { s.storage[SLOT0] = word(a(77)); }, new RegExp(`runs singleton ${a(77)} \\(storage slot 0\\), not a known Safe singleton \\(CUSTODY_SAFE_SINGLETONS\\)`)],
    ['a known singleton with no code', (s) => { s.singletonCode = '0x'; }, new RegExp(`singleton ${SAFE_141} has no code`)],
    ['a guard set', (s) => { s.storage[SAFE_GUARD_SLOT] = word(a(78)); }, new RegExp(`has a guard set \\(${a(78)}\\)`)],
    ['an unknown fallback handler', (s) => { s.storage[SAFE_FALLBACK_HANDLER_SLOT] = word(a(79)); }, new RegExp(`fallback handler ${a(79)} is not a known Safe handler`)],
  ])('%s is a finding', async (_name, change, finding) => {
    const { deps, safe } = sepoliaWorld();
    change(safe);
    const findings = evaluate(await sepoliaFacts(deps));
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatch(finding);
  });

  test('no fallback handler at all, or any known one, holds; a singleton named in CUSTODY_SAFE_SINGLETONS holds', async () => {
    for (const h of [ethers.ZeroHash, ...DEFAULT_SAFE_FALLBACK_HANDLERS.map(word)]) {
      const { deps, safe } = sepoliaWorld();
      safe.storage[SAFE_FALLBACK_HANDLER_SLOT] = h;
      expect(evaluate(await sepoliaFacts(deps))).toEqual([]);
    }
    const { deps, safe } = sepoliaWorld();
    safe.storage[SLOT0] = word(a(77));
    deps.config.safeSingletons = [a(77)];
    const codeAt = deps.codeAt;
    deps.codeAt = async (x) => (x === a(77) ? '0x6080' : codeAt(x));
    expect(evaluate(await sepoliaFacts(deps))).toEqual([]);
  });

  test('CUSTODY_SAFE_PROXY_FACTORIES: the defaults when unset, a list of addresses, or an error', () => {
    expect(safeProxyFactoriesFromEnv({})).toEqual(DEFAULT_SAFE_PROXY_FACTORIES);
    expect(safeProxyFactoriesFromEnv({ CUSTODY_SAFE_PROXY_FACTORIES: `${a(5)}` })).toEqual([a(5)]);
    expect(() => safeProxyFactoriesFromEnv({ CUSTODY_SAFE_PROXY_FACTORIES: 'f' })).toThrow('CUSTODY_SAFE_PROXY_FACTORIES: f is not an address');
  });

  test('a contract that is not even a Safe gets the proxy findings and "not a Safe multisig"', async () => {
    const { deps, safe } = sepoliaWorld();
    safe.code = ONE_KEY_ADMIN_CODE;
    safe.fail = Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION' });
    const findings = evaluate(await sepoliaFacts(deps));
    expect(findings).toHaveLength(2);
    expect(findings[1]).toMatch(/is not a Safe multisig/);
  });

  test('a storage answer that is not a 32-byte word is thrown, never read as "no guard"', async () => {
    const { deps, safe } = sepoliaWorld();
    safe.storage[SAFE_GUARD_SLOT] = '0x';
    await expect(sepoliaFacts(deps)).rejects.toThrow(/guard \(storage 0x4a204f62.*expected a 32-byte word/);
  });

  test('an EOA or an EIP-7702 delegation is never read as a proxy', async () => {
    const { deps, safe } = sepoliaWorld();
    safe.code = '0x';
    safe.storage = {};
    expect((await sepoliaFacts(deps)).adminMultisig).not.toHaveProperty('proxy');
  });

  test('CUSTODY_SAFE_SINGLETONS / CUSTODY_SAFE_FALLBACK_HANDLERS: the defaults when unset, a list of addresses, or an error', () => {
    expect(safeSingletonsFromEnv({})).toEqual(DEFAULT_SAFE_SINGLETONS);
    expect(safeFallbackHandlersFromEnv({ CUSTODY_SAFE_FALLBACK_HANDLERS: ' ' })).toEqual(DEFAULT_SAFE_FALLBACK_HANDLERS);
    expect(safeSingletonsFromEnv({ CUSTODY_SAFE_SINGLETONS: ` ${a(1)}, ${a(2)} ` })).toEqual([a(1), a(2)]);
    expect(() => safeSingletonsFromEnv({ CUSTODY_SAFE_SINGLETONS: `${a(1)},0xnope` })).toThrow('CUSTODY_SAFE_SINGLETONS: 0xnope is not an address');
    expect(() => safeFallbackHandlersFromEnv({ CUSTODY_SAFE_FALLBACK_HANDLERS: 'x' })).toThrow(/CUSTODY_SAFE_FALLBACK_HANDLERS: x is not an address/);
  });

  test('the slots are the Safe\'s own: keccak256 of "guard_manager.guard.address" and "fallback_manager.handler.address"', () => {
    expect(SAFE_GUARD_SLOT).toBe('0x4a204f620c8c5ccdca3fd54d003badd85ba500436a431f0cbda4f558c93c34c8');
    expect(SAFE_FALLBACK_HANDLER_SLOT).toBe('0x6c9a6c4a39284e37ed1cf53d337577d14212a4870fb976a4366c693b939918d5');
  });
});
