# Confidentiality Specification

**Requirement:** no information held in the smart contract or in documents stored
on IPFS may be readable by an external party. Encryption must be strong enough
that no external route to plaintext exists.

This document states what that requires, what is achievable, and — importantly —
**one part of the requirement that cannot be met on Stellar today**, so the
constraint is designed around rather than discovered late.

---

## 1. Summary of findings

| Surface | Externally readable today? | Achievable target |
|---|---|---|
| Document *content* on IPFS | No — AES-256-GCM ciphertext | ✅ Closable to everyone outside SettlX + deal parties (see §R2) |
| **Milestone content in Postgres** | **Yes — plaintext** (titles, descriptions, inspector notes, dispute reasons, filenames, photo GPS) | ✅ Fully closable — see §3b |
| Document *metadata* (filename) sent to Pinata | ✅ Closed — nothing is sent to Pinata any more (§R7) | Done |
| Document ciphertext *retrievability* | ✅ Closed for new documents — private store (§R7). Documents pinned before the move stay public **permanently**; a CID cannot be unpublished | Done, with an irreducible residue |
| Contract state: identities, descriptions | Addresses yes; no names/descriptions stored | ✅ Closable to unlinkable addresses |
| Contract state: **amounts** | **Yes — public** | ❌ **Not closable on Stellar today** — see §4 |
| Token transfer amounts on the ledger | **Yes — public** | ❌ **Not closable** — see §4 |

The document side of the requirement can be met in full. The on-chain side can be
met for *identity and commercial description* but **not for amounts**.

---

## 2. What is actually exposed today

### 2.1 Documents — the primitive is sound, the key management is not

`doc-crypto.ts` uses AES-256-GCM with a random 12-byte IV per document and stores
the auth tag. The algorithm choice, IV handling, and authenticated-encryption
usage are all correct.

Three problems sit around it:

**(a) One platform-wide key encrypts every document.**
`DOC_ENCRYPTION_KEY` is a single 32-byte value read from the environment
(`doc-crypto.ts:5-11`). Every document for every deal for every customer is
encrypted under it. Compromise of that one value — a leaked `.env`, a host
backup, a misconfigured log — decrypts the entire historical corpus at once.
There is no blast-radius containment and no per-deal or per-recipient separation.

> **Closed for new documents** — each has its own key, wrapped under its deal's
> (§R1). Files stored before migration 0048 stay under `DOC_ENCRYPTION_KEY`, which
> encrypts nothing new. `pnpm checkup` counts them.

**(b) The filename is pinned to Pinata in cleartext.**
```ts
form.append('pinataMetadata', JSON.stringify({ name: `${name}.enc` }));  // ipfs.ts:14
```
The blob is ciphertext, but the *name* is not. Pinata — and anyone with access to
the pinning account — sees a list like `Bill of Lading - Cargo 4400t Wheat.enc`.
Filenames in trade documents routinely carry counterparty, commodity, tonnage and
vessel. This leaks much of what the encryption was protecting.

> **Closed.** Nothing is sent to a pinning service any more, so no filename
> leaves the platform. `lc_presented_documents.filename` is itself encrypted
> under the deal's key (§3c.3), for the same reason.

**(c) The ciphertext is permanently and globally retrievable.**
IPFS is public content-addressed storage. Anyone holding a CID can fetch the
ciphertext forever, from any gateway, with no access control and no revocation.
Confidentiality rests entirely and permanently on key secrecy.

> **Closed for new documents** — they go to an access-controlled store (§R7).
> **Not closable for documents already pinned**: a CID cannot be unpublished, so
> that ciphertext is retrievable forever by anyone who has the hash. `pnpm
> checkup` counts those rows. If any of them matter, the only real remedy is to
> treat them as disclosed and re-issue the underlying documents.

This matters more than it first appears. Trade documents carry confidentiality
obligations measured in **decades**. Ciphertext that an adversary can harvest
today and store indefinitely is exposed to any future break — including a
cryptographically relevant quantum computer against the key-wrapping layer
("harvest now, decrypt later"). AES-256 itself is not the weak point; whatever
protects the key is.

### 2.2 Contract state — everything in it is public

Soroban contract storage is public ledger data. Anyone can read it via
`getLedgerEntries`, and transaction arguments are visible in the envelope.
Currently exposed for every deal:

- Buyer, seller, platform, and all three signer addresses
- `Total` (the invoice amount), `buffer_total`, `platform_fee`
- `Released`, `BufferSpent`, `PlatformPaid` — the running settlement position
- Every tranche amount and the exact timestamp it moved
- Every third-party payee address and payout amount
- `CreatedAt`, `LastActivity`, and the refund deadline

One credit worth recording: the contract stores **no commercial descriptions** —
no asset description, no deal reference, no counterparty names, no incoterm.
Those live only in Postgres. That is the right instinct and must be preserved.

---

## 3. Requirements — documents

### R1. Envelope encryption with per-document keys

Replace the single platform key with a two-layer scheme:

1. Each document gets a fresh random **Data Encryption Key** (DEK), AES-256-GCM.
2. The DEK is **wrapped separately for each authorized recipient** under that
   recipient's public key.
3. The wrapped DEKs are stored alongside the document record; the ciphertext
   stores no key material.

Use **HPKE (RFC 9180)** in mode_base with `DHKEM(X25519, HKDF-SHA256)`,
`HKDF-SHA256`, `AES-256-GCM` for the wrapping. It is standardised, has vetted
implementations, and avoids hand-rolled key agreement.

Consequence: compromising any one recipient's key exposes only the documents
shared with that recipient. There is no key whose loss exposes the corpus.

**Implemented, with one recipient: the platform** (`doc-crypto.ts`, LC presentations
and inspection files). Each file is sealed under a random DEK. The DEK is wrapped with
AES-256-GCM under the deal's own key (`deal:<dealId>`, `crypto/key-service.ts`) and
stored on the file's row as `wrapped_key`. What differs from the text above, and what
it does not give:

- **No HPKE.** §R2 made SettlX the only party that decrypts: buyer, seller and
  inspector read through its authenticated routes and hold no unwrapping key. With
  one recipient that is also the sender, a symmetric wrap is enough.
- **Erasure reaches the files.** The deal's key is derived from the root key and the
  deal's erasable secret, so destroying the secret makes every DEK of the deal
  unrecoverable, and with it any surviving copy of a file. A database backup made
  before the erasure still holds the secret, until that backup is deleted.
- **The root key still opens the corpus, together with the database.** Per-deal keys
  are derived from `DATA_ROOT_KEY` in the application's memory; §R3's key service is
  what would change that.
