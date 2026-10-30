-- Platform modes, part B: deal fees are settings kept by SettlX.
CREATE TABLE platform_settings (
  key text PRIMARY KEY,
  value integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
--> statement-breakpoint
INSERT INTO platform_settings (key, value) VALUES ('dealFeeSecureBps', 200), ('dealFeePublicBps', 100);
