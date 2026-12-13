import 'dotenv/config';
import postgres from 'postgres';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { secretOrUndefined } from './secrets';

/**
 * Marks the committed migrations as already-applied in drizzle's bookkeeping table.
 *
 * Needed when a database's schema was created by `drizzle-kit push` (or restored from
 * a dump of such a database) rather than by `db:migrate`. In that case
 * drizzle.__drizzle_migrations is empty, so the next `db:migrate` tries to replay
 * 0000 and dies on already-existing tables.
 *
 * Hashes are sha256 over each .sql file's raw bytes, so this MUST run on the machine
 * whose checkout the database matches — a Windows checkout with CRLF line endings
 * produces different hashes than a Linux one with LF.
 *
 * Idempotent: only inserts hashes that aren't already recorded. It does NOT verify
 * that the live schema actually matches those migrations — run it only when you know
 * the schema is current.
 */
async function main() {
  const url = secretOrUndefined('DATABASE_URL');
  if (!url) { console.error('DATABASE_URL is not set'); process.exit(1); }

  const migrations = readMigrationFiles({ migrationsFolder: './drizzle' });
  if (migrations.length === 0) { console.error('no migrations found in ./drizzle'); process.exit(1); }

  const sql = postgres(url, { max: 1 });

  await sql`CREATE SCHEMA IF NOT EXISTS drizzle`;
  await sql`
    CREATE TABLE IF NOT EXISTS drizzle.__drizzle_migrations (
      id SERIAL PRIMARY KEY,
      hash text NOT NULL,
      created_at bigint
    )`;

  const existing = await sql`select hash from drizzle.__drizzle_migrations`;
  const known = new Set(existing.map((r) => r.hash as string));

  let inserted = 0;
  for (const m of migrations) {
    if (known.has(m.hash)) {
      console.log(`already recorded: ${m.hash.slice(0, 12)}…`);
      continue;
    }
    await sql`
      insert into drizzle.__drizzle_migrations (hash, created_at)
      values (${m.hash}, ${m.folderMillis})`;
    console.log(`recorded: ${m.hash.slice(0, 12)}…  (when=${m.folderMillis})`);
    inserted++;
  }

  const total = await sql`select count(*)::int as n from drizzle.__drizzle_migrations`;
  console.log(`\n${inserted} row(s) inserted; ${total[0].n} migration(s) now recorded.`);
  await sql.end();
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
