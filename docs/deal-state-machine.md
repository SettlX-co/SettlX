# SettlX — Deal Lifecycle State Machine

The deal lifecycle is a pure, guarded state machine living in `@settlx/shared`
(`state-machine.ts`). It has no I/O: it takes a current state, an event, and a
`DealContext`, and either returns the next state or throws `IllegalTransitionError`.
All persistence and side effects (Stellar, Postgres, audit) happen in the
`deal-engine` service around it. This separation keeps the core logic testable and
chain-agnostic.

## States

| State | Meaning |
|---|---|
| `DRAFT` | Deal created, terms not yet agreed. |
| `KYC_PENDING` | Both parties invited; awaiting KYC/KYB + sanctions. |
| `AGREED` | Compliance cleared; terms accepted. |
| `ESCROW_READY` | On-chain 2-of-3 escrow account provisioned. |
| `INSPECTION_PENDING` | Inspection requested; awaiting report. |
| `INSPECTION_PASSED` | Inspection report PASS, anchored. |
| `FULLY_FUNDED` | Balance deposit detected on the escrow account. |
| `RELEASE_PENDING` | Docs/conditions confirmed; ready to release. |
| `RELEASED` | Funds released to seller on-chain (terminal). |
| `DISPUTED` | Inspection failed or party raised a dispute. |
| `REFUNDED` | Funds returned to buyer after arbitration (terminal). |

Terminal states: `RELEASED`, `REFUNDED`. No transitions are permitted out of them.

## Events

| Event | Actor (typical) | Effect |
|---|---|---|
| `INVITE_PARTIES` | system | `DRAFT → KYC_PENDING` |
| `KYC_CLEARED` | compliance | `KYC_PENDING → AGREED` |
| `PROVISION_ESCROW` | settlement | `AGREED → ESCROW_READY` |
| `REQUEST_INSPECTION` | system | `ESCROW_READY → INSPECTION_PENDING` |
| `INSPECTION_PASS` | inspection-gateway | `INSPECTION_PENDING → INSPECTION_PASSED` |
| `INSPECTION_FAIL` | inspection-gateway | `INSPECTION_PENDING → DISPUTED` |
| `BALANCE_DEPOSIT` | settlement | `INSPECTION_PASSED → FULLY_FUNDED` |
| `CONDITIONS_MET` | system | `FULLY_FUNDED → RELEASE_PENDING` |
| `RELEASE_SUBMITTED` | settlement | `RELEASE_PENDING → RELEASED` |
| `ARBITRATE_REFUND` | arbitration | `DISPUTED → REFUNDED` |
| `ARBITRATE_RELEASE` | arbitration | `DISPUTED → RELEASED` |

## Guards (`DealContext`)

Each transition is allowed only when its guard predicate over `DealContext` holds.
The context is the single source of truth for "are the real-world preconditions met";
the state machine never trusts the caller's intent, only the flags.

| Flag | Set when | Guards |
|---|---|---|
| `buyerKycPassed` | Buyer KYC cleared | `KYC_CLEARED` |
| `sellerKycPassed` | Seller KYC cleared | `KYC_CLEARED` |
| `sanctionsClear` | Sanctions screen clear | `KYC_CLEARED` |
| `escrowProvisioned` | On-chain escrow configured 2-of-3 | `PROVISION_ESCROW` |
| `inspectionPassed` | Inspection report PASS anchored | `INSPECTION_PASS` |
| `fullyFunded` | Balance deposit confirmed on escrow | `BALANCE_DEPOSIT` |
| `docsConfirmed` | Trade docs verified | `CONDITIONS_MET` |
| `multisigThresholdMet` | 2 of 3 signatures collected + submitted | `RELEASE_SUBMITTED` |
| `partialRequired` | Deal uses a partial-funding tranche | (reserved, see below) |

### Key guard rules

- `KYC_CLEARED` requires **all three** of `buyerKycPassed`, `sellerKycPassed`,
  `sanctionsClear`. A deal cannot reach `AGREED` with an unscreened party.
