import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { awaitReceipt, makeProvider } from '@settlx/securex';
import { normaliseCurrency } from '../modes-guards';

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
  return { code, name: `Mirror ${code}`, symbol: `m${code}`, decimals };
}

const GAS = { gasPrice: 0, gasLimit: 6_000_000 } as const;

async function main() {
  const env = process.env;
  for (const k of ['SECUREX_RPC', 'SECUREX_CHAIN_ID', 'SECUREX_TOKEN', 'SECUREX_ISSUER']) if (!env[k]) throw new Error(`${k} is not set`);
  const provider = makeProvider(env.SECUREX_RPC!, Number(env.SECUREX_CHAIN_ID));
  const key = env.SECUREX_TOKEN_ADMIN_KEY ?? env.SECUREX_REGISTRAR_KEY;
  if (!key) throw new Error('SECUREX_TOKEN_ADMIN_KEY (or, on a devnet, SECUREX_REGISTRAR_KEY) is not set');
  if (!env.SECUREX_TOKEN_ADMIN_KEY) console.log('token admin: the registrar key (devnet). Set SECUREX_TOKEN_ADMIN_KEY elsewhere.');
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
  const token = new ethers.Contract(address, art.abi, admin);
  const grant = await token.grantRole(await token.MINTER_ROLE(), env.SECUREX_ISSUER, GAS);
  await awaitReceipt(provider, grant.hash);
  if (!(await repo.setCurrencyToken(args.code, address))) throw new Error(`${args.code} got a token meanwhile; ${address} is unused`);
  await repo.recordAudit(null, 'system', 'FIAT_TOKEN_DEPLOYED', { code: args.code, token: address, symbol: args.symbol, decimals: args.decimals });
  console.log(`${args.symbol} ${address}: minter = Issuer ${env.SECUREX_ISSUER}; recorded for ${args.code}`);
}
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