- **The version marker** is `wrapped_key` itself: `d1.…` for this scheme, null for a
  file stored before it, under `DOC_ENCRYPTION_KEY`. Those are not re-encrypted.

### R2. Trust boundary — DECIDED: SettlX is inside it

**Product decision: SettlX must be able to read deal documents.** As escrow agent
it needs them for dispute arbitration, compliance and KYC review, and customer
support. Documents are therefore **platform-linked, not customer-linked**.

This is a legitimate and common model for a regulated intermediary, but it must
be stated precisely, because it defines what may be claimed:

> Documents are unreadable by **any party outside SettlX and the deal's own
> participants**. SettlX, acting as escrow agent, can decrypt them through an
> authenticated, audited path.

What this still defeats — which is most of the realistic threat:
- Anyone fetching the blob from storage or a CDN
- The storage or pinning provider
- Database exfiltration, stolen backups, a leaked `.env`
- An attacker who obtains application secrets but not live key-service access

What it does not defeat, and must not be claimed to:
- A malicious insider at SettlX
- An attacker who achieves live key-service invocation rights
- Legal compulsion of SettlX

The recipient set for a document is therefore: **the platform key service**, the
deal's buyer, the deal's seller, and the assigned inspector for that milestone's
documents only.

### R3. Tier A — key service holds the unwrapping keys

Per-document DEKs (§R1) are wrapped to a key held in a **KMS or HSM**, never in
application memory, never in an environment file.

Requirements on that key service:

- **Unwrap is an authenticated, per-operation, audit-logged call.** The
  application never receives the wrapping key itself — only the unwrapped DEK for
  one specific document, for one specific authorized request.
- **Every unwrap records who, what, and why**: actor identity, document id, deal
  id, the authorization basis (deal party / arbitration / compliance review), and
  the request id — written into the existing hash-chained audit log.
- **Key rotation without re-encrypting the corpus**: rotate the wrapping key and
  re-wrap DEKs; document ciphertext is untouched.
- **Separate wrapping keys per deal**, so a single unwrap authorization cannot be
  widened into bulk access. Compromise of one deal's authorization exposes one
  deal.
- **Rate limits and alerting on bulk unwrap.** Reading one document in a dispute
  is normal; reading four hundred in an hour is exfiltration. This is the control
  that substitutes for the cryptographic impossibility Tier B would have given.

**Partly implemented — custody at rest, not use inside a boundary.**

`secrets.ts` is now the single place any secret is obtained, with three
providers selected by `SECRET_PROVIDER`:

| Provider | Where the secret lives | Integrates with |
|---|---|---|
| `env` (default) | the process environment, as before | nothing — status quo |
| `file` | one file per secret under `SECRET_DIR` | Docker secrets, Kubernetes secrets, systemd `LoadCredential=` |
| `command` | stdout of an external program, `{name}` substituted | `aws kms decrypt`, `vault kv get`, `op read`, `gcloud kms`, `sops -d` |

`env` remains the default deliberately: changing where production reads its keys
from is an operator's decision, not a side effect of deploying.

What this buys is real but bounded. The environment of a process is readable at
`/proc/<pid>/environ`, is inherited by every child process it spawns, and lands
verbatim in core dumps and most crash reporters — none of which is true of a
secret read once from a file the service opens itself. `@settlx/settlement`
takes the resolver by injection (`setSecretResolver`), so the Stellar signing
keys follow the same custody as the data keys rather than being the one category
left behind.

**What it is not.** A secret fetched from a KMS still ends up in application
memory, so this is custody of the secret *at rest*, not use inside a boundary. A
genuine HSM means the private key never leaves it and the application asks it to
sign — which for Stellar requires replacing `tx.sign(keypair)` with
`tx.addSignature(pubkey, sig)` and passing a callback to `authorizeEntry`
throughout the settlement package. **That refactor is not done**, and its absence
is the honest limit of what is claimed here. The seam now exists for it:
resolution is already funnelled through one module, so the change is contained
to that package rather than scattered across every call site.

`pnpm checkup` reports the active provider and, under `file` or `command`, lists
any platform secret still present in the environment — because a secret arriving
through the fallback means the migration is not finished.

Because the platform can decrypt, the **access-control layer becomes the primary
confidentiality control**, not a secondary one. §R8 is therefore not optional
hardening — it is load-bearing.

> **Tier B, for the record.** Deriving recipient keys client-side (WebAuthn PRF or
> Argon2id) would make SettlX *cryptographically incapable* of reading documents.
> It was considered and rejected because it would break arbitration, compliance
> review, and support. Noted here so the trade-off is a recorded decision rather
> than an accident, and so no downstream material claims end-to-end encryption.

### R4. Key custody and recovery

With the platform holding the wrapping keys, recovery is an operational problem
rather than a cryptographic one — but the wrapping key itself becomes a single
point of total failure and must be protected accordingly:

- Wrapping keys are **non-exportable** HSM/KMS objects with versioning enabled.
- **Deletion is protected** — soft-delete with a mandatory waiting period, so a
  compromised admin credential cannot destroy the corpus irrecoverably.
- **Break-glass access requires two people**, following the same two-institution
  principle as the release quorum, and raises an alert rather than a log line.
- **Backups of wrapped DEKs** are held separately from the ciphertext store, so
  losing one system does not lose both halves.

### R5. Bind ciphertext to its context

Use the AEAD's additional authenticated data: `AAD = dealId || documentId || version`.
A ciphertext lifted from one deal cannot be replayed into another; the auth tag
fails. Cheap, and it closes a class of substitution attack that encryption alone
does not.

**Implemented** for files with their own key (§R1): the scheme's version, the deal id
and the document id are bound to the file and to its wrapped key. The document id is
therefore chosen before the file is sealed.

### R6. Metadata hygiene

- Stop sending real filenames to the pinning service. Pin under an opaque
  identifier (a random UUID or the ciphertext hash). The real filename becomes
  part of the **encrypted payload**, not external metadata.
- Encrypt the document's own metadata (filename, MIME type, size class,
  document kind) into the same envelope.
- Strip EXIF and embedded metadata from inspection photographs before encryption.
- Consider padding to fixed size buckets: an 8 MB blob is a scan of a bill of
  lading; a 40 KB one is a certificate. Size alone is a signal.

### R7. Do not use public IPFS for confidential documents

This is the highest-leverage change in this document.

Public IPFS gives content-addressed integrity and permanent global availability.
For confidential trade documents, permanent global availability is a **liability,
not a feature**: it hands every adversary an offline copy to attack at leisure,
forever, with no revocation.

