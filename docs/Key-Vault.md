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

| holder | lives | covers |
|---|---|---|
| `user` | exported at creation, kept by the user | passkey *and* device both gone |
| `device` | this browser, `localStorage` | passkey lost, browser intact |
| `platform` | SettlX KMS | any single loss above |

**The platform holds one share.** It cannot reconstruct anyone's vault alone.
Until 2026-09-23 it held two — `admin-a` and `admin-b` — which meant two
colluding admins could silently assemble any user's vault and hold every deal
key that user would ever have, past and future.

The consequence is real and permanent: **lose the passkey and the browser, and
only the exported user share gets you back.** Nobody can reconstruct it, support
included. The vault screen says so in those words.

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
| `VAULT_HOLDER_PLATFORM_PRIVKEY` | its private half, on the host, read only by `vault-recover`. |

`VAULT_HOLDER_A_*` and `VAULT_HOLDER_B_*` are gone. `pnpm checkup` warns if they
are still set, because a configured-looking deployment that nothing reads is
worse than an unconfigured one.

These are secp256k1 keys for ECIES, **not** Stellar keypairs — they never sign a
transaction, which is why `keys-inventory` lists the public one but does not try
to derive it with `Keypair.fromSecret`.

## Recovering a vault in practice

`vault-recover` needs the platform share **and one the user supplies for that
run**. It cannot be run against someone without their participation:

```bash
ACCOUNT_EMAIL=someone@example.com \
RECOVERY_PEER_HOLDER=user RECOVERY_PEER_PRIVKEY=0x... \
  pnpm --filter @settlx/deal-engine exec tsx src/vault-recover.ts
```

It prints nothing secret unless `--reveal` is passed, and it proves it recovered
the *right* vault rather than merely a self-consistent one: it derives the
account key from the recovered secret and uses it to open the user's own share,
which only the real vault can do.

## Where the code is

| file | responsibility |
|---|---|
| `packages/shared/src/vault.ts` | secret, wrapping (v1 passphrase, v2 PRF), HKDF derivations |
| `packages/shared/src/vault-recovery.ts` | the 2-of-3 split and recombination, holders |
| `packages/shared/src/prf.ts` | reading a PRF result, failing closed when absent |
| `packages/shared/src/device-holder.ts` | this browser's share key |
| `apps/web/src/vault-unlock.ts` | the passkey ceremonies |
| `apps/web/src/signing.ts` | the open vault, and the keys derived from it |
| `services/deal-engine/src/vault-recover.ts` | operator-run recovery |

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
