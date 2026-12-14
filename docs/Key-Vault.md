# The key vault

How a counterparty's signing keys are held, unlocked and recovered.

## What it is

One random 32-byte **vault secret** per user. Every deal key derives from it by
HKDF. The user never sees it, never types anything, and never handles a seed
phrase — the whole of "web3" is invisible to them.

```
passkey (PRF)  ──unwraps──▶  vault secret  ──HKDF──▶  per-deal keys
                                                       ├─ secp256k1  (SecureX)
                                                       └─ Ed25519    (Stellar)
```

Deriving per deal rather than per user is what keeps a counterparty's deals
unlinkable on chain: two deals by the same party share no address.

Both curves come from the same vault under **different HKDF info strings**. That
separation is load-bearing — a shared derivation would mean a key leaked on one
chain is the key on the other.

## Unlocking: the passkey, and nothing else

The vault is encrypted under a key derived from the WebAuthn **PRF extension**.
The authenticator computes it inside its secure element from a salt, and
releases only the derived value. The private key never leaves the device, and
each evaluation needs a user gesture.

**There is no passphrase and no fallback.** A device whose authenticator cannot
evaluate PRF gets a named error rather than a weaker way in. This is deliberate:
offering a fallback sets the security of every vault to whichever path an
attacker prefers, and a user who fell back once would never know they had. It
does exclude some older and some managed corporate devices.

The server's part is one challenge. It never sees the salt — that lives in the
wrapped blob the client already holds — and it cannot compute the PRF output, so
**it cannot open a vault it stores**.

## Recovery: two of three

The vault secret is split 2-of-3 with Shamir, each share ECIES-wrapped to one
holder's public key, each with a commitment so a bad share is caught before
anything is reconstructed rather than after.

Since 2026-12-14 each ECIES-wrapped share is **sealed again with ML-KEM-768**
(FIPS 203) to the same holder's post-quantum key
(`packages/shared/src/share-kem.ts`). All three shares sit in one database row,
and a quantum computer recovers a secp256k1 private key from its public key:
the platform's is published to every client, and any other holder key whose
public half leaks gives a second. Without the second layer, a dump taken today
opens two shares later, which is the whole vault. With it, opening a share needs the holder's
ML-KEM key and its secp256k1 key; either layer alone keeps the share closed.

Each holder's ML-KEM key is independent of its secp256k1 key, because a key
derived from a secp256k1 private key falls with it:

| holder | ML-KEM-768 key from |
|---|---|
| `user` | the user's recovery code, HKDF info `settlx:recovery-code:ml-kem-768:<account salt>` (`userHolderKeysFromCode`) |
| `device` | 32 random bytes in this browser, `localStorage` `settlx.device-holder-kem.v1` |
| `platform` | `VAULT_HOLDER_PLATFORM_KEM_SEED` in OpenBao; its public key is served by `/v1/vault/holders` |

A sealed share reads `mlkem768.v1.` + base64(ML-KEM ciphertext, AES-GCM IV,
AES-256-GCM of the ECIES share under HKDF-SHA256 of the shared secret). The
holder's name is bound in the HKDF info and as GCM associated data. The server
refuses a vault whose shares lack the layer (`VAULT_SHARE_NOT_PQ`), and answers
503 on `/v1/vault/holders` while the platform's ML-KEM key is not configured.
Vaults created before the layer keep their ECIES-only shares; they stay
recoverable, and are exactly as exposed as before.

| holder | lives | covers |
|---|---|---|
| `user` | a recovery code shown once at creation, written down by the user | passkey *and* device both gone |
| `device` | this browser, `localStorage` | passkey lost, browser intact |
| `platform` | SettlX KMS | any single loss above |

**The platform holds one share.** It cannot reconstruct anyone's vault alone.
Until 2026-09-23 it held two — `admin-a` and `admin-b` — which meant two
colluding admins could silently assemble any user's vault and hold every deal
key that user would ever have, past and future.

