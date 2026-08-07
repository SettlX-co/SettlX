-- Clean cutover to field-level encryption.
-- See docs/Confidentiality-Spec.md §3c.
--
-- This is a HARD cutover, not a backfill. It is safe only because the database
-- holds nothing but seed and placeholder data: existing rows keep plaintext in
-- columns the application now expects to be ciphertext, and rows written before
-- migration 0005 have no blind index and so become unreachable by login or
-- lookup. Drop and re-seed rather than migrating in place.
--
--   pnpm db:migrate && pnpm seed:operators && pnpm seed:customers && pnpm seed:controllers
--
-- Once real data exists, an equivalent change requires a backfill job that reads
-- each row, computes its blind index, re-writes the value through sealRow, and
-- only then drops the plaintext constraints below.

-- 1. Uniqueness moves from the plaintext column to the blind index.
--    The plaintext columns now hold randomized ciphertext, which is different on
--    every write — a UNIQUE constraint over them would be meaningless (two rows
--    with the same email would not collide) and actively misleading.
ALTER TABLE "operators"              DROP CONSTRAINT IF EXISTS "operators_email_unique";--> statement-breakpoint
ALTER TABLE "customers"              DROP CONSTRAINT IF EXISTS "customers_email_unique";--> statement-breakpoint
ALTER TABLE "contacts"               DROP CONSTRAINT IF EXISTS "contacts_name_unique";--> statement-breakpoint
ALTER TABLE "deals"                  DROP CONSTRAINT IF EXISTS "deals_reference_unique";--> statement-breakpoint
ALTER TABLE "bank_transfer_requests" DROP CONSTRAINT IF EXISTS "bank_transfer_requests_reference_unique";--> statement-breakpoint

-- 2. Blind indexes become mandatory. A nullable index would let a row be written
--    without one, which then silently cannot be found by login or lookup —
--    failing open in exactly the way the plaintext fallbacks used to.
ALTER TABLE "operators"              ALTER COLUMN "email_bidx"     SET NOT NULL;--> statement-breakpoint
ALTER TABLE "customers"              ALTER COLUMN "email_bidx"     SET NOT NULL;--> statement-breakpoint
ALTER TABLE "contacts"               ALTER COLUMN "name_bidx"      SET NOT NULL;--> statement-breakpoint
ALTER TABLE "deals"                  ALTER COLUMN "reference_bidx" SET NOT NULL;--> statement-breakpoint

-- 3. The transitional plaintext invite token goes away entirely. Only the
--    one-way digest remains, so a database reader can no longer claim a pending
--    seller account (docs/Confidentiality-Spec.md §3c.3 D).
ALTER TABLE "seller_invites" DROP CONSTRAINT IF EXISTS "seller_invites_has_identifier";--> statement-breakpoint
ALTER TABLE "seller_invites" DROP COLUMN IF EXISTS "token";--> statement-breakpoint
ALTER TABLE "seller_invites" ALTER COLUMN "token_digest" SET NOT NULL;--> statement-breakpoint

-- 4. Blind-index columns added in 0005 for Stellar addresses are dropped again.
--    Deliberate reversal: an address is published on the public ledger the
--    moment it transacts, so indexing or encrypting the platform's copy protects
--    information anyone can already read from Horizon. Address-level
--    confidentiality comes from unlinkability — a fresh address per party per
--    deal (§R10) — not from hiding a value that is public by construction.
ALTER TABLE "user_wallets"            DROP COLUMN IF EXISTS "public_key_bidx";--> statement-breakpoint
ALTER TABLE "contacts"                DROP COLUMN IF EXISTS "public_key_bidx";--> statement-breakpoint
ALTER TABLE "withdrawal_destinations" DROP COLUMN IF EXISTS "address_bidx";
