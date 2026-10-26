-- What anti-money-laundering rules require be kept, apart from the deal, for the retention period.
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "hs_code" text;
--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "origin_country" text;
--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "destination_country" text;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "compliance_records" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "deal_id" uuid NOT NULL,
  "secret" text,
  "payload" text,
  "version" integer DEFAULT 0 NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "retain_until" timestamp with time zone,
  "destroyed_at" timestamp with time zone,
  CONSTRAINT "compliance_records_deal_id_unique" UNIQUE ("deal_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "compliance_access" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "record_id" uuid NOT NULL,
  "deal_id" uuid NOT NULL,
  "actor" text NOT NULL,
  "reason" text NOT NULL,
  "at" timestamp with time zone DEFAULT now() NOT NULL
);
