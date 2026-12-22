// migrate-env.mjs NAME...
//
// Run with node from services/deal-engine on the host, after setup-devnet.sh. Copies each named secret that the
// engine's .env holds into OpenBao (secret/settlx/NAME, field "value") with the root token setup-devnet.sh left, then
// reads every one back through the engine's own path (bin/settlx-secret, the read-only AppRole) and compares. Prints
// names and outcomes only, never a value. Writes the names it copied to /home/apps/openbao/migrated-names for
// switch-env.sh. Does not touch .env.
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const D = '/home/apps/openbao';
const addr = 'http://127.0.0.1:8200';
const dotenv = createRequire(`${process.cwd()}/package.json`)('dotenv');
const env = dotenv.parse(readFileSync('.env'));
const root = readFileSync(`${D}/root-token`, 'utf8').trim();
const names = process.argv.slice(2);
if (!names.length) throw new Error('name the secrets to copy');

const copied = [];
for (const name of names) {
  const value = env[name];
  if (!value) { console.log(`${name}: not in .env, skipped`); continue; }
  const r = await fetch(`${addr}/v1/secret/data/settlx/${name}`, {
    method: 'POST', headers: { 'X-Vault-Token': root, 'content-type': 'application/json' },
    body: JSON.stringify({ data: { value } }),
  });
  if (!r.ok) throw new Error(`${name}: OpenBao refused the write (${r.status})`);
  let back = '';
  try { back = execFileSync(`${D}/bin/settlx-secret`, [name], { encoding: 'utf8' }); } catch { /* compared below */ }
  if (back !== value) throw new Error(`${name}: what the engine's path reads back is not what .env holds`);
  copied.push(name);
  console.log(`${name}: stored, read back through the engine's login, identical`);
}
writeFileSync(`${D}/migrated-names`, copied.join('\n') + '\n', { mode: 0o600 });
console.log(`${copied.length} secret(s) in OpenBao`);
