import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { BTC, MIRROR_DECIMALS } from '@settlx/shared';
import { awaitReceipt, makeProvider } from '@settlx/securex';
import { tokenAdminKey } from '../../fiat/deploy-token';
import { secretOrUndefined } from '../../secrets';

/**
 * Deploy the BTC mirror token on SecureX: `npm run btc:token`.
 *
 * The same MirrorToken the fiat mirrors are (fiat/deploy-token.ts): 6
 * decimals, so one unit is 100 satoshis; MINTER_ROLE granted to the Issuer
 * and nothing else; the same admin-key rule. It is named mBTC as the fiat
 * mirrors are named mEUR.
 *
 * BTC is not a fiat currency, so there is no fiat_currencies row to write its
 * address to (that table is one bank per ISO 4217 code, and a listed currency
 * is offered for wires). The address is recorded in the audit log and printed
 * to be set as SECUREX_BTC_TOKEN, as the deployment's other tokens are set;
 * the script refuses to deploy a second one while that is set. The Bitcoin
 * rail reads it from there.
 */
// The recorded mirror is read by the engine too (tick.ts), which must not load this script's dotenv side effect.
export { BTC_MIRROR_TOKEN_ENV, recordedBtcMirror } from './mirror';
import { BTC_MIRROR_TOKEN_ENV, recordedBtcMirror } from './mirror';

/** The devnet (chain id 90210) takes a zero gas price; any other chain prices its own. */
const DEVNET_CHAIN_ID = 90210;
const DEVNET_GAS = { gasPrice: 0, gasLimit: 6_000_000 } as const;

export function btcMirrorArgs() {
  return { code: BTC.code, name: BTC.mirrorName, symbol: BTC.mirrorSymbol, decimals: BTC.mirrorDecimals };
}


export interface MirrorArtifact { abi: ethers.InterfaceAbi; bytecode: string }

export interface DeployBtcMirror {
  /** The token admin: deploys, and holds DEFAULT_ADMIN_ROLE. */
  admin: ethers.Signer;
  issuer: string;
  artifact: MirrorArtifact;
  /** Fee and gas overrides; the devnet takes a zero gas price. */
  gas?: ethers.Overrides;
  awaitReceipt: (txHash: string) => Promise<unknown>;
  log?: (msg: string) => void;
}

/**
 * Deploy the mirror, grant the Issuer MINTER_ROLE, and read it back: the
 * name, symbol and decimals as asked, the Issuer a minter, the admin not.
 * Returns the address; recording it is the caller's.
 */
export async function deployBtcMirror(d: DeployBtcMirror): Promise<{ address: string; symbol: string; decimals: number }> {
  if (!ethers.isAddress(d.issuer)) throw new Error(`the Issuer ${d.issuer} is not an address`);
  const args = btcMirrorArgs();
  if (args.decimals !== MIRROR_DECIMALS) throw new Error('the BTC mirror carries the mirror decimals: one unit is 100 satoshis');
  const adminAddress = await d.admin.getAddress();
  const gas = d.gas ?? {};
  const factory = new ethers.ContractFactory(d.artifact.abi, d.artifact.bytecode, d.admin);
  const deployed = await factory.deploy(args.name, args.symbol, args.decimals, adminAddress, gas);
  await d.awaitReceipt(deployed.deploymentTransaction()!.hash);
  const address = await deployed.getAddress();
  // Said before anything else is done with it, so a crash past here leaves the address to pick up from.
  d.log?.(`${args.symbol} deployed at ${address}; granting MINTER_ROLE to the Issuer ${d.issuer}`);
  const token = new ethers.Contract(address, d.artifact.abi, d.admin);
  const minter = await token.MINTER_ROLE();
  const grant = await token.grantRole(minter, d.issuer, gas);
  await d.awaitReceipt(grant.hash);
  if (!(await token.hasRole(minter, d.issuer))) {
    throw new Error(`the Issuer ${d.issuer} is not a minter of ${address} after the grant: not recorded`);
  }
  if (await token.hasRole(minter, adminAddress)) throw new Error(`the admin ${adminAddress} holds MINTER_ROLE on ${address}: not recorded`);
  const [symbol, decimals] = [String(await token.symbol()), Number(await token.decimals())];
  if (symbol !== args.symbol || decimals !== args.decimals) {
    throw new Error(`${address} reads back as ${symbol} with ${decimals} decimals, not ${args.symbol} with ${args.decimals}: not recorded`);
  }
  return { address, symbol, decimals };
}

/** The plain configuration, with the two keys read through the secret provider, as fiat/deploy-token.ts reads them. */
export function deployEnv(
  env: Record<string, string | undefined> = process.env, secret: (name: string) => string | undefined = secretOrUndefined,
): Record<string, string | undefined> {
  return {
    ...env,
    SECUREX_TOKEN_ADMIN_KEY: secret('SECUREX_TOKEN_ADMIN_KEY'),
    SECUREX_REGISTRAR_KEY: secret('SECUREX_REGISTRAR_KEY'),
  };
}

async function main() {
  const env = deployEnv();
  for (const k of ['SECUREX_RPC', 'SECUREX_CHAIN_ID', 'SECUREX_ISSUER']) if (!env[k]) throw new Error(`${k} is not set`);
  const existing = recordedBtcMirror(env);
  if (existing) { console.log(`this deployment already has its BTC mirror ${existing} (${BTC_MIRROR_TOKEN_ENV})`); return; }
  const provider = makeProvider(env.SECUREX_RPC!, Number(env.SECUREX_CHAIN_ID));
  const { key, devnetFallback } = tokenAdminKey(env);
  if (devnetFallback) console.log('token admin: the registrar key (devnet only). Set SECUREX_TOKEN_ADMIN_KEY elsewhere.');
  const admin = new ethers.NonceManager(new ethers.Wallet(key, provider));
  const artifact = JSON.parse(readFileSync(join(__dirname, '../../fiat/MirrorToken.json'), 'utf8')) as MirrorArtifact;
  const { address, symbol, decimals } = await deployBtcMirror({
    admin, issuer: env.SECUREX_ISSUER!, artifact,
    gas: Number(env.SECUREX_CHAIN_ID) === DEVNET_CHAIN_ID ? DEVNET_GAS : undefined,
    awaitReceipt: (hash) => awaitReceipt(provider, hash), log: console.log,
  });
  console.log(`${symbol} ${address}: minter = Issuer ${env.SECUREX_ISSUER}. Set ${BTC_MIRROR_TOKEN_ENV}=${address} in the engine's environment.`);
  const { DealRepository } = await import('../../deal.repository.js');
  await new DealRepository().recordAudit(null, 'system', 'BTC_MIRROR_DEPLOYED', { token: address, symbol, decimals });
}
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
