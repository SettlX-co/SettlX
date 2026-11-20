-- Platform modes, part B: deal fees are settings kept by SettlX.
CREATE TABLE platform_settings (
  key text PRIMARY KEY,
  value integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
--> statement-breakpoint
INSERT INTO platform_settings (key, value) VALUES ('dealFeeSecureBps', 200), ('dealFeePublicBps', 100);
--> statement-breakpoint
-- Public crypto deals pay out to the parties' stamped wallets through the withdrawal payer.
ALTER TABLE securex_withdrawals ADD COLUMN purpose text NOT NULL DEFAULT 'ACCOUNT';
--> statement-breakpoint
ALTER TABLE securex_withdrawals ADD COLUMN milestone_seq integer;
--> statement-breakpoint
ALTER TABLE securex_withdrawals ADD COLUMN reason text;
--> statement-breakpoint
ALTER TABLE securex_withdrawals ADD COLUMN collect_ref text;
--> statement-breakpoint
ALTER TABLE securex_withdrawals ADD CONSTRAINT securex_withdrawals_collect_ref_unique UNIQUE (collect_ref);