Separate the two concerns:
- **Integrity anchoring stays public** — the SHA-256 of the plaintext is already
  computed (`doc-crypto.ts:25`) and recorded. Anchoring that hash is what proves a
  document existed and was not altered. It reveals nothing.
- **Storage becomes private** — encrypted blobs in access-controlled object
  storage (S3 with SSE-KMS and object lock, or equivalent), reachable only through
  authenticated, authorized, rate-limited, audit-logged requests.

The result is defence in depth: an attacker must defeat both the access control
*and* the encryption, rather than only the encryption. It also removes the
harvest-now-decrypt-later exposure entirely, which no choice of cipher can.

If content-addressing is wanted for its own sake, run a **private IPFS cluster**
with no public gateway — but plain private object storage is simpler and the
security properties are the same.

**Implemented** (`blob-store.ts`). Two backends behind one interface, selected by
`DOC_STORAGE`:

- `local` — the host filesystem, at `DOC_STORAGE_PATH`. For a single-server
  deployment this is the strongest option available: nobody outside the host
  holds the ciphertext at all. It does not survive loss of the host, so the
  directory must be backed up alongside the database.
- `s3` — any S3-compatible private bucket (MinIO, R2, Wasabi, Scaleway),
  addressed with SigV4. Durable, and still access-controlled.

Content-addressing is kept, but on the **ciphertext** hash rather than the
plaintext hash. The plaintext hash is already on the row — it is what the
presenter's signature covers — so keying by it would have cost nothing in the
database and given anyone who could merely *list* the store the ability to
confirm a guessed document by hashing a candidate. A ciphertext hash carries a
random IV, so two encryptions of the same file do not even collide. The digest
is re-checked on every read, which rejects a substituted object *before* the key
is applied to attacker-chosen bytes and distinguishes "the store returned the
wrong bytes" from "this was encrypted under a different key".

`DOC_STORAGE_PATH` has no default, deliberately. A fallback such as `./data`
would place confidential ciphertext inside the deployment directory, where a
clean checkout wipes it and no database backup includes it — silently, at every
step.

**Documents pinned before this change remain on the public network and always
will.** A CID cannot be unpublished. They are still read through a gateway,
because they have to remain retrievable, and `pnpm checkup` counts them so the
size of that residue is visible. Nothing new is written there: there is no
IPFS write path left in the service.

### R8. Authorization is the primary control — fix it first

`GET /v1/presented-documents/:docId/content` currently decrypts for **any**
authenticated user; the authorization check is an unimplemented `// TODO`
(`server.ts:1955-1975`, Security Assessment §3.8). Today the strongest possible
encryption is bypassed by simply logging in.

Under Tier B this would have closed itself, because the server would hold nothing
to decrypt with. Under the Tier A model chosen in §R2 it does not close itself —
**the access-control layer is the confidentiality boundary.** Therefore:

- Every document read resolves the deal and asserts the caller is the buyer,
  seller, assigned inspector for that milestone, or an operator acting under a
  recorded arbitration or compliance basis.
- Operator access requires an explicit, recorded reason and is notified to the
  deal parties, not performed silently.
- The same party check applies to the upload path
  (`POST /v1/deals/:id/presentations/:pid/documents`), which today verifies
  neither party membership nor that the presentation belongs to the deal.

---

## 3b. Milestone content in the database — currently plaintext

Confirmed by reading `db/schema.ts`: the escrow contract holds no milestone
content, and document *files* are encrypted before leaving the platform — but the
milestone content itself is stored in Postgres as plain text. A database dump, a
read-replica, a stolen backup, or any SQL-injection or IDOR path yields it
directly.

### 3b.1 What is exposed today

| Table.column | Contains | Sensitivity |
|---|---|---|
| `milestones.title` | e.g. *"Loading at Rotterdam — 4,400t milling wheat"* | **High** — commodity, tonnage, port |
| `milestones.description` | Full milestone conditions | **High** |
| `milestones.dispute_reason` | Why a party disputed a tranche | **High** — commercially damaging |
| `inspection_missions.notes` | The inspector's control-report narrative | **High** — cargo condition, defects |
| `inspection_missions.photos` (jsonb) | `{ filename, sha256, size, at, lat, lng }` | **High** — see below |
| `inspection_missions.buyer_rating` / `seller_rating` | Counterparty assessments | Medium |
| `deal_documents.filename` | e.g. *"BL — MV Star Trader — Odessa.pdf"* | **High** |
| `lc_presented_documents.filename`, `doc_type` | Document identity | **High** |
| `lc_presented_documents.discrepancy_note` | LC discrepancy findings | **High** |
| `deals.asset_description`, `corridor`, `reference` | The deal itself | **High** |
| `audit_events.payload` (jsonb) | Event detail incl. dispute reasons, photo hashes | **High** |

**The photo GPS coordinates deserve specific attention.** `photos` stores
optional `lat`/`lng` per inspection image. Those pinpoint the warehouse, terminal,
or berth where cargo was inspected — which, combined with a timestamp, reveals
routing and counterparty facilities even if every other field were encrypted. It
is the single most revealing item in the table and the least obvious.

Note also that `filename` appears here for the same reason it appears in the
Pinata metadata leak (§2.1b): trade filenames routinely carry vessel, commodity,
port, and counterparty. Encrypting the file while storing its name in the clear
protects little.

### R11. Encrypt milestone content at field level, keyed per deal

Apply the same envelope scheme as documents (§R1), with **the deal's DEK covering
both its documents and its content fields**. One key scope per deal means one
blast radius, one authorization, and one audit trail — a request to read deal X
unwraps exactly deal X.

- **Encrypt:** every column in the table above. Free text, jsonb payloads,
  filenames, and photo geolocation.
- **Leave in plaintext:** `state`, `seq`, `pct`, `tranche_amount`, `status`,
  foreign keys, and all timestamps. These are operational fields the state
  machine, queries, and sorting depend on, and they carry no commercial content.
  Encrypting them would break the application for no confidentiality gain — the
  same amounts are already public on-chain.
- **AAD binding:** `dealId || table || column || rowId`, so a ciphertext cannot be
  moved between rows or deals.
- **Photo metadata:** strip EXIF before encryption, and encrypt `lat`/`lng`
  rather than merely omitting them from API responses — the requirement is that
  the stored data is unreadable, not that the UI hides it.

### R12. Accept the search trade-off explicitly

Encrypted columns cannot be searched with `ilike` or sorted server-side. This
directly affects `repo.list` (`deal.repository.ts:184`), which today runs a
substring search across deal fields.

Two workable options:

