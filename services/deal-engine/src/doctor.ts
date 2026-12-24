import 'dotenv/config';
import postgres from 'postgres';
import { Keypair } from '@stellar/stellar-sdk';
import { readFileSync, statSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { is, getTableName, getTableColumns } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import { schema } from './db/client';
import { describeStorage } from './blob-store';
import { secretProvider, initSecrets, secretOrUndefined, PLATFORM_SECRETS } from './secrets';
import { platformKemMatchesSeed, platformKemPublicKey } from './vault-kem';
import { ethers } from 'ethers';

/**
 * One command that answers "what is THIS deployment actually using?".
 *
 * Invoked as `pnpm checkup`, NOT `pnpm doctor`: pnpm ships a built-in `doctor`
 * command, and built-ins take precedence over package scripts — so a script
 * named `doctor` is silently never run, producing no output and no error.
 *
 * Exists because configuration lives in a gitignored .env that differs per
 * host, so a workstation and the server can disagree silently — and the file
 * that matters is whichever one the running process loaded, not the one most
 * recently edited. Run it on the host you care about; its output describes that
 * host and nothing else.
 *
 * Read-only. Prints no secret values.
 */

const OK = 'ok  ';
const WARN = 'WARN';
const BAD = 'BAD ';

const KNOWN_WASM: Record<string, { label: string; safe: boolean }> = {
  ad92066b5014cf1aff5995e0a6241b4cf04f6d9532299db880266335694b9504: { label: 'v0 (2026-06-09) — VULNERABLE: duplicate approvers satisfy 2-of-3', safe: false },
  '07740a2c90b37a5e862c419a35a293de8d235ceec582ded56235bed49a1ebc6b': { label: 'v1 — security fixes, 8 constructor args', safe: false },
  '1c25d97d5235580a5bbcf7b3a1bb57ffce69b417cfb3fa515d617cc94bb3058b': { label: 'v2 — in-contract buffer, 11 constructor args (current)', safe: true },
};

const problems: string[] = [];
const line = (status: string, label: string, detail = '') =>
  console.log(`  ${status}  ${label.padEnd(30)} ${detail}`);

function section(title: string) { console.log(`\n=== ${title} ===\n`); }

function pub(varName: string): string | null {
  // Through the resolver, so the report describes the keys the SERVICE would
  // use rather than only those that happen to be in this shell's environment.
  const s = secretOrUndefined(varName);
  if (!s) return null;
  try { return Keypair.fromSecret(s).publicKey(); } catch { return 'INVALID'; }
}

async function main() {
  // Resolve through the configured provider first, so a host using a secrets
  // file is not reported as missing every key it holds.
  await initSecrets(PLATFORM_SECRETS).catch(() => undefined);
  console.log(`\nSettlX deployment report — host: ${process.env.HOSTNAME ?? require('node:os').hostname()}`);
  console.log(`network: ${process.env.STELLAR_NETWORK_PASSPHRASE ?? '(unset)'}`);
  console.log(`NODE_ENV: ${process.env.NODE_ENV ?? '(unset)'}`);

  // ---- 1. secrets that must exist for the service to boot at all ----------
  section('required configuration');
  for (const [v, why] of [
    ['DATABASE_URL', 'database connection'],
    ['JWT_SECRET', 'session signing — service refuses to boot without it'],
    ['DATA_ROOT_KEY', 'field encryption — without it nothing decrypts'],
    ['SOROBAN_RPC_URL', 'Stellar RPC'],
    ['ESCROW_WASM_HASH', 'which escrow contract new deals get'],
  ] as const) {
    const set = !!secretOrUndefined(v);
    if (!set) problems.push(`${v} is not set — ${why}`);
    line(set ? OK : BAD, v, set ? '' : `NOT SET (${why})`);
  }

  // ---- 2. which escrow contract new deals will use ------------------------
  section('escrow contract for NEW deals');
  const hash = process.env.ESCROW_WASM_HASH ?? '';
  const known = KNOWN_WASM[hash];
  if (!hash) {
    line(BAD, 'ESCROW_WASM_HASH', 'not set');
  } else if (!known) {
    line(WARN, hash.slice(0, 16) + '…', 'unrecognised build');
    problems.push('ESCROW_WASM_HASH is not one of the three known builds');
  } else {
    line(known.safe ? OK : BAD, hash.slice(0, 16) + '…', known.label);
    if (!known.safe) {
      problems.push(
        hash.startsWith('ad92066b')
          ? 'ESCROW_WASM_HASH points at the VULNERABLE v0 contract — new deals get it'
          : 'ESCROW_WASM_HASH points at v1, but the code sends 11 constructor args: provisioning will FAIL',
      );
    }
  }

  // ---- 2b. is the compiled settlement library in step with the contract? --
  //
  // @settlx/settlement resolves to services/settlement/dist, NOT src — and
  // dist/ is gitignored, so `git pull` never updates it. A host that has not
  // rebuilt the package keeps calling the old deployEscrowInstance, which
  // sends 8 constructor arguments to a contract expecting 11. The failure is
  // `Error(WasmVm, UnexpectedSize): Func(MismatchingParameterLen)` at
  // provisioning, which reads like a wrong WASM hash but is a stale build.
  section('compiled settlement library');
  try {
    const distPath = require.resolve('@settlx/settlement/dist/soroban-escrow.js');
    const dist = readFileSync(distPath, 'utf8');
    const v2 = dist.includes('bufferTotalDecimal') && dist.includes('platformFeeDecimal');
    line(v2 ? OK : BAD, 'dist build', v2
      ? 'sends 11 constructor args — matches the v2 contract'
      : 'STALE — sends the old 8-argument constructor');
    if (!v2) problems.push('services/settlement/dist is stale — run: pnpm --filter @settlx/settlement build');
  } catch (e: any) {
    line(WARN, 'dist build', 'could not inspect: ' + e.message);
  }

  // ---- 2b-bis. is THIS service's own compiled build in step with src? -----
  //
  // pm2 runs dist/server.js, and dist/ is gitignored — so `git pull` never
  // updates the code that is actually serving traffic. Every diagnostic here
  // runs from src via tsx, which means checkup can report a perfectly healthy
  // deployment while the live process is months old.
  //
  // That is not hypothetical. A dist predating the encryption rollout queries
  // `where email = '<plaintext>'` against a column holding ciphertext: no row
  // ever matches, every login returns 401, and db:verify passes throughout
  // because the DATA is fine and the CODE is stale.
  //
  // Compared by mtime rather than by probing for a marker string, so this keeps
  // working for changes nobody thought to look for.
  section('compiled deal-engine build');
  try {
    // NEWEST output vs NEWEST source, not dist/server.js vs newest source.
    // `tsc -b` is incremental: a commit touching only one module recompiles
    // that module and leaves every other output's mtime alone. Anchoring on
    // server.js therefore reported STALE after any build that did not happen to
    // touch server.ts — and a check that cries wolf is one people learn to
    // ignore, which is precisely the failure it exists to catch.
    const newest = (dir: string, keep: (f: string) => boolean) => {
      let at = 0, name = '';
      for (const f of readdirSync(dir, { recursive: true, encoding: 'utf8' }) as string[]) {
        if (!keep(f)) continue;
        const m = statSync(join(dir, f)).mtimeMs;
        if (m > at) { at = m; name = f; }
      }
      return { at, name };
    };

    const src = newest(__dirname, (f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
    const dist = newest(join(__dirname, '..', 'dist'), (f) => f.endsWith('.js'));

    const stale = src.at > dist.at;
    const ageDays = Math.round((src.at - dist.at) / 86_400_000);
    line(stale ? BAD : OK, 'dist build', stale
      ? `STALE by ~${ageDays}d — src/${src.name} is newer than any output. pm2 is serving OLD code.`
      : `newest output ${dist.name} at ${new Date(dist.at).toISOString().slice(0, 16).replace('T', ' ')} — ahead of every source file`);
    if (stale) {
      problems.push('services/deal-engine/dist is stale — pm2 runs dist/server.js, so the live service is NOT the code in src. Run: pnpm build && pm2 restart settlx-deal-engine');
    }
  } catch (e: any) {
    line(WARN, 'dist build', 'could not inspect: ' + e.message);
  }

  // ---- 2c. where those secrets come from ----------------------------------
  section('secret custody');
  let provider: string;
  try { provider = secretProvider(); } catch (e: any) { provider = 'INVALID'; problems.push(e.message); }
  line(provider === 'env' ? WARN : provider === 'INVALID' ? BAD : OK, 'SECRET_PROVIDER', provider === 'env'
    ? 'env — keys are in this process environment: readable at /proc/<pid>/environ, inherited by child processes, present in core dumps'
    : provider === 'file'
      ? `file — one file per secret under ${process.env.SECRET_DIR ?? '(SECRET_DIR unset)'}`
      : provider === 'command'
        ? `command — ${process.env.SECRET_COMMAND ?? '(SECRET_COMMAND unset)'}`
        : 'unrecognised');

  // Under a non-env provider, a secret still sitting in the environment means
  // it is being served by the fallback and the migration is not finished.
  if (provider === 'file' || provider === 'command') {
    const stillInEnv = PLATFORM_SECRETS.filter((s) => process.env[s]);
    line(stillInEnv.length ? WARN : OK, 'residue in environment', stillInEnv.length
      ? `${stillInEnv.join(', ')} — still set in .env; remove once ${provider} serves them`
      : 'none — no platform secret is in the environment');
  }

  // ---- 3. the accounts this host actually signs with ----------------------
  section('accounts in use on this host (public keys only)');
  for (const [v, role] of [
    ['SPONSOR_SECRET', 'deploys contracts, pays fees'],
    ['PLATFORM_SIGNER_SECRET', 'sole signer on every user wallet'],
    ['ISSUER_SECRET', 'mints test assets'],
    ['FEE_ACCOUNT_SECRET', 'collects platform fees'],
    ['SETTLX_SECRET', 'quorum 1 of 3'],
    // Delubac holds NO escrow key: it is the fiat custodian. This entry stays
    // only because 15 escrows deployed before the change still list its address
    // in their immutable signer set — the key is not used to sign anything.
    ['DELUBAC_SECRET', 'legacy — listed in old contracts’ signer sets; never used to sign'],
    ['ARBITRATION_SECRET', 'quorum 3 of 3'],
    // Legacy: only deals provisioned before the buffer moved into the escrow
    // contract still draw on this pool. Reported against the live count below.
    ['BUFFER_ACCOUNT_SECRET', 'pooled ancillary buffer (legacy deals only)'],
  ] as const) {
    const p = pub(v);
    if (!p) { line(v === 'BUFFER_ACCOUNT_SECRET' ? WARN : BAD, v, 'NOT SET — ' + role); if (v !== 'BUFFER_ACCOUNT_SECRET') problems.push(`${v} is not set`); continue; }
    line(p === 'INVALID' ? BAD : OK, v, `${p}  (${role})`);
  }

  // ---- 3b. the migration journal, as a FILE --------------------------------
  //
  // Checked before and independently of the database, because every failure
  // here is a text-file failure and none of them needs a connection. The
  // journal used to be parsed inside the database block, where a malformed one
  // threw into that block's catch and was reported as "cannot reach the
  // database" — sending whoever read it to look at Postgres over a byte order
  // mark.
  section('migration journal');
  const journalPath = join(__dirname, '..', 'drizzle', 'meta', '_journal.json');
  let journalEntries: Array<{ when: number; tag: string }> = [];
  try {
    const rawJournal = readFileSync(journalPath, 'utf8');

    // A BOM makes JSON.parse throw, in drizzle-kit as much as here, so every
    // migration stops — not just the newest. It arrives by being rewritten with
    // PowerShell's Out-File or Set-Content, which add one unless told not to.
    if (rawJournal.charCodeAt(0) === 0xfeff) {
      line(BAD, 'encoding', 'starts with a UTF-8 BOM — drizzle-kit cannot parse it, so NO migration runs');
      problems.push(
        'the migration journal starts with a UTF-8 BOM. JSON.parse rejects it, so ' +
          'drizzle-kit migrate fails on every migration. Rewrite the file without one ' +
          '(PowerShell: -Encoding utf8NoBOM).',
      );
    }

    journalEntries = (JSON.parse(rawJournal.replace(/^﻿/, '')) as {
      entries: Array<{ when: number; tag: string }>;
    }).entries;

    // A .sql file with no journal entry is NEVER applied, and db:migrate still
    // reports success. Nothing else notices: the order check only sees entries
    // that exist, and the schema-drift check below compares columns of tables
    // that exist — a table that was never created has none to compare.
    const sqlFiles = readdirSync(join(__dirname, '..', 'drizzle'))
      .filter((f) => f.endsWith('.sql'))
      .map((f) => f.slice(0, -4))
      .sort();
    const tags = new Set(journalEntries.map((e) => e.tag));
    const unjournalled = sqlFiles.filter((f) => !tags.has(f));
    const orphaned = [...tags].filter((t) => !sqlFiles.includes(t));

    line(unjournalled.length ? BAD : OK, 'files vs journal',
      unjournalled.length
        ? `${unjournalled.join(', ')} — on disk with no journal entry, so never applied`
        : `${sqlFiles.length} file(s), all journalled`);
    if (unjournalled.length) {
      problems.push(
        `migration(s) ${unjournalled.join(', ')} exist as .sql but have no journal entry, ` +
          'so drizzle-kit skips them while reporting success. Add an entry whose "when" ' +
          'is above every earlier one.',
      );
    }
    if (orphaned.length) {
      line(BAD, 'journal vs files', `${orphaned.join(', ')} — journalled with no .sql file`);
      problems.push(`journal names ${orphaned.join(', ')}, which has no .sql file`);
    }
  } catch (e: any) {
    line(BAD, 'journal', `unreadable: ${e.message}`);
    problems.push(`the migration journal could not be read: ${e.message}`);
  }

  // ---- 4. database ---------------------------------------------------------
  section('database');
  const dbUrl = secretOrUndefined('DATABASE_URL');
  if (!dbUrl) { line(BAD, 'connection', 'DATABASE_URL not set'); }
  else {
    const sql = postgres(dbUrl, { max: 1, onnotice: () => {} });
    try {
      const tables = await sql<{ tablename: string }[]>`
        select tablename from pg_tables where schemaname='public'`;
      const recorded = await sql`select 1 from drizzle.__drizzle_migrations`.catch(() => []);
      // Parsed above, in its own section. Reading it here again is how a text
      // problem came to be reported as a database one.
      const pending = journalEntries.length - (recorded as unknown[]).length;

      line(OK, 'tables', String(tables.length));
      line(pending > 0 ? BAD : OK, 'migrations',
        `${(recorded as unknown[]).length} applied of ${journalEntries.length}${pending > 0 ? ` — ${pending} PENDING` : ''}`);
      if (pending > 0) problems.push(`${pending} migration(s) pending — run pnpm db:migrate`);

      // `drizzle-kit migrate` applies only entries NEWER than the last one it
      // applied, so a journal entry whose `when` is lower than an earlier
      // entry's is skipped — silently, while the command still reports
      // "migrations applied successfully". Hand-written journal entries make
      // this easy to hit: pick a timestamp from a sequence rather than a clock
      // and one parallel branch is enough to put you behind.
      const entries = journalEntries;
      const outOfOrder = entries.filter((e, i) => i > 0 && e.when <= entries[i - 1].when);
      if (outOfOrder.length) {
        line(BAD, 'migration order', `${outOfOrder.map((e) => e.tag).join(', ')} — timestamp not after the previous entry`);
        problems.push(
          `migration journal is out of order (${outOfOrder.map((e) => e.tag).join(', ')}). drizzle-kit applies only entries newer than the last applied, so these are SKIPPED while db:migrate still reports success. Raise their "when" above every earlier entry.`,
        );
      } else {
        line(OK, 'migration order', 'journal timestamps strictly increasing');
      }

      // Does the DATABASE actually have every column the CODE selects?
      //
      // `drizzle-kit push` mutates a database without writing a migration, so a
      // column can exist in schema.ts, exist on a developer's machine, and
      // exist in no migration at all — leaving any deployment built from
      // migrations without it. Drizzle's `select()` names every column
      // explicitly, so the first query against such a table fails outright with
      // `column "..." does not exist`.
      //
      // "12 of 12 migrations applied" is no defence: every migration ran
      // faithfully, and the missing columns were never in one. This compares
      // the code's own table definitions against information_schema, which is
      // the question that actually matters.
      // Cast rather than a type predicate: each pgTable has its own literal
      // generic type, so no single predicate is assignable to all of them.
      const declared = Object.values(schema).filter((t) => is(t, PgTable)) as unknown as PgTable[];
      const drift: string[] = [];
      for (const table of declared) {
        const name = getTableName(table);
        if (!tables.some((t) => t.tablename === name)) { drift.push(`${name} (table missing)`); continue; }
        const live = new Set(
          (await sql<{ column_name: string }[]>`
            select column_name from information_schema.columns where table_name = ${name}`)
            .map((r) => r.column_name),
        );
        const absent = Object.values(getTableColumns(table))
          .map((c) => c.name)
          .filter((c) => !live.has(c));
        if (absent.length) drift.push(`${name}.{${absent.join(', ')}}`);
      }
      line(drift.length ? BAD : OK, 'schema vs code', drift.length
        ? `${drift.length} table(s) missing columns the code selects — ${drift.join('; ')}`
        : `all ${declared.length} tables have every column the code selects`);
      if (drift.length) {
        problems.push(`schema drift: the database lacks columns declared in schema.ts (${drift.join('; ')}). Queries against those tables will 500. A migration adding them is missing — drizzle-kit push does not write one.`);
      }

      const [{ n: deals }] = await sql<{ n: number }[]>`select count(*)::int n from deals`;
      const [{ n: unenc }] = await sql<{ n: number }[]>`
        select count(*)::int n from deals where reference is not null and reference not like 'v1.%'`;
      line(unenc > 0 ? BAD : OK, 'encryption', `${deals} deal(s), ${unenc} with plaintext reference`);
      if (unenc > 0) problems.push(`${unenc} deal(s) not encrypted — run pnpm db:backfill`);

      const [{ n: escrows }] = await sql<{ n: number }[]>`
        select count(*)::int n from deals where escrow_contract_id is not null`;
      line(OK, 'provisioned escrows', `${escrows} — run pnpm escrow:audit to see which WASM each runs`);

      // The ancillary buffer moved into the escrow contract. Deals provisioned
      // before that keep drawing on the pooled BUFFER_ACCOUNT until they close,
      // so the pool key is required exactly as long as one of them is open —
      // and not a day longer. Reporting the live count is what tells an
      // operator when the key can finally be retired.
      const [{ n: pooled }] = await sql<{ n: number }[]>`
        select count(*)::int n from deals
        where escrow_contract_id is not null
          and buffer_location = 'POOLED'
          and completed_at is null`;
      // Documents pinned before the move are still retrievable by anyone who
      // knows the CID, from any gateway, permanently. Nothing can undo that, so
      // the count is reported rather than fixed — it tells an operator how much
      // history is on a public network and whether re-issuing those documents
      // under fresh keys is worth doing.
      const [{ n: publicDocs }] = await sql<{ n: number }[]>`
        select count(*)::int n from lc_presented_documents
        where storage_ref not like 'file:%' and storage_ref not like 's3:%'`;
      line(publicDocs > 0 ? WARN : OK, 'documents on public IPFS', publicDocs > 0
        ? `${publicDocs} pinned before the move — encrypted, but permanently retrievable by CID`
        : 'none — all ciphertext is in the private store');
      // Files from before each had a key of its own (drizzle/0048): while any is left, DOC_ENCRYPTION_KEY opens them all.
      const [{ n: sharedKeyDocs }] = await sql<{ n: number }[]>`
        select ((select count(*) from lc_presented_documents where wrapped_key is null)
          + (select count(*) from inspection_files where wrapped_key is null))::int n`;
      line(sharedKeyDocs > 0 ? WARN : OK, 'deal files under the shared key', sharedKeyDocs > 0
        ? `${sharedKeyDocs} stored before each file had its own key — DOC_ENCRYPTION_KEY opens them`
        : 'none — each file has its own key');

      // Address reuse is a public-ledger leak that database encryption does
      // nothing about: one address per party makes a trading house's whole book
      // linkable. Only deals provisioned AFTER the flag is set get per-deal
      // addresses — an existing contract's buyer and seller are immutable.
      const perDeal = (process.env.PER_DEAL_ADDRESSES ?? 'off').toLowerCase() === 'on';
      const [{ n: dealAddrs }] = await sql<{ n: number }[]>`
        select count(*)::int n from user_wallets where deal_id is not null`;
      line(perDeal ? OK : WARN, 'PER_DEAL_ADDRESSES', perDeal
        ? `on — ${dealAddrs} per-deal address(es) issued`
        : `off — every party reuses one address, so their deals are linkable on chain (${dealAddrs} per-deal address(es) exist)`);

      const poolKeySet = !!secretOrUndefined('BUFFER_ACCOUNT_SECRET');
      if (pooled === 0) {
        line(OK, 'pooled-buffer deals', poolKeySet
          ? 'none open — BUFFER_ACCOUNT_SECRET is no longer needed and can be retired'
          : 'none open — the pooled buffer is fully retired');
      } else {
        line(poolKeySet ? WARN : BAD, 'pooled-buffer deals',
          `${pooled} open on the legacy pooled buffer${poolKeySet ? '' : ' — BUFFER_ACCOUNT_SECRET NOT SET, their ancillary payments WILL FAIL'}`);
        if (!poolKeySet) {
          problems.push(`${pooled} open deal(s) still draw on BUFFER_ACCOUNT, but BUFFER_ACCOUNT_SECRET is not set`);
        }
      }
    } catch (e: any) {
      line(BAD, 'connection', e.message);
      problems.push('cannot reach the database: ' + e.message);
    } finally { await sql.end(); }
  }

  // ---- 4b. where encrypted documents are held -----------------------------
  section('document storage');
  const storage = describeStorage();
  line(storage.ready ? OK : BAD, `DOC_STORAGE=${storage.backend}`, storage.detail);
  if (!storage.ready) problems.push(`document storage is not usable: ${storage.detail}`);
  const docKey = secretOrUndefined('DOC_ENCRYPTION_KEY');
  line(docKey ? OK : BAD, 'DOC_ENCRYPTION_KEY', docKey ? '' : 'NOT SET — files stored before each had its own key cannot be read');
  if (!docKey) problems.push('DOC_ENCRYPTION_KEY is not set');

  const demoMint = (process.env.STELLAR_NETWORK_PASSPHRASE ?? '').includes('Test')
    && (process.env.DEMO_MINT ?? 'on').toLowerCase() !== 'off';
  line(demoMint ? WARN : OK, 'DEMO_MINT', demoMint
    ? 'on — any logged-in customer can mint test currency to their own wallet'
    : 'off — no browser-reachable minting');

  // ---- 5. MFA --------------------------------------------------------------
  section('authentication');
  const mode = process.env.MFA_ENFORCEMENT ?? 'grace';
  line(mode === 'on' ? OK : WARN, 'MFA_ENFORCEMENT', mode === 'on'
    ? 'operators must use WebAuthn'
    : `${mode} — a second factor is not required yet`);

  // Every rate limiter keys on req.ip. Behind a reverse proxy without
  // TRUST_PROXY_HOPS that is the proxy's address for every request on earth,
  // so login, signup and MFA verification share ONE bucket globally — and a
  // stranger can lock every user out of second-factor verification by burning
  // ten attempts.
  const hops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
  const prod = process.env.NODE_ENV === 'production';
  line(hops > 0 ? OK : prod ? BAD : WARN, 'TRUST_PROXY_HOPS', hops > 0
    ? `${hops} — rate limits key on the client address the proxy observed`
    : prod
      ? '0 — if this service sits behind a proxy, EVERY rate limit is one global bucket'
      : '0 — correct for a directly-reached service');
  if (hops === 0 && prod) {
    problems.push('TRUST_PROXY_HOPS=0 in production — if a reverse proxy fronts this service, all rate limiting is global and MFA verification can be locked out by anyone');
  }

  // Step-up applies to whoever CAN satisfy it under `grace`, so it goes live
  // for an operator the moment they enroll rather than waiting on a flag.
  const stepUp = process.env.STEP_UP_ENFORCEMENT ?? 'grace';
  line(stepUp === 'off' ? WARN : OK, 'STEP_UP_ENFORCEMENT', stepUp === 'on'
    ? 'money movement always requires a fresh assertion'
    : stepUp === 'grace'
      ? 'grace — required of anyone holding a security key; skips are audited'
      : 'off — money-moving endpoints demand no fresh assertion');
  if (stepUp === 'off') problems.push('STEP_UP_ENFORCEMENT=off — releases, refunds and withdrawals need no fresh authentication');

  // WebAuthn credentials are bound to the RP ID they were registered against
  // and the browser will not release them to any other, so an unset or wrong
  // RP ID does not fail loudly — it produces credentials that stop working the
  // moment the service is reached by its real hostname. Under `on` that is a
  // lockout of both institutions of the release quorum at once.
  const rp = process.env.WEBAUTHN_RP_ID
    ?? (() => { try { return new URL(process.env.APP_ORIGIN ?? '').hostname; } catch { return ''; } })();
  const origins = (process.env.ALLOWED_ORIGINS ?? process.env.APP_ORIGIN ?? '')
    .split(',').map((s) => s.trim()).filter(Boolean);

  if (!rp || !origins.length) {
    line(mode === 'on' ? BAD : WARN, 'WebAuthn RP', 'NOT CONFIGURED — set WEBAUTHN_RP_ID or APP_ORIGIN');
    if (mode === 'on') {
      problems.push('MFA_ENFORCEMENT=on but WebAuthn has no relying party configured — operators cannot log in');
    }
  } else {
    // A credential only works if the RP ID is a registrable suffix of the
    // origin the page was served from. Disagreement here is silent at
    // registration and fatal at login.
    const mismatched = origins.filter((o) => {
      try { const h = new URL(o).hostname; return h !== rp && !h.endsWith(`.${rp}`); } catch { return true; }
    });
    line(mismatched.length ? BAD : OK, 'WebAuthn RP', mismatched.length
      ? `${rp} — does not cover ${mismatched.join(', ')}`
      : `${rp} — covers ${origins.length} origin(s)`);
    if (mismatched.length) {
      problems.push(`WEBAUTHN_RP_ID "${rp}" is not a suffix of ${mismatched.join(', ')} — assertions from those origins will be rejected`);
    }
  }

  // ---- key vault -----------------------------------------------------------
  section('key vault');

  // Share splitting and vault recovery both route through @securex/core, which
  // is a path link to a sibling repo rather than a published package. When it
  // is missing nothing fails until a user tries to create a vault — in their
  // browser, at the worst possible moment — and the failure reads like a bug
  // in the app rather than a missing checkout on the host.
  try {
    require.resolve('@securex/core');
    line(OK, '@securex/core', 'resolves');
  } catch {
    line(BAD, '@securex/core',
      'does not resolve — it is a link: dependency on the private blockchain repo');
    problems.push('@securex/core does not resolve: vault creation and recovery will fail at runtime');
  }

  // One share, not two. The platform used to hold two of the three, which meant
  // two colluding admins could reconstruct any user's vault silently.
  const platformHolder = process.env.VAULT_HOLDER_PLATFORM_PUBKEY;
  if (platformHolder) {
    line(OK, 'VAULT_HOLDER_PLATFORM_PUBKEY', `${platformHolder.slice(0, 12)}…`);
  } else {
    line(BAD, 'VAULT_HOLDER_PLATFORM_PUBKEY', 'NOT SET — /v1/vault/holders will answer 503');
    problems.push('VAULT_HOLDER_PLATFORM_PUBKEY is not set: no user can create a vault');
  }
  // The ML-KEM-768 layer on every share. Without it /v1/vault/holders answers 503 and no vault can be created.
  const platformKem = platformKemPublicKey();
  if (platformKem.ok) {
    line(OK, 'VAULT_HOLDER_PLATFORM_KEM_PUBKEY', `ML-KEM-768, ${platformKem.key.slice(0, 12)}…`);
  } else {
    line(BAD, 'VAULT_HOLDER_PLATFORM_KEM_PUBKEY', `${platformKem.error.slice(0, 120)} — /v1/vault/holders will answer 503`);
    problems.push('VAULT_HOLDER_PLATFORM_KEM_PUBKEY is not set or invalid: no user can create a vault');
  }
  // The served public keys must be the ones the platform's secrets derive. A key copied from another environment, or
  // a seed regenerated after a lost entry, seals every new vault's platform share to a key nobody holds, and only a
  // recovery would notice.
  const holderPriv = secretOrUndefined('VAULT_HOLDER_PLATFORM_PRIVKEY');
  if (platformHolder && holderPriv) {
    let derived = '';
    try { derived = new ethers.Wallet(holderPriv.trim()).signingKey.compressedPublicKey; } catch { /* reported below */ }
    if (derived.toLowerCase() === platformHolder.trim().toLowerCase()) {
      line(OK, 'vault holder ECIES pair', 'VAULT_HOLDER_PLATFORM_PRIVKEY derives the served public key');
    } else {
      line(BAD, 'vault holder ECIES pair', 'VAULT_HOLDER_PLATFORM_PRIVKEY does not derive VAULT_HOLDER_PLATFORM_PUBKEY');
      problems.push('the served vault holder public key is not the private key\'s: platform shares are sealed to a key nobody holds');
    }
  } else if (platformHolder) {
    line(WARN, 'vault holder ECIES pair', 'VAULT_HOLDER_PLATFORM_PRIVKEY not readable here: pair not checked');
  }
  const kemSeed = secretOrUndefined('VAULT_HOLDER_PLATFORM_KEM_SEED');
  if (platformKem.ok && kemSeed) {
    const same = await platformKemMatchesSeed(platformKem.key, kemSeed).catch(() => false);
    if (same) {
      line(OK, 'vault holder ML-KEM pair', 'VAULT_HOLDER_PLATFORM_KEM_SEED derives the served public key');
    } else {
      line(BAD, 'vault holder ML-KEM pair', 'VAULT_HOLDER_PLATFORM_KEM_SEED does not derive VAULT_HOLDER_PLATFORM_KEM_PUBKEY');
      problems.push('the served ML-KEM vault holder key is not the seed\'s: platform shares are sealed to a key nobody holds');
    }
  } else if (platformKem.ok) {
    line(WARN, 'vault holder ML-KEM pair', 'VAULT_HOLDER_PLATFORM_KEM_SEED not readable here: pair not checked');
  }
  // Which custody mode this host runs, said plainly. Under `platform` the
  // escrow's 2-of-3 is a database rule rather than a chain rule, and that is
  // worth seeing on every checkup rather than inferring from an unset variable.
  const custody = (process.env.PARTY_CUSTODY ?? 'platform').trim().toLowerCase();
  if (custody === 'platform') {
    line(WARN, 'PARTY_CUSTODY', 'platform — PLATFORM_SIGNER signs for buyer and seller, '
      + 'so the escrow 2-of-3 is enforced by this application and not by the chain');
  } else if (custody === 'vault') {
    // NOT "ok". `resolvePartyAddress` will hand the escrow an address the
    // counterparty derived from their own vault -- and the signing path has
    // not been inverted to match: release.orchestrator still passes
    // PLATFORM_SIGNER to authorizeEntry for the party seats. The platform
    // cannot produce a signature for an address it does not hold the key to,
    // so a deal provisioned in this mode is funded and then unmovable.
    //
    // Reported BAD rather than WARN because the failure is silent at the
    // moment it is caused and total at the moment it is discovered: the deal
    // activates, takes the buyer's money, and cannot be released or refunded.
    // A health check that says "ok" here is worse than no check at all.
    line(BAD, 'PARTY_CUSTODY',
      'vault — parties hold their own keys, but release.orchestrator still signs '
      + 'party seats with PLATFORM_SIGNER. Deals created in this mode CANNOT BE '
      + 'RELEASED OR REFUNDED. Do not run this until the signing path is inverted.');
    problems.push(
      'PARTY_CUSTODY is "vault" while the signing path still uses PLATFORM_SIGNER '
      + 'for party seats: any deal created will be unreleasable',
    );
  } else {
    line(BAD, 'PARTY_CUSTODY', `unrecognised value ${JSON.stringify(custody)} — the service refuses to start`);
    problems.push(`PARTY_CUSTODY is ${JSON.stringify(custody)}, not "platform" or "vault"`);
  }

  for (const stale of ['VAULT_HOLDER_A_PUBKEY', 'VAULT_HOLDER_B_PUBKEY', 'VAULT_HOLDER_A_PRIVKEY', 'VAULT_HOLDER_B_PRIVKEY']) {
    // Left set, these look like a configured deployment while nothing reads
    // them. The A/B pair was the two platform shares.
    if (process.env[stale]) {
      line(WARN, stale, 'set but no longer read — the holders are user/device/platform now');
    }
  }

  // ---- verdict -------------------------------------------------------------
  section('verdict');
  if (!problems.length) {
    console.log('  Nothing to fix on this host.\n');
  } else {
    for (const p of problems) console.log(`  - ${p}`);
    console.log('');
    process.exitCode = 1;
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
