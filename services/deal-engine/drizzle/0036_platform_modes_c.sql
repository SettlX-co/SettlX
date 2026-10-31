-- Platform modes, part C: public fiat deals mirrored on SecureX per currency, banks confirming arrivals and sending wires.
CREATE TABLE bank_partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  account_holder text NOT NULL,
  account_number text NOT NULL,
  bic text,
  bank_name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO bank_partners (code, name, account_holder, account_number, bic, bank_name) VALUES
  ('DELUBAC', 'Banque Delubac', 'SettlX Client Funds (Banque Delubac)', 'FR76 3000 4000 0112 3456 7890 143', 'DELUFRP1XXX',
   'Banque Delubac — demo/testnet account, no real transfer is executed');
--> statement-breakpoint
ALTER TABLE fiat_currencies ADD COLUMN bank_id uuid REFERENCES bank_partners(id);
--> statement-breakpoint
UPDATE fiat_currencies SET bank_id = (SELECT id FROM bank_partners WHERE code = 'DELUBAC');
--> statement-breakpoint
ALTER TABLE fiat_currencies ALTER COLUMN bank_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE fiat_currencies ADD COLUMN token text;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN bank_id uuid;
--> statement-breakpoint
-- The deal-scoped wires of the old fiat path are no longer confirmed: what was pending is closed.
UPDATE bank_transfer_requests SET status = 'REJECTED', reviewed_at = now()
  WHERE status = 'PENDING' AND (deal_id IS NOT NULL OR direction = 'PAYOUT');
--> statement-breakpoint
-- One expected incoming wire per public fiat deal, with the reference the buyer writes on it.
CREATE TABLE fiat_expected_wires (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL UNIQUE,
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  currency text NOT NULL,
  reference text NOT NULL UNIQUE,
  expected_amount numeric(20, 2) NOT NULL,
  recipient text NOT NULL,
  buyer_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
-- Each wire the bank saw land: confirmed against an expected wire, or unmatched. One per bank reference per bank.
CREATE TABLE fiat_arrivals (
  id uuid PRIMARY KEY,
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  expected_id uuid REFERENCES fiat_expected_wires(id),
  deal_id uuid,
  currency text NOT NULL,
  amount numeric(20, 2) NOT NULL,
  value_date date NOT NULL,
  bank_ref text NOT NULL,
  status text NOT NULL,
  source text NOT NULL DEFAULT 'MANUAL',
  issued text,
  fee text,
  issue_tx text,
  issued_at timestamptz,
  note text,
  confirmed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fiat_arrivals_bank_ref_unique UNIQUE (bank_id, bank_ref)
);
--> statement-breakpoint
CREATE INDEX fiat_arrivals_deal_idx ON fiat_arrivals (deal_id);
--> statement-breakpoint
-- What a public fiat deal pays out or refunds by wire: one order per collection from a deal address (collect_ref, the
-- collecting transfer's tx:logIndex, is unique), to the party's stamped bank account, less 0.2% to a whole cent.
-- QUEUED until the bank's operator marks it SENT (which burns gross), RETURNED if it bounced (gross issued again),
-- HELD while the account cannot be paid. Amounts are the mirror token's base units. A net under a cent is never wired:
-- recorded SENT by 'SYSTEM' (sent_by), burned, kept as fee.
CREATE TABLE fiat_wire_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  currency text NOT NULL,
  party text NOT NULL,
  user_id uuid NOT NULL,
  bank_account_id uuid NOT NULL,
  purpose text NOT NULL,
  reason text,
  milestone_seq integer,
  gross text NOT NULL,
  fee text NOT NULL,
  net text NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED',
  held_reason text,
  bank_ref text,
  sent_date date,
  sent_by text,
  attempt integer NOT NULL DEFAULT 0,
  burn_tx text,
  burned_at timestamptz,
  returned_at timestamptz,
  reissue_tx text,
  reissued_at timestamptz,
  collect_ref text NOT NULL UNIQUE,
  collect_tx text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX fiat_wire_orders_deal_idx ON fiat_wire_orders (deal_id);
--> statement-breakpoint
CREATE INDEX fiat_wire_orders_status_idx ON fiat_wire_orders (status);
--> statement-breakpoint
-- The balance a bank's operator reports its custody account holds for a currency, as of a date, with what the account
-- was expected to hold when it was reported (the tokens in circulation under the bank's origin plus what the bank keeps
-- beyond them): the backing check's difference is the one, less the other, so money moving later shows no difference.
CREATE TABLE fiat_custody_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  currency text NOT NULL,
  balance numeric(20, 2) NOT NULL,
  as_of date NOT NULL,
  expected_custody numeric(20, 2) NOT NULL,
  reported_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX fiat_custody_reports_bank_idx ON fiat_custody_reports (bank_id, currency, created_at);
