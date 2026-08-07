-- Blind-index columns for values that must stay unique or exactly searchable
-- while their plaintext leaves the database.
-- See docs/Confidentiality-Spec.md §3c.3 (B) and crypto/schema-map.ts.
--
-- Each `*_bidx` column holds HMAC-SHA256(blindIndexKey, normalize(value)).
-- Equality lookup and uniqueness keep working; the plaintext does not need to
-- be stored. The accepted and deliberate leak is EQUALITY: an observer with
-- database access learns that two rows share a value, but not what it is. That
-- is the price of keeping UNIQUE(email) and login-by-email working at all.
--
-- Normalization differs by column and is NOT interchangeable:
--   ci     — trim + lowercase. Correct for emails and names.
--   exact  — trim only. REQUIRED for Stellar addresses, which are
--            case-sensitive base32; lowercasing could collide two distinct
--            accounts onto one index value.
--
-- Columns are added nullable and the unique indexes are partial (WHERE NOT
-- NULL) so this migration is safe to apply before the backfill has run. Once
-- every row is populated, a follow-up migration should drop the plaintext
-- unique constraints and the plaintext columns themselves.

ALTER TABLE "deals"                   ADD COLUMN IF NOT EXISTS "reference_bidx"  text;--> statement-breakpoint
ALTER TABLE "bank_transfer_requests"  ADD COLUMN IF NOT EXISTS "reference_bidx"  text;--> statement-breakpoint
ALTER TABLE "operators"               ADD COLUMN IF NOT EXISTS "email_bidx"      text;--> statement-breakpoint
ALTER TABLE "customers"               ADD COLUMN IF NOT EXISTS "email_bidx"      text;--> statement-breakpoint
ALTER TABLE "seller_invites"          ADD COLUMN IF NOT EXISTS "email_bidx"      text;--> statement-breakpoint
ALTER TABLE "contacts"                ADD COLUMN IF NOT EXISTS "name_bidx"       text;--> statement-breakpoint
ALTER TABLE "contacts"                ADD COLUMN IF NOT EXISTS "public_key_bidx" text;--> statement-breakpoint
ALTER TABLE "user_wallets"            ADD COLUMN IF NOT EXISTS "public_key_bidx" text;--> statement-breakpoint
ALTER TABLE "withdrawal_destinations" ADD COLUMN IF NOT EXISTS "address_bidx"    text;--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "deals_reference_bidx_key"
	ON "deals" ("reference_bidx") WHERE "reference_bidx" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bank_transfer_requests_reference_bidx_key"
	ON "bank_transfer_requests" ("reference_bidx") WHERE "reference_bidx" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "operators_email_bidx_key"
	ON "operators" ("email_bidx") WHERE "email_bidx" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "customers_email_bidx_key"
	ON "customers" ("email_bidx") WHERE "email_bidx" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "contacts_name_bidx_key"
	ON "contacts" ("name_bidx") WHERE "name_bidx" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_wallets_public_key_bidx_key"
	ON "user_wallets" ("public_key_bidx") WHERE "public_key_bidx" IS NOT NULL;--> statement-breakpoint

-- Non-unique: an invite email may recur, and a contact public key is looked up
-- but not uniquely constrained today.
CREATE INDEX IF NOT EXISTS "seller_invites_email_bidx_idx"  ON "seller_invites" ("email_bidx");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "contacts_public_key_bidx_idx"   ON "contacts" ("public_key_bidx");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "withdrawal_destinations_address_bidx_idx"
	ON "withdrawal_destinations" ("address_bidx");--> statement-breakpoint

-- Security Assessment §4.4: the columns implementing per-customer scoping in
-- repo.list were unindexed, making every deal-list request a sequential scan
-- and a cheap DoS lever for any authenticated user paginating with limit=200.
CREATE INDEX IF NOT EXISTS "deals_buyer_id_idx"        ON "deals" ("buyer_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deals_seller_id_idx"       ON "deals" ("seller_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "milestones_deal_id_idx"    ON "milestones" ("deal_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "audit_events_deal_id_idx"  ON "audit_events" ("deal_id", "id");--> statement-breakpoint

-- Security Assessment §3.15: migration 0001 dropped UNIQUE(deal_id, seq) on
-- milestones and never restored it. Without it two rows can share a (deal, seq),
-- each carrying its own tranche amount and its own independently signable
-- release proposal — so one tranche can be released twice, which the escrow
-- contract cannot detect because it tracks only a cumulative total.
CREATE UNIQUE INDEX IF NOT EXISTS "milestones_deal_id_seq_key"
	ON "milestones" ("deal_id", "seq");
