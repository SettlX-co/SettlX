-- How many times a burned withdrawal's payout has failed; STUCK after enough (rails/withdrawals.ts).
ALTER TABLE "securex_withdrawals" ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0 NOT NULL;