The consequence is real and permanent: **lose the passkey and the browser, and
only the recovery code gets you back.** It is shown once and stored nowhere, so
nobody can show it again, support included. The vault screen says so in those
words.

## The recovery code

Since 2026-12-14 the `user` holder's two keys derive from a **recovery code**,
not from the vault (`packages/shared/src/recovery-code.ts`). Before, both derived
from the vault secret: the ECIES key was the account-level deal key and the
ML-KEM seed came from the vault, so nothing but the vault opened the user share,
and a user without passkey and browser could not recover.

The code is 20 random bytes (160 bits), generated in the browser at vault
creation and shown once on the vault screen as nine groups of four Crockford
base32 characters, the last group a check (the top 20 bits of SHA-256 of the
bytes) that names a mistyped code as mistyped. Typing it back ignores case,
spaces and hyphens and reads O as 0, I and L as 1. It is never stored, never
sent: `storeVault` posts named fields only. The vault screen keeps it, in memory,
until the user clicks "I have written it down": leaving the screen, a session
expiry or a lost reply to the store call does not lose it, Lock waits for it,
and closing the tab asks first.

Both keys are HKDF-SHA256 of the code, empty salt, under separate labels bound
to the user:

| key | HKDF info |
|---|---|
| secp256k1 (ECIES) | `settlx:recovery-code:secp256k1:<account salt>`, `:<n>` appended in the vanishing case the output is not a scalar |
| ML-KEM-768 seed | `settlx:recovery-code:ml-kem-768:<account salt>` |

Neither derives from the other, so a quantum computer that recovers the
secp256k1 key gets nothing toward the ML-KEM one. Neither public key is
registered or published. Vaults created before this change have a user share
nothing opens; on the devnet they are disposable test data and were not
migrated.

Recovery does not change any key. Deal keys derive from the vault secret, so
every address already registered and every deal already on chain survives it.

## What two shares are worth

Whoever assembles two shares holds every deal key of that user, for every deal,
past and future. Not one signature, not one deal. That is why the platform holds
one, and why the third is the user's rather than a second platform key.

## Configuration

| variable | what |
|---|---|
| `VAULT_HOLDER_PLATFORM_PUBKEY` | secp256k1 public key clients wrap the platform share to. Without it `GET /v1/vault/holders` answers 503 and nobody can create a vault. |
| `VAULT_HOLDER_PLATFORM_PRIVKEY` | its private half, in OpenBao, read only by `vault-recover`. |
| `VAULT_HOLDER_PLATFORM_KEM_PUBKEY` | the platform's ML-KEM-768 public key (base64) every share is sealed to. Without it, or if it does not decode, `GET /v1/vault/holders` answers 503. `pnpm --filter @settlx/deal-engine vault:holder:kem-pubkey` prints it from the seed. |
| `VAULT_HOLDER_PLATFORM_KEM_SEED` | its 32-byte seed, in OpenBao only, made there by `ops/openbao/remote new-seed HOST SHARE SHARE VAULT_HOLDER_PLATFORM_KEM_SEED` and never printed. Read only by `vault-recover` and `vault:holder:kem-pubkey`. Replacing it strands the platform share of every vault. |

`VAULT_HOLDER_A_*` and `VAULT_HOLDER_B_*` are gone. `pnpm checkup` warns if they
are still set, because a configured-looking deployment that nothing reads is
worse than an unconfigured one.

These are secp256k1 keys for ECIES, **not** Stellar keypairs — they never sign a
transaction, which is why `keys-inventory` lists the public one but does not try
to derive it with `Keypair.fromSecret`.

## Recovering a vault in practice

`vault-recover` needs the platform share **and one the user supplies for that
run**. It cannot be run against someone without their participation:

With the user's recovery code (passkey and browser both gone):

```bash
ACCOUNT_EMAIL=someone@example.com RECOVERY_PEER_HOLDER=user RECOVERY_CODE=XXXX-XXXX-... \
  pnpm --filter @settlx/deal-engine exec tsx src/vault-recover.ts
```

