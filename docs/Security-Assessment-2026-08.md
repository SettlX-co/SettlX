# SettlX — Security Assessment

**Date:** 2026-08-07 · **Commit:** `ff3545c` ("add tests + fix 10%") · **Network:** Stellar testnet
**Scope:** escrow contract, settlement service, deal-engine API, web app, data layer, secrets hygiene, git history.

Findings are traced to code. Every item cites `file:line` and a concrete exploit or
failure path. Items marked ✅ FIXED were remediated during this pass; everything
else is open.

---

## 0. Executive summary

The escrow **contract** is the strongest part of the system. Its recent hardening
(real `__constructor`, distinct-approver counting, checks-effects-interactions,
`max_lifetime_secs` hard cap) is correct, and it now has a test suite that
actually runs and proves those properties.

The **platform around it is not** at the same standard. Three independent issues
each grant full control of the system to an unauthenticated attacker, and a
fourth allows theft from the shared buffer pool. The contract's 2-of-3 governance
provides no defence against any of them, because in every case the attacker
becomes an authorised operator — or the money never enters the contract at all.

The single most important structural finding: **the "X% overshoot" is not in the
escrow contract.** See §2.

| Severity | Open | Fixed this pass |
|---|---|---|
| Critical | 0 | 5 |
| High | 14 | — |
| Medium | 7 | — |
| Low | 3 | 1 |

> **Update — all three open Criticals (§1.1, §1.2, §1.3) were fixed in a
> follow-up pass**, along with the non-numeric buffer amount (§5) and the missing
> buffer migration (§3.16, partially). See §9 for what changed and how each was
> verified. The 14 High findings remain open.

**Do not go to mainnet** until §1 is closed. On testnet the financial blast radius
is play money, but the auth, CSRF, IDOR and accounting defects are real and will
carry over unchanged.

---

## 1. Critical — fix before anything else

### 1.1 Operator credentials are shipped to every visitor in the production bundle
`apps/web/src/Login.tsx:10-16`

```ts
const QUICK = [
  { label: 'SETTLX',  email: 'settlx@settlx.co',  password: 'changeme-settlx'  },
  { label: 'DELUBAC', email: 'delubac@settlx.co', password: 'changeme-delubac' },
];
```

Rendered unconditionally at `Login.tsx:105` — no `import.meta.env.DEV` guard.
Confirmed present in the built artifact `apps/web/dist/assets/index-CEZIrseE.js`.
`SEED_SETTLX_PW` / `SEED_DELUBAC_PW` are set in **no** `.env`, so the `?? 'changeme-…'`
fallbacks at `seed-operators.ts:8-9` are the live passwords.

`SETTLX` and `DELUBAC` are *both* institutions in the 2-of-3 quorum. One visitor to
the deployed site can propose **and** cosign any release or refund, alone.

**Fix:** wrap `QUICK` in `import.meta.env.DEV &&`; make `SEED_*_PW` mandatory (throw
if unset); rotate both passwords; rebuild and redeploy the bundle.

### 1.2 JWT signing secret falls back to a literal published in this repo
`services/deal-engine/src/server.ts:49`

```ts
secret: process.env.JWT_SECRET ?? 'dev-only-insecure-secret-change-me',
```

`JWT_SECRET` is absent from every real `.env`. Every authorization decision derives
from claims in this token (`role`, `institution`, `party`, `userId`). An
unauthenticated attacker mints `{role:'OPERATOR', institution:'SETTLX'}`, sets the
`settlx_session` cookie, and passes `requireAuth` / `requireOperator` / `requireSettlx`.

Nothing fails closed — contrast `warnIfSignerKeysAreNotIndependent` (`server.ts:2041`),
which *does* validate signer keys at boot.

**Fix:** `if (!JWT_SECRET || JWT_SECRET.length < 32) throw` at module load. Remove
the literal. Rotating the secret invalidates all sessions — intended.

### 1.3 Pooled buffer debit is unlocked, non-atomic, and written after the money moves
`services/deal-engine/src/release.orchestrator.ts:208-227`, `server.ts:1849-1866`

`payFromBuffer` reads the deal row, computes `remaining = bufferAmount - bufferUsed`,
checks it, and transfers on-chain. It takes **no row lock**, opens **no transaction**,
and **never writes `bufferUsed`** — the ledger write happens three `await`s later in
the caller:

```ts
const { txHash } = await orch.payFromBuffer(m.dealId, wallet, fee);  // money moves  :1852
await ctrl.updateMission(mid, { status: 'PAID', ... });              //              :1854
await ctrl.bumpControllerStats(m.controllerId);                      //              :1855
await repo.addBufferUsage(m.dealId, fee);                            // ledger       :1856
```

Compare `deal.repository.ts:509-527` / `336-354`, where the release path *does* use
`db.transaction` + `SELECT … FOR UPDATE`, with a comment about exactly this TOCTOU.
The buffer path got none of it.

**Exploit (inspector privilege only):** two concurrent `POST /v1/missions/:mid/submit`
both read `bufferUsed = 0`, both pass the ceiling check, both transfer. The inspector
is paid twice. With two missions on one deal (`remaining = 100`, `fee = 80` each),
160 USDC leaves a 100 USDC slice — the excess is stolen from **other deals'** reserves,
because `BUFFER_ACCOUNT` is one pooled classic account.

**Crash variant, no concurrency needed:** if `updateMission` or `bumpControllerStats`
throws, control jumps to the `catch` at `:1860`, which writes `CONTROLLER_PAYMENT_FAILED`
for a payment that *succeeded on-chain*, and `addBufferUsage` never runs. The slice is
fully spendable again.

