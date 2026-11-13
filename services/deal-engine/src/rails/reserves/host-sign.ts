import { parseArgs } from 'node:util';
import { ethers } from 'ethers';
import { evmChainById } from '@settlx/shared';
import { Keypair, Networks } from '@stellar/stellar-sdk';
import { DealRepository } from '../../deal.repository';
import { initSecrets, PLATFORM_SECRETS } from '../../secrets';
import { cosignerPost } from './cosigner';
import { cosignPath } from './evm-vaults';
import type { MoveRow } from './runner';
import {
  describe, evmSignatureFrom, readPayload, signEvm, signStellar, stellarSignatureFrom, writeNew,
  type Payload, type Signature,
} from './manual-sign';

/**
 * custody:sign:host -- the deal-engine host's own part of a manual proposal
 * (custody:sign, manual-sign.ts). Only this host has either:
 *
 *   owner0    sign a custody:sign payload as the vault's owner 0. The key is
 *             decrypted from rail_vault_keys in memory, checked against the
 *             vault's recorded owner 0, used once, and never written or
 *             printed.
 *   cosigner  ask the co-signer for its signature over a transfer payload,
 *             through the same signed request a reserve pass makes. Its own
 *             policy decides (`--reason ROTATION|REFILL|SPREAD`); this only
 *             asks once and never retries.
 *
 * Both write a signature file in custody:sign's format, for `custody:sign
 * combine`. Neither sends a transaction.
 *
 *   corepack pnpm --filter @settlx/deal-engine custody:sign:host owner0 --payload p.json --out owner0.sig.json
 *   corepack pnpm --filter @settlx/deal-engine custody:sign:host cosigner --payload p.json --reason ROTATION --out cosigner.sig.json
 *
 * The package script loads `.env` (dotenv); importing this file reads nothing.
 */

export interface HostVault { id: string; address: string; status: string; owners: string[] }
export interface HostDeps {
  vaults: (network: string) => Promise<HostVault[]>;
  serverSecret: (vaultId: string) => Promise<string>;
  cosign: <T>(path: string, body: object) => Promise<T>;
}

const fail = (why: string): never => { throw new Error(why); };

/** The deal-engine's name for the payload's network: only the two it runs. */
export function networkOf(p: Payload): string {
  if (p.chain === 'evm') return evmChainById(p.chainId)?.network ?? fail(`chain id ${p.chainId} is not a network this deal-engine runs`);
  return p.passphrase === Networks.TESTNET ? 'stellar-testnet' : fail(`"${p.passphrase}" is not a network this deal-engine runs`);
}

const sameAddress = (p: Payload, a: string, b: string) => (p.chain === 'evm' ? a.toLowerCase() === b.toLowerCase() : a === b);

async function vaultOf(p: Payload, d: HostDeps): Promise<HostVault> {
  const rows = await d.vaults(networkOf(p));
  const v = rows.find((r) => sameAddress(p, r.address, p.vault)) ?? fail(`vault ${p.vault} is not one of this deal-engine's vaults`);
  if (v.status === 'RETIRED') fail(`vault ${p.vault} is retired: its owner-0 key is gone`);
  if (!Array.isArray(v.owners) || v.owners.length !== 3) fail(`vault ${p.vault} has no recorded owners`);
  return v;
}

