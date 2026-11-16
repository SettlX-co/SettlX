-- A buyer adding to a live SecureX deal's guaranty fund (securex/top-up.ts, DealEscrow.topUpBuffer). One row per
-- top-up: its seq picks the TopUpBuffer nonce (2000 + seq), kept across retries so the escrow's nonce-once rule lets it
-- land at most once. SIGNED while relaying; DONE; UNCONFIRMED when the relay's outcome is unknown (retried under the
-- same seq); FAILED only when nothing was relayed. At most one SIGNED or UNCONFIRMED per deal. The signatures are kept
-- for a retry while the permit is still good; they are on chain once relayed, so nothing here is sealed.
CREATE TABLE fund_top_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  seq integer NOT NULL,
  amount_base text NOT NULL,
  status text NOT NULL DEFAULT 'SIGNED',
  source text,
  permit_deadline bigint NOT NULL,
  permit_signature text NOT NULL,
  top_up_signature text NOT NULL,
  tx_hash text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fund_top_ups_deal_seq_unique UNIQUE (deal_id, seq)
);
--> statement-breakpoint
CREATE UNIQUE INDEX fund_top_ups_pending_uniq ON fund_top_ups (deal_id) WHERE status IN ('SIGNED', 'UNCONFIRMED');
