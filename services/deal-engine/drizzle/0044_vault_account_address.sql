-- The vault's account-level address (docs/Key-Vault.md, "Recovering a vault in practice"): derived in the browser from
-- the vault secret at creation, public, and what vault-recover checks a recovered secret against now that the user's
-- share opens with the recovery code rather than with a key derived from the vault. Null for vaults made before it.
ALTER TABLE user_vaults ADD COLUMN account_address text;
