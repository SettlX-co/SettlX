-- Inspections through Outspection (docs/superpowers/specs/2026-11-16-inspections-outspection-design.md).
-- A milestone says whether it is inspected, what is checked, against which contract criteria and on what quantity and
-- packing (the buyer, while DRAFT), and where and when the goods can be inspected (the seller, until they accept). The
-- criteria, the goods and the site are sealed under the deal's key by the application (crypto/schema-map.ts); the
-- scopes and the window stay readable.
ALTER TABLE milestones ADD COLUMN inspection_required boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_scopes jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_criteria jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_goods jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_site jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_window jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_waived_at timestamptz;
--> statement-breakpoint
-- One order per inspected milestone at a time, moved by inspections/order-machine.ts. A new order may follow one that
-- is CLOSED or CANCELLED (a re-inspection), never run beside a live one. charge_slot numbers a milestone's orders so
-- each has its own guaranty-fund charge nonce (securex/nonces.ts). refund_due is what a cancellation after acceptance
-- leaves owing the buyer; SettlX pays it outside the escrow and records refund_paid_at and the payment's reference.
CREATE TABLE inspection_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  milestone_seq integer NOT NULL,
  provider text NOT NULL DEFAULT 'manual',
  external_ref text,
  status text NOT NULL DEFAULT 'REQUESTED',
  accepted_offer_id uuid,
  fee_amount numeric(20, 2),
  charge_slot integer NOT NULL,
  charge_tx text,
  charge_attempt_at timestamptz,
  charge_pending_tx text,
  scheduled_for date,
  verdict text,
  conditional_accepted_at timestamptz,
  cancellation_fee numeric(20, 2),
  refund_due numeric(20, 2),
  refund_paid_at timestamptz,
  refund_ref text,
  invite_list jsonb NOT NULL DEFAULT '[]',
  reinspection_of uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inspection_orders_slot_unique UNIQUE (deal_id, milestone_seq, charge_slot)
);
--> statement-breakpoint
CREATE UNIQUE INDEX inspection_orders_live_uniq ON inspection_orders (deal_id, milestone_seq)
  WHERE status NOT IN ('CLOSED', 'CANCELLED');
--> statement-breakpoint
CREATE INDEX inspection_orders_status_idx ON inspection_orders (status);
--> statement-breakpoint
-- Each offer an inspection company makes, entered by the operator in the deal's currency.
CREATE TABLE inspection_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES inspection_orders(id),
  deal_id uuid NOT NULL,
  company text NOT NULL,
  provider_ref text,
  price numeric(20, 2) NOT NULL,
  currency text NOT NULL,
  includes text,
  excludes text,
  proposed_date date,
  accreditation text,
  rating numeric(3, 2),
  valid_until date,
  status text NOT NULL DEFAULT 'OPEN',
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX inspection_offers_order_idx ON inspection_offers (order_id);
--> statement-breakpoint
-- One row per contract criterion of a published report, in the milestone's criteria order.
CREATE TABLE inspection_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES inspection_orders(id),
  deal_id uuid NOT NULL,
  position integer NOT NULL,
  criterion text NOT NULL,
  measured text NOT NULL,
  limit_value text,
  ok boolean NOT NULL,
  comment text,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX inspection_results_order_idx ON inspection_results (order_id);
--> statement-breakpoint
-- The report, photos and certificates, encrypted and stored like LC documents. A revision is a new version; nothing
-- is overwritten, and each file's SHA-256 is anchored in the deal's audit chain (INSPECTION_FILE_ANCHORED).
CREATE TABLE inspection_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES inspection_orders(id),
  deal_id uuid NOT NULL,
  kind text NOT NULL,
  filename text NOT NULL,
  storage_ref text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  sha256 text NOT NULL,
  version integer NOT NULL,
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inspection_files_version_unique UNIQUE (order_id, kind, version)
);
--> statement-breakpoint
CREATE INDEX inspection_files_deal_idx ON inspection_files (deal_id);
