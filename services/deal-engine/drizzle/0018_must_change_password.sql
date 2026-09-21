-- A password somebody else chose is a password that must be changed.
--
-- Until now there was no way for ANY user to change their own password --
-- not in the API, not in the UI, only a CLI an operator runs on the host. So
-- an account issued a temporary credential kept it, and "temporary" was a
-- word in a handover note rather than a property of the system.
--
-- The flag is enforced SERVER-SIDE: a session carrying it is refused by every
-- route except the password change. A client-side prompt would be a
-- suggestion, and the credential it is protecting has by then been typed into
-- a terminal, read off a screen and quite possibly pasted into a chat.
--
-- Defaults to false so every existing account is unaffected. Only accounts
-- created or reset with a temporary password get it set.
ALTER TABLE "operators" ADD COLUMN IF NOT EXISTS "must_change_password" boolean DEFAULT false NOT NULL;
ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "must_change_password" boolean DEFAULT false NOT NULL;