- `PROVISION_ESCROW` requires `escrowProvisioned` (the on-chain account must already
  be configured 2-of-3 before the state advances — the chain is the source of truth,
  not the API call).
- `RELEASE_SUBMITTED` requires `multisigThresholdMet`. This is the critical safety
  guard: the state machine will not declare a deal `RELEASED` unless two of the three
  signatures were actually collected and the transaction submitted. A single signature
  (e.g. SettlX alone) can never produce a `RELEASED` deal.

## Transition diagram

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> KYC_PENDING: INVITE_PARTIES
    KYC_PENDING --> AGREED: KYC_CLEARED [kyc + sanctions]
    AGREED --> ESCROW_READY: PROVISION_ESCROW [escrow provisioned]
    ESCROW_READY --> INSPECTION_PENDING: REQUEST_INSPECTION
    INSPECTION_PENDING --> INSPECTION_PASSED: INSPECTION_PASS
    INSPECTION_PENDING --> DISPUTED: INSPECTION_FAIL
    INSPECTION_PASSED --> FULLY_FUNDED: BALANCE_DEPOSIT [funded]
    FULLY_FUNDED --> RELEASE_PENDING: CONDITIONS_MET [docs]
    RELEASE_PENDING --> RELEASED: RELEASE_SUBMITTED [2 of 3 met]
    RELEASED --> [*]
    DISPUTED --> REFUNDED: ARBITRATE_REFUND
    DISPUTED --> RELEASED: ARBITRATE_RELEASE
    REFUNDED --> [*]
```

## How the service drives it

The HTTP API maps lifecycle endpoints onto event sequences. For example,
`POST /v1/deals/:id/compliance` runs `INVITE_PARTIES`, sets the three KYC/sanctions
flags via `updateContext`, then runs `KYC_CLEARED`. Each `apply()` call writes a
hash-chained `STATE_TRANSITION` audit event in the same DB transaction, so the audit
trail and the deal state can never diverge.

A full happy-path deal produces this event sequence (11 events):

```
DEAL_CREATED
STATE_TRANSITION   (DRAFT → KYC_PENDING)
STATE_TRANSITION   (KYC_PENDING → AGREED)
ESCROW_PROVISIONED
STATE_TRANSITION   (AGREED → ESCROW_READY)
STATE_TRANSITION   (ESCROW_READY → INSPECTION_PENDING)
STATE_TRANSITION   (INSPECTION_PENDING → INSPECTION_PASSED)
STATE_TRANSITION   (INSPECTION_PASSED → FULLY_FUNDED)
STATE_TRANSITION   (FULLY_FUNDED → RELEASE_PENDING)
STATE_TRANSITION   (RELEASE_PENDING → RELEASED)
SETTLED_ONCHAIN
```

## Back-to-back pairs and deal loans (November 2026)

Both run on the deal lifecycle the API drives today (DRAFT, PROPOSED, ACCEPTED,
ACTIVE, COMPLETED, REFUNDED, CANCELLED: `Technical Architecture.md`, *Deal
lifecycle*), not on the legacy states above. Their own states are kept by the deal
engine (`services/deal-engine/src/b2b/`, `src/loans/`), not by `@settlx/shared`.

### A back-to-back pair

The **sale** (end buyer to trader) is an ordinary deal with extra guards:

- PROPOSED to ACCEPTED: the trader's accept is refused until the purchase is
  ACCEPTED (`B2B_PURCHASE_NOT_ACCEPTED`), on a private sale until the trader has
  given the return permit (`B2B_RETURN_PERMIT_REQUIRED`), and without the trader's
  signature over the supplier's carve-out (`B2B_RIDER_SIGNATURE_REQUIRED`). Once the
  trader has accepted the sale, the purchase can no longer be cancelled on its own
  (`B2B_PAIR_LOCKED`).
- ACCEPTED to ACTIVE: the funding and the activation go ahead only once the escrow
  holds the sale's rider, exactly as the trader signed it (`ensureRider`, before
  any money moves). A rider that cannot be set, or one on the escrow that differs,
  leaves the sale ACCEPTED. There is no way back to PROPOSED: while the sale is
  ACCEPTED and not funded, the trader signs the carve-out again on the sale's page
  (`POST /v1/deals/:id/rider`) when the table no longer matches their signature. A
  table that cannot be built at all (the token's decimals no longer match the
  supplier rows') is cured only by cancelling the sale; a different rider already on
  the escrow is for SettlX to settle.

The **purchase** (trader to supplier) has no escrow and follows its sale:

```mermaid
stateDiagram-v2
    [*] --> DRAFT: trader buys for a PROPOSED sale
    DRAFT --> PROPOSED: trader submits
    PROPOSED --> DRAFT: supplier rejects
    PROPOSED --> ACCEPTED: supplier accepts with a payout channel
    DRAFT --> CANCELLED: unlinked
    PROPOSED --> CANCELLED: unlinked
    ACCEPTED --> CANCELLED: unlinked
    ACCEPTED --> ACTIVE: the sale's FINALISE, same transaction
    ACTIVE --> COMPLETED: sale COMPLETED, every supplier payout PAID
    ACTIVE --> REFUNDED: sale REFUNDED
    COMPLETED --> [*]
    REFUNDED --> [*]
    CANCELLED --> [*]
