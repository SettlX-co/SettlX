-- Erasable deals: each new deal's key also depends on a secret stored here.
-- Deleting the secret (and recording when) erases the deal for good.
CREATE TABLE IF NOT EXISTS "deal_secrets" (
  "deal_id" uuid PRIMARY KEY NOT NULL,
  "secret" text,
  "erased_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "erased_at" timestamp with time zone;
