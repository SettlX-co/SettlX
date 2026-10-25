-- KYC: the result of screening an applicant against the official sanctions
-- lists (OFAC, UN, EU, UK). See src/kyc/sanctions/.
--
-- Encrypted under the applicant's own key, like the rest of their identity
-- data: a record saying "this person resembles a listed terrorist financier"
-- is about as sensitive as data gets, true or not. It is never returned to
-- the applicant -- telling someone they are under sanctions review is tipping
-- off -- and it is erased with the rest of the application.
ALTER TABLE "kyc_submissions" ADD COLUMN IF NOT EXISTS "sanctions_check" text;