The test suite encodes the gap rather than catching it —
`release.orchestrator.test.ts:260` hand-mutates `deal.bufferUsed = '30'` with the comment
*"mirrors what server.ts's addBufferUsage would persist"*.

**Fix:** reserve-then-settle inside one transaction that `SELECT … FOR UPDATE`s the deal
row, committing the reservation *before* the chain call, with a compensating release on
failure. Add a `buffer_ledger` table unique on `(dealId, missionId)` so a repeat payment
is rejected by the database, not by a read-modify-write.

### 1.4 ✅ FIXED — Deployed WASM was the pre-fix, vulnerable contract

`ESCROW_WASM_HASH` in both `services/deal-engine/.env` and `services/settlement/.env`
was `ad92066b…`, the sha256 of a **June 9** build. Every escrow instance deployed since
the security fixes landed used the *old* contract: race-able `init()`, no
`max_lifetime_secs` cap, and a `verify_threshold` that counted duplicates — so
`approvers = [s1, s1]` satisfied "2-of-3" and **one signer could drain any live escrow**.

Rebuilt, tested, uploaded to testnet, and both `.env` files updated. See §6.

### 1.5 ✅ FIXED — The test suite had never compiled

`contracts/escrow/src/test.rs` failed with three borrow-checker errors (E0515 ×2, E0505):
`Fixture<'a>` owned `env` while holding `TokenClient<'a>` / `StellarAssetClient<'a>` that
borrow it — a self-referential struct. Because `mod test` is `#[cfg(test)]`, the wasm build
succeeded and nobody noticed.

The regression tests guarding the duplicate-signer collapse and the timelock hard cap were
therefore **non-functional**. Fixed by storing addresses and handing out short-lived clients
via accessors. All 17 tests now pass. See §6.

---

## 2. Structural: the overshoot buffer is not in the escrow

The stated change was *"manage an X% overshoot on the deal price to cover unforeseen
costs and fees"*. In the code, that is **not** a contract feature:

- `contracts/escrow/src/lib.rs:116` still hard-panics on `new_released > total`.
  There is no overshoot allowance, no fee ceiling, no buffer concept on-chain.
- The 10% lives entirely off-chain: a **single pooled** `BUFFER_ACCOUNT` holding every
  active deal's slice, with per-deal ownership recorded **only** in two Postgres columns
  (`deals.buffer_amount`, `deals.buffer_used`, `db/schema.ts:51-54`).
- `release.orchestrator.ts:158-164` documents the choice: the buffer is deliberately kept
  out of the contract so a leftover balance cannot block `release_amount` / `refund`.

That rationale is sound. The consequence is not acknowledged: **the escrow contract's
safety properties do not extend to the buffer.** Inside the pool there is no
`Total` ceiling, no `Settled` flag, no threshold, no timelock. The database *is* the
ledger, and it is a plain mutable table with no locking on the debit path (§1.3), no
reconciliation against the on-chain balance (§3.4), and no foreign keys or CHECK
constraints (§4.4).

One pooled account with DB-only accounting means **every accounting bug is a
cross-deal theft**, not a per-deal error. §1.3, §3.2 and §3.4 are all instances of this.

Two viable directions:

1. **Keep pooling, make the ledger authoritative.** Double-entry `buffer_ledger` table,
   every movement in one transaction with the chain call reserved first, plus a
   reconciliation job comparing `tokenBalance(BUFFER_ACCOUNT)` against
   `Σ(buffer_amount − buffer_used)` and alerting on drift.
2. **Move the buffer on-chain, per deal.** Add a separate `buffer_total` / `buffer_spent`
   pair to the contract with its own ceiling and its own authorised-payee rules, so the
   escrow's guarantees cover it. Costs one more contract instance or a wider `Config`;
   removes the pooling class of bug entirely.

Also note `BUFFER_ACCOUNT_PUBKEY` and `BUFFER_ACCOUNT_SECRET` are **unset** in the real
`.env`, while `release.orchestrator.ts:189` calls `reqEnv('BUFFER_ACCOUNT_PUBKEY')` —
the feature throws at runtime as currently configured.

---

## 3. High — money paths

### 3.1 Any authenticated user can force a timelock refund on any deal
`server.ts:1222-1250` · client-only gate at `DealDetail.tsx:257`

`requireAuth` is the only guard. No check that the caller is the deal's buyer — or any
party. Preconditions are just `state === 'ACTIVE'` and a lapsed deadline. The buyer
restriction exists only in the browser (`buyerCanClaimTimelock`).

Any customer — including an inspector — enumerates deals (§3.7), finds one past deadline
via the equally-unguarded `GET /v1/deals/:id/refund/deadline` (`:1213`), and calls
`POST /v1/deals/<victim>/refund/timelock`. The escrow's undistributed balance returns to
the buyer and the deal is driven `ACTIVE → DISPUTED → REFUNDED` — terminal. A seller who
delivered against milestones not yet cosigned loses everything, irreversibly.

**Fix:** `if (!(u.role === 'CUSTOMER' && u.userId === deal.buyerId) && u.role !== 'OPERATOR') return 403`.

### 3.2 A single operator can mint unbounded USDC/EURC into any wallet
`server.ts:1002-1050` → `soroban-escrow.ts:286-291`

```ts
const confirmedAmount = amount ? String(amount) : row.amount;   // :1009
if (Number(confirmedAmount) <= 0) return reply.code(400)...     // :1010  ← only check
const mintTxHash = await mintToAccount(tokenSac, wallet, confirmedAmount);  // :1046
```

