-- Real deposits and withdrawals for SecureX deals.
ALTER TABLE "deposit_intents" ADD COLUMN IF NOT EXISTS "deal_id" uuid;
--> statement-breakpoint
ALTER TABLE "deposit_intents" ADD COLUMN IF NOT EXISTS "recipient" text;
--> statement-breakpoint
ALTER TABLE "deposit_intents" ADD COLUMN IF NOT EXISTS "network" text;
--> statement-breakpoint
ALTER TABLE "deposit_intents" ADD COLUMN IF NOT EXISTS "cursor" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "deposit_intents_deal_idx" ON "deposit_intents" ("deal_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rail_deposit_credits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "intent_id" uuid NOT NULL,
  "deposit_ref" text NOT NULL,
  "gross" text NOT NULL,
  "fee" text NOT NULL,
  "net" text NOT NULL,
  "mint_tx" text,
  "sweep_tx" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "rail_deposit_credits_deposit_ref_unique" UNIQUE ("deposit_ref")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rail_deposit_credits_intent_idx" ON "rail_deposit_credits" ("intent_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "securex_withdrawals" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "deal_id" uuid NOT NULL,
  "user_id" uuid NOT NULL,
  "party" text NOT NULL,
  "holder" text NOT NULL,
  "network" text NOT NULL,
  "destination" text NOT NULL,
  "gross" text NOT NULL,
  "fee" text NOT NULL,
  "net" text NOT NULL,
  "redemption_ref" text NOT NULL,
  "permit_deadline" text NOT NULL,
  "permit_signature" text NOT NULL,
  "intent_signature" text NOT NULL,
  "status" text DEFAULT 'REQUESTED' NOT NULL,
  "burn_tx" text,
  "pay_tx" text,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "securex_withdrawals_redemption_ref_unique" UNIQUE ("redemption_ref")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "securex_withdrawals_deal_idx" ON "securex_withdrawals" ("deal_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "securex_withdrawals_status_idx" ON "securex_withdrawals" ("status");
