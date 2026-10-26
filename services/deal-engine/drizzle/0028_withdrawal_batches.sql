-- A withdrawal split across rails: its legs share one batch and one permit for their total.
ALTER TABLE "securex_withdrawals" ADD COLUMN IF NOT EXISTS "batch_id" uuid;
--> statement-breakpoint
ALTER TABLE "securex_withdrawals" ADD COLUMN IF NOT EXISTS "permit_value" text;
