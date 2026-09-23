# Party-held keys on every chain

**Date:** 2026-09-23
**Status:** approved, not yet implemented

## What this changes

Today a party's Stellar address is a custodial account whose sole signer is
`PLATFORM_SIGNER`. The escrow is 2-of-3 between buyer, seller and SettlX, but
two of those three seats are signed by one platform key, so the threshold is
enforced by rows in Postgres rather than by the chain. Every honest description
of the system — `release.orchestrator.ts`, MOU Article 18 bis.3, the generated
deposit certificate — has to carry the same caveat: *the separation is
structural, not cryptographic.*

This removes the caveat. A party's key is derived in their own browser from a
vault the platform cannot open, and the platform stops being able to produce a
party's signature.

## What already exists

The design is largely built, for SecureX only:

- `packages/shared/src/vault.ts` — vault secret, wrap/unwrap/rewrap, and
  `dealKeyFromVault` (HKDF, per-deal, secp256k1).
- `packages/shared/src/vault-recovery.ts` — 2-of-3 Shamir with commitments,
  dependency-injected via `ShareCrypto` so the browser bundle does not import
  the chain repo at build time.
- `apps/web/src/signing.ts` — the vault in the browser, module-local, cleared
  on `lock()`, never sent anywhere.
- `user_vaults` and `signing_keys` tables; `POST /v1/signing-keys`,
  `GET /v1/signing-keys/me`; a `vault-recover` CLI.

`activeChain()` is consulted in three places. Stellar — the default, and what
the demo runs — uses none of it.

## Decisions

1. **Unify both chains on the vault.** Stellar party addresses come from the
   same vault, derived per deal, rather than from `user_wallets`.
2. **Holders become `user` / `device` / `platform`.** Today they are `user`,
   `admin-a`, `admin-b`: two platform shares, so two colluding admins can
   assemble any user's vault silently and hold every deal key that user will
   ever have. `vault-recovery.ts` names this as an unmitigated product
   decision. One platform share fixes it. The cost is real and permanent: a
   user who loses both their passkey and their device is unrecoverable, and
   support cannot help them.
3. **Passkey PRF replaces the passphrase.** No fallback. A user whose
   authenticator cannot do PRF cannot use the platform.
4. **`@securex/core` keeps its `link:` junction.** `apps/web/package.json`
   already depends on it, so the web build already requires the sibling repo;
   unifying Stellar adds no new coupling. Vendoring would put a second copy of
   a secret-sharing implementation in the tree, which is the failure
   `vault-recovery.ts` warns about — invisible until the day shares will not
   recombine. `doctor.ts` gains a probe that fails loudly when the package
   cannot be resolved.

## Non-goals

- Migrating existing escrows. Their signer set is fixed at deployment and
  cannot change. They keep the legacy path permanently.
- Replacing `PLATFORM_SIGNER` for anything other than party seats. It still
  sponsors reserves, pays fees, and signs platform-owned accounts.
- Touching the timelock refund. It requires no signature by design and is the
  payer's protection when no party can or will sign.

## Architecture

### `packages/shared`

`stellarKeyFromVault(vault, salt)` alongside the existing `dealKeyFromVault`:
same HKDF, distinct info string, Ed25519 output. The distinct info string is
load-bearing — deriving both curves from one output would mean a leaked key on
one chain compromised the other.

`wrapVault(secret, passphrase)` becomes `wrapVault(secret, kek)`. The KEK is
supplied by the caller and comes from the passkey PRF output. One code path;
no passphrase branch remains.

`VAULT_HOLDERS` becomes `['user', 'device', 'platform']`. The positional
mapping onto `@securex/core`'s `['buyer', 'seller', 'platform']` slots is
unchanged and remains load-bearing: `commitments[i]` corresponds to
`CORE_SLOTS[i]` and therefore to `VAULT_HOLDERS[i]`.

### `apps/web`

`signing.ts` gains `stellarWalletFor(deal)`. `unlock()` takes a PRF assertion
rather than a passphrase. A device keypair is generated on first use per
browser, registered, and holds the `device` share.

### `services/deal-engine`

`chain-wallets.ts` resolves a party's Stellar address from `signing_keys`
rather than `user_wallets`; `buyerAddress`/`sellerAddress` in
`release.orchestrator.ts` follow.

`approverSigners()` already reads the contract's signer set to distinguish
eras. It gains a third case: escrows whose party seats are vault-derived, where
the platform holds no key for the party and the signature must come from the
client.

### The signing path inverts

Today: approve → row in Postgres → server builds the transaction →
`authorizeEntry(entry, platformSigner())` → submit.

New: approve → server returns the unsigned auth entry → the browser derives the
deal key from the vault and signs → signature posted back → server assembles
and submits.

A release therefore needs a live, unlocked party. Proposals gain an explicit
awaiting-signature state so a deal is not silently stuck between an approval
and a signature.

### Feature flag

`PARTY_CUSTODY=platform|vault`, defaulting to `platform`. New escrows are
provisioned with vault-derived party addresses only under `vault`. This keeps
the current behaviour runnable throughout, which matters because the change
touches the code that moves money.

## Migration

- **Existing escrows** keep the legacy path. Non-negotiable and already
  handled by the era detection in `approverSigners()`.
- **Existing vaults** need re-splitting when the holder set changes. Check
  whether any exist in production before designing a migration; there may be
  none.
- **Demo accounts** need vaults and passkeys provisioned, or the quick-login
  buttons break the moment `PARTY_CUSTODY=vault`.

## Testing

Shared: Ed25519 derivation is deterministic and independent of the secp256k1
path; PRF-KEK wrap/unwrap round-trips; the holder rename keeps share-to-
commitment correspondence.

Deal-engine: party addresses resolve from `signing_keys`; escrows provision
with party-derived addresses; auth entries assemble correctly from
client-supplied signatures; **legacy escrows still sign through the platform
path** — there are live deals on it.

Web: per-deal Stellar wallet derivation matches what the server registered.

## Risks

The signing inversion touches the most dangerous code in the system. The flag
exists so it can be built and tested without the current path degrading.

No-fallback PRF will exclude some corporate laptops. This is a deliberate
choice and should be validated against the actual counterparties before the
flag is turned on for them.

Losing both passkey and device is unrecoverable by design. Support must be
told this before the first user hits it, not after.
