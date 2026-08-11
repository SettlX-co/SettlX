-- Columns that existed in schema.ts but in NO migration.
--
-- They were applied to a development database with `drizzle-kit push`, which
-- mutates the database without writing a migration file. The migration folder
-- never learned about them, so any deployment built purely from migrations —
-- which is what the server is — simply does not have these columns.
--
-- It stayed invisible because the server's compiled `dist` predated the schema
-- fields, so its queries never selected them. The moment that build was brought
-- up to date, every Drizzle `select()` over these four tables started failing
-- with `column "..." does not exist`: deal listing, the contacts directory, the
-- dashboard. A stale artefact was hiding a schema/code divergence, which is the
-- more dangerous half of the stale-build problem.
--
-- IF NOT EXISTS throughout: the development databases DO have these columns
-- already, from the pushes that created this gap. Without it, this migration
-- would fail on precisely the machines where the schema is correct.

-- Settlement rail chosen at creation. CRYPTO funds and pays automatically;
-- FIAT defers funding to a dealId-scoped bank transfer.
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "funding_method" text DEFAULT 'CRYPTO' NOT NULL;
--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "payout_method" text DEFAULT 'CRYPTO' NOT NULL;
--> statement-breakpoint

-- DEPOSIT (buyer funding a deal) | PAYOUT (seller wire, recorded for
-- traceability only — the on-chain release already paid them).
ALTER TABLE "bank_transfer_requests" ADD COLUMN IF NOT EXISTS "direction" text DEFAULT 'DEPOSIT' NOT NULL;
--> statement-breakpoint

-- Counterparty reputation, accumulated rather than averaged so a new rating is
-- one UPDATE and no history has to be re-read.
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "rating_sum" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN IF NOT EXISTS "rating_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint

-- Ratings the inspector gives each party after a mission. Nullable: not every
-- mission produces one, and 0 is a meaningful score.
ALTER TABLE "inspection_missions" ADD COLUMN IF NOT EXISTS "buyer_rating" integer;
--> statement-breakpoint
ALTER TABLE "inspection_missions" ADD COLUMN IF NOT EXISTS "seller_rating" integer;
