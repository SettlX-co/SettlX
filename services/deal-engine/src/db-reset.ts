import 'dotenv/config';
import postgres from 'postgres';
import { secretOrUndefined } from './secrets';

/**
 * DESTRUCTIVE. Drops the `public` and `drizzle` schemas so the database can be
 * rebuilt from the migration files.
 *
 * Needed because the live schema was created by `drizzle-kit push` rather than
 * by migrations, leaving the migration ledger empty and `drizzle-kit migrate`
 * unable to proceed (it replays 0000, whose CREATE TABLEs collide). Rebuilding
 * from migrations is also what makes the migration history authoritative again
 * — see Security Assessment §3.16.
 *
 * Guarded twice on purpose: it refuses to run without an explicit
 * CONFIRM_DROP=yes, and it refuses outright when NODE_ENV=production. This
 * deletes every row; it is only appropriate while the data is seed and
 * placeholder content.
 */
async function main() {
  const url = secretOrUndefined('DATABASE_URL');
  if (!url) throw new Error('DATABASE_URL is not set');

  if (process.env.NODE_ENV === 'production') {
    throw new Error('refusing to drop schemas with NODE_ENV=production');
  }
  if (process.env.CONFIRM_DROP !== 'yes') {
    console.error(
      'This DROPS every table and every row in:\n' +
      `  ${url.replace(/:\/\/([^:]+):[^@]*@/, '://$1:***@')}\n\n` +
      'Re-run with CONFIRM_DROP=yes if that is what you want:\n' +
      '  CONFIRM_DROP=yes pnpm db:reset\n',
    );
    process.exit(1);
  }

  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const [{ n }] = await sql<{ n: number }[]>`
      select count(*)::int as n from pg_tables where schemaname = 'public'`;
    console.log(`dropping ${n} table(s) in public, and the drizzle ledger…`);
    await sql.unsafe('drop schema if exists drizzle cascade');
    await sql.unsafe('drop schema public cascade');
    await sql.unsafe('create schema public');
    console.log('done. now run: pnpm db:migrate && pnpm seed');
  } finally {
    await sql.end();
  }
}

main().catch((e) => { console.error(e.message); process.exit(1); });
