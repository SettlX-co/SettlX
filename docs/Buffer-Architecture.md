# The 10% buffer: how it is held, and why it moved into the escrow

Reference note answering a direct question: *the X% overshoot lives outside the
escrow contract — doesn't that defeat the purpose of the escrow?*

Short answer at the time it was asked: **it did not defeat the escrow's purpose
for the invoice, but it did mean roughly 9% of the buyer's total outlay had none
of the escrow's protections — and the pooling decision, not the off-chain
decision, was what created real risk.** Those were two separable choices and they
deserved separate verdicts.

**That answer is now historical.** §6 is the current design: the buffer is held
by the deal's own escrow contract. §§1–5 record how it worked before and why it
changed — they describe deals provisioned before the switchover, which stay on
the pooled path until they close, and they are the reasoning the current design
rests on. Read them as the argument, not as the status.

---

## 1. What the pooled scheme did (and still does, for in-flight deals)

A buyer funding a deal pays **110%** of the invoice, which splits into two very
different places:

```
buyer pays 110
   │
   ├── 100  invoice ──▶ per-deal Soroban escrow contract
   │                    Total = 100, enforced on chain
   │                    exit: 2-of-3 release to seller, or refund to buyer
   │
   └──  10  buffer  ──▶ BUFFER_ACCOUNT  (ONE pooled classic Stellar account,
                        shared by every active deal on the platform)
                        ownership: two Postgres columns on the deal row
                        exit: platform-signed transfer
```

Code: `release.orchestrator.ts:158-190` (`fundEscrow` / `fundBufferPool`),
`payFromBuffer`, `sweepBuffer`. Accounting: `deals.buffer_amount`,
`deals.buffer_used`, plus the `buffer_ledger` table added in this pass.

The escrow contract itself has **no concept of a buffer at all**.
`release_amount` still panics on `Released + amount > Total` (`lib.rs:116`).

## 2. The two pots have completely different security properties

| | Invoice (100) | Buffer (10) |
|---|---|---|
| Custody | Soroban contract — nobody owns it | Classic account, platform holds the key |
| Authority to move | 2-of-3 quorum | **1 signature** (`BUFFER_ACCOUNT_SECRET`) |
| Spend ceiling | `Total`, enforced by the contract | A database column |
| Per-deal isolation | One contract per deal | One pool for all deals |
| Buyer's guaranteed exit | **Permissionless** timelock refund — anyone can trigger it, destination hardcoded to the buyer | None. Depends on the platform choosing to run `sweepBuffer` |
| If the platform is compromised | Attacker still needs 2-of-3 | Attacker drains the entire pool |
| If the database is lost | Contract state is authoritative | Ownership records are gone |

The last two rows are the ones that matter most.

**The buffer is not just outside the escrow — it is outside the governance model
entirely.** The invoice needs two institutions to agree before a single unit
moves. The buffer needs one key, held in the same `.env` as everything else.

**And the buyer has no trust-minimized claim on it.** This is the sharpest way to
put it: if SettlX disappears tomorrow, a buyer can still recover their unreleased
invoice — `refund()` past the deadline requires no signatures at all and pays a
hardcoded `cfg.buyer` (`lib.rs:137-156`), so anyone can trigger it on the buyer's
behalf. Their 10% buffer has no equivalent. It is recoverable only if the
platform is alive, solvent, honest, and its database is intact.

So the user's instinct is right in a specific, bounded way: **"your funds are held
in escrow" is true of 100/110 and false of 10/110.** That is a disclosure
question as much as an engineering one.

## 3. Why it was put outside — the reason is genuine

From `release.orchestrator.ts:158-168`: once milestones cumulatively release
100% of `Total`, `release_amount` sets `Settled = true` and the contract
permanently locks out every further call. A leftover buffer balance sitting in
that contract would be **stranded forever** — no release path, no refund path.

That is a correct reading of the contract as written. But note precisely what it
argues: it argues against putting the buffer into *this* contract *as currently
designed*. It is **not** an argument that the buffer must live off-chain, and it
is **not** an argument for pooling. Those are the two things that actually got
decided.

## 4. Pooling is the part that creates real risk

Two decisions were made together and should be judged apart:

**(a) Buffer outside the escrow contract** — defensible. It solves the stranding
problem, and it keeps ancillary costs (which are denominated in USDC regardless
of the deal's payout currency) separate from an escrow that holds exactly one
token.

**(b) Buffer in ONE shared account with DB-only per-deal accounting** — this is
where the risk concentrates.

With pooling, **every accounting bug becomes cross-deal theft rather than a
per-deal error.** There is nothing on chain that says "80 of this pool belongs to
deal A." If deal A overspends, the money comes out of deal B's reserve, and deal
B finds out only when its own `sweepBuffer` fails for insufficient funds — long
after the fact, with no attribution.

That is not hypothetical. It is exactly the Critical finding fixed in this pass:
`payFromBuffer` checked a ceiling, moved money, and left the caller to increment
`buffer_used` three `await`s later, unlocked. Two concurrent inspector payments
both passed the check and both paid out, from other deals' slices. The same class
of bug also appears in the FX rate path (a rate change lets a deal spend a
ceiling it never funded) and in `sweepBuffer` (no idempotency, so a retried sweep
pays twice).

The pool is also a **concentrated honeypot with single-signature protection**: on
a 1M deal the slice is 100k, and the pool is the sum across every active deal —
all reachable with one key that has no threshold requirement.

## 5. Options, with honest trade-offs

### Option 1 — Keep pooling, make the ledger authoritative
*Partially done in this pass.*

- ✅ Done: atomic reserve-then-settle under a row lock; `buffer_ledger` with a
  DB-enforced unique index per mission; integer stroop arithmetic.
- ⬜ Still needed: idempotent `sweepBuffer` guarded by a `buffer_swept_tx`
  column; a reconciliation job comparing on-chain `BUFFER_ACCOUNT` balance
  against `Σ(buffer_amount − buffer_used)`; surface the pool in
  `treasuryOverview`; persist the FX rate per deal.
- **Residual risk:** still custodial, still single-signature, still no buyer
  claim, still one compromise = whole pool.
- **Cost:** low. Days.

### Option 2 — One buffer account per deal
Give each deal its own Stellar account instead of a shared pool.

- Eliminates cross-deal contamination structurally: a bug can only ever damage
  its own deal. The "is the DB right?" question stops being a solvency question.
- Still custodial, still single-signature, still no on-chain buyer claim.
- **Cost:** ~1-2 XLM base reserve per deal plus sponsorship plumbing; more
  accounts to manage. Moderate.

### Option 3 — Model the buffer in the contract
The only option that actually answers "doesn't this defeat the escrow?"

Sketch:
- Fund the contract with `Total + buffer_total`.
- `Total` stays the invoice ceiling for `release_amount` — unchanged semantics.
- Add `buffer_total` / `buffer_spent`, and `pay_buffer(approvers, payee, amount)`
  requiring the same 2-of-3, capped at `buffer_total − buffer_spent`.
- `Settled` comes to mean *"invoice fully released"* only, and no longer locks
  the buffer side.
- Add `close()` sweeping the unspent buffer to the buyer — 2-of-3, **or
  permissionless once past the timelock**, exactly like `refund` today. This is
  the piece that gives the buyer a trust-minimized claim on their 10%.
- `refund` already pays the full remaining balance to the buyer, which stays
  correct: the buyer owns both the unreleased invoice and the unspent buffer.

- **Solves:** the ceiling becomes on-chain and unforgeable; no unilateral
  platform spend; buyer gets a guaranteed exit on the full 110; cross-deal
  contamination becomes impossible by construction; the DB stops being a ledger
  and becomes a cache.
- **Cost:** contract complexity and a fresh audit + redeploy.

**One genuine complication with Option 3, worth being honest about:** inspector
fees are denominated in USDC, while a deal's escrow holds exactly one token —
which for a cross-currency deal is EURC. Paying a USDC fee out of an EURC escrow
requires a swap at payment time. This is the strongest remaining argument for
keeping the buffer separate, and it points at a hybrid: **on-chain buffer for
same-currency deals** (the common case, no swap needed), **pooled-with-real-ledger
for cross-currency**. Alternatively, denominate the buffer in the payout currency
and convert when paying the inspector.

## 6. IMPLEMENTED — Option 3, the buffer inside the escrow

Option 3 is now built and tested in `contracts/escrow/src/lib.rs`. The contract
holds `total + buffer_total` in one balance with **two independent ceilings**,
and the buffer is routed by payee rather than by pot.

### Money rules as implemented

| Payee | Function | Authorization | Ceiling |
|---|---|---|---|
| Seller | `release_amount` | 2-of-3 | `Total` |
| Platform | `pay_platform_fee` | 2-of-3 | `platform_fee`, itself ≤ `buffer_total` |
| Inspector / any third party | `pay_third_party` | 2-of-3 **+ the buyer** | `buffer_total` |
| Buyer (surplus, or litigation accepted) | `refund` | 2-of-3, **or permissionless past the deadline** | whatever remains |

### The four design decisions that carry the security weight

**1. Third-party payouts require the buyer's own signature on chain.** The payee
is not fixed anywhere in the config, so without this the signer quorum alone
could direct buffer funds to any address — and both quorum institutions are
operated by the platform. "Declared in the milestone and validated by the buyer"
is now enforced by `cfg.buyer.require_auth()`, not by convention. The platform
fee needs no such signature because destination *and* cap were both fixed at
construction, which the buyer agreed to when the deal was created.

**2. Buffer payouts do not reset the rolling timelock.** Only `release_amount`
does. The timelock is the buyer's guaranteed exit when *delivery* stalls, and
delivery progress is measured by seller releases alone. Had ancillary payouts
reset it, a quorum could defer the buyer's exit indefinitely with a drip of small
fee payments — the salami-slicing attack the hard cap was added to stop, wearing
a different hat.

**3. Full release no longer auto-settles.** `Settled` used to be set the moment
`Released == Total`, which locked out every further call — *this was the original
reason the buffer had to live outside the contract at all*, since a leftover
balance would be stranded forever. Now the invoice side completing is just a
fact about `released()`, and the escrow closes explicitly via `refund`.

**4. Surplus and litigation-accepted are the same operation.** Both are
"everything remaining goes to the buyer," so there is one code path and one set
of guarantees. Litigation needs no on-chain state at all: overruled → releases
and payouts simply continue; accepted → `refund`. Amounts already released or
already paid out are not clawed back, which matches how the money actually moved.

Plus, carried over from the audit: `payout_ref` makes every buffer payout
single-use **on chain** — the contract refuses a reference it has already
executed, so a retry after a lost confirmation cannot pay twice. That is the
on-chain counterpart of the `buffer_ledger` unique index, and it is shared across
both payout functions. Instance and persistent storage TTLs are now extended on
every state-changing call.

### What this buys, against §2 of this document

- Ceiling is **on chain and unforgeable**, not a database column.
- **No unilateral platform spend** — every movement needs the quorum, and
  arbitrary payees need the buyer too.
- **Cross-deal contamination is impossible by construction** — there is no pool.
- The buyer has a **trust-minimized claim on the full 110**: past the deadline,
  `refund` needs no signatures and pays a hardcoded `cfg.buyer`, so recovery no
  longer depends on the platform being alive, solvent, or cooperative. This is
  the property the pooled account could never provide, and it is covered by the
  test `the_buyer_can_always_recover_the_buffer_without_the_platform`.
- The DB stops being a ledger and becomes a cache.

33 contract tests pass, including: a seller release cannot reach into the buffer
even though the contract physically holds it; buffer payouts cannot eat the
invoice; the platform fee ceiling holds independently of the buffer ceiling; the
buffer cannot be used to top up the seller; combined payouts cannot exceed the
allowance; a payout reference executes at most once; and the full lifecycle
routes every unit to the right party exactly once.

### Switched on

The service now runs the contract-held path for every newly provisioned deal.
All three parts landed together, as they had to — money minted to one place and
spent from another is the failure this ordering exists to prevent:

1. `provisionEscrow` passes the real buffer and fee amounts, and refuses a deal
   whose fee exceeds its buffer (the fee is drawn *from* the buffer, so such a
   deal could never be closed).
2. `fundEscrow` mints `total + buffer` **into the contract** in one operation,
   and mints nothing to `BUFFER_ACCOUNT` or `FEE_ACCOUNT`.
3. `payFromBuffer` calls `pay_third_party`; `closeEscrow` (formerly
   `sweepBuffer`) calls `pay_platform_fee` and then `refund`, which returns the
   surplus.

**The platform fee moved from funding time to completion time.** Under the
pooled scheme it was minted to `FEE_ACCOUNT` the moment a deal was funded, so it
was gone however the deal ended. Drawing it from the escrowed buffer at close is
what makes the stated rule true of the fee as well: if litigation is accepted,
`refund` returns *everything* — invoice, buffer and unpaid fee — to the buyer,
and `closeEscrow` never runs. The buyer's outlay is correspondingly
`total + buffer` rather than `total + fee`.

Two consequences worth stating plainly:

- **Third-party spend is capped at the buffer net of the fee.** The fee is a
  first claim and is paid last, so without this an inspector-heavy deal could
  reach completion unable to pay the fee — and since the fee payment precedes
  the refund, the escrow would not close either.
- **`allReleased` no longer means `is_settled`.** v2 deliberately does not
  auto-settle when `Total` is fully released, because settling would strand the
  unspent buffer. `releaseMilestone` therefore compares `released >= total`
  directly. Reading `is_settled` here would leave every v2 deal permanently
  short of completion, with the buyer's surplus never returned.

**In-flight deals keep their existing instances and stay on the pooled path
until they close** — contract instances are immutable and bound to the wasm hash
they were created with, and those instances were constructed with
`buffer_total = 0`. `deals.buffer_location` records which mechanism a deal uses;
it is written by `provisionEscrow` in the same statement as the contract id,
because the two must never disagree. Its default is `POOLED`, deliberately: a
row reaching the database through a path we missed degrades to the mechanism
that is already funded, not to one whose contract holds nothing.

`pnpm checkup` reports how many open deals still draw on the pool. When that
reaches zero, `BUFFER_ACCOUNT_SECRET` can be retired — it is the largest
single-signature exposure on the platform and this is the path to removing it.

One integration detail needing testnet verification: `pay_third_party` demands
the buyer's authorization, and buyer wallets are custodial — the only signer on
them is `PLATFORM_SIGNER`, not a key matching the buyer's own address.
`invokeWithApprovers` now handles this by passing the `Keypair` itself to
`authorizeEntry` for such addresses, so the entry carries the *signing* key's
public key for the host to check against the account's signer set. That path has
not yet been exercised against a live custodial wallet.

## 6b. The same model on SecureX

`DealEscrow.sol` in the private-blockchain repository now carries Option 3 as well
(October 2026). Before it did, SecureX deals were created with **no fee at all**:
that escrow could pay nobody but the buyer or the seller, so a fee recorded in the
database would have been uncollectable. It now holds the same three numbers —
price, guaranty fund, fee — and follows the same rules:

- `fund` pulls the price **and** the fund in one transfer.
- The platform fee is paid out of the fund at **activation**, once both
  counterparties have signed.
- Third-party costs go out through `chargeBuffer`, bounded so it cannot reach the
  price, and requiring the **buyer's** signature as one of two — the same rule as
  `pay_third_party` here. *(The first version of `chargeBuffer` accepted any two of
  three, which would have let the platform and the seller spend the buyer's fund
  together. It was caught in review against this repository's contract and fixed
  before any real deal used it.)*
- The unspent fund returns to the buyer on settlement or refund.

There is no pooled buffer on SecureX and never was, so §4's risks do not apply to it.

## 7. Recommendation

1. **Option 3 is built and switched on** (§6), on Stellar and on SecureX (§6b). What remains is to verify the
   custodial buyer-auth path on testnet with a real deal — that is the one step
   no unit test can stand in for.
2. **In-flight deals stay pooled**, so finish Option 1 for them: the reservation
   fix closes the active double-spend, but the pooled sweep is still
   non-idempotent and nothing reconciles the pool against the chain — those are
   the remaining ways the DB and the chain silently diverge. This shrinks to
   nothing as those deals close; `pnpm checkup` counts them.
3. **While any deal is still pooled:** split `BUFFER_ACCOUNT_SECRET` out of the shared `.env` and put
   it behind at least the same threshold as the escrow quorum. A single key
   guarding the aggregate of every active deal's buffer is the largest
   single-signature exposure on the platform.
4. **Disclosure:** whatever is chosen, buyer-facing copy should distinguish the
   escrowed invoice from the platform-held buffer. They are different products
   from a risk standpoint.