`mintToAccount` signs with `ISSUER_SECRET`. The guard is `requireOperator` — one
credential, no 2-of-3, no cap against the customer-declared `row.amount`. A customer
declares a 1 USDC wire; one operator confirms it as `10000000`; the customer withdraws
to a pre-registered external address via `POST /v1/wallets/:userId/withdraw`, which
performs no provenance check. Every other value-moving route requires two institutions.

**Fix:** route wire confirmation through the same 2-of-3 proposal machinery; hard-cap
`confirmedAmount` at `row.amount` absent a second signature.

### 3.3 Global `FX_RATE` desynchronises the on-chain total from every later computation
`release.orchestrator.ts:53, 108, 196, 343`

`FX_RATE` is a module constant read at process start. It fixes the contract's immutable
`Total` at provisioning (`:108`), and is *independently recomputed* for every milestone
tranche (`:343`) and every buffer ceiling (`:196`). The rate is never persisted on the deal.

Change the rate and restart: for 1000 EURC at 1.10 → four 25% milestones at 1.15, the
fourth tranche computes to `11500000000` against a `Total` of `11000000000` — the contract
panics `"tranche exceeds remaining balance"` and the seller's final tranche is
**permanently unreleasable**. `is_settled` never flips, so `sweepBuffer` never runs and the
deal never completes; the buyer eventually reclaims the remainder via timelock after the
seller delivered in full.

A rate *decrease* is worse for the pool: a deal that contributed 110 USDC at 1.10 can spend
130 at 1.30, and `sweepBuffer` refunds 130 — 20 USDC taken from other deals.

**Fix:** persist the rate on the deal at provisioning and read it from the row everywhere.
Better: persist `totalPayoutStroops` and `bufferCeilingStroops` as integers and never recompute.

### 3.4 Buffer sweep leaves no ledger trace, and nothing reconciles the pool
`release.orchestrator.ts:234-248, 416-442` · `deal.repository.ts:778-783`

`sweepBuffer` transfers the remainder to the buyer but does **not** set `bufferUsed` to the
ceiling, sets no `bufferSwept` flag, and `recordBufferRefund` writes only an audit event.
After a completed sweep the row still reports the full remainder as available.

There is **no reconciliation anywhere** between `BUFFER_ACCOUNT`'s on-chain balance and
`Σ(buffer_amount − buffer_used)`. `treasuryOverview` reports per-escrow TVL and the fee
account and omits the buffer pool entirely. Drift from §1.3 and §3.3 is undetectable until
a transfer fails for insufficient funds — by which point the shortfall is already
socialised across every active deal.

**Fix:** idempotent sweep guarded by a `buffer_swept_tx` column written in the same
transaction; add a reconciliation job and surface the pool in `treasuryOverview`.

### 3.5 Buyer-chosen `totalAmount` precision can strand the seller's final tranche
`release.orchestrator.ts:345-361` · `server.ts:138`

`totalAmount` is validated only as `{ type: 'string' }` — no numeric pattern, no decimal
limit. Non-final tranches are `dp7((pct/100) * totalPayout)`, each rounded independently;
the final tranche is the unrounded remainder. Rounding is never fed back.

Across 2M brute-forced combinations: 0- and 2-decimal totals drift by exactly 0; **7-decimal
totals overshoot in 8.4% of cases** and undershoot in 8.7%. Concrete:
`totalAmount = "533.6921804"` with five 20% milestones — milestone 5 computes 1 stroop over
remaining and panics on every retry, forever. The buyer controls this value at deal creation,
then waits out the timelock and refunds the stranded tranche.

**Fix:** do all tranche arithmetic in `bigint` stroops; final tranche =
`totalStroops − Σ(previous)`. Constrain `totalAmount` to `^\d+(\.\d{1,2})?$`.

### 3.6 Deal-level cosign can hijack a milestone-scoped proposal and release everything
`deal.repository.ts:480-485, 509-514, 529-533`

`getProposal`, `addApproval` and `markProposalExecuted` filter on `(dealId, kind)` with **no
`milestoneId IS NULL` predicate**. Milestone proposals share `kind = 'RELEASE'` and the same
table. `listOpenProposals` (`:540-541`) gets this right; these three do not.

An open milestone RELEASE with one signature is returned by `getProposal` to
`POST /release/propose`; the second operator's `/release/cosign` locks that same milestone row,
appends approval, and proceeds to `orch.executeRelease` → `releaseAll` — the **full** escrow
payout. A single-tranche approval becomes a whole-deal release with one further click.
`markProposalExecuted` then stamps `EXECUTED` on *every* RELEASE row for the deal.

**Fix:** add `isNull(releaseProposals.milestoneId)` to all three.

### 3.7 Inspectors receive an unscoped listing of every deal on the platform
`server.ts:278-281`

```ts
const scope = u.role === 'CUSTOMER' && u.party === 'BUYER'  ? { buyerId: u.userId }
            : u.role === 'CUSTOMER' && u.party === 'SELLER' ? { sellerId: u.userId }
            : {};
```

`party` can also be `INSPECTOR`, which matches neither branch → `scope = {}` → the
unrestricted operator view. Demo inspectors are seeded with `demo1234`
(`seed-controllers.ts:11`). `GET /v1/deals?limit=200` returns every deal: amounts,
counterparties, `escrowContractId`.

This is the **enumeration primitive** that makes §3.1, §3.8 and §3.9 practical — deal IDs
are UUIDv4 and otherwise unguessable.

**Fix:** fail closed — explicit `OPERATOR` / `BUYER` / `SELLER` branches, `403` otherwise;
scope inspectors to `inspectionMissions.controllerId`.

