-- Deal loans (docs/superpowers/specs/2026-11-24-deal-loans-design.md): SettlX lends part of a crypto deal's price
-- from its own lender wallet (SECUREX_LENDER_KEY), never client money. One loan per deal at most, except declined or
-- cancelled ones. Amounts are the SecureX token's base units, as text. principal, apr_bps are set by the operator's
-- offer; term_days is the buyer's ask, then the offer's. DISBURSED is claimed before the lender's transfer is sent
-- (disburse_tx and disburse_nonce written before it is broadcast), delivered_at once that transfer is read paying the
-- buyer's deal address (its receipt), never cleared; due_at = disbursed_at + term_days. note is the
-- operator's (a decline's reason, a write-off's), sealed under the borrower's key: the loan outlives the deal's
-- erasure, so nothing here is under the deal's key, and eraseDeal leaves both tables alone.
CREATE TABLE deal_loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  borrower_id uuid NOT NULL,
  requested_amount text NOT NULL,
  principal text,
  apr_bps integer,
  term_days integer NOT NULL,
  status text NOT NULL DEFAULT 'REQUESTED',
  requested_at timestamptz NOT NULL DEFAULT now(),
  offered_at timestamptz,
  offered_by uuid,
  accepted_at timestamptz,
  disbursed_at timestamptz,
  due_at timestamptz,
  closed_at timestamptz,
  disburse_tx text,
  disburse_nonce integer,
  delivered_at timestamptz,
  note text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX deal_loans_live_uniq ON deal_loans (deal_id) WHERE status NOT IN ('DECLINED', 'CANCELLED');
--> statement-breakpoint
CREATE INDEX deal_loans_borrower_idx ON deal_loans (borrower_id);
--> statement-breakpoint
CREATE INDEX deal_loans_status_idx ON deal_loans (status);
--> statement-breakpoint
-- Each repayment: interest first, then principal. source ACCOUNT (the buyer by hand), DEAL_RETURN (money the deal
-- returned to a secure buyer's account), DEPOSIT (a deposit minted straight to the lender wallet), PUBLIC_RETURN
-- (money returned to a public buyer, taken before their refund). excess: what of the money that came in did not go to
-- the loan. ref is unique: account:<id>, loan:<collect ref>, deposit:<deposit ref>. transfer is the hot wallet's
-- transfer to the lender for it: QUEUED -> SENDING (claim taken; tx and tx_nonce written before broadcast) -> DONE;
-- NONE for a deposit.
CREATE TABLE loan_repayments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id uuid NOT NULL REFERENCES deal_loans (id),
  amount text NOT NULL,
  interest_part text NOT NULL,
  principal_part text NOT NULL,
  excess text NOT NULL DEFAULT '0',
  source text NOT NULL,
  ref text NOT NULL,
  transfer text NOT NULL DEFAULT 'QUEUED',
  tx text,
  tx_nonce integer,
  claim uuid,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loan_repayments_ref_unique UNIQUE (ref)
);
--> statement-breakpoint
CREATE INDEX loan_repayments_loan_idx ON loan_repayments (loan_id);
--> statement-breakpoint
CREATE INDEX loan_repayments_transfer_idx ON loan_repayments (transfer) WHERE transfer IN ('QUEUED', 'SENDING');
--> statement-breakpoint
-- A deposit that repays a loan: minted to the lender wallet, never credited to an account.
ALTER TABLE deposit_intents ADD COLUMN loan_id uuid;
--> statement-breakpoint
CREATE INDEX deposit_intents_loan_idx ON deposit_intents (loan_id);
