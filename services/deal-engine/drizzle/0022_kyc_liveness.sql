-- KYC: the selfie check (src/kyc/face/).
--
-- `selfie_ref` is one straight-on photo from the check, kept so a reviewer can
-- put the applicant's face next to the document's. Stored like the document
-- itself: encrypted under the applicant's own key, in the private blob store.
--
-- `liveness_check` is what the server measured: the head turns it asked for
-- and saw, whether every photo shows the same face, and how close that face
-- is to the document's. Encrypted under the applicant's key, never shown to
-- the applicant beyond "try again", and erased with the rest.
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "selfie_ref" text;
--> statement-breakpoint
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "selfie_sha256" text;
--> statement-breakpoint
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "liveness_check" text;
