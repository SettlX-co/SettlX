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
