-- Move the ancillary-cost buffer INTO the escrow contract.
--
-- Until now the 10% buffer was minted into one pooled classic account
-- (BUFFER_ACCOUNT) shared by every active deal, with each deal's slice tracked
-- only in this database. That defeated the point of an escrow: the money the
-- buyer put up for ancillary costs was not held under the contract's rules, and
-- a database error could misallocate it between deals.
--
-- The v2 contract holds it (contracts/escrow/src/lib.rs: buffer_total /
-- pay_platform_fee / pay_third_party). This migration adds the bookkeeping the
-- switchover needs.

-- Which mechanism a given deal's buffer lives under. Deals provisioned before
-- the switchover hold their buffer in the pooled account and MUST keep being
-- paid from it until they close — their escrow instance was constructed with
-- buffer_total = 0, so a pay_third_party call against it would panic. New deals
-- get 'ESCROW' written by provisionEscrow, in the same statement that records
-- the contract id, so the marker can never disagree with the contract it
-- describes.
--
-- The default is deliberately the OLD value: a row that reaches the database
-- through a path we missed degrades to the mechanism that is already funded,
-- rather than to one whose contract holds nothing.
ALTER TABLE "deals" ADD COLUMN "buffer_location" text DEFAULT 'POOLED' NOT NULL;

-- The contract's idempotency key for buffer payouts. `pay_platform_fee` and
-- `pay_third_party` both refuse a payout_ref they have already executed, so a
-- retry after a lost confirmation cannot pay twice — but only if the caller
-- reuses the SAME ref on the retry. A sequence gives every reservation one
-- stable u64 that survives a restart; a random value per attempt would defeat
-- the whole mechanism.
--
-- Global rather than per-contract: refs only need to be unique within one
-- escrow, and a global sequence satisfies that trivially while also making the
-- ref a usable primary reference in support conversations.
ALTER TABLE "buffer_ledger" ADD COLUMN "payout_ref" bigserial NOT NULL;
--> statement-breakpoint
ALTER TABLE "buffer_ledger" ADD CONSTRAINT "buffer_ledger_payout_ref_uniq" UNIQUE ("payout_ref");
--> statement-breakpoint

-- Which contract entry point a reservation corresponds to. Under the pooled
-- mechanism the platform fee was minted separately and was never a buffer draw,
-- so every existing row is a third-party payment — hence the default.
ALTER TABLE "buffer_ledger" ADD COLUMN "kind" text DEFAULT 'THIRD_PARTY' NOT NULL;
