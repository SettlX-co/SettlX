import 'dotenv/config';
import { keys, hashPassword, isPeppered, blindIndex } from './crypto';
import { db, schema } from './db/client';
import { eq } from 'drizzle-orm';

/**
 * Re-hash one account's password under the CURRENT key service.
 *
 * Exists because the seeds cannot do it: `seed:operators` skips accounts that
 * already exist and `createCustomer` uses `onConflictDoNothing`, so re-running
 * them reports "exists" and changes nothing. That is correct — a seed that
 * silently reset live credentials would be worse — but it leaves no way to
 * recover an account whose stored hash no longer matches.
 *
 * WHY A HASH STOPS MATCHING. Passwords are stored as
 * `bcrypt(HMAC(pepperKey, password))`, and `pepperKey` derives from
 * DATA_ROOT_KEY. `db:backfill` re-encrypts every registered FIELD under the
 * current root key, but it cannot re-pepper a password: it never sees the
 * plaintext. So a deployment whose root key changed ends up with field data and
 * blind indexes migrated to the new key while password hashes stay pinned to
 * the old one. Everything decrypts, `db:verify` passes, and every login returns
 * 401 — which is a confusing enough combination to deserve its own tool.
 *
 * The password comes from the environment, never from argv: a command line is
 * visible in `ps`, in shell history, and in the audit trail of most CI systems.
 *
 *   ACCOUNT_EMAIL=settlx@settlx.co ACCOUNT_PASSWORD='...' pnpm password:set
 */

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`${name} must be set`);
  return v;
}

async function main() {
  const email = req('ACCOUNT_EMAIL').trim().toLowerCase();
  const password = req('ACCOUNT_PASSWORD');
  if (password.length < 8) throw new Error('ACCOUNT_PASSWORD must be at least 8 characters');

  const bidx = await blindIndex(keys(), email, 'ci');
  const hash = await hashPassword(keys(), password);

  // Operators first — they are the release quorum, and an operator email should
  // never also be a customer.
  const [op] = await db.update(schema.operators)
    .set({ passwordHash: hash })
    .where(eq(schema.operators.emailBidx, bidx))
    .returning({ id: schema.operators.id, institution: schema.operators.institution, was: schema.operators.passwordHash });
  if (op) {
    console.log(`operator ${email} (${op.institution}) updated`);
    console.log(`  previous hash was ${isPeppered(op.was) ? 'peppered (p1$)' : 'LEGACY un-peppered bcrypt'}`);
    process.exit(0);
  }

  const [cust] = await db.update(schema.customers)
    .set({ passwordHash: hash })
    .where(eq(schema.customers.emailBidx, bidx))
    .returning({ id: schema.customers.id, party: schema.customers.party, was: schema.customers.passwordHash });
  if (cust) {
    console.log(`customer ${email} (${cust.party}) updated`);
    console.log(`  previous hash was ${isPeppered(cust.was) ? 'peppered (p1$)' : 'LEGACY un-peppered bcrypt'}`);
    process.exit(0);
  }

  // No match means the blind index found nothing — which is itself the answer:
  // either the address is wrong, or the index was built under a different key
  // and the account is unreachable by email at all.
  console.error(
    `no operator or customer matches ${email}.\n` +
    `  The lookup is by keyed blind index, so this also fails if email_bidx was\n` +
    `  written under a different DATA_ROOT_KEY than the one in use now.`,
  );
  process.exit(1);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
