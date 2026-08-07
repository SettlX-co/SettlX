import 'dotenv/config';
import postgres from 'postgres';
import { keys, isEncrypted, decryptField, decryptJson, ENCRYPTED_COLUMNS, BLIND_INDEXED } from './crypto';
import type { KeyScope } from './crypto';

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

async function main() {
  const url = process.env.DATABASE_URL;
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
        const c = snake(column);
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

    // ---- 3. blind indexes are populated and shaped correctly ---------------
    console.log('\nblind indexes:');
    for (const e of BLIND_INDEXED) {
      if (!present.has(e.table)) continue;
      const idx = snake(e.indexColumn);
      const [{ n }] = await sql<{ n: number }[]>`
        select count(*)::int as n from ${sql(e.table)}
        where ${sql(idx)} is null or ${sql(idx)} !~ '^[0-9a-f]{64}$'`;
      if (n > 0) fail(`${e.table}.${idx}: ${n} row(s) missing or malformed`);
      else console.log(`  ok   ${e.table}.${idx}`);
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