1. **Blind index** — store `HMAC-SHA256(key, normalize(value))` alongside the
   ciphertext for fields needing exact-match lookup (deal reference, filename).
   Gives equality search without revealing plaintext. It does leak *equality*:
   an observer learns two rows share a value, though not what it is.
2. **Client-side filtering** for free text — decrypt the caller's authorized rows
   and filter in the service. Correct and simple; acceptable at expected deal
   volumes, and it degrades predictably rather than silently.

Substring search across all deals in the database is not compatible with the
requirement. Choose the narrower search behaviour deliberately rather than
discovering the conflict during implementation.

### R13. The audit chain still has to verify

`audit_events.payload` feeds `computeHash`, which binds it into the hash chain.
Encrypt the stored payload but **compute the chain over the plaintext**, so the
chain remains meaningful; verification then requires key access. Document this,
because `verifyChain` becomes an authorized operation rather than a public one.

---

## 3c. "Encrypt the whole database" — what that resolves to

**A relational database cannot have every column encrypted and still function.**
Joins need matching keys, the state machine filters on `state`, expiries compare
timestamps, unique constraints need comparable values, and indexes over
randomly-encrypted values are useless. So the requirement has to be read as:

> **Every column that can be encrypted without breaking the database is
> encrypted. The remainder is a deliberate, documented list — and carries no
> confidential content.**

That is achievable across all 20 tables and 228 columns, and §3c.3 is the list.

### 3c.1 Encryption at rest is NOT what is being asked for here

Worth separating, because "database encryption" usually means TDE and stops
there:

| Layer | Defeats | Does **not** defeat |
|---|---|---|
| **TDE / encrypted volume / encrypted backups** | Stolen disk, decommissioned media, a leaked snapshot file | Anyone with DB credentials, `pg_dump`, SQL injection, a read replica, a compromised app host, a rogue DBA |
| **Application field-level encryption** | All of the above — the ciphertext is what is stored, so a dump yields nothing | A compromised application *with* live key-service access |

The realistic threat here is a dump or an application-level compromise, not
someone carrying a disk out of a datacentre. **TDE is table stakes and must be
enabled, but on its own it satisfies almost none of this requirement.** Both
layers are required; only the second one does the work.

### 3c.2 Three key scopes

The per-deal key from §R11 does not fit tables that are not deal-scoped (users,
wallets, operators). Four scopes cover everything:

| Scope | Covers | Rationale |
|---|---|---|
| **Per-deal DEK** | Deal content, milestones, missions, documents, amendments, audit payloads, proposals | Reading deal X unwraps exactly deal X — one blast radius, one authorization, one audit entry |
| **Per-user DEK** | Identity and PII: display names, contact details, country, inspector coverage; a deal loan's operator note | Survives a deal being closed; scoped to a data subject, which is also what a GDPR erasure request needs |
| **Compliance record key** | Per deal: who, when, how much (parties' verified identities, screening, amounts, dates, tranches, HS code, countries, on-chain transactions) | Derived from its own root (`COMPLIANCE_ROOT_KEY`) and the record's own secret, never from the deal's key, so erasing a deal leaves it readable by compliance; opened only by SettlX operators with a reason and a passkey, every opening logged; destroyed at the end of the retention period by deleting its secret |
| **Global HSM key** | Blind-index HMAC key; password-hash pepper | Never leaves the HSM; used for computation, never to recover a value |

### 3c.3 Column classification — complete

**(A) Must stay plaintext — structural, and carries no confidential content**

- Every `id` primary key and every foreign key (`deal_id`, `user_id`,
  `milestone_id`, `controller_id`, `subject_id`, `presentation_id`, …) — joins
  require them. They are random UUIDs and reveal nothing on their own.
- State and enum columns: `state`, `status`, `verdict`, `direction`, `party`,
  `role`, `subject_kind`, `institution`, `fx_mode`, `currency`, `kind`.
  The state machine and every list query filter on these.
- All timestamps — sorted, range-queried, and used for expiry checks.
- All money and numeric columns *while a deal is live* (on a SecureX deal they are
  overwritten when the deal is erased at close, after the amounts the law requires
  have been copied into the deal's compliance record; see Technical Architecture,
  "Erasing a closed deal" -- on SecureX the amounts are not public on-chain, so the
  reasoning below does not hold for it): `total_amount`, `fee_amount`, `tranche_amount`,
  `buffer_amount`, `buffer_used`, `amount`, `pct`, `seq`, `fee_bps`,
  `max_slippage_bps`, `rating`, `trust_score`, `missions_completed`, rating
  counters. Arithmetic and aggregation depend on them — **and the corresponding
  amounts are already public on-chain (§4), so encrypting them buys nothing.**
- Booleans: `verified`, `lc_verified`, `delivery_note_verified`,
  `contents_match`, `usdc_trustline`, `eurc_trustline`, `master_key_disabled`,
  `lc_mode`.
- Transaction hashes (`tx_hash`, `mint_tx_hash`, `paid_tx_hash`) and the
  `sha256` integrity anchors — all already public on the ledger or meaningless
  without the plaintext.
- Trade classification: `deals.hs_code`, `.origin_country`, `.destination_country`
  — a customs category and two country codes, required to open a deal for
  anti-money-laundering, and copied into the compliance record.
- The compliance access log, `compliance_access` (`actor`, `reason`, `at`): who
  opened which record and why. It names an operator and a stated reason, not the
  record's content.
- Trade finance (November 2026, §3c.6): `customers.trader`; `deals.b2b_role` and
  `deals.b2b_fee_bps`; `milestones.pre_dispute_state`; every column of `deal_links`
  and `b2b_supplier_payouts` (ids, states, the supplier's channel, amounts in base
  units, refs), deleted when either deal of the pair is erased; every column of
  `deal_loans` but `note`, every column of `loan_repayments`, and
  `deposit_intents.loan_id`. Unlike a deal's own amounts, a loan's are **not**
  overwritten when its deal is erased: the loan is SettlX's receivable and outlives
  the deal, so its amounts, rate, dates and transfer hashes stay in plaintext,
  pointing at the blanked deal row by id.

**(B) Deterministic — blind index for lookup, ciphertext for the value**

Store `HMAC-SHA256(globalKey, normalize(value))` in a `*_bidx` column carrying
the unique constraint and the index; store the randomized ciphertext separately
for display. Equality lookup works; the plaintext never touches the database.
Accepted leak: an observer learns two rows share a value, not what it is.

- `operators.email`, `customers.email` — login lookup, `UNIQUE`
- `deals.reference`, `bank_transfer_requests.reference` — `UNIQUE`, searched
- `user_wallets.public_key`, `contacts.public_key`,
  `withdrawal_destinations.address` — Stellar addresses; looked up and
  `UNIQUE`. Pseudonymous but directly linkable to a counterparty, so they should
  not sit in the clear next to a name.
- `contacts.name` — carries a `UNIQUE` constraint today

**(C) Randomized encryption — fully opaque, no server-side search**

Everything else that carries content:

- *Deal content* (per-deal key): `deals.asset_description`, `.corridor`,
  `.incoterm`; all of §3b's milestone and inspection columns;
  `deal_amendments.*` free text; `release_proposals.approvals` jsonb (rationale
  text); `audit_events.payload` (see §R13); `generated_documents.*` and
  `document_templates` content.
- *Identity and PII* (per-user key): `operators.display_name`,
  `customers.display_name`, `seller_invites.email` / `.name`,
  `contacts.country`, `controller_profiles.home_ports` / `.zones` /
  `.product_types` (an inspector's coverage map is commercially sensitive and
  identifies them), `withdrawal_destinations.label`.
- *A deal loan's note* (the borrower's per-user key): `deal_loans.note`, the
  operator's reason for a decline or a write-off. Under the borrower's key, never
  the deal's, because the loan outlives the deal's erasure.
