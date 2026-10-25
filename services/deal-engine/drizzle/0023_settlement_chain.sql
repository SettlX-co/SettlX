-- Which chain a deal settles on, fixed when the deal is created.
--
-- A deployment's CHAIN setting decides where NEW deals go. It must not decide
-- where an existing deal's money is: a deal escrowed on Stellar keeps settling
-- in its Soroban contract after the deployment moves to SecureX. So the chain
-- is recorded on the row and every settlement step reads it from there.
--
-- Every deal written before this column settled on Stellar, except the
-- SecureX demonstration's, which recorded its chain in the deal context.
ALTER TABLE "deals" ADD COLUMN IF NOT EXISTS "settlement_chain" text NOT NULL DEFAULT 'stellar';
--> statement-breakpoint
UPDATE "deals" SET "settlement_chain" = 'securex' WHERE "context"->>'chain' = 'securex';
