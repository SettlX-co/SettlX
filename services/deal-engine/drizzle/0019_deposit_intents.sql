-- A declared intention to bring value onto SecureX from a public chain.
--
-- WHY THE DECLARATION EXISTS AT ALL. A deposit arriving on an origin chain
-- carries an `accountRef` and nothing else -- the escrow contract is not told
-- who anybody is, deliberately, because the chain should not carry identity.
-- Something has to map that reference back to an account, and this is it.
-- Without a row here the watcher sees a real payment it cannot place, and its
-- only correct response is to stop and wait rather than guess.
--
-- The declaration is also what makes the quote honest. The user is shown what
-- to send, what the fee takes and what will be credited, BEFORE they send
-- anything; those figures are recorded here so the credit can be checked
-- against what was promised rather than recomputed later from a fee schedule
-- that may since have changed.
--
-- WHAT THIS TABLE DOES NOT DECIDE. It does not authorise a mint. The mint is
-- authorised by a confirmed deposit on the origin chain and nothing else --
-- an intent with no payment behind it credits nobody. Nor does it bind the
-- amount: a user who declares 1000 and sends 900 is credited 900, because the
-- collateral is what is real and the declaration is only a statement of plan.
CREATE TABLE IF NOT EXISTS "deposit_intents" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "user_id" uuid NOT NULL,

  -- The opaque handle the depositor puts on chain. UNIQUE and load-bearing:
  -- two intents sharing one reference would make an arriving deposit
  -- ambiguous, and the watcher would have to choose an account. It must never
  -- be in a position to choose.
  --
  -- Random, not derived from the user id. A reference anyone could compute
  -- from an account would let an observer of the public chain link every
  -- deposit to the same customer, which is the privacy the opaque handle
  -- exists to provide.
  "account_ref" text NOT NULL UNIQUE,

  -- Which chain the value is coming from, as the Issuer's bucket key spells
  -- it. Recorded on the intent because it decides which escrow will hold the
  -- collateral -- and therefore which chain the user can later withdraw it on.
  "origin" text NOT NULL,
  "currency" text NOT NULL,

  -- What the user said they would send, and the quote they were shown for it.
  -- Numeric rather than float: money that rounds is money that disagrees.
  "declared_amount" numeric(38, 6) NOT NULL,
  "quoted_fee" numeric(38, 6) NOT NULL,
  "quoted_net" numeric(38, 6) NOT NULL,

  -- AWAITING -> CREDITED, or AWAITING -> EXPIRED.
  --
  -- EXPIRED closes the quote, NOT the reference. A payment that arrives after
  -- expiry is still that user's money and is still credited -- the watcher
  -- looks the reference up regardless of status. Treating expiry as a reason
  -- to reject would turn a slow bank transfer into a lost deposit.
  "status" text DEFAULT 'AWAITING' NOT NULL,

  -- Filled in when the watcher credits it. `deposit_ref` is the origin
  -- chain's own identifier for the payment, so an operator can trace a credit
  -- back to one transaction without trusting this row's arithmetic.
  "credited_amount" numeric(38, 6),
  "deposit_ref" text,
  "credited_at" timestamp with time zone,

  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

-- The lookup the watcher makes on every arriving deposit.
CREATE INDEX IF NOT EXISTS "deposit_intents_account_ref_idx"
  ON "deposit_intents" ("account_ref");

-- "What am I waiting on?", per user.
CREATE INDEX IF NOT EXISTS "deposit_intents_user_status_idx"
  ON "deposit_intents" ("user_id", "status");
