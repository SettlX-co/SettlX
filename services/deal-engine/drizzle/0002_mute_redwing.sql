CREATE TABLE "bank_transfer_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"reference" text NOT NULL,
	"amount" numeric(20, 2) NOT NULL,
	"currency" text NOT NULL,
	"status" text DEFAULT 'PENDING' NOT NULL,
	"note" text,
	"reviewed_by" text,
	"reviewed_at" timestamp with time zone,
	"review_note" text,
	"mint_tx_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bank_transfer_requests_reference_unique" UNIQUE("reference")
);
--> statement-breakpoint
CREATE TABLE "controller_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"home_ports" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"zones" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"product_types" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"rating" numeric(3, 2) DEFAULT '0' NOT NULL,
	"trust_score" integer DEFAULT 50 NOT NULL,
	"missions_completed" integer DEFAULT 0 NOT NULL,
	"mission_fee" numeric(20, 7) DEFAULT '150' NOT NULL,
	"status" text DEFAULT 'ACTIVE' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "controller_profiles_user_id_unique" UNIQUE("user_id")
);
--> statement-breakpoint
CREATE TABLE "deal_amendments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"description" text NOT NULL,
	"proposed_by" text NOT NULL,
	"status" text DEFAULT 'PROPOSED' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"responded_at" timestamp with time zone,
	CONSTRAINT "deal_amendments_deal_id_seq_key" UNIQUE("deal_id","seq")
);
--> statement-breakpoint
CREATE TABLE "document_templates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"doc_type" text NOT NULL,
	"country_code" text,
	"label" text NOT NULL,
	"extra_clause_text" text,
	"extra_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"reference_filename" text,
	"reference_sha256" text,
	"reference_text_preview" text,
	"created_by" uuid NOT NULL,
	"updated_by" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_templates_doc_type_country_key" UNIQUE("doc_type","country_code")
);
--> statement-breakpoint
CREATE TABLE "generated_documents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" uuid NOT NULL,
	"doc_type" text NOT NULL,
	"lang" text DEFAULT 'en' NOT NULL,
	"filename" text NOT NULL,
	"sha256" text NOT NULL,
	"generated_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "inspection_missions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"deal_id" uuid NOT NULL,
	"milestone_id" uuid NOT NULL,
	"controller_id" uuid NOT NULL,
	"assignment_score" integer DEFAULT 0 NOT NULL,
	"status" text DEFAULT 'ASSIGNED' NOT NULL,
	"lc_verified" boolean DEFAULT false NOT NULL,
	"delivery_note_verified" boolean DEFAULT false NOT NULL,
	"contents_match" boolean DEFAULT false NOT NULL,
	"notes" text,
	"photos" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"declined_by" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"fee_amount" numeric(20, 7),
	"paid_tx_hash" text,
	"assigned_at" timestamp with time zone DEFAULT now() NOT NULL,
	"accepted_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"paid_at" timestamp with time zone,
	CONSTRAINT "inspection_missions_milestone_key" UNIQUE("milestone_id")
);
--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "product_type" text;--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "destination_port" text;--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "buyer_country" text;--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "seller_country" text;--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "governing_law_country" text;--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "incoterm" text;--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "activated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "deals" ADD COLUMN "completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "milestones" ADD COLUMN "disputed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "milestones" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "release_proposals_deal_id_kind_key" ON "release_proposals" USING btree ("deal_id","kind") WHERE "release_proposals"."milestone_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "release_proposals_deal_id_kind_milestone_id_key" ON "release_proposals" USING btree ("deal_id","kind","milestone_id") WHERE "release_proposals"."milestone_id" is not null;