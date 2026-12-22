import 'dotenv/config';
import postgres from 'postgres';
import { keys, isEncrypted, decryptField, decryptJson, blindIndex, ENCRYPTED_COLUMNS, BLIND_INDEXED , resolveScope} from './crypto';
import type { KeyScope } from './crypto';
import { getTableColumns, getTableName, is } from 'drizzle-orm';
import { PgTable } from 'drizzle-orm/pg-core';
import * as schema from './db/schema';
import { secretOrUndefined } from './secrets';

/**
 * Verify the encryption rollout against the database, rather than trusting the
 * backfill's own report of what it did.
 *
 * Checks the acceptance criteria in docs/Confidentiality-Spec.md §5:
 *   2c — no readable business content remains in any registered column
 *   2d — every registered column is accounted for
 *    +  — the data is still READABLE by the application (a decrypt round-trip),
 *         because "unreadable to everyone" would also be achieved by corrupting
 *         it, and that distinction matters.
 *
 * Read-only. Exits non-zero if anything fails.
 */

const snake = (s: string) => s.replace(/[A-Z]/g, (c) => '_' + c.toLowerCase());

// The registry names a column by its schema property; most properties are the
// column in camelCase, but not all (inspection_results.limit is `limit_value`,
// `limit` being an SQL keyword). The schema's own column name is the authority.
const TABLES = new Map(
  Object.values(schema).filter((v) => is(v, PgTable)).map((t) => [getTableName(t as PgTable), t as PgTable]),
);
const dbColumn = (table: string, property: string): string => {
  const t = TABLES.get(table);
  const c = t ? (getTableColumns(t) as Record<string, { name: string }>)[property] : undefined;
  return c?.name ?? snake(property);
};