### 3.8 Decrypted LC documents served to any authenticated user (authz is a TODO)
`server.ts:1955-1975`

```ts
// TODO: authorise — confirm req.user is the deal's buyer, seller, or an operator.
```

The handler fetches ciphertext from IPFS and decrypts with the platform-wide
`DOC_ENCRYPTION_KEY` for anyone holding a session cookie. The AES-256-GCM at-rest design
buys nothing at the API boundary. The write path
(`POST /v1/deals/:id/presentations/:pid/documents`, `:1910-1953`) is equally unguarded and
never checks that `:pid` belongs to `:id`, so forged documents can be injected into another
party's LC presentation and written into that deal's audit chain.

**Fix:** implement the commented-out check on both routes.

### 3.9 Broad IDOR on deal-scoped routes, including a write
`server.ts:284, 314, 320, 328, 1213, 1253, 1275, 1623, 1672`

`isDealParty()` exists at `server.ts:539` and is correctly applied at `:713`, `:723`, `:732` —
and omitted on: `GET /v1/deals/:id`, `/milestones`, `/documents`, `/proposal`, `/audit`,
`/missions`, `/controllers/ranking`, `/refund/deadline`.

Worst is the write: `POST /v1/deals/:id/documents` lets any authenticated user anchor an
arbitrary `{filename, sha256}` into any deal. `repo.addDocument` writes a `DOCUMENT_ANCHORED`
event into the tamper-evident audit chain, which stays cryptographically "intact" while
containing forged evidence — precisely the property the chain exists to provide.

**Fix:** resolve `:id` and enforce party membership in one `onRequest` hook for the scope.

### 3.10 CSRF: cross-site session cookie, no token, preflight-exempt requests
`server.ts:33-42, 105-110` · `apps/web/src/api.ts:5-11`

In the documented production config `COOKIE_SECURE=true`, so `COOKIE_SAME_SITE` defaults to
`'none'`. `api.ts` sends `credentials: 'include'` with no CSRF token, and there is no
`@fastify/csrf-protection`.

`req()` sets `Content-Type: application/json` **only `if (body)`** — so bodyless POSTs are
CORS-*simple* and not preflighted: `refundTimelock` (`api.ts:290`), `compliance`, `escrow`,
`inspection`, `conditions`, `logout`. The `text/plain` parser (`server.ts:105-110`)
`JSON.parse`s its body, widening this to bodied requests too.

Chained with §3.1: a victim merely logged in visits an attacker page; a hidden `fetch` drains
an active escrow. Chained with `/v1/contacts` (readable by every session) and
`withdrawalDestinations.verified` defaulting to **`true`** (`schema.ts:86`), it becomes
fund theft: register an attacker destination, then withdraw.

**Fix:** remove the `text/plain` parser; require a custom header on all mutating routes set
unconditionally in `api.ts` (forces preflight, makes the CORS allowlist load-bearing); prefer
`sameSite: 'lax'`.

### 3.11 Every request body is logged at `error` level — including passwords
`server.ts:95-101`

```ts
app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
  req.log.error({ rawBody: body, len: (body as string).length }, 'JSON parser got body');
```

Global parser, fires on every JSON POST, at `error` level so no log-level setting filters it.
`POST /v1/auth/login` and `/v1/sellers/register` land in stdout in plaintext, along with valid
seller-invite tokens. Bcrypt at rest is nullified.

**Fix:** delete the line. It is debug instrumentation.

### 3.12 Default operator passwords + unthrottled login
`seed-operators.ts:8-9` · `server.ts:54, 167`

`rateLimit` is registered `global: false`; exactly two routes opt in (the assistant endpoints).
`/v1/auth/login` has no limit, no lockout, no failed-attempt counter. Combined with §1.1 this
is immediate; independently it makes any operator password brute-forceable.

**Fix:** per-IP + per-account rate limit and lockout on login.

### 3.13 `.bak` files print every signing key to stdout — tracked and pushed
`services/settlement/src/keygen.ts.bak:68-76` · `services/deal-engine/src/demo-e2e.ts.bak:7`

Eight `console.log` lines emitting `SPONSOR_SECRET`, `ESCROW_SECRET`, `SETTLX_SECRET`,
`DELUBAC_SECRET`, `ARBITRATION_SECRET`, `SELLER_SECRET`, `ISSUER_SECRET`, `MAKER_SECRET` via
`kp.secret()`. The current non-`.bak` `keygen.ts` correctly writes to a file. These are dead
code in HEAD.

**Fix:** delete all four `.ts.bak` files. Rotate any seed whose value reached a shared log.

### 3.14 Database credentials are `settlx:settlx`, Postgres published on all interfaces
`db/client.ts:5`, `drizzle.config.ts:9`, `docker-compose.yml:5-7`

The hardcoded fallback matches the real `.env` values, and the root compose file publishes
`5432:5432`. (`services/deal-engine/docker-compose.postgres.yml:17` does it correctly with
`${POSTGRES_PASSWORD:?…}` on port 5433 — the root file is the weak one.)

**Fix:** rotate; bind `127.0.0.1`; drop the fallback.

### 3.15 Migration `0001` permanently drops `UNIQUE(deal_id, seq)` on milestones
`drizzle/0001_next_rocket_raccoon.sql:11` · `db/schema.ts:168-186`

A Drizzle constraint-rename sweep drops 11 constraints and re-adds 8. `milestones_deal_id_seq_key`
is never restored, and `schema.ts` declares no table-level constraints.

