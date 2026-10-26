-- Reserves spread over capped 2-of-3 vaults, rotated monthly.
CREATE TABLE IF NOT EXISTS "rail_vaults" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "network" text NOT NULL,
  "address" text NOT NULL,
  "owners" jsonb NOT NULL,
  "status" text NOT NULL,
  "active_at" timestamp with time zone NOT NULL,
  "replaces" uuid,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "retired_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rail_vaults_network_status_idx" ON "rail_vaults" ("network", "status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rail_vault_keys" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "vault_id" uuid NOT NULL,
  "owner" text NOT NULL,
  "secret" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rail_vault_moves" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "network" text NOT NULL,
  "from_vault" uuid NOT NULL,
  "to_address" text NOT NULL,
  "to_vault" uuid,
  "amount" text NOT NULL,
  "reason" text NOT NULL,
  "status" text NOT NULL,
  "ready_at" timestamp with time zone NOT NULL,
  "ref" text NOT NULL,
  "signed" text,
  "propose_tx" text,
  "execute_tx" text,
  "error" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "rail_vault_moves_status_idx" ON "rail_vault_moves" ("network", "status");
