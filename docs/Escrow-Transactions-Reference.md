# SettlX — Escrow & Buffer Transaction Reference

> **Status, 25 October 2026 — this is an August 2026 snapshot, and parts of it are
> no longer current.** It was accurate for the v1 Soroban escrow when written.
> Since then:
>
> - **Signers.** New escrows (since 18 September) are signed by **buyer, seller and
>   SettlX**, two of three. The SettlX / Delubac / arbitration set below applies only
>   to escrows deployed before then. Banque Delubac now holds no key.
> - **The buffer moved into the escrow.** New deals hold their 10% buffer inside the
>   per-deal contract, and the platform fee is paid out of it; the pooled
>   `BUFFER_ACCOUNT` serves only deals opened before the switch. See
>   `Buffer-Architecture.md`.
> - **No auto-settle on full release.** v2 does not settle the moment the invoice is
>   paid, because doing so stranded the unspent buffer inside a locked contract.
> - **SecureX** settles through `DealEscrow.sol` in the private-blockchain repository,
>   which carries the same price / guaranty-fund / fee model; this document does not
>   cover it, except §7.
> - **Back-to-back deals and deal loans** (November 2026). Deal loans changed no
>   contract. Back-to-back deals added a per-deal **rider** to `DealEscrow`
>   (2026-11-26): the escrow pays the supplier's share of each sale release to
>   SettlX's collection address in the release itself. §7 lists the rider's calls and
>   the SecureX transactions both features add around `DealEscrow`.
>
> Read the sections below as a record of v1, and check any behaviour that matters
> against the code before relying on it.

This document described **what was implemented** as of its audit/fix pass in
August 2026, traced directly from the code — not the product/pitch
architecture. It exists so that "does the money move correctly?" has one
place with a definitive, current answer, and so future changes to this flow
have a checklist to verify against.

> Note: older versions of `docs/Technical Architecture.md` described a design based
> on Stellar's **native account-level multisig** ("no custom contract needed"). The
> system uses a **Soroban smart contract** (`contracts/escrow/src/lib.rs`) instead.
> The current revision of that document describes the Soroban v2 contract — buyer,
> seller and SettlX as signers, the buffer inside the escrow — and is the better
> reference for how authorization works today.

## 1. Actors and accounts

| Account | Role | Holds funds for |
|---|---|---|
| Per-deal escrow contract (Soroban) | Holds the invoice amount for one deal | One deal's `totalAmount` in `payoutCurrency` |
| `FEE_ACCOUNT` | Pooled, collects the platform fee (`feeBps`) | All deals |
| `BUFFER_ACCOUNT` | Pooled, holds every active deal's 10% ancillary-cost buffer | All deals (see §4) |
| Buyer / seller / inspector wallets | Custodial, one per user | That user's balance |

All four are Stellar accounts; the escrow contract is the only one that is
also a Soroban smart contract instance. Buyer/seller/inspector wallets are
"custodial" in the sense that `PLATFORM_SIGNER_SECRET` is the sole signer —
users never hold their own keys (documented limitation, not covered by this
pass).

## 2. The escrow contract (`contracts/escrow/src/lib.rs`)

One fresh contract instance is deployed per deal (`provisionEscrow`,
`release.orchestrator.ts`). Its entire state:

| Key | Meaning |
|---|---|
| `Config` | buyer, seller, token (SAC address), signers (3 addresses), threshold (2), `timelock_window`, `max_lifetime_secs` |
| `Released` | cumulative amount paid to the seller so far |
| `Total` | release ceiling (the deal's invoice amount) |
| `Settled` | true once fully released or refunded — irreversible |
| `LastActivity` | timestamp of construction or the last validated milestone — rolling timelock anchor |
| `CreatedAt` | timestamp of construction, **never** reset — hard-cap anchor |

### Functions

- **`__constructor`** — real Soroban constructor, runs atomically with
  deployment (`Operation.createCustomContract` + `constructorArgs`). Rejects:
  `threshold == 0`, `threshold > signers.len()`, duplicate addresses in
  `signers`, `total <= 0`, `timelock_window == 0`,
  `max_lifetime_secs < timelock_window`.
- **`release_amount(approvers, amount)`** — pays `amount` to the seller.
  Requires 2 **distinct** signers out of the 3 configured — in v1 escrows SettlX,
  Delubac and arbitration; in escrows since 18 September 2026, buyer, seller and
  SettlX. Rejects if `Released + amount > Total`. Resets
  `LastActivity` to now. Auto-sets `Settled = true` once `Released == Total`.
- **`refund(approvers)`** — pays the entire current contract balance to the
  buyer. Two paths: (a) **timelock** — if `now >= effective_deadline`, no
  signers required, callable by anyone (destination is fixed to the buyer,
  so this is safe to be permissionless); (b) **dispute** — before the
  deadline, requires the same 2-of-3 as release. Either way, sets
  `Settled = true`.
- **`deadline()` / `effective_deadline`** — `min(LastActivity +
  timelock_window, CreatedAt + max_lifetime_secs)`. The second term is a
  hard cap: no matter how many times a milestone release resets
  `LastActivity`, the buyer is guaranteed a no-signer refund path by
  `CreatedAt + max_lifetime_secs` at the absolute latest.
- **`config()` / `released()` / `total()` / `is_settled()`** — read-only.

### Guarantees (verified by `contracts/escrow/src/test.rs`, 12 tests)

| Guarantee | Test |
|---|---|
| A repeated signer address can't satisfy the 2-of-3 threshold alone | `duplicate_signer_does_not_satisfy_threshold_on_release`, `..._on_refund` |
| Over-release is rejected | `over_release_is_rejected` |
| Multiple tranches summing to 100% settle correctly | `multiple_tranches_summing_to_total_release_correctly` |
| A dispute refund pays only the undistributed remainder | `mid_deal_dispute_refunds_only_the_remainder` |
| No-signer refund only works past the deadline | `refund_before_deadline_without_signers_fails`, `timelock_refund_after_deadline_needs_no_signers` |
| Nothing moves after `Settled` | `release_after_settled_is_rejected` |
| Construction rejects a non-positive total | `init_rejects_nonpositive_total` |
| Construction rejects duplicate signers | `init_rejects_duplicate_signers` |
| Construction rejects a hard cap shorter than the window | `init_rejects_max_lifetime_shorter_than_window` |
| Each validated milestone renews the rolling deadline | `rolling_timelock_resets_on_each_validated_milestone` |
| Dust-sized releases can't push the deadline past the hard cap | `dust_releases_cannot_push_the_deadline_past_the_hard_cap` |

**Not covered by any test (known gaps):**
- No Soroban storage TTL / `extend_ttl` management — a deal left dormant for
  a very long time (up to `max_lifetime_secs`, which can be months) could in
  theory have its contract instance archived by the network before it's
  ever touched again. Not fixed — needs verification against current
  protocol TTL limits with real RPC access.
- No signer key rotation — if a signer's key needs to change mid-deal
  (compromise, institution change), there's no contract-level path; the
  deal has to resolve (release/refund) under the original signer set.
- **The WASM has not been recompiled or redeployed since these fixes.**
  `cargo test` has never actually been run in this environment (no Rust
  toolchain available here) — the test logic above has been reviewed by
  hand, not executed. Run `cargo test` yourself before trusting it, then
  `stellar contract build` + deploy + update `ESCROW_WASM_HASH`.

## 3. Deal funding — what actually moves money

`ReleaseOrchestrator.fundEscrow` (`services/deal-engine/src/release.orchestrator.ts`),
called from `activateDeal` in `server.ts`, for **both** `rail=CRYPTO`
and `rail=FIAT` (a confirmed bank transfer just triggers the same
function — see the comment at `server.ts:1021-1024`). `rail` is the deal's one
rail, stamped at creation; it replaced the `fundingMethod`/`payoutMethod` pair. A
public deal, whatever its rail, is not funded until platform modes parts B and C
exist: the server refuses with `PUBLIC_FUNDING_NOT_READY`.

1. **Invoice** (`deal.totalAmount`) → minted straight into the escrow
   contract (`mintToContract`).
2. **Platform fee** (`deal.feeAmount`) → minted to `FEE_ACCOUNT_PUBKEY`.
3. **Buffer** (`deal.bufferAmount`, USDC-converted if the deal is
   EURC-funded) → minted to `BUFFER_ACCOUNT_PUBKEY` (`fundBufferPool`).

Cross-currency deals (`fundEscrowCrossCurrency`) do the same three things,
with an SDEX path payment in between to convert funding currency to payout
currency for the invoice.

> **Testnet-specific note:** all three legs are `mint` operations (issuer
> creates fresh tokens), not a debit of a real buyer balance — this is a
> testnet demo where the issuer is SettlX itself. On mainnet this whole
> section would need to become real transfers debiting the buyer's actual
> balance instead. That gap already existed for the invoice and fee before
> this pass; it now applies identically to the buffer, which at least means
> all three legs are consistent with each other.

## 4. The 10% ancillary-cost buffer — full lifecycle

This is the part this audit pass fixed. Before the fix, the buffer was a
**pure database bookkeeping figure**: `deal.bufferAmount` was computed and
shown to the buyer as part of what they owed, but `fundEscrow` never
actually minted it anywhere, and inspector payments were fresh mints
(`mintToAccount`) rather than a real draw against anything. The number
displayed to the buyer and the number of actual transactions on-chain were
disconnected.

**Now:**

| Step | Where | What happens |
|---|---|---|
| 1. Compute | `server.ts` `computeFee(totalAmount, BUFFER_BPS)` at deal creation | `deal.bufferAmount` = 10% of `totalAmount`, in the deal's funding currency. Shown to the buyer via `buyerTotalDue`/`amountDue`. |
| 2. Collect | `fundBufferPool` inside `fundEscrow` / `fundEscrowCrossCurrency` | Minted into the pooled `BUFFER_ACCOUNT`, **converted to USDC** via `FX_RATE` if the deal isn't USDC-funded (inspector fees are hardcoded USDC — see below). |
| 3. Draw | `payFromBuffer(dealId, wallet, amountUsdc)` | Called from the inspector-payment route (`server.ts`, mission submit) instead of a fresh mint. Computes this deal's remaining ceiling (`bufferAmountUsdc - bufferUsed`) and **rejects the payment outright** if it would exceed it — this is enforced in application code, not by the pool's on-chain balance, because the pool is shared across every active deal and an on-chain-only check would let one deal's fees dip into another deal's reserve. |
| 4. Track | `repo.addBufferUsage(dealId, fee)` | Called after a successful `payFromBuffer`, increments `deal.bufferUsed`. |
| 5. Refund unused | `sweepBuffer(dealId)` | Called once the deal's last milestone settles the contract (`allReleased === true` in the milestone-release route). Transfers `bufferAmountUsdc - bufferUsed` from `BUFFER_ACCOUNT` to the buyer — a real transfer out of the pool, not a mint. Returns `null` (no-op) if nothing is left, including gracefully if `bufferUsed` somehow exceeds the ceiling (defensive; shouldn't happen given step 3's guard). |

### Currency handling

Inspector fees are hardcoded in USDC (`String(m.feeAmount ?? '150')`,
always minted/transferred as `sacFor('USDC')`). For a EURC-funded deal, the
buffer displayed to the buyer is computed in EURC, but everything from step
2 onward (pool collection, ceiling checks, sweep) operates in **USDC**,
converted via `FX_RATE_USDC_PER_EURC` at each point that needs it
(`bufferAmountUsdc` helper on `ReleaseOrchestrator`). This keeps the ceiling
comparable to `bufferUsed` (which only ever accumulates USDC amounts) —
before this fix, comparing a EURC-denominated ceiling against a
USDC-denominated usage figure would have silently been comparing two
different units.

### Test coverage

`services/deal-engine/src/release.orchestrator.test.ts` (10 tests, run with
`pnpm --filter @settlx/deal-engine test`, no database or network required —
`@stellar/stellar-sdk` and `@settlx/settlement` are both mocked):

- Funding mints invoice + fee + buffer, all three, for a same-currency deal.
- Funding collects the correct USDC-converted amount for a cross-currency deal.
- `payFromBuffer` transfers (not mints) when within budget.
- `payFromBuffer` rejects a payment exceeding this deal's remaining buffer.
- Exactly-at-ceiling succeeds; one stroop over fails (boundary check).
- `sweepBuffer` transfers exactly the unused remainder to the buyer.
- `sweepBuffer` is a no-op once the buffer is fully used.
- `sweepBuffer` degrades gracefully (no negative transfer) if usage ever overshoots.
- `sweepBuffer` converts correctly for a cross-currency deal.
- Full lifecycle: fund → two inspector payments → a third rejected → sweep returns exactly what's left.

**Not covered (known gaps):**
- No test exercises the real `server.ts` HTTP routes end-to-end (would need
  a running Postgres + the actual Fastify app) — the orchestrator tests
  above cover the business logic in isolation, not the route wiring around
  `addBufferUsage`/`markMilestoneProposalExecuted`/audit recording.
- No live testnet run of the new `BUFFER_ACCOUNT` transfers — a real
  `BUFFER_ACCOUNT` was generated and funded on testnet as part of this pass
  (see `.env`), but no deal has actually been driven through funding →
  inspector payment → sweep against the live network yet.

## 5. Milestone release — concurrency fix

`server.ts`'s milestone cosign route and the deal-level RELEASE/REFUND/
FINALISE cosign route both read-then-write a proposal's approvals without
locking. Two near-simultaneous cosign calls for the *same* proposal could
previously both observe "threshold met" and both trigger the on-chain
action — for a milestone-scoped release this meant a real risk of double-
paying that milestone's tranche. Fixed with `SELECT ... FOR UPDATE` inside a
transaction (`deal.repository.ts` `addMilestoneApproval` / `addApproval`) —
the second concurrent request now waits, then correctly sees "already
approved" or "already executed" instead of racing.

## 6. Open items (not fixed in this pass, for awareness)

1. **Key custody**: `SETTLX_SECRET`, `DELUBAC_SECRET`, and
   `ARBITRATION_SECRET` are all read by the same `deal-engine` process. The
   on-chain 2-of-3 threshold protects against logic bugs (now fixed) but
   not against a compromised server or leaked `.env` — confirmed
   intentional for now, to be revisited before any real funds are involved.
2. **Buffer/fee are still `mint`-based, not real debits** — see §3's note.
3. **No Soroban storage TTL management** — see §2.
4. **No signer rotation** — see §2.

## 7. Back-to-back deals and deal loans on SecureX (November 2026)

Both features run on `DealEscrow`'s usual `create`, `fund`, `activate`, `release`
and refund calls, signed as for any deal. Deal loans add only ordinary token
transfers on SecureX around the escrow, made by the deal engine. Back-to-back deals
add one contract feature, the **rider** (chain repository, `contracts/DealEscrow.sol`,
deployed on the devnet 2026-11-26): a per-deal table of carve-outs that a seller's
release pays to a payee the seller approved. Designs:
`docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md`,
`docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md` (the rider) and
`docs/superpowers/specs/2026-11-24-deal-loans-design.md`; the engine's side is in
`Technical Architecture.md`, *Trade finance*.

### Deal loans

| Transaction | From → to | When | Recorded as |
|---|---|---|---|
| Loan disbursement | Lender wallet (`SECUREX_LENDER_KEY`) → buyer's deal address | Inside the funding (`SecurexSettlement.fund`), after the buyer's own part is on the address and just before the escrow pulls the funding; only for what the address still lacks | `deal_loans.disburse_tx` and `disburse_nonce`, written before broadcast; `delivered_at` once its receipt shows it paid the address |
| Buyer's own part, private buyer | Hot wallet → buyer's deal address | The same funding, first | `DEAL_FUND` account entry, with its hash and nonce (`account_entries.tx_nonce`) written before broadcast |
| Repayment transfer | Hot wallet → lender wallet | The loans pass, after a repayment from an account or a collection | `loan_repayments.tx` and `tx_nonce`, `transfer` QUEUED → SENDING → DONE |
| Repayment by deposit | Mint on SecureX → lender wallet | When the rail issues a deposit opened for the loan (`deposit_intents.loan_id`) | `loan_repayments` row, source `DEPOSIT`, `transfer` NONE |

`fund` pulls the price and the guaranty fund from the buyer's deal address in one
transfer, on the buyer's permit, as for any deal. **The escrow cannot tell borrowed money from the
buyer's own:** both are on the same address when it pulls. A loan's security is not
on the chain but in the engine: money the financed deal returns to its buyer (a
refund, the unused guaranty fund) is collected from the buyer's deal address into
the hot wallet as for any deal, and the engine pays the loan from it before crediting
or refunding the buyer.

### Back-to-back deals

- **The fee.** The sale's `fee_bps` is the base deal fee plus the back-to-back part
  (`deals.b2b_fee_bps`, 1% by default), fixed before the escrow is created. The escrow
  takes the whole fee in `activate`, out of the guaranty fund, with one `FeePaid`
  event (which carries no amount), as for any deal.
- **The supplier's share.** Only the sale has an escrow; the purchase deal holds no
  money and has no escrow or deal addresses. The supplier's share of each sale
  milestone (its **carve-out**, the purchase amount for that milestone) is paid by
  the escrow to SettlX's collection address, the SecureX hot wallet, in the release
  of that milestone, through the sale's rider. The engine then pays the supplier from
  the hot wallet: an account credit to a private supplier (`B2B_SUPPLIER`), a payout
  to a public supplier's wallet, or a wire order on a fiat sale. The trader's sale
  deal address receives only the rest of each tranche.

**The rider's calls and rules** (`DealEscrow`, chain repository):

| Call or view | Who | What it does |
|---|---|---|
| `setRider(dealId, payee, nonces[], amounts[], nonce, sig)` | `REGISTRAR_ROLE` (the deal engine, in `SecurexSettlement.fund`, before any money moves; and before the relay activates an escrow funded outside the engine) | Commits the deal's rider, once. Refused unless the deal is Created or Funded (`bad state`), no rider is set yet (`rider set`), the payee is not zero, the buyer, the seller, the escrow, the deal's token or the new address of a pending rotation (`bad payee`), the two lists have the same length, there are 1 to 99 entries (`MAX_RIDER_ENTRIES`), the `ApproveRider` nonce is unspent in its own domain, the signature recovers to the deal's seller (`seller must authorise`), every amount is above zero, no nonce is named twice (`duplicate nonce`), and the amounts add up to at most the deal's total (`exceeds total`). Stores the payee, each carve-out, the nonce list and `outstanding` (their sum). Emits `RiderSet(dealId)`. |
| The seller's approval | The seller (the trader), once, when accepting the sale | EIP-712 `ApproveRider(bytes32 dealId, address payee, bytes32 tableHash, uint256 nonce)` in the escrow's domain, where `tableHash = keccak256(abi.encode(nonces, amounts))`. The engine always uses `nonce = 1` (`NONCE.rider`). The nonces are the sale milestones' release nonces (`100 + seq`), the amounts the purchase amounts in the deal token's base units. The end buyer does not sign. |
| `release(dealId, to, amount, nonce, sigs)` under a nonce with a carve-out `c` | As for any release | The release nonce is spent first. Then: `to` must be the seller (`carve-out pays the seller`), `amount >= c` (`below carve-out`), and `released + amount + (outstanding - c) <= total` (`exceeds total`). All state is written (`released`, `outstanding - c`, Settled when `released == total`) before two transfers: `c` to the payee and `amount - c` to the seller. Emits `CarveOutPaid(dealId, nonce)` and `Released(dealId)`. |
| `release` under a nonce with no carve-out | As for any release | As before, to the buyer or the seller, but bounded so that `total - released` stays at least `outstanding`: no release can reach a carve-out still reserved. |
| `refund` | As before | Returns `total - released`, unpaid carve-outs included, to the buyer, and sets `outstanding = 0`. The supplier is not paid for milestones that were not released. `cancel` (Created only) also sets `outstanding = 0`. |
| `riderOf(dealId)` | View | `(payee, outstanding, nonces[], amounts[])`; payee zero when no rider is set. |
| `carveOut(dealId, nonce)` | View | The carve-out under a release nonce; still readable after it is paid, until `purge`. |
| `purge` | As before | Also deletes the payee, `outstanding`, every carve-out and the nonce list. |
| `requestRotation`, `executeRotation` | As before | Refuse a new party equal to the rider's payee (`aliases a party`). |

- **Invariant.** `total - released >= outstanding` after every call. So a deal
  cannot settle while a carve-out is unpaid, each carve-out is paid at most once
  (only under its release nonce, which is spent once), and the payee receives
  exactly the carve-outs of the milestones released.
- **Nonce domains.** `APPROVE_RIDER_TYPEHASH`
  (`0xcadfd7defcb4b07385ab3897ad352769f16368c61ea156006c24fbcd45542481`) is the
  escrow's tenth nonce domain: an `ApproveRider` nonce can neither block nor read as
  any other operation's.
- **Events.** `RiderSet` and `CarveOutPaid` name no payee and no amount, as the
  escrow's other events. The token's own `Transfer` logs of a rider release do show
  the carve-out and the seller's remainder as two amounts, and the carve-out is the
  supplier's price for that milestone: no release receipt is ever shown to the end
  buyer. The carve-outs
  are in `setRider`'s calldata for good, as `create`'s total and `release`'s amount
  are; the boundary is that no party has access to a node.
- **Gas** (SecureX charges none; the limits are sent explicitly): `setRider` with
  `gasForRider(entries)` = 200,000 + 60,000 per entry; `purge` with `GAS_PURGE`
  (2,000,000; a 99-entry purge stays under 1,600,000 in the contract tests); a
  release stays on `GAS_CALL` (250,000), and a carve-out release that also settles
  stays under 200,000.
- **Proof of payment.** The engine reads chain state, not logs: the release nonce
  spent (`nonceUsed(dealId, RELEASE_TYPEHASH, 100 + seq)`), `carveOut` equal to the
  supplier's `DUE` row, and `riderOf(dealId).payee` equal to the hot wallet. The
  supplier's wallet payout or wire order is written under the reference
  `carveout:<escrowDealId>:<releaseNonce>`.
