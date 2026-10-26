-- Sepolia rail: where the deposit watcher has read to, and the payout nonce of an EVM withdrawal.
CREATE TABLE IF NOT EXISTS "rail_cursors" (
  "name" text PRIMARY KEY NOT NULL,
  "block" integer NOT NULL,
  "hash" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "securex_withdrawals" ADD COLUMN IF NOT EXISTS "payout_nonce" text;
