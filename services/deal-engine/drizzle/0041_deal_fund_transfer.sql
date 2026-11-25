-- The hot wallet's transfer that pays a deal's funding from the buyer's account (securex/runtime.ts fundFromAccount,
-- accounts/deal-fund.ts) is written on its DEAL_FUND entry before it is broadcast: its hash in tx, its nonce here, so a
-- retry reads how that transfer stands instead of sending the buyer's part twice. Null on every other entry.
ALTER TABLE account_entries ADD COLUMN tx_nonce integer;
