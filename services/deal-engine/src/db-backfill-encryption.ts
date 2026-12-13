import 'dotenv/config';
import postgres from 'postgres';
import { keys, blindIndex, tokenDigest, encryptField, encryptJson, isEncrypted, ENCRYPTED_COLUMNS, BLIND_INDEXED , resolveScope} from './crypto';
import type { KeyScope } from './crypto';
import { secretOrUndefined } from './secrets';

/**
 * Encrypt existing rows in place, then enforce encryption at the schema level.
 * See docs/Confidentiality-Spec.md §3c.
 *
 * Run AFTER `pnpm db:migrate` has applied through 0006:
 *
 *   pnpm db:migrate && pnpm db:backfill
 *
 * Why this is a script and not a migration: the enforcement it ends with
 * (NOT NULL on the blind-index columns, dropping the plaintext invite token)
 * cannot run in the same transaction as the migrations that create those
 * columns, because every pre-existing row would still be NULL at that point.
 * drizzle-kit applies all pending migrations as ONE transaction, so a failure
 * there rolls the whole batch back — which is exactly what happened when the
 * enforcement lived in 0006.
 *
 * Idempotent: already-encrypted values are recognised by their `v1.` prefix and
 * skipped, so re-running is safe and resumes where an interrupted run stopped.
 */

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());

