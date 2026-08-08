-- Give lc_presented_documents a deal_id.
--
-- Two things were impossible without it:
--
--  1. AUTHORISATION. `GET /v1/presented-documents/:docId/content` decrypted and
--     returned an LC presentation to ANY authenticated user — the party check
--     was an unimplemented `// TODO`. It could not be implemented, because the
--     row had no route to a deal: `presentation_id` points at a presentations
--     table that is not declared in the schema at all.
--
--  2. ENCRYPTION. Field-level encryption derives its key per deal, so a row
--     that cannot name its deal cannot be encrypted. This table was the one
--     entry the crypto registry had to drop for exactly that reason.
--
-- Nullable, because existing rows cannot be backfilled from data that does not
-- exist in this schema. The application treats a NULL deal_id as "cannot
-- authorise" and refuses the read — failing closed rather than falling back to
-- the previous behaviour of serving it to everyone.

ALTER TABLE "lc_presented_documents" ADD COLUMN IF NOT EXISTS "deal_id" uuid;--> statement-breakpoint

CREATE INDEX IF NOT EXISTS "lc_presented_documents_deal_id_idx"
	ON "lc_presented_documents" ("deal_id");
