-- The escrow pays a back-to-back supplier's share of each sale release straight to SettlX's collection address
-- (DealEscrow rider; docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md), so the trader's sale
-- address only ever holds the trader's money and is collected like any seller's. Nothing is split at collection any
-- more: no collected money is held on a link, and no collecting transfer needs recording as split.
ALTER TABLE deal_links DROP COLUMN b2b_held;
--> statement-breakpoint
ALTER TABLE deal_links DROP COLUMN b2b_split_refs;