`seq` is the milestone identity across the whole API. Duplicated `(deal_id, seq)` rows each carry
their own `tranche_amount` **and their own independently signable release proposal** (the partial
unique index at `schema.ts:132` keys on `milestoneId`). Two 2-of-3 approvals release the same
tranche twice; the contract tracks only a cumulative total and cannot detect it.

**Fix:** restore the constraint and the dropped `deals_fee_payer_check`.

### 3.16 `schema.ts` declares money columns that no migration creates
`db/schema.ts:49-54, 104-107`

`deals.buffer_amount`, `deals.buffer_used`, `deals.funding_method`, `deals.payout_method`,
`bank_transfer_requests.deal_id` and `.direction` appear in **no** migration and **no** snapshot
(`grep -r buffer_amount drizzle/` → zero hits). `_journal.json` stops at `0002`.

Running the documented `pnpm db:migrate` against a fresh database yields a schema where the buffer
accounting and the entire fiat rail fail at runtime. The live schema was created by
`drizzle-kit push` — meaning **production's schema is untracked and unreproducible**, and no
reviewer can tell what constraints actually exist on the money columns.

**Fix:** `drizzle-kit generate`, commit the migration and snapshot, remove `push` from the workflow.

---

## 4. Medium

### 4.1 Treasury sweep liquidates the whole fee balance at 25% slippage
`services/settlement/src/treasury-sweep.ts:14, 97-122`

`SLIP_BPS` defaults to `2500`. The `acquired >= needXlm` break is evaluated only at the loop top,
and `sendAmt = bal * 0.999` is unconditionally the whole balance. A 1 XLM shortfall dumps the
entire USDC fee treasury in one `pathPaymentStrictSend` with `destMin` 25% below the probed price.
`FEE_ACCOUNT_PUBKEY` is publicly observable on-ledger; an SDEX bot can widen the spread ahead of
the sweep and take a quarter of accumulated fee revenue. The comment "dust liquidation isn't
price-sensitive" is only true if the amount is dust, which `:102` guarantees it is not.

**Fix:** cap `sendAmt` at what is actually needed; default slippage to 50–100 bps and fail loudly.

### 4.2 Audit log is append-only by convention only, and concurrent writes fork the chain
`db/schema.ts:57-67` · `deal.repository.ts:149-157`

No `GRANT`/`REVOKE` anywhere; the app connects as table owner and can `UPDATE`/`DELETE` audit rows.
`verifyChain` detects tampering with a *retained* row, but `DELETE FROM audit_events WHERE deal_id = …`
leaves an empty trail that reports `chainIntact: true`.

`writeAudit` reads the tail hash and inserts outside any transaction or lock. Two concurrent events on
one deal produce two rows with identical `prev_hash`, and `verifyChain` reports `chainIntact: false`
**permanently**, unrepairable.

**Fix:** `INSERT`-only role or a `BEFORE UPDATE OR DELETE` trigger; `UNIQUE(deal_id, prev_hash)` so a
racing insert fails loudly; retry on conflict.

### 4.3 Approval history is destroyed by the proposal upsert; audit never names the actor
`deal.repository.ts:487-503` · `server.ts:1161, 1199`

`createProposal`'s `onConflictDoUpdate` resets an `EXECUTED` row to `PROPOSED`, wiping `txHash` and the
approver identities — which also bypasses `addApproval`'s `status !== 'PROPOSED'` guard, the thing that
makes the row lock meaningful. Meanwhile every money event logs a literal actor:
`repo.apply(id, 'RELEASE_SUBMITTED', 'settlx+delubac')`. After the row is recycled there is **no record
anywhere** of which operator authorised a given release.

**Fix:** make `release_proposals` append-only, keyed `(dealId, kind, attempt)`; pass real approver
identities into `repo.apply` / `writeAudit`.

### 4.4 No foreign keys, no CHECK constraints, no indexes on authorization columns
`db/schema.ts` (whole file) · `drizzle/*.sql`

Measured: `references(...)` → **0**. `FOREIGN KEY` in migrations → **0**. `CHECK` → **0**. Non-unique
`index(...)` → **0**.

Consequences: `amount` and `pct` unconstrained in sign (the `amount > 0` check exists only in the
handler, so any other write path bypasses it); orphaned milestones and funding requests are permitted;
and `deals(buyer_id)` / `deals(seller_id)` — the columns implementing per-customer scoping — are
unindexed, making every deal-list request a sequential scan and a cheap DoS lever.

**Fix:** FKs on all `*_id`; `CHECK (amount > 0)`, `CHECK (pct BETWEEN 0 AND 100)`,
`CHECK (buffer_used >= 0 AND buffer_used <= buffer_amount)`; index the scoping columns.

### 4.5 Signing keys are co-located, defeating the 2-of-3 by design
`keygen.ts:107-157` · `release.orchestrator.ts:119, 357-361`

`keygen.ts` writes all nine Stellar seeds plus `JWT_SECRET` and `DOC_ENCRYPTION_KEY` into one plaintext
file via `writeFileSync(ENV_PATH, env, 'utf8')` with no `mode` — `0644` on this machine.
`release.orchestrator.ts:357` signs **both** required auth entries in-process from the same env:

```ts
releaseTranche(deal.escrowContractId, [settlxKey(), delubacKey()], dp7(tranche));
```

`keygen.ts:39` annotates `ARBITRATION` as *"cold storage in prod"* yet writes it to the same file. The
contract's threshold check is correct but provides **zero defence-in-depth** over a single compromised
deal-engine process — the real control is the Postgres proposals table, not the on-chain multisig.

**Fix:** KMS/HSM or separate per-role stores; `{ mode: 0o600 }`; move the arbitration signer behind a
separate service so no one process can assemble a threshold.

