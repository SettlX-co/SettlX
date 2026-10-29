import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  Address, BASE_FEE, Keypair, Operation, StrKey, TransactionBuilder, hash, nativeToScVal, rpc, xdr,
} from '@stellar/stellar-sdk';
import { stellarRail } from '../stellar';
import { readContract, type InvokeDeps } from '../soroban';
import { GUARDIAN_REMOVAL_DELAY, MAX_GUARDIAN_REMOVAL_DELAY, guardianRemovalDelaySecs, vaultDelaySecs } from './delay';

/**
 * Deploy the Stellar custody contracts once.
 *
 *   CUSTODY_ADMIN=G...(multisig account of the named key holders)
 *   COSIGNER=G... (from the co-signer's GET /v1/keys)  COLD=G... (hardware)
 *   GUARDIANS=G...,G...  [WASM_DIR=../../contracts/target/wasm32v1-none/release]
 *   [GUARDIAN_REMOVAL_DELAY_SECS=...  test networks only, below 14 days with RAILS_ALLOW_SHORT_DELAYS=1;
 *    14 days (1209600) otherwise; never above 365 days]
 *   corepack pnpm --filter @settlx/deal-engine custody:stellar:deploy
 *
 * The sponsor key pays and becomes the registry's creator. The registry's
 * admin is the multisig: guardians and creators are added by it, so this
 * script prints the admin transactions for the key holders to sign in
 * Stellar Lab rather than signing them itself.
 *
 * The dotenv loading is done by the package script (`dotenv -e .env --`), so
 * importing this file never reads an env file.
 */

export interface CustodyInput {
  admin: string;
  cosigner: string;
  cold: string;
  /** Distinct, at least two: none of them the admin, a stamped key, the hot wallet or the operator. */
  guardians: string[];
  /** The registry's first destination (the treasury). */
  hot: string;
  /** Pays, deploys, and becomes the registry's creator. */
  operator: string;
}

export interface CustodyRecord {
  registry: string;
  vaultWasmHash: string;
  admin: string;
  cosigner: string;
  cold: string;
  hot: string;
  guardians: string[];
  delay: number;
  /** How long a guardian's removal waits (14 days unless a test network overrides it). */
  guardianRemovalDelay: number;
}

/** Same rules as the EVM deploy library, before anything is sent. */
export function validateCustody(p: CustodyInput): void {
  const addr = (name: string, a: unknown) => {
    if (typeof a !== 'string' || !StrKey.isValidEd25519PublicKey(a)) throw new Error(`${name} is not a Stellar account address`);
  };
  addr('admin', p.admin); addr('cosigner', p.cosigner); addr('cold', p.cold); addr('hot', p.hot); addr('operator', p.operator);
  if (!Array.isArray(p.guardians)) throw new Error('guardians is not a list');
  p.guardians.forEach((g, i) => addr(`guardian ${i + 1}`, g));
  if (p.guardians.length < 2) throw new Error('at least two guardians');
  if (new Set(p.guardians).size !== p.guardians.length) throw new Error('guardians must be distinct');
  if (p.cosigner === p.cold) throw new Error('cosigner and cold must be different');
  // The registry refuses these itself (constructor: hot may not be a stamped key); fail before paying for it.
  if (p.hot === p.cosigner || p.hot === p.cold) throw new Error('hot must not be the cosigner or the cold key');
  if (p.admin === p.cosigner || p.admin === p.cold) throw new Error('admin must not be the cosigner or the cold key');
  if (p.admin === p.operator) throw new Error('operator must not be the admin');
  for (const g of p.guardians) {
    if (g === p.admin) throw new Error('a guardian must not be the admin');
    if (g === p.cosigner || g === p.cold) throw new Error('a guardian must not be the cosigner or the cold key');
    if (g === p.hot) throw new Error('a guardian must not be the hot wallet');
    if (g === p.operator) throw new Error('a guardian must not be the operator');
  }
}

export interface DeployDeps extends InvokeDeps {
  /** The token the vaults hold, as a contract id (C...). */
  tokenContract: string;
  /** Test seams: wasm bytes by file name, a fixed deployment salt. */
  readWasm?: (file: string) => Buffer;
  salt?: Buffer;
}

const FEE = String(Number(BASE_FEE) * 100);
const POLLS = 30;
const POLL_MS = 2000;

