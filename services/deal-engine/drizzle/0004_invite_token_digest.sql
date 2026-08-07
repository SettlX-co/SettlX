-- Seller invite tokens become one-way.
-- See docs/Confidentiality-Spec.md §3c.3 (D).
--
-- `seller_invites.token` held a 24-byte bearer credential in plaintext. Anyone
-- with read access to the database — a dump, a read replica, a support query —
-- could take a PENDING row and use its token to claim that seller account and
-- set its password. That is privilege escalation, not merely a confidentiality
-- problem, so the token is replaced by an HMAC digest rather than encrypted:
-- there is no reason the platform ever needs to recover the original value.
--
-- Existing PENDING invites keep working: `token` is made nullable and retained
-- so links already emailed remain redeemable until they expire (7 days).
-- DealRepository.getInvite looks up by digest first and falls back to the
-- plaintext column. Once no PENDING rows carry a token, migration 0005 should
-- drop the column and the fallback.

ALTER TABLE "seller_invites" ADD COLUMN IF NOT EXISTS "token_digest" text;--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "seller_invites_token_digest_key"
	ON "seller_invites" ("token_digest");--> statement-breakpoint

-- New invites write only the digest, so the old column can no longer be NOT NULL.
ALTER TABLE "seller_invites" ALTER COLUMN "token" DROP NOT NULL;--> statement-breakpoint

-- A row must carry one identifier or the other, never neither.
ALTER TABLE "seller_invites" ADD CONSTRAINT "seller_invites_has_identifier"
	CHECK ("token_digest" IS NOT NULL OR "token" IS NOT NULL);