```

"Unlinked" is the trader cancelling the purchase while the sale is DRAFT or PROPOSED,
or the sale being cancelled or sent back to DRAFT (the trader rejects it), which
cancels the purchase in the same transaction; the erase pass repairs a pair left
half-done. A purchase is never finalised, refunded or released by its own routes
(`B2B_PURCHASE_MANAGED`): its ACTIVE, COMPLETED and REFUNDED are written by the
sale's steps.

The **link** (`deal_links.state`):

| From | To | When |
|---|---|---|
| — | `LINKED` | The trader buys for the sale |
| `LINKED` | `ACTIVE` | The sale is activated, in the same transaction as the purchase |
| `LINKED` | `CANCELLED` | The purchase is cancelled (unlinked); the sale's back-to-back fee is removed |
| `ACTIVE` | `CLOSED` | The purchase completes, or the sale is refunded |

A **purchase milestone** mirrors the release of the sale milestone with the same
number:

| From | To | Moved by |
|---|---|---|
| any but `PAID`, `REFUNDED` | `RELEASED` | The sale milestone's release being recorded; the escrow has paid the supplier's carve-out into the hot wallet in that release, and the supplier's payout row is written `DUE` in the same step |
| `RELEASED` | `PAID` | The supplier's row paid from the hot wallet, right after the release is recorded (or by the next rails pass if that fails); nothing waits for a collection |
| not yet released | `REFUNDED` | The sale being refunded; the purchase then goes REFUNDED |
| `PENDING`, `CLAIMED`, `ACCEPTED` | `DISPUTED` | The trader, while the pair is ACTIVE; SettlX then does not sign the matching sale release |
| `DISPUTED` | its earlier state | A SettlX operator resolving it (step-up `b2b-resolve`) |

The supplier may claim a purchase milestone and the trader accept it as on any deal;
neither moves money.

### A deal loan

```mermaid
stateDiagram-v2
    [*] --> REQUESTED: buyer asks
    REQUESTED --> OFFERED: SettlX offers
    OFFERED --> OFFERED: SettlX revises the offer
    REQUESTED --> DECLINED: SettlX declines
    OFFERED --> DECLINED: SettlX declines
    OFFERED --> ACCEPTED: buyer accepts the terms read
    REQUESTED --> CANCELLED: buyer withdraws, or loans pass
    OFFERED --> CANCELLED: buyer withdraws, or loans pass
    ACCEPTED --> CANCELLED: buyer withdraws, funding (not needed), or loans pass
    ACCEPTED --> DISBURSED: funding claims it and pays it in
    DISBURSED --> ACCEPTED: send failed before broadcast
    DISBURSED --> OVERDUE: loans pass, past the due date
    DISBURSED --> REPAID: owed reaches 0
    OVERDUE --> REPAID: owed reaches 0
    DISBURSED --> WRITTEN_OFF: SettlX
    OVERDUE --> WRITTEN_OFF: SettlX
    DISBURSED --> CANCELLED: loans pass, never delivered
    OVERDUE --> CANCELLED: loans pass, never delivered
    REPAID --> [*]
    WRITTEN_OFF --> [*]
    DECLINED --> [*]
    CANCELLED --> [*]
