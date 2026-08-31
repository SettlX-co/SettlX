-- KYC: a party must be verified before it can create deals.
--
-- Field model mirrors the RWA-Experts implementation (tiers, statuses, document
-- types) so the two stay compatible if they are ever joined up. What is NOT
-- carried over is the automation around it — OCR, liveness, tier upgrades.
-- Those decide automatically what an operator decides by hand here, and a bank
-- demo needs the decision recorded, not the robot that guesses it.
CREATE TABLE IF NOT EXISTS "kyc_submissions" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  -- One live submission per user. A rejected applicant resubmits by updating
  -- this row, so the history lives in the audit log rather than in duplicate
  -- rows that a status query would have to disambiguate.
  "user_id" uuid NOT NULL UNIQUE,

  -- NOT encrypted, deliberately: every one of these is COMPARED or FILTERED.
  -- status drives the deal-creation gate and the operator queue; country is
  -- what a sanctions screen reads; tier and document_type are small enums that
  -- randomized encryption would hide nothing from while breaking every query.
  -- See crypto/schema-map.ts on party and enum columns.
  "status" text DEFAULT 'PENDING' NOT NULL,          -- PENDING | APPROVED | REJECTED
  "tier" integer DEFAULT 0 NOT NULL,                 -- 0 None .. 4 Diamond
  "country_code" text,                               -- ISO-3166 alpha-2
  "document_type" text,                              -- national_id | passport

  -- Encrypted under the subject's own user key — this is the most identifying
  -- data the platform holds, and it is the reason KYC records are a target.
  "legal_name" text,
  "company_name" text,
  "registration_number" text,
  "date_of_birth" text,
  "document_number" text,
  "review_note" text,

  -- The identity document itself goes to the private blob store, encrypted,
  -- exactly as LC documents do. Never to IPFS: a passport scan is the last
  -- thing that should be retrievable by anyone who learns a hash.
  "document_ref" text,
  "document_sha256" text,

  "reviewed_by" text,                                -- 'SETTLX' — institution, compared
  "submitted_at" timestamp with time zone DEFAULT now() NOT NULL,
  "reviewed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kyc_submissions_status_idx" ON "kyc_submissions" ("status");
