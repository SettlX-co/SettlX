-- Company accounts on SecureX: the balance is a ledger here, the money is in the
-- platform's SecureX hot wallet (docs/superpowers/plans/2026-10-27-securex-accounts.md).
CREATE TABLE IF NOT EXISTS "account_entries" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,
  "kind" text NOT NULL,
  "amount" numeric(38, 6) NOT NULL,
  "currency" text DEFAULT 'USDC' NOT NULL,
  "ref" text NOT NULL,
  "deal_id" uuid,
  "network" text,
  "tx" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "account_entries_kind_ref_unique" UNIQUE ("kind", "ref")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "account_entries_user_idx" ON "account_entries" ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "account_entries_deal_idx" ON "account_entries" ("deal_id");
--> statement-breakpoint
-- A SecureX deal address is closed once its deal is over and its money is back in the account.
ALTER TABLE "signing_keys" ADD COLUMN IF NOT EXISTS "closed_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "securex_withdrawals" ALTER COLUMN "deal_id" DROP NOT NULL;
