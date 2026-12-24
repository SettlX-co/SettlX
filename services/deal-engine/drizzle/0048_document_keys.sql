-- Each deal document's own key, wrapped under its deal's key (services/deal-engine/src/doc-crypto.ts,
-- docs/Confidentiality-Spec.md R1). NULL marks a file stored before, under the platform key DOC_ENCRYPTION_KEY:
-- it stays readable, and nothing is encrypted again.
ALTER TABLE "lc_presented_documents" ADD COLUMN "wrapped_key" text;
--> statement-breakpoint
ALTER TABLE "inspection_files" ADD COLUMN "wrapped_key" text;
