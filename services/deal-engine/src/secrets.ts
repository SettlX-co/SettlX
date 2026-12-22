import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { EVM_CHAINS } from '@settlx/shared';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

/**
 * Where secrets come from.
 *
 * Every secret this platform holds — the Stellar keys that move money, the root
 * key that decrypts the database, the document key — was read straight from
 * `process.env`. That is one file on one host, and it is worse than it looks:
 * the environment of a process is readable at `/proc/<pid>/environ`, is
 * inherited by every child process it spawns, and lands verbatim in core dumps
 * and in most crash reporters. Nothing about it is auditable — there is no
 * record of a secret being read, because reading it is a property access.
 *
 * This module is the one place a secret is obtained, so custody becomes a
 * configuration decision rather than a rewrite. Three providers:
 *
 *   env      the environment, as today. Still the default: changing where
 *            production reads its keys from is an operator's decision, not a
 *            side effect of deploying.
 *   file     one file per secret (`<dir>/<NAME>`). This is the shape Docker
 *            secrets, Kubernetes secrets and systemd `LoadCredential=` all
 *            produce. Not in the environment, not inherited by children, not in
 *            a core dump of a process that never read it.
 *   command  an external program prints the secret on stdout. This is the seam
 *            for a real KMS or vault without a vendor SDK per provider:
 *            `aws kms decrypt`, `vault kv get`, `op read`, `gcloud kms` and
 *            `sops -d` are all one command line.
 *
 * Resolution happens ONCE, at boot, into a private map. Call sites stay
 * synchronous, which matters: `Keypair.fromSecret(...)` is called from deep
 * inside signing paths that cannot become async without changing every caller,
 * and a change of that size in the money paths is not one to make casually.
 *
 * WHAT THIS IS NOT. A secret fetched from a KMS still ends up in application
 * memory, so this is custody of the secret at REST, not use inside a boundary.
 * A genuine HSM means the private key never leaves it and the application asks
 * it to sign — which for Stellar requires replacing `tx.sign(keypair)` with
 * `tx.addSignature(pubkey, sig)` and passing a callback to `authorizeEntry`
 * throughout `@settlx/settlement`. That refactor is not done. Its absence is
 * the honest limit of what is claimed here.
 */

export type SecretProvider = 'env' | 'file' | 'command';

const cache = new Map<string, string>();
/** Names already asked of the provider, found or not: each is asked once per process. */
const asked = new Set<string>();

export function secretProvider(): SecretProvider {
  const p = (process.env.SECRET_PROVIDER ?? 'env').toLowerCase();
  if (p !== 'env' && p !== 'file' && p !== 'command') {
    throw new Error(`SECRET_PROVIDER must be 'env', 'file' or 'command', got ${JSON.stringify(p)}`);
  }
  return p;
}

/**
 * Names are validated before they reach a filesystem path or a command line.
 * Every caller passes a literal today, but this module's whole purpose is to be
 * the single funnel for secret access, and a funnel that interpolates
 * unvalidated input into `execFile` arguments is a worse problem than the one
 * it solves.
 */
function assertName(name: string): void {
  if (!/^[A-Z0-9_]+$/.test(name)) {
    throw new Error(`secret name must be upper snake case, got ${JSON.stringify(name)}`);
  }
}

/** Where the file provider keeps `name`. */
function fileOf(name: string): string {
  const dir = process.env.SECRET_DIR;
  if (!dir) throw new Error("SECRET_PROVIDER=file requires SECRET_DIR");
  return `${dir}/${name}`;
}

/** The command the command provider runs for `name`, as [program, ...args]. */
function commandOf(name: string): [string, string[]] {
  const template = process.env.SECRET_COMMAND;
  if (!template) throw new Error("SECRET_PROVIDER=command requires SECRET_COMMAND");
  // Split on whitespace and substitute the name, rather than handing a
  // string to a shell. No shell means no quoting bug can turn a secret name
  // into a command.
  const parts = template.split(/\s+/).filter(Boolean).map((p) => p.replace('{name}', name));
  const [cmd, ...args] = parts;
  if (!cmd) throw new Error('SECRET_COMMAND is empty');
  return [cmd, args];
}

