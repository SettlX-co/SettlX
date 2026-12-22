-- The Bitcoin rail's deposits (docs/superpowers/specs/2026-11-27-bitcoin-rail-design.md D4 to D7;
-- services/deal-engine/src/rails/bitcoin/). Its watcher's cursor is a rail_cursors row named 'bitcoin:<network>'.
--
-- A deposit's Taproot address, reserved before it is shown (open-deposit.ts). Two deposit ids can draw the same
-- derivation index (2^31 of them), so the index is unique per network as well as the address, and the attempt that
-- found a free one is kept: the key that spends the deposit re-derives from this row. Keyed by the deposit
-- (deposit_intents.id); no foreign key, the address exists before the route writes the intent.
CREATE TABLE IF NOT EXISTS "bitcoin_deposit_addresses" (
  "deposit_id" uuid PRIMARY KEY NOT NULL,
  "network" text NOT NULL,
  "address" text NOT NULL,
  "derivation_index" integer NOT NULL,
  "attempt" integer NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "last_read_at" timestamp with time zone,
  "last_attempt_at" timestamp with time zone,
  CONSTRAINT "bitcoin_deposit_addresses_address_unique" UNIQUE ("address"),
  CONSTRAINT "bitcoin_deposit_addresses_network_index_unique" UNIQUE ("network", "derivation_index"),
  CONSTRAINT "bitcoin_deposit_addresses_index_range" CHECK ("derivation_index" >= 0 AND "derivation_index" < 2147483648),
  CONSTRAINT "bitcoin_deposit_addresses_attempt_range" CHECK ("attempt" >= 0 AND "attempt" < 8)
);
--> statement-breakpoint
-- The watcher reads the addresses of the last 30 days every pass and older ones round-robin by last_attempt_at
-- (read or not, so an address that keeps failing goes to the back); last_read_at is the last successful read.
CREATE INDEX IF NOT EXISTS "bitcoin_deposit_addresses_opened_idx" ON "bitcoin_deposit_addresses" ("network", "created_at");
--> statement-breakpoint
-- One output paying a deposit address, and where its credit stands. deposit_ref is the Issuer's mint reference
-- (keccak of origin, txid, vout): unique, as the mint is. A credited row keeps its txid and block hash; minted rows
-- (MINTING, CREDITED, REORGED_AFTER_CREDIT) are never deleted, and REORGED_AFTER_CREDIT is an alarm, nothing reversed.
CREATE TABLE IF NOT EXISTS "bitcoin_deposit_credits" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "network" text NOT NULL,
  "deposit_ref" text NOT NULL,
  "deposit_id" uuid,
  "intent_id" uuid,
  "address" text NOT NULL,
  "txid" text NOT NULL,
  "vout" integer NOT NULL,
  "sats" bigint NOT NULL,
  "state" text DEFAULT 'PENDING' NOT NULL,
  "block_hash" text,
  "block_height" integer,
  "last_seen_tip" integer NOT NULL,
  "recipient" text,
  "mint_tx" text,
  "sweep_id" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "bitcoin_deposit_credits_deposit_ref_unique" UNIQUE ("deposit_ref"),
  CONSTRAINT "bitcoin_deposit_credits_outpoint_unique" UNIQUE ("network", "txid", "vout"),
  CONSTRAINT "bitcoin_deposit_credits_state_check" CHECK ("state" IN ('PENDING', 'HELD', 'DUST', 'EXPIRED_INTENT', 'MINTING', 'CREDITED', 'REORGED_AFTER_CREDIT')),
  CONSTRAINT "bitcoin_deposit_credits_sats_check" CHECK ("sats" >= 0 AND "vout" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bitcoin_deposit_credits_state_idx" ON "bitcoin_deposit_credits" ("network", "state");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bitcoin_deposit_credits_sweep_idx" ON "bitcoin_deposit_credits" ("sweep_id");
--> statement-breakpoint
-- A deposit's own payments: the buyer's screen asks for them every few seconds.
CREATE INDEX IF NOT EXISTS "bitcoin_deposit_credits_deposit_idx" ON "bitcoin_deposit_credits" ("deposit_id");
--> statement-breakpoint
-- A sweep of credited deposits into the treasury: the signed transaction and its txid are written before it is
-- broadcast, it is only ever re-sent as recorded, and at most one per network is open (PLANNED or BROADCAST).
-- ABANDONED: given up by an operator once the chain shows it nowhere and none of its inputs spent (sweep.ts
-- abandonBitcoinSweep); its deposits' sweep_id is cleared in the same transaction.
CREATE TABLE IF NOT EXISTS "bitcoin_sweeps" (
  "id" uuid PRIMARY KEY NOT NULL,
  "network" text NOT NULL,
  "txid" text NOT NULL,
  "raw_tx" text NOT NULL,
  "inputs" jsonb NOT NULL,
  "amount_sats" bigint NOT NULL,
  "fee_sats" bigint NOT NULL,
  "state" text DEFAULT 'PLANNED' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "bitcoin_sweeps_txid_unique" UNIQUE ("txid"),
  CONSTRAINT "bitcoin_sweeps_state_check" CHECK ("state" IN ('PLANNED', 'BROADCAST', 'CONFIRMED', 'ABANDONED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bitcoin_sweeps_one_open" ON "bitcoin_sweeps" ("network") WHERE "state" IN ('PLANNED', 'BROADCAST');
--> statement-breakpoint
-- A Bitcoin withdrawal's payment (payments.ts, design D8), one per redemption reference: PLANNED -> SIGNED ->
-- BROADCAST -> CONFIRMED, REORGED_AFTER_PAY (confirmed, then left the best chain: raised, never paid again) and
-- ABANDONED (an operator, only while never signed) and ABANDONED_CONFLICTED (an operator, only on the chain's proof that no
-- version can ever confirm: none known to any backend, an input spent N deep by another transaction). The signed transaction and its txid are written before any
-- broadcast; a replacement by fee keeps the earlier versions in "replaced". "version" is the compare-and-set key.
CREATE TABLE IF NOT EXISTS "bitcoin_payments" (
  "id" uuid PRIMARY KEY NOT NULL,
  "network" text NOT NULL,
  "redemption_ref" text NOT NULL,
  "withdrawal_id" text NOT NULL,
  "destination" text NOT NULL,
  "net_sats" bigint NOT NULL,
  "ceiling_sats" bigint NOT NULL,
  "inputs" jsonb NOT NULL,
  "change_sats" bigint NOT NULL,
  "fee_sats" bigint NOT NULL,
  "fee_rate_milli" bigint NOT NULL,
  "txid" text,
  "raw_tx" text,
  "replaced" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "state" text DEFAULT 'PLANNED' NOT NULL,
  "version" integer DEFAULT 0 NOT NULL,
  "broadcast_at" timestamp with time zone,
  "confirmed_txid" text,
  "block_hash" text,
  "block_height" integer,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "bitcoin_payments_redemption_ref_unique" UNIQUE ("redemption_ref"),
  CONSTRAINT "bitcoin_payments_state_check" CHECK ("state" IN ('PLANNED', 'SIGNED', 'BROADCAST', 'CONFIRMED', 'ABANDONED', 'REORGED_AFTER_PAY', 'ABANDONED_CONFLICTED')),
  CONSTRAINT "bitcoin_payments_amounts_check" CHECK ("net_sats" > 0 AND "fee_sats" > 0 AND "fee_sats" <= "ceiling_sats" AND "change_sats" >= 0),
  -- Signed from SIGNED on: a payment past PLANNED always has the bytes it is sent as.
  CONSTRAINT "bitcoin_payments_signed_check" CHECK ("state" IN ('PLANNED', 'ABANDONED') OR ("txid" IS NOT NULL AND "raw_tx" IS NOT NULL)),
  CONSTRAINT "bitcoin_payments_confirmed_check" CHECK ("state" <> 'CONFIRMED' OR ("confirmed_txid" IS NOT NULL AND "block_hash" IS NOT NULL AND "block_height" IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bitcoin_payments_state_idx" ON "bitcoin_payments" ("network", "state");
--> statement-breakpoint
-- A treasury output claimed by a payment, in the same transaction as its record: the primary key is the outpoint, so
-- no two payments ever spend one. Released (deleted) only when the payment is ABANDONED, ABANDONED_CONFLICTED, or re-planned
-- while unsigned.
CREATE TABLE IF NOT EXISTS "bitcoin_payment_claims" (
  "network" text NOT NULL,
  "txid" text NOT NULL,
  "vout" integer NOT NULL,
  "payment_id" uuid NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "bitcoin_payment_claims_pkey" PRIMARY KEY ("network", "txid", "vout"),
  CONSTRAINT "bitcoin_payment_claims_vout_check" CHECK ("vout" >= 0)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "bitcoin_payment_claims_payment_idx" ON "bitcoin_payment_claims" ("payment_id");
