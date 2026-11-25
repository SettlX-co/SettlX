-- Back-to-back deals (docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md). A trader, a status only
-- SettlX grants (customers.trader), is the seller of a sale deal an end buyer proposed and the buyer of a purchase
-- deal with a supplier. Only the sale holds money: each time the engine collects a released sale tranche from the
-- trader's deal address it pays the supplier's matched amount first (b2b_supplier_payouts) and the trader the rest.
--
-- deals.b2b_role: 'SALE' on a sale from its link on, kept after the link is erased with its purchase (cleared only
-- when the link is cancelled before activation); 'PURCHASE' on a purchase deal for good. Kept on the row because the
-- link goes when either side is erased, and the purchase (no escrow) must still be told apart by the eraser, a sale's
-- seller address must still never be credited whole, and a public sale must still hide the trader's payouts from its
-- end buyer.
-- deals.b2b_fee_bps: the back-to-back part of a sale's fee_bps (fee_bps = base fee + this), 0 on any other deal.
-- milestones.pre_dispute_state: a disputed purchase milestone's state before the dispute, set back on resolve.
-- deal_links: one live link per sale (state other than CANCELLED); supplier_channel set when the supplier accepts.
-- deal_links.b2b_held: collected sale money a split could not pay out yet (a DUE row was left unpaid), base units;
-- in the hot wallet, in no ledger row. b2b_split_refs: every collecting transfer a split used, for idempotency.
-- b2b_supplier_payouts: one row per released sale milestone of a linked pair; amount in the deal token's base units;
-- ref is the ledger ref, withdrawal id or wire order id once PAID; collect_ref the collecting transfer (tx:logIndex).
-- Nothing here is sealed: ids, states, channels and amounts only, deleted when either deal is erased.
ALTER TABLE customers ADD COLUMN trader boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN b2b_fee_bps integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN b2b_role text;
--> statement-breakpoint
ALTER TABLE deals ADD CONSTRAINT deals_b2b_role_check CHECK (b2b_role IS NULL OR b2b_role IN ('SALE', 'PURCHASE'));
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN pre_dispute_state text;
--> statement-breakpoint
CREATE TABLE deal_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_deal_id uuid NOT NULL,
  purchase_deal_id uuid NOT NULL,
  trader_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'LINKED',
  supplier_channel text,
  b2b_held text NOT NULL DEFAULT '0',
  b2b_split_refs text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deal_links_purchase_unique UNIQUE (purchase_deal_id),
  CONSTRAINT deal_links_state_check CHECK (state IN ('LINKED', 'ACTIVE', 'CLOSED', 'CANCELLED')),
  CONSTRAINT deal_links_channel_check CHECK (supplier_channel IS NULL OR supplier_channel IN ('ACCOUNT', 'WALLET', 'WIRE'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX deal_links_live_sale_unique ON deal_links (sale_deal_id) WHERE state <> 'CANCELLED';
--> statement-breakpoint
CREATE INDEX deal_links_trader_idx ON deal_links (trader_id);
--> statement-breakpoint
CREATE TABLE b2b_supplier_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL,
  sale_deal_id uuid NOT NULL,
  purchase_deal_id uuid NOT NULL,
  seq integer NOT NULL,
  amount text NOT NULL,
  channel text NOT NULL,
  status text NOT NULL DEFAULT 'DUE',
  ref text,
  collect_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  CONSTRAINT b2b_supplier_payouts_purchase_seq_unique UNIQUE (purchase_deal_id, seq),
  CONSTRAINT b2b_supplier_payouts_status_check CHECK (status IN ('DUE', 'PAID')),
  CONSTRAINT b2b_supplier_payouts_channel_check CHECK (channel IN ('ACCOUNT', 'WALLET', 'WIRE'))
);
--> statement-breakpoint
CREATE INDEX b2b_supplier_payouts_sale_idx ON b2b_supplier_payouts (sale_deal_id, status);
--> statement-breakpoint
CREATE INDEX b2b_supplier_payouts_collect_idx ON b2b_supplier_payouts (collect_ref);