### 4.6 `apps/web/src/signing.ts` is dead code; server verification is optional
`apps/web/src/signing.ts` · `server.ts:1920-1933`

Nothing imports it — `grep -rn "from './signing'" apps/web/src` returns nothing, and `api.ts` exposes no
method for the two endpoints that consume signatures. Server-side, `if (signature)` means omitting the
field entirely yields an accepted document with `signature: null`.

**Nothing is signed client-side today.** Any claim that LC presentations carry non-repudiable party
signatures is unsupported by the code.

**Fix:** complete the flow and make `signature` mandatory, or delete `signing.ts`, the `signing_keys`
table and the signature columns.

### 4.7 Legacy single-operator lifecycle routes bypass 2-of-3 and brick deals
`server.ts:1073-1128`

`/compliance`, `/escrow`, `/inspection`, `/conditions` are guarded only by `requireOperator` — one
credential, no cosign, no ownership check. `/inspection` calls `orch.fundEscrow` → `mintToContract` +
`mintToAccount`. A rogue operator also hijacks a victim's DRAFT deal off the modern state track
permanently: `KYC_PENDING` has no `SUBMIT_PROPOSAL` transition.

**Fix:** delete these routes or gate them behind the same 2-of-3 machinery.

---

## 5. Low

- **Seller invite token travels in the URL** (`Register.tsx:12`, `server.ts:1297`) — a single-use
  credential that sets an account password, recorded in browser history and every access log
  (`logger: true` logs URLs). Deliver in a POST body or fragment.
- **`Content-Disposition` filename interpolated unescaped** (`server.ts:518, 741, 1786, 1973`) — a `"`
  in an uploaded filename breaks the quoted string. Use RFC 5987 `filename*=UTF-8''…`.
- **`bufferAmount` nullable while `bufferUsed` is NOT NULL** (`schema.ts:53-54`) — on a null row the
  ceiling is `0 − bufferUsed`, so the buffer is silently unspendable, while `server.ts:289` reports a
  computed 10% to the client. API and orchestrator disagree about whether a buffer exists.
- **Account-level signing key uniqueness lost** (`0001:13,18`) — a partial unique index on
  `(subject_id) WHERE deal_id IS NULL` was replaced by `UNIQUE(subject_id, deal_id)`; NULLs are distinct
  in Postgres, so unlimited account-level keys are permitted. Latent while §4.6 stands.
- **`payFromBuffer` ceiling check bypassed by non-numeric input** (`release.orchestrator.ts:214`) —
  `NaN > remaining` is `false`. Not currently reachable from user input; fails downstream. Validate up front.
- **Dead `state-machine.ts` in deal-engine** — `deal.repository.ts:3` imports from `@settlx/shared`; the
  local copy is stale and missing the `PROPOSED/ACCEPTED/ACTIVE` track. Delete it.

---

## 6. Contract review and testnet deployment

### 6.1 Contract review — sound

`contracts/escrow/src/lib.rs` was reviewed line by line. The security-relevant properties hold:

- **`__constructor`** runs atomically with `CreateContractV2`, closing the deploy-then-`init()` race
  where an observer could take over an unconfigured contract.
- **`verify_threshold`** counts only *distinct* approvers, blocking the `[s1, s1]` collapse of 2-of-3
  to 1-of-3, and calls `require_auth()` per approver.
- **Constructor validation** rejects `threshold == 0`, `threshold > signers.len()`, duplicate signers,
  `total <= 0`, `timelock_window == 0`, `max_lifetime_secs < timelock_window`.
- **Checks-effects-interactions** — all state is finalised before the external token transfer in both
  `release_amount` and `refund`.
- **`effective_deadline`** takes `min(last_activity + window, created_at + max_lifetime)`, so dust-tranche
  salami-slicing cannot push the buyer's no-signer refund out indefinitely.
- **Permissionless timelock refund is safe** — the destination is fixed to `cfg.buyer`.

Remaining contract-level notes (not defects): the contract has no `Total` overshoot allowance (§2), and
instance storage TTL is never extended — a long-lived deal could have its instance entry expire, which is
worth an explicit `extend_ttl` on each `release_amount`.

### 6.2 Tests — fixed, 17 passing

```
running 17 tests
test test::release_requires_real_authorization_from_each_approver ... ok
test test::pre_deadline_refund_requires_real_authorization ... ok
test test::duplicate_signer_does_not_satisfy_threshold_on_release - should panic ... ok
test test::duplicate_signer_does_not_satisfy_threshold_on_refund - should panic ... ok
test test::dust_releases_cannot_push_the_deadline_past_the_hard_cap ... ok
test test::rolling_timelock_resets_on_each_validated_milestone ... ok
... (11 more)
test result: ok. 17 passed; 0 failed
```

Changes to `contracts/escrow/src/test.rs`:

1. **Compilation fix** (§1.5) — `Fixture` now stores `token_addr` / `contract_id` and hands out
   short-lived clients via `token()`, `token_admin()`, `client()` accessors.
2. **Two new tests.** The pre-existing suite runs entirely under `mock_all_auths()`, which stubs out
   `require_auth()` — meaning it would have passed even if `verify_threshold` never called
   `require_auth` at all, letting a caller "approve" with addresses they do not control. The new tests
   use `mock_auths(&[])` to prove the signatures are genuinely demanded, for both `release_amount` and
   pre-deadline `refund`.

`lib.rs` was not modified.

### 6.3 Deployment — testnet

