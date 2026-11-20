-- A buyer adding to a live SecureX deal's guaranty fund (securex/top-up.ts, DealEscrow.topUpBuffer). One row per
-- top-up: its seq picks the TopUpBuffer nonce (2000 + seq), kept across retries so the escrow's nonce-once rule lets it
-- land at most once. SIGNED while relaying; DONE; UNCONFIRMED when money may have moved and the outcome is unknown
-- (retried under the same seq); FAILED only when it is proven nothing moved; VOID when it can never land (its nonce
-- unused and the escrow closed), what it took from the account then given back. At most one SIGNED or UNCONFIRMED per
-- deal. hot_transfers lists each hot-wallet transfer sent for it ({ tx, nonce, amount }), written before the transfer
-- is broadcast, so a retry never pays the deal address twice. claim is the token of whoever holds the row (written by
-- its insert and by each claim of it): every write made on the row's behalf checks it, so a holder taken over after
-- stalling writes nothing more. The signatures are kept for a retry while the permit is still good; they are on chain
-- once relayed, so nothing here is sealed.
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
  hot_transfers jsonb NOT NULL DEFAULT '[]'::jsonb,
  claim uuid NOT NULL DEFAULT gen_random_uuid(),
  tx_hash text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fund_top_ups_deal_seq_unique UNIQUE (deal_id, seq)
);
--> statement-breakpoint
CREATE UNIQUE INDEX fund_top_ups_pending_uniq ON fund_top_ups (deal_id) WHERE status IN ('SIGNED', 'UNCONFIRMED');