- *Banking narrative*: `bank_transfer_requests.note`, `.review_note`,
  `.reviewed_by`.
- `signing_keys.public_key_jwk` — public key material, low sensitivity, but it
  links a subject to a deal.
- *Compliance record* (compliance record key, from `COMPLIANCE_ROOT_KEY` and the
  record's own `secret`): `compliance_records.payload` — who, when and how much for
  one deal. Deleting `secret` and `payload` at the end of the retention period is
  the destruction.

**(D) Neither encrypted nor stored — replace with a one-way hash**

Two columns should not be recoverable at all, which is stronger than encrypting
them:

- **`seller_invites.token` — currently a plaintext bearer credential.** It is 24
  random bytes that let the holder claim a seller account and set its password.
  Anyone with database read access — a dump, a replica, a support query — can
  claim any pending seller invite. Store `HMAC-SHA256(globalKey, token)` only and
  look up by that; the plaintext exists solely in the emailed link. **This is a
  privilege-escalation fix, not just a confidentiality one.**
- **`operators.password_hash`, `customers.password_hash`** — already one-way, so
  encryption adds little. Instead **pepper** them: `bcrypt(HMAC(hsmKey, password))`.
  A stolen dump then cannot be offline-cracked at all without the HSM, which
  turns a leaked password table from a race against GPU clusters into a
  non-event.

### 3c.3b Implementation status

The crypto layer is built and tested (`src/crypto/`, 50 tests). Repository
integration is **partial** — this list is the source of truth, not the registry
in `schema-map.ts`, which declares intent rather than wiring.

**Wired end to end (write encrypts, read decrypts):**

| Table | Paths |
|---|---|
| `deals` | `create`, `get`, `list` (+ `reference` blind index) |
| `milestones` | `replaceMilestones`, `listMilestones`, `getMilestone`, `listTransactions`, `listDisputes` |
| `audit_events` | `writeAudit`, `getAudit` |
| `inspection_missions` | `updateMission`, `getMission`, `missionsForController`, `missionsForDeal`, `missionForMilestone`, `listTransactions` |
| `customers` | `createCustomer`, `findCustomerByEmail`, `listContacts` (+ `email` blind index) |
| `operators` | `createOperator`, `findOperatorByEmail` (blind index only — no encrypted columns) |
| `contacts` | `listContacts` |
| `seller_invites` | token digest (migration 0004) |
| `deal_loans` | `note`, sealed and opened in `loans/store.ts` (every read through `openRow`) |

**Not yet wired — declared in the registry, still reading and writing plaintext:**
`deal_documents`, `lc_presented_documents`, `deal_amendments`,
`release_proposals.approvals`, `bank_transfer_requests`,
`withdrawal_destinations`, `controller_profiles`, plus the remaining
`contacts` / `user_wallets` blind indexes.

Roughly 45 direct `select()` sites across the repository remain unconverted.
Most are aggregate or projection queries that touch only structural columns and
are therefore safe, but each must be checked individually before this is called
done — **a projection that omits the row's id cannot be decrypted at all**,
because the id is bound into the AAD. `listDisputes` hit exactly that and needed
`milestones.id` added to its select.

**Clean cutover, no backfill.** The database holds only seed and placeholder
data, so migration `0006_encryption_cutover` completes the change outright
rather than tolerating a transitional period:

- Uniqueness moves from the plaintext columns to the `*_bidx` columns. This is
  not cosmetic — the plaintext columns now hold *randomized* ciphertext, so a
  `UNIQUE` constraint over them would never fire and would be actively
  misleading.
- `*_bidx` columns are `NOT NULL`. A nullable index would let a row be written
  without one and then be silently unfindable by login or lookup — failing open
  in the same way the plaintext fallbacks did.
- `seller_invites.token` is dropped entirely; only the one-way digest remains.
- **The plaintext fallbacks are gone** from `findOperatorByEmail`,
  `findCustomerByEmail` and `getInvite`. Lookup is by blind index only, so a row
  written without encryption simply does not resolve.

Making the index columns `NOT NULL` turned the type system into the enforcement
mechanism: `tsc` refused four `insert()` sites that had not been updated
(`bank_transfer_requests`, `contacts` in `createContact` and in `inviteSeller`,
and `customers` in `acceptInvite`). A missing blind index is now a compile
error rather than a runtime surprise.

**Migrations `0003`–`0006` are written but unapplied** — no database was
reachable during implementation. They need a run against real Postgres. Because
the cutover is hard, the correct sequence is drop, migrate, re-seed:

All of these scripts live in `services/deal-engine`, not the workspace root:

```
cd services/deal-engine
pnpm db:migrate
pnpm seed
```

Required in that service's `.env` before either will run — the process refuses
to start without them, by design:

| Variable | Why |
|---|---|
| `DATA_ROOT_KEY` | 32 bytes base64. No fallback: without it nothing can be encrypted or decrypted. |
| `JWT_SECRET` | 32+ chars. No fallback: the service throws rather than boot on a forgeable session key. |
| `SEED_SETTLX_PW`, `SEED_DELUBAC_PW` | 12+ chars each. These two accounts are the 2-of-3 release quorum, so there is deliberately no default. |

**The root key is per-deployment.** Data encrypted under one `DATA_ROOT_KEY` is
unreadable under another, so each environment generates its own and it must be
backed up with the same care as the database itself — losing it loses every
encrypted column. That is exactly why production belongs on a KMS/HSM rather
than an env file.

This is also the moment to fix Security Assessment §3.16 — the live schema was
built by `drizzle-kit push` and is therefore untracked and unreproducible.
Rebuilding from migrations makes the migration history authoritative again.

**Deliberately NOT encrypted: Stellar addresses** (`user_wallets.public_key`,
`contacts.public_key`, `withdrawal_destinations.address`). An address is
published on the public ledger the moment it transacts, so encrypting the
platform's copy protects information anyone can already read from Horizon, while
adding a decrypt to every payment path. Address-level confidentiality comes from
unlinkability (§R10 — a fresh address per party per deal), not from hiding a
value that is public by construction.

### 3c.4 Costs to accept, stated plainly

- **No server-side substring search or sort on (C) columns.** See §R12 — blind
  index for equality, decrypt-and-filter for free text.
- **Every read of an encrypted column costs a key unwrap.** Cache the unwrapped
  DEK per request, not per process, so a long-lived process does not accumulate
  keys in memory.
- **Reporting and analytics must run inside the trust boundary**, or against
  data deliberately projected out with content removed.
- **Debugging gets harder** — a support engineer reading the database sees
  ciphertext. That is the intended outcome and needs an authorized,
  audit-logged decryption tool rather than ad-hoc SQL.
- **Migrations touching encrypted columns need the key service**, so schema
  changes become an operational procedure rather than a plain `drizzle` run.

### 3c.5 The database is not the only copy

Encrypting columns achieves nothing if the plaintext leaves by another route.
All of these must be closed alongside:

- **Application logs.** `server.ts:95-101` logs every JSON request body at
  `error` level — which today includes passwords, and would include every
  milestone description and dispute reason. Deleting that line
  (Security Assessment §3.11) is a prerequisite, not a parallel task.
- **Request URLs.** `logger: true` logs every path; the seller invite token
  travels in the URL (§Assessment §5), so it lands in access logs in the clear.
  Closed by invite by email (2026-11-26): no route takes the token in a URL any
  more (the view and the accept take it in a POST body, the GET token views are
  gone), the emailed link carries it in the fragment (`/register#token=`), which
  no server receives, and the request log writes any path segment after `/invite/`
  and any `token` query parameter as `[redacted]` (`src/log-redact.ts`). At rest the
  token is a digest, plus a sealed copy kept only until its email is queued.
- **Backups and replicas** inherit ciphertext automatically under this design —
  but only if backup tooling does not decrypt en route.
- **Error messages and stack traces** must not echo decrypted values.
- **Generated PDFs** (`documents.ts`) render deal content to disk in
  `generated-documents/`. Those files are plaintext on the filesystem and must
  move into the same encrypted object storage as everything else (§R7).

### 3c.6 Back-to-back deals and deal loans: who sees what

Two features added in November 2026 (`Technical Architecture.md`, *Trade finance*).
What each stores is classified in §3c.3; this section says who may read it.

**Back-to-back deals.** A trader is the seller of a **sale** deal with an end buyer
and the buyer of a **purchase** deal with a supplier. Each outside party sees only
their own deal (`services/deal-engine/src/b2b/view.ts`):

| | Sale deal | Purchase deal | The link |
|---|---|---|---|
| End buyer | Everything; the back-to-back fee on its own line | Nothing | That the sale is back-to-back (`backToBack`) |
| Supplier | Per matched milestone only: waiting, released, paid or refunded, and the outcome of the inspection that governs its release | Everything; whether it is covered once the sale is active | Their payouts and channel |
| Trader | Everything | Everything | Margin per milestone, the supplier's payouts |
| SettlX operators | As for any deal | As for any private deal | Yes |

- No sale amount, name or deal id reaches the supplier, and no purchase field reaches
  the end buyer. On a sale, the end buyer's lists of payouts and wire orders show
  only their own: the trader's would tell the supplier's price (tranche minus the
  trader's part). For the same reason the end buyer's view of a sale omits where the
  trader is paid (`sellerPayoutWallet`, `sellerBankAccountId`; `b2b/view.ts
  dealForViewer`), and every money event about the trader of a sale (payouts queued,
  blocked, retried or returned, wire orders, collection conflicts) is written to the
  platform log, never to the sale's history (`recordPartyMoneyAudit`). The trader
  cannot withdraw from the sale's deal address (`B2B_SALE_WITHDRAWAL_REFUSED`), so
  no withdrawal amount enters that history either.
- **The purchase deal is always private**, whatever the supplier's mode: encrypted
  under its own deal key like any private deal, and erased once it closes and
  nothing is owed or moving for the supplier. Its compliance record keeps the
  pair: which sale it served, the trader, the supplier's channel and each supplier
  payout.
- `eraseDeal` deletes the `deal_links` row and the `b2b_supplier_payouts` rows,
  whichever side is erased first; the purchase is erased before its sale. A public
  sale, which is kept, keeps `b2b_role` and `b2b_fee_bps` and loses its link once
  the purchase is erased.
- **Forwarding a document.** The trader may copy a purchase document's record to the
  sale (`POST /v1/deals/:id/documents/:docId/forward`): a new `deal_documents` row on
  the sale, with the same filename and SHA-256, sealed under the sale's deal key,
  audited `B2B_DOCUMENT_FORWARDED` in the purchase's history. The end buyer can then
  read it. The web app warns the trader first that the document may name the
  supplier: that is the trader's call.
- **The public-crypto trace.** On a public crypto sale, the supplier's share is paid
  by a separate payout from the chain's hot wallet to the supplier's wallet. Nothing
  on the chain names the supplier or the deal, but anyone reading that chain can see
  a second payout reach a second wallet around the time of the trader's. This was
  accepted when the feature was designed. **The residual:** the trader's own payout
  (the tranche less the carve-out, less the 0.2% out) is a payment on that public
  chain too. Someone who knows the tranche and finds the trader's payment, because
  they learned the trader's wallet some other way, can work out the supplier's share
  of that milestone. SettlX no longer hands the end buyer that wallet, but cannot stop
  them learning it elsewhere. Batching or delaying the trader's public payouts would
  close it; that is not built.
- **The escrow's rider.** The supplier's carve-outs and SettlX's collection address
  are in `DealEscrow`'s storage (`riderOf`, `carveOut`) until the escrow deal is
  purged, and in the `setRider` transaction's calldata for good, as `create`'s total
  and `release`'s amount already are. The rider's events (`RiderSet`,
  `CarveOutPaid`) name no payee and no amount. The token's own `Transfer` logs of a
  rider release do show the carve-out (escrow to hot wallet) and the trader's part
  (escrow to trader) as two amounts, the first being the supplier's price; so no
  route, view or payload ever shows a release receipt or its token logs to the end
  buyer. Nothing the supplier can read carries the sale's release transaction hash
  either (their account credit has none; their wire order's reference is the
  carve-out reference). The boundary is that no party has access to a SecureX node:
  every node is run by SettlX and serves no RPC outside the platform
  (`api-specification.md`, "The SecureX ledger is read by the platform alone").
- The pair's alarms, links, riders, supplier payments and repairs are written to the
  platform log (`audit_events` with no deal), not to either deal's history, so
  neither party reads the other side of the pair there. The rider's events and the
  supplier payment's (`B2B_RIDER_SET`, `B2B_RIDER_RESIGNED`, `B2B_CARVE_OUT_PAID`,
  `B2B_CARVEOUT_MISMATCH`, `B2B_SUPPLIER_UNPAID`, `B2B_RELEASE_UNRECORDED`) carry no
  amount and no table hash.

**Deal loans.** A loan is between a deal's buyer and SettlX.

- The seller learns nothing of it. `GET /v1/deals/:id/loan` answers only the buyer and
  SettlX operators, and `GET /v1/deals/:id` adds the loan fields (`dealTotalDue`,
  `loanFinanced`) only for them; the seller's view of the deal is unchanged. The
  escrow cannot tell borrowed money from the buyer's own (`Escrow-Transactions-Reference.md`
  §7).
