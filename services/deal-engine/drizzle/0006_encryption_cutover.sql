-- Step 1 of the field-level encryption cutover: relax what blocks a backfill.
-- See docs/Confidentiality-Spec.md §3c.
--
-- This migration is deliberately NON-ENFORCING. It removes constraints that
-- would reject encrypted values, but requires nothing of existing rows, so it
-- applies cleanly to a database that already holds data.
--
-- The sequence is:
--   1. pnpm db:migrate        <- this file: make room for ciphertext
--   2. pnpm db:backfill       <- encrypt existing rows, compute blind indexes
--   3. pnpm db:migrate        <- 0007: enforce NOT NULL, drop plaintext token
--
-- An earlier draft folded step 3 into this file and set the blind-index columns
-- NOT NULL immediately. That works only on an empty database: against existing
-- rows the ALTER fails, and because drizzle-kit applies pending migrations in a
-- single transaction, it took 0003-0005 down with it and left nothing applied.

-- 1. Uniqueness moves from the plaintext column to the blind index.
--    The plaintext columns will hold randomized ciphertext after the backfill,
--    which is different on every write — a UNIQUE constraint over them would be
--    meaningless (two rows with the same email would not collide) and actively
--    misleading. Dropping these first is what lets the backfill write ciphertext
--    into columns that currently carry a uniqueness guarantee.
ALTER TABLE "operators"              DROP CONSTRAINT IF EXISTS "operators_email_unique";--> statement-breakpoint
ALTER TABLE "customers"              DROP CONSTRAINT IF EXISTS "customers_email_unique";--> statement-breakpoint
ALTER TABLE "contacts"               DROP CONSTRAINT IF EXISTS "contacts_name_unique";--> statement-breakpoint
ALTER TABLE "deals"                  DROP CONSTRAINT IF EXISTS "deals_reference_unique";--> statement-breakpoint
ALTER TABLE "bank_transfer_requests" DROP CONSTRAINT IF EXISTS "bank_transfer_requests_reference_unique";--> statement-breakpoint

-- 2. NOT NULL enforcement, and dropping the plaintext invite token, both move
--    to 0007 — which runs AFTER the backfill has given every existing row a
--    blind index and a token digest. Enforcing either here would fail on any
--    pre-existing row, and take the rest of the batch down with it.

-- 3. Blind-index columns added in 0005 for Stellar addresses are dropped again.
--    Deliberate reversal: an address is published on the public ledger the
--    moment it transacts, so indexing or encrypting the platform's copy protects
--    information anyone can already read from Horizon. Address-level
--    confidentiality comes from unlinkability — a fresh address per party per
--    deal (§R10) — not from hiding a value that is public by construction.
ALTER TABLE "user_wallets"            DROP COLUMN IF EXISTS "public_key_bidx";--> statement-breakpoint
ALTER TABLE "contacts"                DROP COLUMN IF EXISTS "public_key_bidx";--> statement-breakpoint
ALTER TABLE "withdrawal_destinations" DROP COLUMN IF EXISTS "address_bidx";