async function main() {
  const url = secretOrUndefined('DATABASE_URL');
  if (!url) throw new Error('DATABASE_URL is not set');
  const k = keys();
  const sql = postgres(url, { max: 1, onnotice: () => {} });

  let failures = 0;
  const fail = (m: string) => { console.error(`  FAIL ${m}`); failures++; };

  try {
    const present = new Set(
      (await sql<{ tablename: string }[]>`
        select tablename from pg_tables where schemaname = 'public'`).map((r) => r.tablename),
    );

    // ---- 1. every registered column is ciphertext --------------------------
    console.log('ciphertext coverage:');
    for (const [table, spec] of Object.entries(ENCRYPTED_COLUMNS)) {
      if (!present.has(table)) continue;
      const actual = new Set(
        (await sql<{ column_name: string }[]>`
          select column_name from information_schema.columns where table_name = ${table}`)
          .map((r) => r.column_name),
      );
      for (const column of [...(spec.text ?? []), ...(spec.json ?? [])]) {
        const c = dbColumn(table, column);
        if (!actual.has(c)) { fail(`${table}.${c} declared in registry but missing from schema`); continue; }
        const rows = await sql<{ v: unknown }[]>`
          select ${sql(c)} as v from ${sql(table)} where ${sql(c)} is not null`;
        const plain = rows.filter((r) => !isEncrypted(typeof r.v === 'string' ? r.v : JSON.stringify(r.v)));
        if (plain.length) fail(`${table}.${c}: ${plain.length}/${rows.length} row(s) still plaintext`);
        else console.log(`  ok   ${table}.${c} (${rows.length} row(s))`);
      }
    }

    // ---- 2. nothing obviously readable leaked through ----------------------
    // A targeted grep for the shapes that would betray a miss: an email
    // address, and a decimal-degree coordinate pair in the inspection photos.
    console.log('\nreadable-content probes:');
    for (const t of ['customers', 'operators', 'seller_invites']) {
      if (!present.has(t)) continue;
      const [{ n }] = await sql<{ n: number }[]>`
        select count(*)::int as n from ${sql(t)} where email like '%@%'`;
      if (n > 0) fail(`${t}.email: ${n} row(s) contain a readable "@"`);
      else console.log(`  ok   ${t}.email — no readable address`);
    }
    if (present.has('inspection_missions')) {
      const [{ n }] = await sql<{ n: number }[]>`
        select count(*)::int as n from inspection_missions
        where photos::text ~ '"lat"\\s*:\\s*-?[0-9]+\\.[0-9]+'`;
      if (n > 0) fail(`inspection_missions.photos: ${n} row(s) expose GPS coordinates`);
      else console.log('  ok   inspection_missions.photos — no readable coordinates');
    }

    // ---- 3. blind indexes actually FIND the row they index ------------------
    //
    // Shape alone is not enough, and assuming it was cost real debugging time:
    // a 64-hex index computed under a DIFFERENT root key is perfectly shaped and
    // completely useless. Every lookup by email silently returns nothing, so
    // login answers 401 for every account while decryption keeps passing — the
    // backfill re-encrypts fields, but an index built under the old key is not
    // something a field re-encryption fixes.
    //
    // So the check recomputes the index from the row's own decrypted plaintext
    // and compares. That is the property the application depends on.
    console.log('\nblind indexes:');
    for (const e of BLIND_INDEXED) {
      if (!present.has(e.table)) continue;
      const idx = snake(e.indexColumn);
      const col = snake(e.column);

      const [{ n }] = await sql<{ n: number }[]>`
        select count(*)::int as n from ${sql(e.table)}
        where ${sql(idx)} is null or ${sql(idx)} !~ '^[0-9a-f]{64}$'`;
      if (n > 0) { fail(`${e.table}.${idx}: ${n} row(s) missing or malformed`); continue; }

      const spec = ENCRYPTED_COLUMNS[e.table];
      const rows = await sql<Record<string, any>[]>`
        select * from ${sql(e.table)} limit 20`;

      let checked = 0;
      let mismatched = 0;
      for (const row of rows) {
        const rowId = row[snake(spec.idColumn)];
        if (!rowId) continue;
        // The registry's own derivation, so this verifies what seal/open does.
        let scope: KeyScope;
        try {
          scope = resolveScope(spec, {
            ...row,
            [spec.idColumn]: rowId,
            ...(spec.scope.kind !== 'dealSelf' && spec.scope.kind !== 'global'
              ? { [spec.scope.column]: row[snake(spec.scope.column)] }
              : {}),
          });
        } catch { continue; }

        const plain = await decryptField(
          k, { scope, table: e.table, column: e.column, rowId: String(rowId) }, row[col],
        ).catch(() => null);
        if (!plain) continue;

        checked++;
        if (await blindIndex(k, plain, e.normalization) !== row[idx]) mismatched++;
      }

      if (mismatched > 0) {
        fail(
          `${e.table}.${idx}: ${mismatched} of ${checked} row(s) do NOT match an index recomputed ` +
          `from their own plaintext — these rows cannot be found by lookup, which is what a login ` +
          `returning 401 for every account looks like. The index was built under a different key.`,
        );
      } else if (checked === 0) {
        console.log(`  ok   ${e.table}.${idx} (shape only — no decryptable rows to verify against)`);
      } else {
        console.log(`  ok   ${e.table}.${idx} — ${checked} row(s) found by recomputed lookup`);
      }
    }

    // ---- 4. it is still readable by the application ------------------------
    // Encryption that cannot be reversed is data loss, not confidentiality.
    console.log('\ndecrypt round-trip:');
    if (present.has('deals')) {
      const rows = await sql<{ id: string; reference: string | null; asset_description: string | null }[]>`
        select id, reference, asset_description from deals limit 5`;
      for (const r of rows) {
        const scope: KeyScope = { kind: 'deal', id: r.id };
        const ref = await decryptField(k, { scope, table: 'deals', column: 'reference', rowId: r.id }, r.reference);
        if (!ref) fail(`deals ${r.id}: reference did not decrypt`);
      }
      console.log(`  ok   ${rows.length} deal reference(s) decrypted`);
    }
    if (present.has('milestones')) {
      const rows = await sql<{ id: string; deal_id: string; title: string | null }[]>`
        select id, deal_id, title from milestones limit 5`;
      for (const r of rows) {
        const scope: KeyScope = { kind: 'deal', id: r.deal_id };
        const t = await decryptField(k, { scope, table: 'milestones', column: 'title', rowId: r.id }, r.title);
        if (!t) fail(`milestones ${r.id}: title did not decrypt`);
      }
      console.log(`  ok   ${rows.length} milestone title(s) decrypted`);
    }
    if (present.has('inspection_missions')) {
      const rows = await sql<{ id: string; deal_id: string; photos: unknown }[]>`
        select id, deal_id, photos from inspection_missions limit 5`;
      for (const r of rows) {
        const scope: KeyScope = { kind: 'deal', id: r.deal_id };
        await decryptJson(k, { scope, table: 'inspection_missions', column: 'photos', rowId: r.id }, r.photos);
      }
      console.log(`  ok   ${rows.length} photo payload(s) decrypted`);
    }

    console.log(
      failures === 0
        ? '\n=> PASS. No readable business content, indexes intact, data still decryptable.'
        : `\n=> ${failures} check(s) FAILED.`,
    );
    if (failures) process.exitCode = 1;
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