// Trailing newline trimmed: `echo 'S...' > SETTLX_SECRET` is how these
// files get written, and a Stellar secret with a newline on the end
// fails as "invalid checksum" — a wrong answer to a right question.
const fromFile = (text: string) => text.trim();
const fromCommand = (stdout: string) => { const v = stdout.trim(); return v === '' ? undefined : v; };

async function fetchSecret(name: string): Promise<string | undefined> {
  assertName(name);
  switch (secretProvider()) {
    case 'env':
      return process.env[name];

    case 'file':
      try {
        return fromFile(await readFile(fileOf(name), 'utf8'));
      } catch (e: any) {
        if (e?.code === 'ENOENT') return undefined;
        throw e;
      }

    case 'command': {
      const [cmd, args] = commandOf(name);
      try {
        return fromCommand((await run(cmd, args, { maxBuffer: 1 << 20 })).stdout);
      } catch {
        // A vault that does not hold this secret is indistinguishable from one
        // that is unreachable, from here. Treated as absent so the caller's own
        // "required but missing" error names the secret.
        return undefined;
      }
    }
  }
}

/** fetchSecret, synchronously: for a platform secret first read outside initSecrets (secretOrUndefined). */
function fetchSecretSync(name: string): string | undefined {
  assertName(name);
  switch (secretProvider()) {
    case 'env':
      return process.env[name];

    case 'file':
      try {
        return fromFile(readFileSync(fileOf(name), 'utf8'));
      } catch (e: any) {
        if (e?.code === 'ENOENT') return undefined;
        throw e;
      }

    case 'command': {
      const [cmd, args] = commandOf(name);
      try {
        return fromCommand(execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 1 << 20, stdio: ['ignore', 'pipe', 'ignore'] }));
      } catch {
        return undefined; // as fetchSecret: absent, and the caller names it
      }
    }
  }
}

/**
 * Resolves every named secret once. Call before anything that signs or
 * decrypts. Missing values are NOT an error here — a host legitimately holds
 * only the keys for its own role — so absence surfaces at the call site, which
 * knows what the secret was for.
 */
export async function initSecrets(names: readonly string[]): Promise<{ loaded: string[]; missing: string[] }> {
  const loaded: string[] = [];
  const missing: string[] = [];
  for (const name of names) {
    asked.add(name);
    const value = await fetchSecret(name);
    if (value === undefined) { missing.push(name); continue; }
    cache.set(name, value);
    loaded.push(name);
  }
  return { loaded, missing };
}

/**
 * Ask the provider again for a secret it did not give at boot (a key manager that timed out reads as "not held"). What it
 * gives is kept, as initSecrets keeps it; one already held is not asked for. True when the secret is there now.
 */
export async function refetchSecret(name: string): Promise<boolean> {
  if (cache.has(name)) return true;
  asked.add(name);
  const value = await fetchSecret(name);
  if (value !== undefined) cache.set(name, value);
  return value !== undefined;
}

/**
 * Synchronous read of a secret.
 *
 * Normally already resolved by initSecrets. A platform secret (PLATFORM_SECRETS)
 * that was not, under a provider other than `env`, is asked of the provider
 * here, once per process and synchronously: the command-line tools and e2e
 * scripts read secrets through this function without calling initSecrets, and
 * once the secrets leave the environment for a key manager they would
 * otherwise find nothing. The server calls initSecrets at boot, so every name
 * it reads is already asked and nothing is spawned in its request paths.
 *
 * Falls back to `process.env` for a name that was never registered, so a code
 * path reading a secret nobody listed keeps working rather than failing at
 * runtime in a signing path. `checkup` reports the fallback, because a secret
 * arriving this way under `SECRET_PROVIDER=file` means it is still in the
 * environment and the migration is not complete.
 */
export function secretOrUndefined(name: string): string | undefined {
  if (!cache.has(name) && !asked.has(name) && PLATFORM_SECRETS.includes(name) && secretProvider() !== 'env') {
    asked.add(name);
    const value = fetchSecretSync(name);
    if (value !== undefined) cache.set(name, value);
  }
  return cache.get(name) ?? process.env[name];
}

