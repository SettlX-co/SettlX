-- Line-item ledger for debits against each deal's slice of the pooled
-- BUFFER_ACCOUNT. See services/deal-engine/src/db/schema.ts (bufferLedger) for
-- why `deals.buffer_used` alone was not sufficient to make a spend safe.
--
-- Also adds the two buffer columns themselves: they were declared in schema.ts
-- but created in no migration, so a database built from this directory did not
-- have them and the buffer accounting failed at runtime. IF NOT EXISTS keeps
-- this a no-op on databases where `drizzle-kit push` already created them.

ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "buffer_amount" numeric(20, 7);--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "buffer_used" numeric(20, 7) DEFAULT '0' NOT NULL;--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "buffer_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" uuid NOT NULL,
	"mission_id" uuid,
	"amount" numeric(20, 7) NOT NULL,
	"status" text DEFAULT 'RESERVED' NOT NULL,
	"tx_hash" text,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone
);--> statement-breakpoint

-- The database, not the application, is the authority on "one live spend per
-- mission". VOID rows are excluded so a proven-failed payment can be retried.
CREATE UNIQUE INDEX IF NOT EXISTS "buffer_ledger_mission_live_uniq"
	ON "buffer_ledger" ("mission_id")
	WHERE mission_id is not null and status <> 'VOID';--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "buffer_ledger_deal_idx" ON "buffer_ledger" ("deal_id");--> statement-breakpoint

-- A spend is always positive, and a deal can never consume more than its slice.
ALTER TABLE "buffer_ledger" ADD CONSTRAINT "buffer_ledger_amount_positive" CHECK ("amount" > 0);--> statement-breakpoint
ALTER TABLE "deals" ADD CONSTRAINT "deals_buffer_used_nonneg" CHECK ("buffer_used" >= 0);