- The operator's note (a decline's reason, a write-off's) is `deal_loans.note`, sealed
  under the borrower's key; the buyer reads it only on a declined loan.
- Loan events (`LOAN_REQUESTED` to `LOAN_WRITTEN_OFF`) are written to the platform
  log, never the deal's history: the deal's history is deleted when the deal is
  erased, and the loan outlives it.
- **A loan survives the deal's erasure.** It is SettlX's receivable. `deal_loans` and
  `loan_repayments` are kept, pointing at the blanked `deals` row by its id, with
  their amounts, rate, dates and transfer hashes in plaintext (§3c.3 (A)). What stays
  readable after erasure is therefore that a deal (by id only) had a loan of a given
  size, to a given borrower, and how it was repaid; nothing of the deal's content.
- The deal's compliance record carries the loan and its repayments. It is refreshed
  while the deal lives and is frozen at erasure; repayments after that are in
  `loan_repayments` and the platform log, not the record.

---

## 4. On-chain confidentiality — what is and is not possible

### 4.1 The constraint

**Amounts in the contract cannot be hidden while the contract enforces rules on
them.** This is not an implementation gap; it follows from how the network works.

Soroban execution is deterministic and publicly re-executable — every validator
must reach the same result. For the contract to enforce
`released + amount <= total`, it must operate on those values in the clear. State
that is encrypted to a key the contract does not hold cannot be compared, added,
or bounded. There is no configuration of the current design that both keeps
`Total` secret and keeps the escrow's guarantees.

