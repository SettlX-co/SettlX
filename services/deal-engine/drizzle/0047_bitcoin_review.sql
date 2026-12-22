-- The final review of the Bitcoin rail (services/deal-engine/src/rails/bitcoin/payments.ts, sweep.ts).
--
-- What of a payment's miner fee ceiling is the platform's to pay, above the fee quoted on the payout's row: 0 but for a
-- burned payout that needs so many treasury outputs that its quote does not cover the relay floor. ceiling_sats includes it.
ALTER TABLE "bitcoin_payments" ADD COLUMN "platform_fee_sats" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "bitcoin_payments" ADD CONSTRAINT "bitcoin_payments_platform_fee_check" CHECK ("platform_fee_sats" >= 0 AND "platform_fee_sats" < "ceiling_sats");
--> statement-breakpoint
-- Where a CONFIRMED sweep was last seen in the best chain: it is read again while its block is shallow, as payments are.
-- Null once it has left the chain, until it is mined again.
ALTER TABLE "bitcoin_sweeps" ADD COLUMN "block_hash" text;
--> statement-breakpoint
ALTER TABLE "bitcoin_sweeps" ADD COLUMN "block_height" integer;
