-- Know your business (kyc/kyb.ts): the company behind an application, its
-- documents, its owners and directors, and the PEP collection (kyc/pep/).
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "company_country" text;
--> statement-breakpoint
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "lei" text;
--> statement-breakpoint
-- What a free official registry says about the company (kyc/registry.ts). Encrypted.
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "registry_check" text;
--> statement-breakpoint
-- The applicant declared that the owners listed are everyone holding 25% or more.
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "owners_declared_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kyb_documents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "submission_id" uuid NOT NULL REFERENCES "kyc_submissions"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL,
  "kind" text NOT NULL,
  "document_ref" text NOT NULL,
  "document_sha256" text NOT NULL,
  "uploaded_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "kyb_documents_submission_kind_unique" UNIQUE ("submission_id", "kind")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "kyb_people" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "submission_id" uuid NOT NULL REFERENCES "kyc_submissions"("id") ON DELETE CASCADE,
  "user_id" uuid NOT NULL,
  "is_owner" boolean DEFAULT false NOT NULL,
  "is_director" boolean DEFAULT false NOT NULL,
  "share_pct" numeric(5, 2),
  "legal_name" text,
  "date_of_birth" text,
  "nationality" text,
  "document_type" text,
  "document_number" text,
  "document_ref" text,
  "document_sha256" text,
  "document_back_ref" text,
  "document_back_sha256" text,
  "document_check" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "kyb_people_submission_idx" ON "kyb_people" ("submission_id");
--> statement-breakpoint
-- Politically exposed persons, from OpenSanctions; swapped whole on each refresh.
CREATE TABLE IF NOT EXISTS "pep_entries" (
  "ref" text PRIMARY KEY NOT NULL,
  "names" text[] NOT NULL,
  "birth_years" integer[] DEFAULT '{}' NOT NULL,
  "countries" text[] DEFAULT '{}' NOT NULL,
  "positions" text DEFAULT '' NOT NULL,
  "keys" text[] NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pep_entries_keys_idx" ON "pep_entries" USING gin ("keys");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pep_meta" (
  "id" integer PRIMARY KEY NOT NULL,
  "fetched_at" timestamp with time zone,
  "etag" text,
  "entries" integer DEFAULT 0 NOT NULL
);