With the browser's holder keys (passkey lost, browser kept):

```bash
ACCOUNT_EMAIL=someone@example.com \
RECOVERY_PEER_HOLDER=device RECOVERY_PEER_PRIVKEY=0x... RECOVERY_PEER_KEM_SEED=0x... \
  pnpm --filter @settlx/deal-engine exec tsx src/vault-recover.ts
```

Each holder brings both of its keys. The platform's, the secp256k1 private key
and the 32-byte ML-KEM seed, come from OpenBao. The user's both derive from
`RECOVERY_CODE` and the account's user id; raw keys for the user are refused.
The device's are this browser's `settlx.device-holder.v1` and
`settlx.device-holder-kem.v1` (hex, `0x` optional); creating a vault is refused
in a browser that cannot keep them. A vault from before the ML-KEM layer needs
no seed. Everything the user brings goes in the environment for that run, never
in argv.

It prints nothing secret unless `--reveal` is passed, and it proves it recovered
the *right* vault rather than merely a self-consistent one, in two checks:

- **The account address recorded with the vault.** At creation the browser
  derives the vault's account-level address (`accountSalt`) and sends it with the
  vault; the server stores it in `user_vaults.account_address` and refuses a
  vault without one (`VAULT_ACCOUNT_ADDRESS_MISSING`). The tool derives the same
  address from the recovered secret: only the real vault gives it. This is the
  check the tool always made, in another form: it used to open the user's share
  with the account key derived from the recovered vault, and that share now
  opens only with the recovery code.
- **The keys the user registered.** Every deal key the user registered
  (secp256k1 for SecureX, Ed25519 for Stellar, and an account key if one was
  registered) is derived from the recovered secret and compared. These live
  outside the vault record, so a record replaced whole, shares, commitments and
  address together, passes the first check and fails this one. One match is
  proof, since a wrong secret matches none; a key registered before the vault
  existed never derived from it and is not counted against it.

A recorded address that does not derive, or registered keys none of which do,
is a `WARNING`: the tool exits 1 and reveals nothing. A vault from before the
recorded address whose user registered no key is reported `UNPROVEN`.

## Where the code is

| file | responsibility |
|---|---|
| `packages/shared/src/vault.ts` | secret, wrapping (v1 passphrase, v2 PRF), HKDF derivations |
| `packages/shared/src/vault-recovery.ts` | the 2-of-3 split and recombination, holders |
| `packages/shared/src/recovery-code.ts` | the user's recovery code and the two user holder keys from it |
| `packages/shared/src/share-kem.ts` | the ML-KEM-768 layer on each share: holder keys, seal, open |
| `packages/shared/src/prf.ts` | reading a PRF result, failing closed when absent |
| `packages/shared/src/device-holder.ts` | this browser's share key |
| `apps/web/src/vault-unlock.ts` | the passkey ceremonies |
| `apps/web/src/signing.ts` | the open vault, and the keys derived from it |
| `services/deal-engine/src/vault-recover.ts` | operator-run recovery |
| `services/deal-engine/src/vault-recover-core.ts` | its logic: holder keys, opening the shares, proving the vault |

The Shamir implementation itself is `@securex/core`, a path link to the private
blockchain repo. There is deliberately no second copy: a duplicate
secret-sharing implementation is invisible until the day it produces shares that
will not recombine, and by then a user's vault is gone. `pnpm checkup` fails
when it cannot be resolved.

## Still to come

Stellar party wallets are still custodial: `PLATFORM_SIGNER` produces the
signature for a party's address, so the escrow's 2-of-3 between buyer, seller
and SettlX is enforced by the application rather than by the chain. The vault
can now derive the Ed25519 keys that fix this; wiring them into escrow
provisioning and inverting the signing path is the next piece of work, behind
`PARTY_CUSTODY`. See `docs/superpowers/specs/2026-09-23-vault-party-custody-design.md`.