/** Simulate, sign as the operator, send, and wait for the ledger to confirm it. */
async function sendOp(d: DeployDeps, op: xdr.Operation, what: string): Promise<xdr.ScVal | undefined> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((ok) => setTimeout(ok, ms)));
  const tx = new TransactionBuilder(await d.server.getAccount(d.source.publicKey()), { fee: FEE, networkPassphrase: d.passphrase })
    .addOperation(op).setTimeout(120).build();
  const sim = await d.server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${what}: ${sim.error}`);
  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(d.source);
  const sent = await d.server.sendTransaction(ready);
  if (sent.status === 'ERROR' || sent.status === 'TRY_AGAIN_LATER') throw new Error(`${what}: send failed (${sent.status})`);
  for (let i = 0; i < POLLS; i++) {
    let r: Awaited<ReturnType<DeployDeps['server']['getTransaction']>> | null = null;
    try { r = await d.server.getTransaction(sent.hash); } catch { /* a failed read is no answer */ }
    if (r?.status === 'SUCCESS') return r.returnValue;
    if (r?.status === 'FAILED') throw new Error(`${what}: transaction ${sent.hash} failed`);
    await sleep(POLL_MS);
  }
  // The sequence number of the next transaction depends on this one, so go no further.
  throw new Error(`${what}: transaction ${sent.hash} not confirmed; look it up before running again`);
}

/**
 * Upload both wasm files (each must be on the ledger before the next step
 * needs it), deploy the registry with the multisig as admin, then read it back.
 */
export async function deployCustody(
  d: DeployDeps, p: CustodyInput, delay: number, wasmDir: string, guardianRemovalDelay: number = GUARDIAN_REMOVAL_DELAY,
): Promise<CustodyRecord> {
  validateCustody(p);
  // The registry refuses these itself; fail before paying for it.
  if (!Number.isSafeInteger(guardianRemovalDelay) || guardianRemovalDelay <= 0) {
    throw new Error(`guardian-removal delay ${guardianRemovalDelay} is not a whole number of seconds`);
  }
  if (guardianRemovalDelay > MAX_GUARDIAN_REMOVAL_DELAY) throw new Error(`guardian-removal delay ${guardianRemovalDelay}s is above 365 days`);
  if (guardianRemovalDelay < 3 * delay) {
    throw new Error(`guardian-removal delay ${guardianRemovalDelay}s is below three vault delays (${3 * delay}s)`);
  }
  if (d.source.publicKey() !== p.operator) throw new Error('the operator must be the key that signs');
  const read = d.readWasm ?? ((file: string) => readFileSync(join(wasmDir, file)));
  // Read both files first: a missing build fails before anything is paid for.
  const vaultWasm = read('reserve_vault.wasm');
  const registryWasm = read('vault_registry.wasm');
  const vaultHash = hash(vaultWasm);
  const registryHash = hash(registryWasm);

  await sendOp(d, Operation.uploadContractWasm({ wasm: vaultWasm }), 'upload reserve_vault.wasm');
  await sendOp(d, Operation.uploadContractWasm({ wasm: registryWasm }), 'upload vault_registry.wasm');

  const ret = await sendOp(d, Operation.createCustomContract({
    address: new Address(p.operator),
    wasmHash: registryHash,
    salt: d.salt ?? Keypair.random().rawPublicKey(),
    // (admin, delay, guardian_removal_delay, vault_wasm, token, cosigner, cold, hot)
    constructorArgs: [
      new Address(p.admin).toScVal(), nativeToScVal(delay, { type: 'u64' }),
      nativeToScVal(guardianRemovalDelay, { type: 'u64' }), nativeToScVal(vaultHash),
      new Address(d.tokenContract).toScVal(),
      new Address(p.cosigner).toScVal(), new Address(p.cold).toScVal(), new Address(p.hot).toScVal(),
    ],
  }), 'deploy vault-registry');
  if (!ret) throw new Error('deploy vault-registry: no contract address returned');
  const registry = Address.fromScVal(ret).toString();

  // Read it back: what is on the ledger is what was asked for.
  const bad: string[] = [];
  const same = (a: unknown, b: unknown) => String(a) === String(b);
  if (!same(await readContract(d, registry, 'admin', []), p.admin)) bad.push('admin');
  if (!same(await readContract(d, registry, 'delay', []), delay)) bad.push('delay');
  if (!same(await readContract(d, registry, 'guardian_removal_delay', []), guardianRemovalDelay)) bad.push('guardian_removal_delay');
  for (const [name, who] of [['cosigner', p.cosigner], ['cold', p.cold]] as const) {
    if ((await readContract(d, registry, 'is_protected', [new Address(who).toScVal()])) !== true) bad.push(`${name} not protected`);
  }
  if ((await readContract(d, registry, 'is_destination', [new Address(p.hot).toScVal()])) !== true) bad.push('hot not a destination');
  if (bad.length) throw new Error(`registry ${registry} does not read back as asked: ${bad.join(', ')}`);

  return {
    registry, vaultWasmHash: vaultHash.toString('hex'), admin: p.admin, cosigner: p.cosigner, cold: p.cold,
    hot: p.hot, guardians: p.guardians, delay, guardianRemovalDelay,
  };
}

/** What the key holders must still sign: the registry's admin is the multisig. */
export function adminCalls(record: CustodyRecord, operator: string): string[] {
  return [`add_creator(${operator})`, ...record.guardians.map((g) => `add_guardian(${g})`)];
}

async function main() {
  const rail = stellarRail();
  if (!rail) throw new Error('no Stellar rail configured');
  const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const input: CustodyInput = {
    admin: need('CUSTODY_ADMIN'), cosigner: need('COSIGNER'), cold: need('COLD'),
    guardians: need('GUARDIANS').split(',').map((s) => s.trim()).filter(Boolean),
    hot: rail.treasury.publicKey(), operator: rail.sponsor.publicKey(),
  };
  validateCustody(input); // before the delay lookup and before any network call
  const dir = process.env.WASM_DIR ?? join(__dirname, '../../../../../contracts/target/wasm32v1-none/release');
  const delay = vaultDelaySecs(rail.network);
  const guardianRemovalDelay = guardianRemovalDelaySecs(rail.network, delay);
  const record = await deployCustody({
    server: rail.soroban, passphrase: rail.passphrase, source: rail.sponsor,
    tokenContract: rail.asset.contractId(rail.passphrase),
  }, input, delay, dir, guardianRemovalDelay);
  writeFileSync('custody-stellar.json', JSON.stringify(record, null, 2));
  console.log(`RAILS_STELLAR_REGISTRY=${record.registry}`);
  console.log('Admin calls for the key holders (Stellar Lab, signed by the CUSTODY_ADMIN multisig):');
  for (const c of adminCalls(record, input.operator)) console.log(`  ${c}`);
}

if (require.main === module) main().catch((e) => { console.error(e); process.exit(1); });