async function main() {
  const url = secretOrUndefined('DATABASE_URL');
  if (!url) throw new Error('DATABASE_URL is not set');
  const k = keys(); // throws early if DATA_ROOT_KEY is unset
  const sql = postgres(url, { max: 1, onnotice: () => {} });

  const dryRun = process.argv.includes('--dry-run');
  if (dryRun) console.log('DRY RUN — no writes\n');

  try {
    const present = new Set(
      (await sql<{ tablename: string }[]>`
        select tablename from pg_tables where schemaname = 'public'`).map((r) => r.tablename),
    );

    // ---- 1. blind indexes -------------------------------------------------
    // Computed from the PLAINTEXT, so this must happen before the column is
    // encrypted. Ordering matters: index first, then encrypt.
    for (const entry of BLIND_INDEXED) {
      if (!present.has(entry.table)) continue;
      const col = snake(entry.column);
      const idxCol = snake(entry.indexColumn);
      const rows = await sql`
        select id, ${sql(col)} as value from ${sql(entry.table)} where ${sql(idxCol)} is null`;
      let n = 0;
      for (const row of rows) {
        if (row.value == null || isEncrypted(String(row.value))) continue;
        const idx = await blindIndex(k, String(row.value), entry.normalization);
        if (!dryRun) {
          await sql`update ${sql(entry.table)} set ${sql(idxCol)} = ${idx} where id = ${row.id}`;
        }
        n++;
      }
      if (rows.length) console.log(`  ${entry.table}.${idxCol}: indexed ${n}/${rows.length}`);
    }

    // ---- 2. invite token digests -----------------------------------------
    // Derivable only while the plaintext token still exists, so this must run
    // before 0007's DROP COLUMN below.
    if (present.has('seller_invites')) {
      const hasToken = (await sql`
        select 1 from information_schema.columns
        where table_name = 'seller_invites' and column_name = 'token'`).length > 0;
      if (hasToken) {
        const rows = await sql<{ id: string; token: string | null }[]>`
          select id, token from seller_invites where token_digest is null and token is not null`;
        for (const row of rows) {
          const d = await tokenDigest(k, row.token!);
          if (!dryRun) await sql`update seller_invites set token_digest = ${d} where id = ${row.id}`;
        }
        if (rows.length) console.log(`  seller_invites.token_digest: computed ${rows.length}`);
      }
    }

    // ---- 3. content columns ----------------------------------------------
    for (const [table, spec] of Object.entries(ENCRYPTED_COLUMNS)) {
      if (!present.has(table)) continue;

      // `dealOrGlobal` (audit_events) needs its scope column selected too —
      // omitting it here meant every row resolved to `global` scope
      // regardless of its actual dealId, which would have sealed every
      // deal-scoped audit event under the wrong key.
      const scopeColKey: string | null =
        spec.scope.kind === 'deal' || spec.scope.kind === 'user' || spec.scope.kind === 'dealOrGlobal'
          ? spec.scope.column
          : null;
      const scopeCol = scopeColKey ? snake(scopeColKey) : null;
      const idCol = snake(spec.idColumn);
      const cols = [...(spec.text ?? []), ...(spec.json ?? [])];

      // Only select columns the table actually has — the registry may run ahead
      // of the schema for tables not yet wired up.
      const actual = new Set(
        (await sql<{ column_name: string }[]>`
          select column_name from information_schema.columns where table_name = ${table}`)
          .map((r) => r.column_name),
      );
      // A registry entry naming a scope column the table does not have is a
      // configuration error, not a row-level one. Skip loudly rather than
      // aborting the run — stopping here would leave earlier tables encrypted
      // and later ones untouched, which is worse than an incomplete pass that
      // reports itself and can be re-run.
      if (scopeCol && !actual.has(scopeCol)) {
        console.error(`  ! ${table}: no "${scopeCol}" column — cannot derive key scope, SKIPPED`);
        process.exitCode = 1;
        continue;
      }
      if (!actual.has(idCol)) {
        console.error(`  ! ${table}: no "${idCol}" column — cannot bind AAD, SKIPPED`);
        process.exitCode = 1;
        continue;
      }

      const usable = cols.filter((c) => actual.has(snake(c)));
      if (!usable.length) continue;

      const selectCols = [idCol, ...(scopeCol ? [scopeCol] : []), ...usable.map(snake)];
      const rows = await sql`select ${sql(selectCols)} from ${sql(table)}`;

      let changed = 0;
      for (const row of rows) {
        const rowId = String(row[idCol]);
        // `row` is keyed by the raw (snake_case) SQL column names postgres.js
        // returns, but resolveScope — and the registry's ScopeSource.column —
        // expect the camelCase field name. Reading `row.dealId` off a row that
        // only has `row.deal_id` silently returned undefined, which
        // resolveScope's 'deal' case treats as "row has no dealId" and
        // throws — aborting the whole run on the first deal-scoped table with
        // any rows. Built explicitly here instead of spreading `row` as-is.
        const scopeRow: Record<string, unknown> = { [spec.idColumn]: rowId };
        if (scopeColKey && scopeCol) scopeRow[scopeColKey] = row[scopeCol];
        const scope: KeyScope = resolveScope(spec, scopeRow);

        // A row whose scope column is null cannot be keyed; leave it and
        // report — except `dealOrGlobal`, where a null scope column is a
        // legitimate value (a platform-level event with no deal), not an
        // error: resolveScope already maps it to the `global` scope above.
        if (spec.scope.kind !== 'global' && spec.scope.kind !== 'dealSelf' && spec.scope.kind !== 'dealOrGlobal' && !row[scopeCol!]) {
          console.warn(`  ! ${table} ${rowId}: no ${scopeCol}, skipped`);
          continue;
        }

        const patch: Record<string, string | null> = {};
        for (const column of usable) {
          const dbCol = snake(column);
          const current = row[dbCol];
          if (current == null) continue;
          if (typeof current === 'string' && isEncrypted(current)) continue; // already done
          const ctx = { scope, table, column, rowId };
          patch[dbCol] = (spec.json ?? []).includes(column)
            ? await encryptJson(k, ctx, current)
            : await encryptField(k, ctx, String(current));
        }
        if (!Object.keys(patch).length) continue;
        if (!dryRun) await sql`update ${sql(table)} set ${sql(patch)} where ${sql(idCol)} = ${row[idCol]}`;
        changed++;
      }
      if (changed) console.log(`  ${table}: encrypted ${changed}/${rows.length} row(s)`);
    }

    if (dryRun) {
      console.log('\ndry run complete — nothing written, nothing enforced');
      return;
    }

    // ---- 4. enforce -------------------------------------------------------
    // Deliberately last, and deliberately here rather than in a migration: it
    // can only succeed once every row above has been given an index.
    console.log('\nenforcing…');
    const stmts: Array<[string, string]> = [
      ['operators.email_bidx',       `alter table "operators" alter column "email_bidx" set not null`],
      ['customers.email_bidx',       `alter table "customers" alter column "email_bidx" set not null`],
      ['contacts.name_bidx',         `alter table "contacts" alter column "name_bidx" set not null`],
      ['deals.reference_bidx',       `alter table "deals" alter column "reference_bidx" set not null`],
      ['seller_invites token_digest',`alter table "seller_invites" alter column "token_digest" set not null`],
      ['seller_invites drop token',  `alter table "seller_invites" drop constraint if exists "seller_invites_has_identifier"`],
      ['seller_invites drop token',  `alter table "seller_invites" drop column if exists "token"`],
    ];
    for (const [label, stmt] of stmts) {
      try {
        await sql.unsafe(stmt);
        console.log(`  ok   ${label}`);
      } catch (e: any) {
        // Reported, not swallowed: a NOT NULL failure here means some row was
        // not covered above, and that row would be unreachable by login/lookup.
        console.error(`  FAIL ${label}: ${e.message}`);
        console.error('       -> a row is still missing its blind index. Fix it before enforcing.');
        process.exitCode = 1;
      }
    }
    console.log('\ndone. verify with: pnpm db:status');
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
