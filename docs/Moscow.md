# SettlX — MoSCoW Prioritisation

Scope prioritisation for the MVP (SCF grant deliverable) and the immediate roadmap.
Status column reflects what is actually built and verified, so the document doubles as
a progress tracker.

## Must have (MVP — required for the grant)

| Item | Status |
|---|---|
| KYC/KYB + sanctions screening as a hard gate to `AGREED` | ⏳ Logic built, vendor stubbed |
| Native 2-of-3 Stellar multisig escrow (SettlX, Delubac, arbitration) | ✅ Verified on testnet |
| Single signature rejected, two signatures settle | ✅ Verified on-chain |
| Guarded deal lifecycle state machine | ✅ Built + tested |
| Inspection report as a release condition, hash-anchored | ⏳ Gateway stubbed, hashing built |
| Immutable, hash-chained audit log over Postgres | ✅ Built + verified |
| USDC settlement on Stellar | ✅ Verified on-chain |
| End-to-end flow: deal creation → on-chain `RELEASED` | ✅ Verified |
| HTTP API exposing the full lifecycle | ✅ Built + verified |

## Should have (post-MVP, near-term)

| Item | Status |
|---|---|
| Cross-currency EURC↔USDC via Stellar path payments | ✅ Verified on-chain (demo) |
| Fiat on/off-ramp via Stellar anchors (SEP-24/31) | ❌ Not started |
| Mobile inspector app | ❌ Not started |
| Partner / bank console (web) | ❌ Not started |
| Partial funding tranche (e.g. 10% then balance) | ⏳ Reserved in domain model |
| `GET /v1/deals` list + JSON-schema input validation | ❌ Not started |
| Release amount derived from `totalAmount` minus fee | ⏳ Currently defaulted |
| Real KYC/KYB vendor + Travel Rule integration | ❌ Stubbed |
| Real inspection gateway (Vallis / Outspection) | ❌ Stubbed |
| Taurus-PROTECT / Banque Delubac co-signing integration | ⏳ To confirm with bank |

## Could have (later)

| Item | Status |
|---|---|
| Soroban conditional escrow (v2, on-chain condition checks) | ❌ Not started |
| Dispute / arbitration workflow + endpoints | ⏳ State transitions exist, no UI |
| SaaS / white-label API for partners | ❌ Not started |
| Analytics & corridor dashboards | ❌ Not started |
| SEP-8 regulated-asset approval server | ❌ Not started |

## Won't have (explicitly out of scope)

| Item | Rationale |
|---|---|
| Custody on SettlX's own balance sheet | Non-custodial by design; funds stay in the multisig escrow under a regulated custodian. |
| A SettlX-issued token | No need; settlement uses Circle-issued USDC/EURC. |
| Non-Stellar chains (for now) | Focus and grant alignment; rail-agnostic core leaves the door open later. |
| USDT on the Stellar leg | Prefer Circle's MiCA-compliant, native USDC/EURC. |
| In-house KYC engine | Use an established regulated vendor. |
| Lending / SettlX as a lender | Out of regulatory perimeter; SettlX is infrastructure, not a lender. |

## Status legend

✅ Built and verified · ⏳ Partially built / reserved / pending external confirmation ·
❌ Not started
