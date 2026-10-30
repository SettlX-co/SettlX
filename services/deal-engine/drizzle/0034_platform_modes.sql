-- Platform modes, part A: public or secure users, fiat or crypto deals.
ALTER TABLE customers ADD COLUMN mode text NOT NULL DEFAULT 'PUBLIC';
--> statement-breakpoint
ALTER TABLE customers ADD COLUMN rails text NOT NULL DEFAULT 'CRYPTO';
--> statement-breakpoint
-- Everyone already here works the SecureX way: keep it so.
UPDATE customers SET mode = 'SECURE', rails = 'CRYPTO';
--> statement-breakpoint

ALTER TABLE deals ADD COLUMN privacy text NOT NULL DEFAULT 'SECURE';
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN rail text NOT NULL DEFAULT 'CRYPTO';
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN currency text;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN chain text;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN buyer_bank_account_id uuid;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN seller_bank_account_id uuid;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN buyer_refund_wallet text;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN seller_payout_wallet text;
--> statement-breakpoint
ALTER TABLE deals DROP COLUMN funding_method;
--> statement-breakpoint
ALTER TABLE deals DROP COLUMN payout_method;
--> statement-breakpoint

CREATE TABLE bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  holder_name text NOT NULL,
  account_number text NOT NULL,
  bic text,
  bank_name text,
  currency text NOT NULL,
  label text,
  verified_at timestamptz,
  verified_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX bank_accounts_user_idx ON bank_accounts (user_id);
--> statement-breakpoint

-- The mode of the buyer who sent an invitation: a secure buyer's invitee
-- registers public and waits for SettlX to make them secure.
ALTER TABLE seller_invites ADD COLUMN for_mode text;
--> statement-breakpoint

CREATE TABLE fiat_currencies (
  code text PRIMARY KEY,
  added_at timestamptz NOT NULL DEFAULT now(),
  added_by uuid
);
--> statement-breakpoint
INSERT INTO fiat_currencies (code) VALUES ('EUR');