| | |
|---|---|
| Build | `cargo build --target wasm32v1-none --release` (Rust 1.97.1, soroban-sdk 26.1.0) |
| Artifact | `contracts/target/wasm32v1-none/release/settlx_escrow.wasm`, 20,476 bytes |
| New WASM hash | `07740a2c90b37a5e862c419a35a293de8d235ceec582ded56235bed49a1ebc6b` |
| Previous hash | `ad92066b5014cf1aff5995e0a6241b4cf04f6d9532299db880266335694b9504` (Jun 9 build) |
| Upload tx | `791b8048c72f44eec34ef1ffcdbd06c0a3974c9c4061ae3d1292c6e17fd8ae1c` |
| Ledger | 4,007,929 |
| Uploader | `GAUECBXI7JKP2NGAMGCOI3A3WWCKYHYU6ZPLG36WEQK6UHNTQBCEO4OI` (sponsor) |
| On-chain hash verified | matches local sha256 |

`ESCROW_WASM_HASH` updated in `services/deal-engine/.env` and `services/settlement/.env`.

**Scope of this deployment:** WASM upload only. No escrow instance was deployed, no tokens minted, no
funds moved. Existing escrow instances still run the **old** code — instances are immutable and bound to
the WASM hash they were created with. Only deals provisioned from now on get the fixed contract. Any
live deal on `ad92066b…` remains exposed to the 1-of-3 threshold collapse and should be wound down
rather than left running.

**Toolchain note:** no MSVC linker is present on this machine, so the host toolchain was switched to
`stable-x86_64-pc-windows-gnu` (self-contained). The wasm target links via `rust-lld` and is unaffected;
the artifact is independent of host toolchain choice.

---

## 7. Verified clean

Worth recording, so these are not re-audited:

- **Git history** — no database dump, `.env`, `.pem`/`.key`, or credential file has *ever* been committed.
  All 46 commits and 458 blobs scanned, pre- and post-rewrite (a force-push occurred 2026-07-26; the
  pre-rewrite chain is still local and was included). The concern implied by commit `c0a88da` is unfounded
  for this repository. Caveat: GitHub may retain unreachable pre-rewrite objects, unverifiable from a clone.
- **`.env` hygiene** — all real secret-bearing files correctly gitignored; both `.env.example` files blanked.
- **No Stellar seed literal in tracked source** — `git grep -E "\bS[A-Z2-7]{55}\b"` → 0. All 18
  `Keypair.fromSecret` call sites read from env via helpers that throw when missing.
- **Frontend bundle** — only `VITE_API_BASE` (a public URL) is baked in; no server code, no
  `process.env`, no secret reaches the client. Wallets are custodial server-side; only `publicKey`
  crosses the wire. (The one real leak is §1.1, hardcoded credentials, not an env-var leak.)
- **Session storage** — JWT in an `httpOnly`, 12-hour cookie; never in `localStorage`, a URL, or a
  response body. Only `settlx-lang`, `settlx-theme` and an onboarding flag use web storage.
- **XSS** — zero `dangerouslySetInnerHTML`, `innerHTML`, `eval`, `new Function` in `apps/web/src`.
  No markdown/HTML renderer. All `href`/`src` have fixed scheme prefixes.
- **SQL injection** — no concatenated SQL; the three `sql` template uses bind parameters; `sql.raw`
  never used. `ilike` wildcards are cosmetic.
- **Path traversal** — every filesystem path derives from a UUID already resolved through a `uuid`-typed
  DB lookup.
- **Money column types** — every monetary column is `numeric` with explicit precision. No `float`,
  `real`, `double precision`, or `money` anywhere. Amounts cross the API as strings.
- **`invokeWithApprovers` transaction rebuild is faithful** (`soroban-escrow.ts:227-232`) — `hostFn`
  comes from the locally constructed op, and `assembleTransaction` preserves approver-signed auth
  entries. A malicious submitter cannot substitute amount or recipient; approver signatures commit to
  the root invocation. Auth entries are single-use via Soroban's per-address nonces.
- **`submitAndPoll`'s 60s timeout creates no late-success window** — `setTimeout(60)` is applied before
  submission, so the transaction's `maxTime` always expires before the poll deadline.
- **Release/refund cosign concurrency** — `addApproval` and `addMilestoneApproval` use
  `db.transaction` + `SELECT … FOR UPDATE`, reject duplicate approvers and non-`PROPOSED` proposals.
  The double-payout race is genuinely closed (the residual issue is row *selection*, §3.6).
- **Per-user wallet derivation is not predictable** — `Keypair.random()`, master key zeroed atomically
  in one transaction, secret never persisted, returned, or logged. No seed+userId derivation exists.
- **`assistant.ts`** — no tools, no function calling, no DB access. Prompt injection yields bad prose,
  not actions. Rate-limited per user; autofill output is re-validated server-side.
- **Audit hash chain construction** — recursive key-sorted canonicalisation; `computeHash` binds
  `dealId`, `actor`, `eventType`, `payload`, `prevHash`. The algorithm is sound; the weaknesses are
  DB-level immutability and the write race (§4.2).
- **Wallet endpoints** — `ownsWallet` correctly restricts provision/destinations/withdraw to the
  session's own `userId`; destinations are allowlisted and format-validated.
- **Migrations are non-destructive to data** — no `DROP TABLE`, `DROP COLUMN`, `TRUNCATE`, or `DELETE`.
  `0001` drops only constraints (§3.15, §5).
- **Operator-only pages are server-enforced** — the `isOperator` / `isSettlxOperator` gates in `App.tsx`
  hide UI the API would also refuse. Approver identity is re-derived from the JWT, never taken from the
  request body.

