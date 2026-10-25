-- The signatures buyer and seller give for the steps of a SecureX deal.
--
-- Each party signs in their own browser with the key their vault derives for
-- the deal; the server checks the signature against that party's registered
-- key when it arrives, keeps it here, and hands it to the escrow when the
-- step executes. One row per deal, step and party: signing a step again
-- replaces the earlier signature.
--
-- Not encrypted. A signature says that a known address agreed to a known
-- message; it reveals nothing that the escrow will not publish when the step
-- executes, and it authorises nothing outside that one step of that one deal.
CREATE TABLE IF NOT EXISTS "securex_signatures" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "deal_id" uuid NOT NULL,
  -- activate | permit | release-<seq> | charge-<seq> | refund
  "action" text NOT NULL,
  -- BUYER | SELLER
  "party" text NOT NULL,
  "signature" text NOT NULL,
  -- What else the signed message depended on, e.g. a permit's deadline.
  "meta" jsonb,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "securex_signatures_deal_action_party_key" UNIQUE ("deal_id", "action", "party")
);