/** Sign as owner 0: the vault's own key, checked against its recorded owner 0 (and the payload's owners, when it names them). */
export async function signAsOwner0(p: Payload, d: HostDeps): Promise<Signature> {
  if (p.kind === 'admin-rescue') fail('an admin rescue is co-signed by a senior guardian, never an owner');
  const v = await vaultOf(p, d);
  const owner0 = v.owners[0];
  if (p.chain === 'evm' && p.owners && !sameAddress(p, p.owners[0], owner0)) {
    fail(`the payload's owner 0 ${p.owners[0]} is not the recorded owner 0 ${owner0}`);
  }
  const secret = await d.serverSecret(v.id);
  if (p.chain === 'evm') {
    let address: string;
    try { address = new ethers.Wallet(secret).address; } catch { return fail('the stored owner-0 key is not an EVM key'); }
    if (!sameAddress(p, address, owner0)) fail('the stored key is not the vault\'s owner 0');
    return signEvm(p, secret);
  }
  let pub: string;
  try { pub = Keypair.fromSecret(secret).publicKey(); } catch { return fail('the stored owner-0 key is not a Stellar key'); }
  if (pub !== owner0) fail('the stored key is not the vault\'s owner 0');
  return signStellar(p, secret);
}

type Reason = MoveRow['reason'];
const REASONS: readonly Reason[] = ['REFILL', 'ROTATION', 'SPREAD'];

/**
 * The co-signer's signature over a transfer payload. It co-signs only a
 * `propose`, and on Stellar only as its second signer `b`. Its answer is
 * checked like any other signature before it is written.
 */
export async function askCosigner(p: Payload, reason: string, d: HostDeps): Promise<Signature> {
  if (!REASONS.includes(reason as Reason)) fail(`reason must be one of ${REASONS.join(', ')}`);
  if (p.kind !== 'transfer') fail('the co-signer signs only transfers (propose)');
  networkOf(p);
  if (p.chain === 'evm') {
    const r = await d.cosign<{ signature?: unknown; address?: unknown }>(cosignPath(networkOf(p)),
      { vault: p.vault, to: p.to, amount: p.amount, salt: p.salt, reason });
    if (typeof r.signature !== 'string') fail('the co-signer answered without a signature');
    const s = evmSignatureFrom(p, r.signature as string);
    if (typeof r.address !== 'string' || !sameAddress(p, r.address, s.signer)) fail('the co-signer\'s signature is not by the address it reports');
    if (p.owners && !sameAddress(p, p.owners[1], s.signer)) fail(`the co-signer ${s.signer} is not the vault's owner 1 ${p.owners[1]}`);
    return s;
  }
  const b = p.signers[1] ?? fail('the payload has no second signer');
  const r = await d.cosign<{ entry?: unknown }>('/v1/stellar/authorize', { entry: b.entry, validUntilLedger: p.validUntilLedger, reason });
  if (typeof r.entry !== 'string') fail('the co-signer answered without an entry');
  const s = stellarSignatureFrom(p, r.entry as string);
  if (s.signer !== b.address) fail('the co-signer answered for another signer');
  return s;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  const { values: v } = parseArgs({ args: rest, strict: true, options: { payload: { type: 'string' }, out: { type: 'string' }, reason: { type: 'string' } } });
  if (!v.payload || !v.out || (cmd !== 'owner0' && cmd !== 'cosigner') || (cmd === 'cosigner' && !v.reason)) {
    fail('custody:sign:host owner0 --payload <p.json> --out <sig.json>\ncustody:sign:host cosigner --payload <p.json> --reason ROTATION|REFILL|SPREAD --out <sig.json>');
  }
  const p = readPayload(v.payload!);
  describe(p).forEach((l) => console.log(l));
  await initSecrets(PLATFORM_SECRETS);
  const repo = new DealRepository();
  const d: HostDeps = {
    vaults: async (network) => (await repo.railVaults(network)).map((r: any) => ({ id: r.id, address: r.address, status: r.status, owners: r.owners as string[] })),
    serverSecret: (id) => repo.railVaultServerSecret(id),
    cosign: (path, body) => cosignerPost(path, body),
  };
  const s = cmd === 'owner0' ? await signAsOwner0(p, d) : await askCosigner(p, v.reason!, d);
  writeNew(v.out!, `${JSON.stringify(s, null, 2)}\n`);
  console.log(`signed by ${s.signer}`);
  console.log(`written   ${v.out}`);
  process.exit(0);
}

if (require.main === module) main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