---

## 9. Remediation pass — the three Criticals

### §1.1 Operator credentials in the production bundle — FIXED
`apps/web/src/Login.tsx`

`QUICK` is now `import.meta.env.DEV ? [...] : []`. `import.meta.env.DEV` is
statically `false` under `vite build`, so the array and every credential in it is
tree-shaken out rather than merely hidden at runtime. The quick-login block is
conditionally rendered so it disappears when the array is empty. The **SETTLX and
DELUBAC entries were removed entirely**, including from the dev list — they are
the two institutions comprising the release quorum and should not be a click away
in any build.

`seed-operators.ts` no longer has password fallbacks: `SEED_SETTLX_PW` /
`SEED_DELUBAC_PW` are required and must be 12+ chars, or seeding throws. The
seeded password is no longer echoed to stdout.

**Verified:** rebuilt `apps/web` and grepped the emitted bundle for all six
credential strings (`changeme-settlx`, `changeme-delubac`, `demo1234`, and the
three account emails) — **none present**. Vite replaced the previously exposed
`index-CEZIrseE.js`.

⚠️ **Still requires an operator action:** the *existing* operator rows in the
database still carry the old passwords. `seed-operators.ts` skips accounts that
already exist, so it will not rotate them. Reset both passwords explicitly.

### §1.2 Forgeable JWT secret — FIXED
`services/deal-engine/src/server.ts`

The `?? 'dev-only-insecure-secret-change-me'` fallback is gone. `JWT_SECRET` is
now validated at module load and the service **throws rather than boots** if it
is missing or shorter than 32 characters. A 64-character random secret was
generated and written to `services/deal-engine/.env`.

Rotating the secret invalidates all existing sessions — intended, since any
session issued before this change was signed with a publicly known key.

### §1.3 Buffer double-spend — FIXED
`db/schema.ts`, `drizzle/0003_buffer_ledger.sql`, `deal.repository.ts`,
`release.orchestrator.ts`, `server.ts`

Restructured from *check → transfer → record* to **reserve → transfer → settle**:

- **New `buffer_ledger` table** — one row per debit, with a partial unique index
  on `(mission_id) WHERE status <> 'VOID'`. Duplicate payment for a mission is
  now rejected by **Postgres**, not by application logic racing itself. `VOID`
  rows are excluded so a proven-failed payment stays retryable.
- **`reserveBufferSpend`** performs the ceiling check and the `buffer_used`
  increment inside one transaction holding `SELECT … FOR UPDATE` on the deal row —
  the same pattern `addApproval` already used to close the double-release race.
  Concurrent callers now serialize instead of both reading a stale total.
- **The debit commits before the transfer is submitted.** The worst case becomes
  an over-*reservation* (recoverable, visible in the ledger) instead of an
  over-*payment* (irreversible, invisible). The separate `addBufferUsage` call in
  `server.ts` — whose distance from the transfer *was* the bug — is gone.
- **Failure handling is deliberately conservative.** An RPC timeout is
  indistinguishable from a rejection, so on transfer error the reservation is
  marked `UNCONFIRMED` and **not** released. Releasing it would let a retry pay
  twice if the original transfer actually landed. These rows need reconciliation
  against the chain. `voidBufferSpend` exists for failures provably prior to
  submission.
- **Integer stroop arithmetic** (`toStroops` / `fromStroops`) replaces float
  comparison — a ceiling check that can be off by one ulp is a ceiling check that
  can be crossed.
- **`Number('abc') > remaining === false`** (§5) fixed: the amount is validated
  as finite and positive up front.
- The migration also creates `buffer_amount` / `buffer_used` themselves, which
  §3.16 found were declared in `schema.ts` but created by no migration, plus
  `CHECK` constraints for positive spends and non-negative usage.

**Verified:** 14/14 orchestrator tests pass, including four new regression tests —
concurrent payments cannot both spend the same balance; a repeat payment for one
mission is refused; a failed transfer does not release the reservation; and a
non-numeric amount is rejected. The end-to-end test no longer hand-mutates
`bufferUsed` to simulate the caller-side write.

### Note on typechecking

`tsc --noEmit` on deal-engine reports five errors, **all pre-existing and
unrelated to these changes**: `@anthropic-ai/sdk` and `@fastify/rate-limit` are
not installed, two implicit-`any` parameters follow from the missing Anthropic
types, and `services/settlement/dist/soroban-escrow.d.ts` (built Jul 27) still
declares `deployEscrowInstance()` with zero arguments while the source (Aug 7)
takes an args object. Rebuild `@settlx/settlement` and install the two missing
dependencies to clear them.

---

## 10. Suggested order of work

1. ~~§1.1, §1.2 — gate `QUICK`, set and enforce `JWT_SECRET`, rebuild bundle.~~ **Done** (§9).
   **Still outstanding: rotate the two existing operator passwords in the database.**
2. ~~§1.3 — transactional buffer debit + `buffer_ledger` unique constraint.~~ **Done** (§9).
   Next on the buffer: idempotent `sweepBuffer` (§3.4) and a reconciliation job.
3. §3.11, §3.13 — delete the body logger and the four `.ts.bak` files.
4. §3.1, §3.7, §3.8, §3.9 — the authorization sweep; one `onRequest` hook covers most of it.
5. §3.10 — CSRF header + drop the `text/plain` parser.
6. §3.16, §3.15 — regenerate migrations so the schema is reproducible, restore the constraints.
7. §3.2, §3.6, §3.3, §3.5 — money-path correctness.
8. §2 — decide pooled-with-real-ledger vs on-chain buffer before mainnet.
