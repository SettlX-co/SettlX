/**
 * Create the Stellar testnet accounts the rails use, on this server.
 *
 *   pnpm rails:stellar:setup
 *
 * Generates the sponsor, treasury, fee account and test-USDC issuer, funds
 * each from friendbot, gives the treasury and fee account their trustline,
 * and appends the keys to .env. Run on the server: the secrets are written
 * there and printed nowhere. Anything already in .env is kept, so a second
 * run changes nothing.
 *
 * TESTNET ONLY. It refuses any Horizon but the test network's.
 */
import { appendFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import {
  Asset, BASE_FEE, Horizon, Keypair, Networks, Operation, TransactionBuilder,
} from '@stellar/stellar-sdk';

const HORIZON = 'https://horizon-testnet.stellar.org';
const ENV = join(__dirname, '..', '..', '.env');

function current(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(ENV, 'utf8').split(/\r?\n/)) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

async function friendbot(account: string) {
  const res = await fetch(`https://friendbot.stellar.org?addr=${account}`);
  if (!res.ok && !(await res.text()).includes('createAccountAlreadyExist')) {
    throw new Error(`friendbot refused ${account}: ${res.status}`);
  }
}

async function trust(server: Horizon.Server, kp: Keypair, asset: Asset) {
  const acc = await server.loadAccount(kp.publicKey());
  if (acc.balances.some((b: any) => b.asset_code === asset.code && b.asset_issuer === asset.issuer)) return;
  const tx = new TransactionBuilder(acc, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(120)
    .build();
  tx.sign(kp);
  await server.submitTransaction(tx);
}

async function main() {
  const env = current();
  const have = (k: string) => !!env[k];
  const add: Record<string, string> = {};
  const key = (secretName: string) => {
    if (have(secretName)) return Keypair.fromSecret(env[secretName]);
    const kp = Keypair.random();
    add[secretName] = kp.secret();
    return kp;
  };

  const sponsor = key('RAILS_STELLAR_SPONSOR_SECRET');
  const treasury = key('RAILS_STELLAR_TREASURY_SECRET');
  const fee = key('RAILS_STELLAR_FEE_SECRET');
  const issuer = key('RAILS_STELLAR_ISSUER_SECRET');
  if (!have('RAILS_STELLAR_DEPOSIT_SEED')) add.RAILS_STELLAR_DEPOSIT_SEED = randomBytes(32).toString('hex');
  if (!have('RAILS_STELLAR_ASSET_CODE')) add.RAILS_STELLAR_ASSET_CODE = 'USDC';
  if (!have('RAILS_STELLAR_ASSET_ISSUER')) add.RAILS_STELLAR_ASSET_ISSUER = issuer.publicKey();
  if (!have('RAILS_STELLAR_FEE_ACCOUNT')) add.RAILS_STELLAR_FEE_ACCOUNT = fee.publicKey();
  if (!have('RAILS_STELLAR_HORIZON')) add.RAILS_STELLAR_HORIZON = HORIZON;
  if ((env.RAILS_STELLAR_HORIZON ?? HORIZON) !== HORIZON) throw new Error('this script sets up the Stellar test network only');

  // Saved before anything is funded, so a failure halfway leaves keys that a rerun reuses.
  const lines = Object.entries(add).map(([k, v]) => `${k}=${v}`);
  if (lines.length) appendFileSync(ENV, `\n# Stellar testnet rails (stellar-setup.ts)\n${lines.join('\n')}\n`);

  const server = new Horizon.Server(HORIZON);
  for (const kp of [sponsor, treasury, fee, issuer]) await friendbot(kp.publicKey());
  const asset = new Asset(env.RAILS_STELLAR_ASSET_CODE ?? add.RAILS_STELLAR_ASSET_CODE, issuer.publicKey());
  await trust(server, treasury, asset);
  await trust(server, fee, asset);

  console.log(`asset     ${asset.code} issued by ${issuer.publicKey()}`);
  console.log(`sponsor   ${sponsor.publicKey()}`);
  console.log(`treasury  ${treasury.publicKey()}`);
  console.log(`fee       ${fee.publicKey()}`);
  console.log(lines.length ? `added to .env: ${Object.keys(add).join(', ')}` : '.env already had everything');
}

main().catch((e) => { console.error(e); process.exit(1); });
