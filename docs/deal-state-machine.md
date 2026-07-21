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
