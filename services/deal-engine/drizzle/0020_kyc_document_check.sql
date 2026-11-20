-- KYC: the back of an ID card, and the server's own check of the document.
--
-- A national ID card prints its machine-readable zone on the BACK. With only
-- one side on file the check had nothing to read for every ID-card applicant,
-- so the back is a second document, stored exactly as the front is: encrypted
-- under the applicant's own key, in the private blob store, never on IPFS.
--
-- `document_check` is what the server read off the document (OCR of the MRZ,
-- its check digits) and how that compares with what the applicant typed. It
-- holds the name and birth date as printed on the document, so it is
-- encrypted under the applicant's key like every other identifying column
-- here (see crypto/schema-map.ts), and erased with them.
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "document_back_ref" text;
--> statement-breakpoint
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "document_back_sha256" text;
--> statement-breakpoint
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "document_check" text;
