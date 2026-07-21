-- Current sql file was generated after introspecting the database
-- If you want to run this migration please uncomment this code before executing migrations
/*
CREATE TABLE "audit_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"deal_id" uuid,
	"actor" text NOT NULL,
	"event_type" text NOT NULL,
	"payload" jsonb NOT NULL,
	"prev_hash" text,
	"this_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "withdrawal_destinations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"address" text NOT NULL,
	"label" text,
	"verified" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "withdrawal_destinations_user_id_address_key" UNIQUE("user_id","address")
);
--> statement-breakpoint
CREATE TABLE "seller_invites" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token" text NOT NULL,
	"email" text NOT NULL,
	"name" text NOT NULL,
	"user_id" uuid NOT NULL,
	"invited_by" uuid,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "seller_invites_token_key" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "release_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'PROPOSED' NOT NULL,
	"threshold" integer DEFAULT 2 NOT NULL,
	"approvals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"milestone_id" uuid,
	CONSTRAINT "release_proposals_deal_id_kind_key" UNIQUE("deal_id","kind")
);
--> statement-breakpoint
CREATE TABLE "deals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"reference" text NOT NULL,
	"buyer_id" uuid,
	"seller_id" uuid,
	"corridor" text,
	"asset_description" text,
	"funding_currency" text NOT NULL,
	"payout_currency" text NOT NULL,
	"fx_mode" text DEFAULT 'NONE' NOT NULL,
	"max_slippage_bps" integer DEFAULT 50 NOT NULL,
	"total_amount" numeric(20, 2) NOT NULL,
	"partial_pct" numeric(5, 2) DEFAULT '0' NOT NULL,
	"fee_bps" integer NOT NULL,
	"state" text DEFAULT 'DRAFT' NOT NULL,
	"escrow_address" text,
	"context" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"fee_amount" numeric(20, 7),
	"fee_payer" text DEFAULT 'BUYER',
	"funded_amount" numeric(20, 7),
	"escrow_contract_id" text,
	"refund_deadline" timestamp with time zone,
	"inspector_id" uuid,
	"timelock_window_secs" integer DEFAULT 2592000 NOT NULL,
	"proposed_at" timestamp with time zone,
	"seller_accepted_at" timestamp with time zone,
	"lc_mode" boolean DEFAULT false NOT NULL,
	CONSTRAINT "deals_reference_unique" UNIQUE("reference"),
	CONSTRAINT "deals_fee_payer_check" CHECK (fee_payer = ANY (ARRAY['BUYER'::text, 'SELLER'::text, 'SPLIT'::text]))
);
--> statement-breakpoint
CREATE TABLE "user_wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"public_key" text NOT NULL,
	"usdc_trustline" boolean DEFAULT false NOT NULL,
	"eurc_trustline" boolean DEFAULT false NOT NULL,
	"master_key_disabled" boolean DEFAULT false NOT NULL,
	"status" text DEFAULT 'PROVISIONING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "user_wallets_user_id_key" UNIQUE("user_id"),
	CONSTRAINT "user_wallets_public_key_key" UNIQUE("public_key")
);
--> statement-breakpoint
CREATE TABLE "operators" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"institution" text NOT NULL,
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "operators_email_key" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "signing_keys" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subject_id" uuid NOT NULL,
	"subject_kind" text NOT NULL,
	"deal_id" uuid,
	"public_key_jwk" jsonb NOT NULL,
	"label" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "signing_keys_subject_deal_uniq" UNIQUE("subject_id","deal_id")
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"name" text NOT NULL,
	"role" text DEFAULT 'BOTH' NOT NULL,
	"public_key" text NOT NULL,
	"country" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contacts_user_id_key" UNIQUE("user_id"),
	CONSTRAINT "contacts_name_key" UNIQUE("name")
);
--> statement-breakpoint
CREATE TABLE "customers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"password_hash" text NOT NULL,
	"user_id" uuid NOT NULL,
	"party" text NOT NULL,
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "customers_email_key" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "lc_presented_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"presentation_id" uuid NOT NULL,
	"required_document_id" uuid,
	"filename" text NOT NULL,
	"doc_type" text NOT NULL,
	"cid" text NOT NULL,
	"iv" text NOT NULL,
	"auth_tag" text NOT NULL,
	"sha256" text NOT NULL,
	"signature" text,
	"signer_subject_id" uuid,
	"verdict" text DEFAULT 'PENDING' NOT NULL,
	"discrepancy_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "milestones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"pct" integer NOT NULL,
	"state" text DEFAULT 'PENDING' NOT NULL,
	"claimed_by" text,
	"claimed_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"dispute_reason" text,
	"tranche_amount" numeric(20, 7),
	"tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "milestones_deal_id_seq_key" UNIQUE("deal_id","seq")
);
--> statement-breakpoint
CREATE TABLE "deal_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" uuid NOT NULL,
	"filename" text NOT NULL,
	"sha256" text NOT NULL,
	"uploaded_by" uuid NOT NULL,
	"uploaded_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "signing_keys_acct_uniq" ON "signing_keys" USING btree ("subject_id" uuid_ops) WHERE (deal_id IS NULL);
*/