import 'dotenv/config';
import postgres from 'postgres';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { secretOrUndefined } from './secrets';

/**
 * Read-only diagnostic: what does the database actually contain, and does its
 * migration ledger agree with the files in drizzle/?
 *
 * Exists because a schema created by `drizzle-kit push` has the tables but an
 * empty `drizzle.__drizzle_migrations`, so `drizzle-kit migrate` then tries to
 * replay 0000 (bare CREATE TABLE, no IF NOT EXISTS) and fails. The symptom is
 * an opaque "applying migrations..." followed by exit 1.
 */
async function main() {
  const url = secretOrUndefined('DATABASE_URL');
  if (!url) throw new Error('DATABASE_URL is not set');
  const sql = postgres(url, { max: 1, onnotice: () => {} });

  try {
    const tables = await sql<{ tablename: string }[]>`
      select tablename from pg_tables where schemaname = 'public' order by tablename`;
    console.log(`\ntables in public: ${tables.length}`);
    console.log(tables.length ? '  ' + tables.map((t) => t.tablename).join(', ') : '  (none)');

    let recorded: Array<{ hash: string; created_at: string }> = [];
    try {
      recorded = await sql`
        select hash, created_at from drizzle.__drizzle_migrations order by created_at`;
    } catch {
      console.log('\nmigration ledger: drizzle.__drizzle_migrations does not exist');
    }
    console.log(`\nmigrations recorded: ${recorded.length}`);
    for (const r of recorded) {
      const at = Number(r.created_at);
      console.log(`  ${Number.isFinite(at) ? new Date(at).toISOString() : r.created_at}  ${String(r.hash).slice(0, 12)}`);
    }

    // Row counts for the tables that matter, so "is this really just seed data?"
    // is answered with a number rather than a memory.
    const counts: Array<[string, number]> = [];
    for (const t of ['deals', 'milestones', 'customers', 'operators', 'contacts', 'audit_events', 'inspection_missions']) {
      if (!tables.some((x) => x.tablename === t)) continue;
      const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from ${sql(t)}`;
      counts.push([t, n]);
    }
    if (counts.length) {
      console.log('\nrow counts:');
      for (const [t, n] of counts) console.log(`  ${t.padEnd(20)} ${n}`);
    }

    // Compare the ledger against the migration files actually on disk, rather
    // than just reporting a count — "3 recorded" looks fine until you know
    // there are 7 files.
    const journal = JSON.parse(
      readFileSync(join(__dirname, '..', 'drizzle', 'meta', '_journal.json'), 'utf8'),
    ) as { entries: Array<{ tag: string }> };
    const pending = journal.entries.length - recorded.length;
    console.log(`\nmigration files on disk: ${journal.entries.length}`);
    if (pending > 0) {
      console.log(`PENDING (${pending}):`);
      for (const e of journal.entries.slice(recorded.length)) console.log(`  ${e.tag}`);
    }

    // Encryption rollout markers.
    const col = async (table: string, column: string) =>
      (await sql`select 1 from information_schema.columns
                 where table_name = ${table} and column_name = ${column}`).length > 0;
    const hasBidx = await col('deals', 'reference_bidx');
    const hasLedger = tables.some((t) => t.tablename === 'buffer_ledger');
    const hasToken = await col('seller_invites', 'token');

    let unindexed = 0;
    if (hasBidx) {
      const [{ n }] = await sql<{ n: number }[]>`
        select count(*)::int as n from deals where reference_bidx is null`;
      unindexed = n;
    }

    console.log('\nencryption rollout:');
    console.log(`  buffer_ledger table        ${hasLedger ? 'yes' : 'no  (0003 not applied)'}`);
    console.log(`  deals.reference_bidx       ${hasBidx ? 'yes' : 'no  (0005 not applied)'}`);
    console.log(`  deals lacking an index     ${hasBidx ? unindexed : 'n/a'}`);
    console.log(`  plaintext invite token     ${hasToken ? 'STILL PRESENT (backfill not enforced)' : 'dropped'}`);

    if (pending > 0) {
      console.log(
        '\n=> Migrations are pending. drizzle-kit applies them as ONE transaction,\n' +
        '   so any failure rolls the whole batch back and the ledger stays put.\n' +
        '   Order: pnpm db:migrate, then pnpm db:backfill.',
      );
    } else if (hasBidx && unindexed > 0) {
      console.log(
        `\n=> ${unindexed} deal(s) have no blind index and cannot be found by lookup.\n` +
        '   Run: pnpm db:backfill',
      );
    } else if (recorded.length === 0 && tables.length > 0) {
      console.log(
        '\n=> Schema exists but NO migrations are recorded: built by `drizzle-kit push`.\n' +
        '   `drizzle-kit migrate` will try to replay 0000 and fail.',
      );
    } else {
      console.log('\n=> Ledger, schema and encryption rollout all look consistent.');
    }
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