**The token transfers leak the amounts independently.** Even if contract state
were somehow hidden, `token::Client::transfer` moves real SAC balances, and every
transfer amount is public ledger data. Stellar has no confidential-asset
primitive today. So hiding on-chain amounts would require *both* a confidential
contract state scheme *and* a confidential token — neither of which exists.

### 4.2 What zero-knowledge could theoretically do, and why it is not the plan

Soroban exposes BLS12-381 host functions, so pairing-based proof verification is
possible in principle. A scheme storing Pedersen commitments to amounts and
verifying range proofs (`0 <= amount <= total - released`) could keep values
private while preserving enforcement.

Being realistic: this is a research-grade build. It means designing a commitment
scheme, generating and verifying range proofs inside CPU-metered contract
execution, and — critically — it still does not solve §4.1's second half, because
the token transfer that follows remains public. **It should not be promised in a
4-month delivery.** Noting it as a future direction is honest; scheduling it is
not.

### 4.3 What IS achievable on-chain — R9 and R10

**R9. Data minimisation — keep the contract free of commercial data.**
The contract currently stores no descriptions, references, names, commodities, or
incoterms. That must be treated as a hard invariant, enforced in review: nothing
merely convenient goes on-chain. Everything the contract does not need for
enforcement stays in Postgres, encrypted at rest.

**R10. Unlinkability — a fresh address per deal per party.**
This is the practical answer to the confidentiality goal on-chain.

*Status, October 2026: implemented.* On Stellar, `PER_DEAL_ADDRESSES=on` gives every
party a fresh address for each deal provisioned after it was set; earlier deals keep
the address their escrow was deployed with. On SecureX each party derives a per-deal
key in the browser from their vault, and `DealEscrow` **refuses** any counterparty
address it has seen before (`partyUsed`), so reuse is not merely avoided but
impossible. The requirements below remain the specification it was built against.

Before this shipped, user wallets were per-user and reused across every deal, so all
of one trading house's deals were trivially linkable, and its total volume and
counterparty graph were readable by anyone. If instead each party uses a
**freshly generated address for each deal**, the ledger shows unattributable
numbers: an observer sees *that* 4.4M USDC moved between two addresses under a
milestone schedule, but not *who*, and cannot aggregate a company's deals or map
its counterparty relationships.

Requirements:
- Fresh keypair per (deal, party), sponsored via the existing
  `beginSponsoringFutureReserves` flow already implemented in `user-wallet.ts`.
- No on-chain transaction linking a party's per-deal addresses to each other or
  to a long-lived identity address. Funding must come from the anchor or a
  mixing-free path, not from a shared hot wallet that re-links them.
- Deal-to-address mapping held only in the encrypted database.

**Be precise about what this achieves:** it is pseudonymity and unlinkability,
not amount confidentiality. Deal *sizes* and *timing* remain public. For most
commodity-trade confidentiality concerns — who is trading with whom, what a given
house's book looks like — this is the material protection. It should be described
that way and not as "confidential amounts."

**Implemented, behind `PER_DEAL_ADDRESSES`.** `user_wallets` now carries a
nullable `deal_id`: NULL is the account-level wallet (identity, the address a
customer sees), NOT NULL is an address used for exactly one deal.

Three parts of this are load-bearing and easy to get wrong:

- **A fresh address is minted only while the deal has no escrow contract yet.**
  Once deployed, the contract's buyer and seller are immutable config — `refund`
  pays `cfg.buyer` and `release_amount` pays `cfg.seller` whatever the database
  says later. Minting an address for a provisioned deal would leave the service
  funding one address while the contract paid another. Deals from before this
  change have no per-deal row and correctly fall back to the account wallet,
  which is what their contract was built with.