export function requireSecret(name: string): string {
  const v = secretOrUndefined(name);
  if (!v) throw new Error(`Missing secret ${name}`);
  return v;
}

/** Names resolved through the provider rather than falling back to env. */
export function resolvedSecretNames(): string[] {
  return [...cache.keys()];
}

/** Test seam. Not exported through index. */
export function __resetSecretsForTest(): void {
  cache.clear();
  asked.clear();
}

/**
 * Every secret the platform holds. Listed in one place so `initSecrets` and
 * `checkup` cannot disagree about what custody is supposed to cover.
 */
/**
 * Platform secrets only an operator's tool reads: the platform's two vault-holder keys, which open its share of every
 * user's vault. The server, the mint and host-sign never need them, so `BOOT_SECRETS` leaves them out and they sit in
 * no long-running process; `secretOrUndefined` still fetches them on demand for vault-recover, vault:holder:kem-pubkey
 * and checkup.
 */
export const TOOL_ONLY_SECRETS: readonly string[] = ['VAULT_HOLDER_PLATFORM_PRIVKEY', 'VAULT_HOLDER_PLATFORM_KEM_SEED'];

export const PLATFORM_SECRETS: readonly string[] = [
  // money
  'SPONSOR_SECRET',
  'PLATFORM_SIGNER_SECRET',
  'ISSUER_SECRET',
  'FEE_ACCOUNT_SECRET',
  'SETTLX_SECRET',
  'DELUBAC_SECRET',
  'ARBITRATION_SECRET',
  'BUFFER_ACCOUNT_SECRET',
  'RAILS_STELLAR_SPONSOR_SECRET',
  'RAILS_STELLAR_TREASURY_SECRET',
  'RAILS_STELLAR_FEE_SECRET',
  'RAILS_STELLAR_ISSUER_SECRET',
  'RAILS_STELLAR_DEPOSIT_SEED',
  // Each EVM chain's operator key and receiving-address seed; Sepolia's legacy governance key with them.
  ...EVM_CHAINS.flatMap((c) => (c.network === 'ethereum-sepolia'
    ? [`RAILS_${c.envPrefix}_KEY`, `RAILS_${c.envPrefix}_GOVERNANCE_KEY`, `RAILS_${c.envPrefix}_DEPOSIT_SEED`]
    : [`RAILS_${c.envPrefix}_KEY`, `RAILS_${c.envPrefix}_DEPOSIT_SEED`])),
  'RAILS_COSIGNER_HMAC_KEY',
  // The Bitcoin rail's receiving-address seed and treasury key.
  'RAILS_BITCOIN_DEPOSIT_SEED',
  'RAILS_BITCOIN_TREASURY_KEY',
  // data
  'DATA_ROOT_KEY',
  'COMPLIANCE_ROOT_KEY',
  'SECUREX_HOT_WALLET_KEY',
  // SecureX: the SettlX seat, the relay, the lender wallet, the token admin (cold; devnet falls back to the relay)
  'SECUREX_PLATFORM_KEY',
  'SECUREX_REGISTRAR_KEY',
  'SECUREX_LENDER_KEY',
  'SECUREX_TOKEN_ADMIN_KEY',
  // vault recovery: the platform's holder keys, ECIES and ML-KEM-768 (vault-recover.ts, vault-holder-kem-pubkey.ts);
  // TOOL_ONLY_SECRETS: read on demand by those tools and checkup, never loaded at boot
  'VAULT_HOLDER_PLATFORM_PRIVKEY',
  'VAULT_HOLDER_PLATFORM_KEM_SEED',
  // the database connection string carries its password
  'DATABASE_URL',
  'SECUREX_PLATFORM_PQ_SEED',
  'SECUREX_PLATFORM_PQ_SEEDS_RETIRED',
  'DOC_ENCRYPTION_KEY',
  'JWT_SECRET',
  // mail
  'RESEND_API_KEY',
  // storage
  'S3_SECRET_ACCESS_KEY',
];

/** What a long-running process loads at boot: every platform secret but the tool-only ones. */
export const BOOT_SECRETS: readonly string[] = PLATFORM_SECRETS.filter((n) => !TOOL_ONLY_SECRETS.includes(n));
