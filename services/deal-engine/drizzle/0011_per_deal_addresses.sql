-- A fresh Stellar address per party per deal (Confidentiality-Spec §R10).
--
-- One address per user, reused across every deal, makes a trading house's whole
-- book readable by anyone: its deals are trivially linkable to each other, its
-- total volume is a sum, and its counterparty graph is a query. None of that is
-- fixed by encrypting the database, because the leak is on the public ledger.
--
-- A per-deal address leaves an observer with an anonymous contract instance and
-- a sequence of numbers with nothing to attach them to. Note precisely what this
-- buys: pseudonymity and unlinkability, NOT amount confidentiality. Deal sizes
-- and their timing stay public — see §4.4.

-- NULL = the account-level wallet (identity, balances, the address a customer
-- sees). NOT NULL = an address used only for that one deal.
ALTER TABLE "user_wallets" ADD COLUMN "deal_id" uuid;
--> statement-breakpoint

-- The old constraint allowed exactly one wallet per user, which is the thing
-- being removed. Two partial indexes replace it, because a plain UNIQUE over
-- (user_id, deal_id) would not constrain the account-level rows at all —
-- Postgres treats NULLs as distinct, so a user could accumulate any number of
-- "account-level" wallets and `walletForUser` would return whichever came back
-- first.
ALTER TABLE "user_wallets" DROP CONSTRAINT IF EXISTS "user_wallets_user_id_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "user_wallets_account_uniq"
  ON "user_wallets" ("user_id") WHERE "deal_id" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "user_wallets_deal_uniq"
  ON "user_wallets" ("user_id", "deal_id") WHERE "deal_id" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX "user_wallets_deal_idx" ON "user_wallets" ("deal_id");
