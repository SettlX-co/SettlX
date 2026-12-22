-- A deal in BTC is priced to one mBTC unit: 6 decimals, 100 satoshis (services/deal-engine/src/deal-amount.ts).
-- numeric(20,2) becomes numeric with no scale of its own. Postgres keeps each stored value's scale, so an amount that
-- reads '100.00' still reads '100.00': the parties signed documents that carry it. The form is fixed by the engine from
-- here on (canonicalDealAmount): two decimals for USD and fiat, up to six for BTC.
-- The table is locked for it, and every query that comes while the lock is waited for queues behind it. So it waits 5 seconds
-- at most: a long transaction on deals then fails the migration, which leaves nothing of itself, and it is run again. All the
-- migrations of a run are one transaction (drizzle-orm, PgDialect.migrate), so LOCAL holds for this one and those after it.
SET LOCAL lock_timeout = '5s';
--> statement-breakpoint
ALTER TABLE "deals" ALTER COLUMN "total_amount" TYPE numeric;
--> statement-breakpoint
-- The bounds the type no longer sets: at most 6 decimals, and the 18 whole digits numeric(20,2) took. NaN and Infinity
-- are above every number, so the second refuses them too.
ALTER TABLE "deals" ADD CONSTRAINT "deals_total_amount_bounds" CHECK (scale("total_amount") <= 6 AND abs("total_amount") < 1000000000000000000);
