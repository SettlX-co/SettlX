# SettlX — Technical Architecture

SettlX is trust infrastructure for global trade: a regulated, non-custodial escrow
that settles on the Stellar network in USDC and EURC, with a 2-of-3 multisig release
co-signed by a regulated custodian, physical-inspection inputs, and a tamper-evident
audit trail.

## Principles

- **Non-custodial.** SettlX never holds client funds on its own balance sheet. Funds
  sit in a per-deal Stellar escrow account governed by a 2-of-3 multisig. SettlX alone
  cannot move them.
- **Compliance-first.** KYC/KYB, sanctions screening, and Travel Rule data are gates,
  not afterthoughts. They map to Stellar Ecosystem Proposals (SEP-12, SEP-8, SEP-24/31).
- **Append-only audit.** Every state transition and on-chain event is written to a
  hash-chained ledger that can be independently verified.
- **Physical-world input.** Inspection reports (Vallis / Outspection) are first-class
  release conditions, hash-anchored for integrity.
- **Rail-agnostic core, Stellar-native settlement.** The domain logic is independent
  of the chain; the settlement layer uses Stellar's native multisig and path payments.

## Why Stellar

- Native account-level multisig (no custom contract needed for the core escrow).
- Native, MiCA-compliant stablecoins issued by Circle: USDC and EURC.
- Sub-5-second finality, fraction-of-a-cent fees.
- On-chain FX via path payments and the SDEX for cross-currency settlement.
- Soroban available for optional programmable/conditional escrow (v2).

## Layered architecture

### 1. Experience layer
Web app, mobile inspector app, partner/bank console. OAuth2/OIDC auth.

### 2. Orchestration layer
- **Deal Engine** — the domain state machine (see `02-state-machine.md`).
- **Compliance** — KYC/KYB, sanctions, Travel Rule; SEP-12 / SEP-8.
- **Settlement Orchestrator** — builds and co-signs Stellar transactions.
- **Document Vault** — encrypted storage with hash anchoring.
- **Inspection Gateway** — Vallis / Outspection integration.
- **Audit Ledger** — hash-chained, tamper-evident event log over Postgres.

### 3. Stellar settlement layer
- Dedicated escrow account per deal.
- 2-of-3 native multisig: SettlX, Banque Delubac (Taurus-PROTECT), arbitration key.
- Master key disabled (weight 0); low/med/high thresholds = 2.
- Same-currency release via `payment`; cross-currency via `pathPaymentStrictReceive`.

## Implementation status (what is built today)

| Component | Status |
|---|---|
| Monorepo (pnpm + Turborepo + TS project refs) | ✅ Built |
| Domain state machine (`@settlx/shared`) | ✅ Built + tested |
| Postgres persistence + hash-chained audit ledger | ✅ Built + verified |
| Stellar 2-of-3 multisig escrow (testnet) | ✅ Built + verified on-chain |
| Same-currency release (1 sig rejected, 2 accepted) | ✅ Verified on-chain |
| Cross-currency EURC→USDC path payment | ✅ Verified on-chain |
| End-to-end orchestration (deal → on-chain RELEASED) | ✅ Verified |
| HTTP API (Fastify) over the full lifecycle | ✅ Built + verified |
| KYC/KYB vendor integration | ⏳ Stubbed |
| Inspection gateway (Vallis/Outspection) | ⏳ Stubbed |
| Taurus / Banque Delubac co-signing model | ⏳ To confirm with bank |

## Diagrams

> GitHub renders Mermaid only inside flush-left ` ```mermaid ` fences. Keep each
> diagram in its own fenced block.

### Layered architecture

```mermaid
flowchart TB
    subgraph EXP["Experience layer"]
        WEB["Web app"]
        INS["Inspector app"]
        CON["Partner or bank console"]
    end
    subgraph ORCH["Orchestration layer"]
        DE["Deal Engine - state machine"]
        CP["Compliance - KYC KYB sanctions"]
        SO["Settlement Orchestrator"]
        DV["Document Vault"]
        IG["Inspection Gateway"]
        AL["Audit Ledger - hash chained"]
    end
    subgraph STL["Stellar settlement"]
        ESC["Escrow account - 2 of 3 multisig"]
        FX["Path payment EURC to USDC"]
    end
    EXP -->|REST| ORCH
    ORCH --> AL
    SO --> STL
```

### Escrow and 2-of-3 multisig

```mermaid
flowchart LR
    S1["SettlX signer - weight 1"] --> ESC
    S2["Banque Delubac signer Taurus - weight 1"] --> ESC
    S3["Arbitration key cold storage - weight 1"] --> ESC
    ESC["Stellar Escrow Account<br/>master key disabled<br/>thresholds = 2"]
    ESC -->|"payment needs 2 of 3 signatures"| OUT["Payout to verified seller<br/>USDC or EURC"]
```

### Deal lifecycle

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> KYC_PENDING: both parties invited
    KYC_PENDING --> AGREED: KYB pass and sanctions clear
    AGREED --> ESCROW_READY: escrow provisioned
    ESCROW_READY --> INSPECTION_PENDING: inspection requested
    INSPECTION_PENDING --> INSPECTION_PASSED: report PASS anchored
    INSPECTION_PENDING --> DISPUTED: report FAIL
    INSPECTION_PASSED --> FULLY_FUNDED: balance deposit detected
    FULLY_FUNDED --> RELEASE_PENDING: conditions and docs confirmed
    RELEASE_PENDING --> RELEASED: two of three tx submitted
    RELEASED --> [*]
    DISPUTED --> REFUNDED: arbitration plus two of three
    DISPUTED --> RELEASED: arbitration rules for seller
    REFUNDED --> [*]
```

### Settlement sequence (cross-currency release)

```mermaid
sequenceDiagram
    participant B as Buyer
    participant SX as SettlX
    participant ST as Stellar
    participant BD as BanqueDelubac
    participant S as Seller
    B->>ST: Deposit EURC into escrow
    Note over SX: Conditions met funded inspection pass docs ok
    SX->>SX: Build path payment EURC to USDC with slippage guard
    SX->>ST: Sign tx weight 1
    SX->>BD: Request co-sign with evidence
    BD->>ST: Co-sign tx weight 1
    Note over ST: Threshold 2 reached
    ST->>S: USDC settled in seconds
    SX->>SX: Write hash chained audit event
```

## Tech stack

- Backend: TypeScript / Node, Fastify HTTP layer.
- Persistence: PostgreSQL via Drizzle ORM.
- Settlement: `@stellar/stellar-sdk`, Horizon (testnet), native multisig + path payments.
- Domain: pure state machine in `@settlx/shared`.
- Monorepo: pnpm workspaces + Turborepo + TypeScript project references.

## Open dependencies

- Confirm Banque Delubac / Taurus-PROTECT co-signing model (raw XDR hand-off vs.
  policy-engine approval).
- Confirm anchor coverage (SEP-24/31) for target fiat corridors (XOF, INR, EUR, USD).

## Note on testnet

The Stellar **testnet resets periodically** (next scheduled reset: 16 December 2026).
A reset wipes all accounts and balances, so the persistent escrow account and its
funding must be re-created with `keygen.ts` + Friendbot after any reset.