- **Payouts are never swept into one wallet.** A consolidating transfer is the
  obvious implementation and destroys exactly what this buys: it puts every one
  of a party's per-deal addresses into one transaction graph. Balances are
  summed off-chain instead (`GET /v1/wallets/:userId/balances`), and withdrawals
  draw from each address directly.
- **Each withdrawal leg is its own transaction.** Stellar allows one transaction
  with several source accounts, and the platform signer could sign for all of
  them — but co-appearing in one transaction links the addresses just as
  effectively as a sweep. The cost is that a multi-address withdrawal is not
  atomic; the response reports every leg that settled, and since the destination
  is the user's own registered address a partial withdrawal is an inconvenience
  rather than a loss.

Two partial unique indexes replace the old `UNIQUE(user_id)`. A plain
`UNIQUE(user_id, deal_id)` would not constrain the account-level rows at all,
because Postgres treats NULLs as distinct — a user could accumulate any number
of "account-level" wallets and `walletForUser` would return whichever came back
first.

Off by default: turning it on changes where a deal's money lands, which is an
operator's decision. `pnpm checkup` reports the flag and how many per-deal
addresses exist.

### 4.4 What "protected against external review" can actually mean

Restating the ceiling plainly, because this requirement is easy to over-promise:

**Achievable — and this is the meaningful part.** An external observer of the
Stellar ledger sees an anonymous contract instance, anonymous addresses, and a
sequence of numbers. They cannot determine:

- who the buyer or seller is;
- what commodity, tonnage, vessel, route, or incoterm is involved;
- what the deal reference is;
- which other deals belong to the same trading house;
- who the inspector or any third-party payee is.

None of that is on-chain today, and R10 removes the address-reuse that would
otherwise leak the last two. So the *information* about the trade is protected.
What remains visible is a set of amounts with nothing to attach them to.

**Not achievable — and it should be designed around, not promised away.** The
amounts themselves, and their timing, are public. Two independent reasons, either
of which alone is sufficient:

1. The contract must compare `released + amount <= total` in the clear, because
   every validator re-executes it.
2. The SAC token transfer moves real balances, and transfer amounts are public
   ledger data regardless of what the contract stores.

No key management, storage choice, or contract change alters either. Hiding
amounts would require a confidential-asset primitive that Stellar does not have.

**The practical consequence to accept:** someone who *already knows* a specific
escrow contract belongs to a specific deal — a counterparty, or anyone shown the
address — can read that deal's amounts and schedule. Address confidentiality is
therefore part of the control: treat contract addresses and per-deal party
addresses as sensitive data, do not expose them in shared documents, invoices, or
customer-facing URLs, and do not publish them.

---

## 5. Acceptance criteria

The requirement is met when all of the following hold and are demonstrated:

1. No single key, and no compromise of any single system *other than the key
   service*, yields plaintext for more than one deal's documents.
2. With the application database, all environment secrets, the storage bucket
   contents, and a stolen backup in hand — but **without live key-service
   invocation rights** — a tester cannot produce plaintext for any document.
   Demonstrated as an explicit red-team exercise, not asserted.
2b. Every decryption is attributable: the audit log names the actor, the document,
   and the authorization basis. Bulk unwrap beyond a threshold raises an alert.
2c. **A full `pg_dump` of the production database contains no readable business
   content** — no deal descriptions, milestone titles, inspector notes, dispute
   reasons, filenames, photo coordinates, names, emails, or bank narrative.
   Verified by taking an actual dump and grepping for known fixture strings, for
   decimal-degree coordinate patterns, and for `@` in any non-blind-index column.
2d. Every column in the database is accounted for in the §3c.3 classification,
   and any column in list (A) is justified as structural and content-free —
   reviewed as a checklist, so new columns cannot be added in the clear by
   default.
2e. A stolen `seller_invites` row cannot be used to claim an account, and a
   stolen `password_hash` cannot be cracked offline without the HSM.
3. No plaintext filename, document kind, or other descriptive metadata leaves the
   trust boundary — verified by capturing outbound requests to the storage
   provider.
4. Stored blobs are not retrievable without an authenticated, authorized,
   audit-logged request. Verified by attempting anonymous retrieval.
5. A ciphertext moved between deals fails decryption (AAD binding).
6. Key recovery requires a multi-party offline ceremony; no running process holds
   a key that reads the corpus.
7. Contract state contains no commercial descriptors — verified by decoding all
   contract ledger entries for a test deal and confirming only addresses,
   amounts, and timestamps are present.
8. Two deals involving the same counterparty share no on-chain address and no
   linking transaction — verified by graph analysis of a testnet fixture.
9. Documented, explicit statement that on-chain **amounts and timing are public**,
   with §4.1's reasoning — so no downstream material overstates the guarantee.

---

## 6. Delivery phasing

- **Phase 1 — database.** ✅ *Done.* Field-level encryption across the whole
  database per the §3c.3 classification: deal content under the per-deal key
  (§R11), PII under the per-user key, blind indexes for columns that must stay
  searchable or unique (§R12), audit-chain adaptation (§R13), invite-token
  hashing and password peppering (§3c.3 D). See §3c.3b for coverage.
- **Phase 2 — documents.** ✅ *Done:* envelope encryption with per-document DEKs
  (§R1), AAD binding (§R5), migration off public IPFS to private encrypted storage
  (§R7). *Remaining:* the rest of metadata hygiene (§R6: EXIF, size buckets) and
  the §R8 authorization work.
- **Phase 3 — key custody and unlinkability.** Move the root key out of the
  environment file into a KMS/HSM with per-deal wrapping keys, attributable
  per-operation unwrap with audit logging and bulk-access alerting. *(Unlinkable
  per-deal addresses, §R10, were originally scheduled here and have since shipped.)*
  Also add TDE and encrypted backups
  underneath (§3c.1).
- **Phase 4 — verification.** Against §5, including the red-team exercise and
  the on-chain linkability analysis.

## 7. Claim only what this document supports

Wording that matters for any external or customer-facing description:

- ✅ "Trade documents are encrypted per-document and stored outside the public
  internet; no party outside SettlX and the deal's own participants can read
  them, and every access by SettlX is attributable and audited."
- ✅ "The escrow contract holds no counterparty identities and no commercial
  detail — no names, commodity, tonnage, route, or reference."
- ❌ **Not** "end-to-end encrypted" or "zero-knowledge" — SettlX holds the keys
  by design (§R2).
- ❌ **Not** "confidential on-chain amounts" or "smart contract data fully
  protected from external review" — amounts and timing are public (§4.4), and a
  technical reviewer will know it.