```

| Edge | Who | Deal state |
|---|---|---|
| → `REQUESTED` | The deal's buyer (`POST /v1/deals/:id/loan`) | DRAFT, PROPOSED or ACCEPTED, funding not begun |
| `REQUESTED`/`OFFERED` → `OFFERED` | A SettlX operator, step-up `loan-offer` | Funding not begun |
| `REQUESTED`/`OFFERED` → `DECLINED` | A SettlX operator, step-up `loan-decline`, with a note the buyer reads | Any |
| `OFFERED` → `ACCEPTED` | The buyer, step-up `loan-accept` bound to the terms; under the deal row's lock | DRAFT, PROPOSED or ACCEPTED, funding not begun |
| `REQUESTED`/`OFFERED` → `CANCELLED` | The buyer | Any |
| `ACCEPTED` → `CANCELLED` | The buyer, only before funding begins (`LOAN_FUNDING_STARTED`), under the deal row's lock | DRAFT, PROPOSED or ACCEPTED |
| `ACCEPTED` → `CANCELLED` | The funding, when the buyer's own money already covers it (not needed) | ACCEPTED, at FINALISE |
| `REQUESTED`/`OFFERED`/`ACCEPTED` → `CANCELLED` | The loans pass, when the deal was cancelled | CANCELLED |
| `REQUESTED`/`OFFERED` → `CANCELLED` | The loans pass, when the deal moved past ACCEPTED without the loan | ACTIVE or later |
| `ACCEPTED` → `DISBURSED` | The funding (`SecurexSettlement.fund`), a compare-and-set claim before the lender's transfer; the principal is written down first if less is short | ACCEPTED, at FINALISE |
| `DISBURSED` → `ACCEPTED` | The funding, giving the claim back when the transfer was never broadcast | ACCEPTED |
| `DISBURSED` → `OVERDUE` | The loans pass, hourly, and the operator's queue when opened | Any |
| `DISBURSED`/`OVERDUE` → `REPAID` | A repayment that brings what is owed to 0: automatic from the deal's returns, by hand, or by deposit | Any, erased included |
| `DISBURSED`/`OVERDUE` → `WRITTEN_OFF` | A SettlX operator, step-up `loan-write-off`, with a note | Any |
| `DISBURSED`/`OVERDUE` → `CANCELLED` | The loans pass, when the loan's transfer is proven never to land, nothing was repaid on it, and the deal was cancelled or funded without it | CANCELLED, or ACTIVE or later |

Only one loan per deal is live (any status but DECLINED and CANCELLED). A loan
DISBURSED or OVERDUE does not stop the deal's erasure; an ACCEPTED one does.

## Reserved / not yet wired

- **Partial funding.** `partialRequired` and a `PARTIAL_FUNDED` intermediate state are
  reserved in the domain model but not exercised by the current API flow. When enabled,
  the path becomes `ESCROW_READY → PARTIAL_FUNDED → INSPECTION_PENDING`, with a partial
  deposit (e.g. 10%) detected before inspection and the balance after.
- **Dispute UI / arbitration flow.** The `DISPUTED → REFUNDED` and `DISPUTED → RELEASED`
  transitions exist in the state machine and are tested, but there is no API endpoint or
  arbitration workflow yet.

## Tests

`state-machine.test.ts` covers: the happy path to `RELEASED`; guard failure when
sanctions are not clear; blocking release without `multisigThresholdMet`; rejecting any
transition out of a terminal state; and routing an inspection failure to `DISPUTED`.
