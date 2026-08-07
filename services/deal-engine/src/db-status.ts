import 'dotenv/config';
import postgres from 'postgres';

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
  const url = process.env.DATABASE_URL;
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

    // The encryption cutover cannot apply over rows that predate it.
    const hasBidx = tables.some((t) => t.tablename === 'deals')
      && (await sql`select 1 from information_schema.columns
                    where table_name = 'deals' and column_name = 'reference_bidx'`).length > 0;
    console.log(`\ndeals.reference_bidx present: ${hasBidx}`);
    console.log(
      recorded.length === 0 && tables.length > 0
        ? '\n=> Schema exists but NO migrations are recorded: this database was built by\n' +
          '   `drizzle-kit push`. `drizzle-kit migrate` will try to replay 0000 and fail.\n' +
          '   With disposable data, drop and rebuild from migrations (see db:reset).'
        : '\n=> Ledger and schema look consistent.',
    );
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
