-- One key vault per user: the passphrase-wrapped vault secret plus its three
-- recovery shares.
--
-- WHY A VAULT AT ALL. Deal keys used to derive straight from the passphrase,
-- which made two necessary things impossible. Recovery would have had to
-- restore the PASSPHRASE -- handing whoever did it every key the user will
-- ever derive, including for deals that do not exist yet. And changing a
-- passphrase changed every deal key, orphaning every deal already on chain,
-- so a user who suspected compromise had no move that did not abandon their
-- trades. Deal keys now derive from a random vault secret; the passphrase only
-- encrypts it.
--
-- NOTHING IN THIS TABLE IS SECRET ON ITS OWN, and that is the design rather
-- than a happy accident. `wrapped` is AES-GCM under a key derived from a
-- passphrase this service never sees. Each share is ECIES-wrapped to one
-- holder's public key, and no holder's private key is in this database. A full
-- dump opens nothing.
--
-- The three shares sit in ONE row deliberately. What keeps them apart is the
-- keys, not the storage: splitting them across tables or databases would look
-- like defence in depth and provide none, because a reader of any of it still
-- cannot decrypt a single share.
CREATE TABLE IF NOT EXISTS "user_vaults" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,

  -- UNIQUE, and this constraint is load-bearing. A second vault for one user
  -- silently orphans every deal key derived from the first -- every address
  -- already registered, every deal already on chain. A passphrase change
  -- replaces `wrapped` and leaves the secret alone.
  "user_id" uuid NOT NULL UNIQUE,

  -- { v, salt, iv, sealed } -- the WrappedVault shape from @settlx/shared.
  -- jsonb rather than columns because the server must never interpret it: a
  -- service that understood the wrapping would be a service that could change
  -- it without the client agreeing.
  "wrapped" jsonb NOT NULL,

  -- base64 ECIES-wrapped Shamir shares, keyed by holder: user, admin-a, admin-b.
  "shares" jsonb NOT NULL,

  -- One commitment per share, in holder order. Checked BEFORE anything is
  -- combined: Shamir carries no integrity of its own, so a substituted share
  -- reconstructs a different secret perfectly happily and the user is told, in
  -- effect, that none of their deals exist.
  "commitments" jsonb NOT NULL,

  -- Bumped on every passphrase change. A client holding a stale `wrapped`
  -- blob would keep trying an old passphrase and be told it is wrong; this
  -- lets it notice the vault moved instead.
  "version" integer DEFAULT 1 NOT NULL,

  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
