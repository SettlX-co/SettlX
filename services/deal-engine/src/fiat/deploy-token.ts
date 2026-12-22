import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { awaitReceipt, makeProvider } from '@settlx/securex';
import { normaliseCurrency } from '../modes-guards';
import { reservedCurrencyRefusal } from './banks';
import { secretOrUndefined } from '../secrets';

/**
 * Deploy a currency's mirror token on SecureX and record it (platform modes
 * part C): `npm run fiat:token -- EUR`. A MirrorToken with the USDC mirror's
 * decimals, MINTER_ROLE granted to the Issuer and nothing else, its address
 * written once to fiat_currencies.token. Admin: SECUREX_TOKEN_ADMIN_KEY, or
 * the registrar key on a devnet (said so). Refuses a currency not listed or
 * one that already has a token.
 */
export function tokenArgs(argv: string[], decimals: number) {
  if (!argv[0]) throw new Error('usage: npm run fiat:token -- <ISO 4217 code>');
  const code = normaliseCurrency(argv[0]);
  if (!code || !/^[A-Z]{3}$/.test(code)) throw new Error(`${argv[0]} is not an ISO 4217 code`);
  const reserved = reservedCurrencyRefusal(code);
  if (reserved) throw new Error(`${reserved}; its mirror is deployed with \`npm run btc:token\``);
  return { code, name: `Mirror ${code}`, symbol: `m${code}`, decimals };
}

const GAS = { gasPrice: 0, gasLimit: 6_000_000 } as const;
const DEVNET_CHAIN_ID = 90210;

/**
 * The key the token is deployed and administered with. Its DEFAULT_ADMIN_ROLE
 * can grant MINTER_ROLE later, so it must be a cold key: the always-online
 * registrar (relay) key stands in only on the devnet (chain id 90210).
 */
export function tokenAdminKey(env: Record<string, string | undefined>): { key: string; devnetFallback: boolean } {
  if (env.SECUREX_TOKEN_ADMIN_KEY) return { key: env.SECUREX_TOKEN_ADMIN_KEY, devnetFallback: false };
  if (Number(env.SECUREX_CHAIN_ID) === DEVNET_CHAIN_ID && env.SECUREX_REGISTRAR_KEY) {
    return { key: env.SECUREX_REGISTRAR_KEY, devnetFallback: true };
  }
  throw new Error('SECUREX_TOKEN_ADMIN_KEY is not set: the token admin can grant minting, so it must be a cold key'
    + ' (the registrar key stands in only on the devnet, chain id 90210)');
}

async function main() {
  // The two keys through the secret provider (secrets.ts); the rest is plain configuration.
  const env: Record<string, string | undefined> = {
    ...process.env,
    SECUREX_TOKEN_ADMIN_KEY: secretOrUndefined('SECUREX_TOKEN_ADMIN_KEY'),
    SECUREX_REGISTRAR_KEY: secretOrUndefined('SECUREX_REGISTRAR_KEY'),
  };
  for (const k of ['SECUREX_RPC', 'SECUREX_CHAIN_ID', 'SECUREX_TOKEN', 'SECUREX_ISSUER']) if (!env[k]) throw new Error(`${k} is not set`);
  const provider = makeProvider(env.SECUREX_RPC!, Number(env.SECUREX_CHAIN_ID));
  if (!ethers.isAddress(env.SECUREX_ISSUER)) throw new Error(`SECUREX_ISSUER ${env.SECUREX_ISSUER} is not an address`);
  const { key, devnetFallback } = tokenAdminKey(env);
  if (devnetFallback) console.log('token admin: the registrar key (devnet only). Set SECUREX_TOKEN_ADMIN_KEY elsewhere.');
  const admin = new ethers.NonceManager(new ethers.Wallet(key, provider));
  const usdc = new ethers.Contract(env.SECUREX_TOKEN!, ['function decimals() view returns (uint8)'], provider);
  const args = tokenArgs(process.argv.slice(2), Number(await usdc.decimals()));
  const { DealRepository } = await import('../deal.repository.js');
  const repo = new DealRepository();
  const row = await repo.fiatCurrency(args.code);
  if (!row) throw new Error(`${args.code} is not on the currency list: add it in the admin first`);
  if (row.token) { console.log(`${args.code} already has its token ${row.token}`); return; }
  const art = JSON.parse(readFileSync(join(__dirname, 'MirrorToken.json'), 'utf8'));
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, admin);
  const deployed = await factory.deploy(args.name, args.symbol, args.decimals, await admin.getAddress(), GAS);
  await awaitReceipt(provider, deployed.deploymentTransaction()!.hash);
  const address = await deployed.getAddress();
  // Said before anything else is done with it, so a crash past here leaves the address to pick up from.
  console.log(`${args.symbol} deployed at ${address}; granting MINTER_ROLE to the Issuer ${env.SECUREX_ISSUER}`);
  const token = new ethers.Contract(address, art.abi, admin);
  const minter = await token.MINTER_ROLE();
  const grant = await token.grantRole(minter, env.SECUREX_ISSUER, GAS);
  await awaitReceipt(provider, grant.hash);
  if (!(await token.hasRole(minter, env.SECUREX_ISSUER))) {
    throw new Error(`the Issuer ${env.SECUREX_ISSUER} is not a minter of ${address} after the grant: not recorded for ${args.code}`);
  }
  if (!(await repo.setCurrencyToken(args.code, address))) throw new Error(`${args.code} got a token meanwhile; ${address} is unused`);
  await repo.recordAudit(null, 'system', 'FIAT_TOKEN_DEPLOYED', { code: args.code, token: address, symbol: args.symbol, decimals: args.decimals });
  console.log(`${args.symbol} ${address}: minter = Issuer ${env.SECUREX_ISSUER}; recorded for ${args.code}`);
}
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
