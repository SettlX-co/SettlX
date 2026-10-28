# SettlX — Technical Architecture

SettlX is trust infrastructure for global trade. A transaction settles through one of
two modalities — a dedicated per-deal on-chain escrow in eligible digital assets, or
fiat held with a regulated credit institution acting as trusted third party — with
physical-inspection inputs as release conditions and a tamper-evident audit trail
over both.

## Principles

- **Non-custodial.** SettlX never holds, controls or has a beneficial interest in
  client funds. In the on-chain modality, funds sit in a per-deal Soroban escrow
  contract governed by a 2-of-3 threshold with the signer set fixed at deployment;
  SettlX alone cannot move them, and the buyer has a permissionless time-locked
  refund path. In the fiat modality, funds are held by Banque Delubac as trusted
  third party (*tiers de confiance*) for the account of the transaction parties;
  SettlX holds instruction rights only.
- **Custody is separate from decision.** The party that holds the funds does not
  decide whether the conditions of the trade are met, and the party that decides
  does not hold the funds. Banque Delubac validates nothing in the platform: it is
  the fiat custodian and a mechanical co-signer. See *Who decides, and who signs*.
- **Compliance-first.** KYC/KYB, sanctions screening and Travel Rule data are gates,
  not afterthoughts. They map to Stellar Ecosystem Proposals (SEP-12, SEP-8, SEP-24/31).
- **Append-only audit.** Every state transition and on-chain event is written to a
  hash-chained ledger that can be independently verified.
- **Physical-world input.** Inspection reports (Vallis / Outspection) are first-class
  release conditions, hash-anchored for integrity.
- **Rail-agnostic core, Stellar-native settlement.** The domain logic is independent
  of the chain; the settlement layer uses Soroban contracts and Stellar path payments.

## The two settlement modalities

|  | On-chain escrow | Fiat Escrow |
|---|---|---|
| Who holds the funds | A per-deal Soroban contract. Nobody owns it. | Banque Delubac, as *tiers de confiance*, for the account of the transaction parties. |
| Authority to move | 2-of-3 threshold, signer set fixed at construction | Delubac, against a conforming instruction |
| SettlX's position | One of three signing keys; cannot act alone | Instruction rights only; no custody, no beneficial interest |
| Payer's fallback | Permissionless time-locked refund, destination hardcoded to the buyer | No unilateral path; return of funds under the escrow mandate |
| Asset | USDC / EURC | EUR / USD and other agreed currencies |
| Status | Built, verified on testnet | Contemplated; structure to be confirmed with Delubac |

The two are not equivalent in the mechanism that protects the payer, and should never
be presented as if they were. The on-chain modality's guarantee is enforced by a
contract; the fiat modality's is enforced by a regulated institution's mandate.

## Why Stellar and Soroban

- Native, MiCA-compliant stablecoins issued by Circle: USDC and EURC.
- Sub-5-second finality, fraction-of-a-cent fees.
- On-chain FX via path payments and the SDEX for cross-currency settlement.
- Soroban contracts give per-deal escrow with real constructors, so there is no
  ledger state in which an escrow exists but is not yet configured.

## Layered architecture

### 1. Experience layer
Web app, mobile inspector app, partner/bank console. OAuth2/OIDC, MFA and WebAuthn,
with step-up assertions on money-moving operations.

### 2. Orchestration layer
- **Deal Engine** — the domain state machine (see `deal-state-machine.md`).
- **Compliance** — KYC/KYB, sanctions, Travel Rule; SEP-12 / SEP-8.
- **Settlement Orchestrator** — deploys escrows, assembles approvals, submits.
- **Document Vault** — encrypted storage with hash anchoring.
- **Inspection Gateway** — Vallis / Outspection integration.
- **Audit Ledger** — hash-chained, tamper-evident event log over Postgres.

### 3. Settlement layer
- **On-chain.** One Soroban escrow contract per deal, funded in USDC or EURC.
  Cross-currency payout via `pathPaymentStrictReceive` with a slippage guard.
- **Fiat.** Conversion and fiat escrow with Banque Delubac. Today this rail is
  operated manually; the target is Delubac's own on-ramp/off-ramp application.
  See *The fiat rail*.

```mermaid
flowchart TB
    subgraph EXP["Experience layer"]
        WEB["Web app"]
        INS["Inspector app"]
        CON["Partner or bank console - read only"]
    end
    subgraph ORCH["Orchestration layer"]
        DE["Deal Engine - state machine"]
        CP["Compliance - KYC KYB sanctions"]
        SO["Settlement Orchestrator"]
        DV["Document Vault"]
        IG["Inspection Gateway"]
        AL["Audit Ledger - hash chained"]
    end
    subgraph STL["Settlement"]
        ESC["Soroban escrow contract - one per deal"]
        FX["Path payment EURC to USDC"]
        FIAT["Fiat escrow and ramp at Delubac"]
    end
    EXP -->|REST| ORCH
    ORCH --> AL
    SO --> ESC
    SO --> FX
    SO --> FIAT
```

## The escrow contract

One Soroban contract per deal (`contracts/escrow`). Everything that bounds the money
is fixed at construction and cannot be changed afterwards: buyer, seller, platform fee
destination, token, signer set, threshold, timelock window, absolute lifetime cap, the
seller's release ceiling (`Total`) and the ancillary buffer (`buffer_total`) with its
own platform-fee sub-ceiling.

It is a real Soroban constructor, run atomically as part of contract creation, not a
post-deploy `init()` — so there is no window in which someone could race the deployer
and take over an unconfigured contract with their own signer set.

**Four money paths, with different rules:**

| Path | Who authorises | Ceiling |
|---|---|---|
| `release_amount` | 2-of-3 threshold | `Total`. Draws only against the invoice; the seller can never be paid out of the buffer. |
| `pay_platform_fee` | 2-of-3 threshold | `platform_fee`, a sub-allowance of the buffer, fixed at construction. Idempotent per `payout_ref`. |
| `pay_third_party` | 2-of-3 threshold **and** the buyer's own signature | The buffer. The extra signature exists so there is no way to top a party up beyond `Total` while bypassing the milestones. |
| `refund` | 2-of-3 threshold **or**, past the deadline, nobody | Whatever is left, destination hardcoded to the buyer. |

**The rolling timelock.** Each validated seller release pushes the refund deadline
forward by `timelock_window`. Because a trivial release would otherwise reset that
clock indefinitely, an absolute `max_lifetime_secs` measured from creation caps it:
the effective deadline is whichever comes first. The buyer is guaranteed a
no-signature refund path at `created_at + max_lifetime_secs` at the very latest.

**Threshold counting.** `verify_threshold` counts *distinct* authorised signers. Listing
the same address twice does not count twice — otherwise one compromised key would
satisfy a threshold of 2 alone, collapsing 2-of-3 to 1-of-3.

**The buffer lives inside the contract.** The X% overshoot used to sit in a single
pooled classic Stellar account shared by every active deal, movable on one signature,
with per-deal ownership recorded in two database columns. It is now funded into the
deal's own escrow alongside the invoice and bounded by the contract. Deals provisioned
before the switchover stay on the pooled path until they close. The reasoning is in
`Buffer-Architecture.md`.

```mermaid
flowchart LR
    S1["SettlX signer"] --> ESC
    S2["Banque Delubac signer - custody"] --> ESC
    S3["Arbitration key - cold storage"] --> ESC
    ESC["Soroban escrow contract<br/>signer set fixed at construction<br/>threshold 2 of 3"]
    ESC -->|"release_amount - needs 2 of 3, ceiling Total"| OUT["Payout to verified seller"]
    ESC -->|"refund - 2 of 3, or permissionless past deadline"| BUY["Back to buyer"]
```

## Who decides, and who signs

This distinction is the one most often collapsed, and it is the one that matters to
the bank.

**On chain**, a movement needs 2 of the 3 keys held by SettlX, Banque Delubac and an
independent arbitration authority. That set is fixed at construction and cannot be
changed for the life of the contract. This is mechanical.

**In the platform**, the decision to move is taken elsewhere. `RELEASE` and `FINALISE`
require SettlX **and the buyer**. `REFUND` requires SettlX and the buyer. Operator
sessions casting an approval must have been established with a security key —
WebAuthn is enforced at the approval, not merely at login, because the routes that
move money are reachable by customers too.

**Banque Delubac approves nothing.** It is the fiat custodian: it sees everything an
operator sees and changes nothing, except the fiat transfers it exists to execute. The
guard is expressed as one predicate over method and route rather than a per-route
allowlist, so read-only holds for routes nobody has written yet. Its entire writable
surface is confirming or rejecting a bank transfer it has seen land.

Two consequences worth stating plainly:

- Delubac's co-signature on chain is **not** a commercial, documentary or compliance
  validation of the trade. It is an act of custody.
- The buyer, not a second arm of the platform, fills the second approval seat. Both
  institutional keys live in one `.env` on one host, so an institutional 2-of-2 was
  never a quorum of two independent parties. Requiring the party whose money is at
  stake is strictly stronger.

**Named residual risk.** Buyer plus platform can return undistributed escrow to the
buyer. It is bounded by what a refund can reach — funds not yet released — and the
contract already lets anyone trigger that same refund to the buyer once the rolling
timelock lapses, so this shortens a path that exists rather than creating a new one.
An independent arbitration operator is what would properly hold that seat.

## The fiat rail

**Today (manual, testnet).** A buyer raises a transfer request, wires to a named
client-funds beneficiary, and an operator matches the wire against the bank statement
and confirms — which mints the equivalent USDC or EURC and, where the request is
scoped to a deal, funds and activates the escrow. Confirmation requires a step-up
assertion bound to the request id. Nothing on chain can contradict the operator at
this step: it is the one place where an operator's word is the money, and it is the
weakest link in the current design. The bank details presented in this path are
demo/testnet values and are not a real account.

**Target.** Delubac's own on-ramp/off-ramp application executes the fiat-to-digital
and digital-to-fiat conversion as a regulated service, replacing the manual match, and
Delubac holds the fiat leg as *tiers de confiance* where a transaction settles in fiat.
This substitutes a regulated execution for an operator assertion, and closing it is a
production-readiness precondition.

**Open with the bank:** which interface (user-facing application, service interface,
or both); how a conversion is requested, quoted and confirmed; the point at which the
rate is fixed and who bears movement between quote and execution; the reference
propagated so each conversion is attributable to a transaction; the reconciliation
record; and the form, channel and authorisation requirements of a fiat release
instruction.

## Deal lifecycle

The current path is proposal-based with milestone releases. A legacy single-shot path
is retained for deals created before the change; both are in
`packages/shared/src/state-machine.ts`.

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> PROPOSED: submit proposal
    PROPOSED --> DRAFT: seller rejects
    PROPOSED --> CANCELLED: cancelled
    PROPOSED --> ACCEPTED: seller accepts
    ACCEPTED --> ACTIVE: escrow provisioned and funded
    ACTIVE --> COMPLETED: all milestones released
    ACTIVE --> DISPUTED: dispute raised
    DISPUTED --> REFUNDED: arbitration refunds
    DISPUTED --> RELEASED: arbitration rules for seller
    COMPLETED --> [*]
    REFUNDED --> [*]
    RELEASED --> [*]
```

Any funded state can also exit via `TIMELOCK_REFUND`, which needs no signer.

## The SecureX settlement path

SecureX is a private EVM chain (Hyperledger Besu, chain id 90210) that SettlX runs
as a second on-chain path next to Stellar. It exists for trades where the parties
want the escrow guarantees without the deal being visible on a public ledger.
It runs as a devnet today, and every new deal on the devnet settles on it.

**How a deal settles on SecureX.** Each deal records the chain it was created on
(`deals.settlement_chain`), so deals already on Stellar keep settling there. On a
SecureX deal the buyer and seller sign every money step themselves, in their
browser, with the key their vault derives for that one deal; SettlX checks each
signature as the approval arrives and cannot sign for them:

- the seller signs activation when accepting the deal;
- the buyer, approving finalisation, signs activation and a funding permit -- the
  relay then funds the escrow from the buyer's deal address without the buyer
  sending anything, and activates it;
- each milestone is released on two signatures, the parties' or SettlX's (its seat
  has its own key, separate from the relay's); after the deadline only buyer and
  seller count;
- each inspection fee is paid out of the guaranty fund once the buyer approves it;
- a refund takes two signatures. Unlike the Stellar escrow there is no refund the
  buyer can take alone after the deadline -- the seller must sign too.

Banque Delubac has no seat on a SecureX deal.

**Money in and out: the company's SecureX account.** Money enters SecureX once, into
the company's account, and deals draw on it. It never goes from another chain
straight to a deal address. Today the chains are Stellar and Ethereum (Sepolia on
the devnet); more EVM chains, Solana and Sui are planned, each the same way: its own
deposit addresses, vaults and backing line. 0.2% is taken each way.

- *The account.* A company's balance is a ledger in SettlX's database
  (`account_entries`, one row per movement, `(kind, ref)` unique so each movement is
  recorded once). The money itself is in the platform's SecureX hot wallet
  (`SECUREX_HOT_WALLET_KEY`, its own key, never the relay's). Between deals the
  balance is held by SettlX; inside a deal it is in the two-of-three escrow.
- *Bringing money in.* From the Wallet, the company picks a chain and an amount.
  Stellar: SettlX opens a Stellar account for that one deposit (reserves paid by a
  sponsor, its key derived on the server from a seed and the deposit's id).
  Ethereum: the deposit carries a random reference SettlX issued for it, into the
  `DepositEscrow` contract, which takes the 0.2% on the spot. The collateral stays on
  that chain (deposit address, then the chain's hot wallet and vaults); SecureX mints
  the net, under that chain's origin, to the platform hot wallet, and the company's
  account is credited. Attribution is by the address paid, never by a memo, and each
  step happens once (the mint is keyed by the payment). The credit is derived from
  the recorded mint, so a crash between the two loses nothing.
- *Funding a deal.* When the buyer approves finalisation, SettlX debits the buyer's
  account for the price and the guaranty fund (once per deal) and moves that from the
  hot wallet to the buyer's fresh deal address; the escrow pulls it from there with
  the buyer's permit, as before. An account that cannot cover it is refused before
  anything is signed (`ACCOUNT_SHORT`).
- *Money back from a deal.* What the escrow pays out lands on the party's own deal
  address (it can pay nobody else): each tranche to the seller, a refund or the
  unused guaranty fund to the buyer. The first time a party uses their deal key, their
  browser also signs a permit letting the hot wallet collect from that address; the
  platform applies it at once. Every pass of the rails loop then collects what is
  there and credits the party's account. The credit is read from the chain (each
  `Transfer` from the deal address into the hot wallet), so it is exactly once and
  survives a crash. A buyer's address is collected only after the escrow has pulled
  its funding (or the deal was cancelled first). When the deal is over and both
  addresses are empty, they are closed.
- *Taking money out.* From the Wallet, the company splits any amount over up to ten
  destinations: any chains, several wallets on the same chain allowed, each leg with
  its own destination and amount. It is confirmed with the passkey (step-up bound to
  every leg). Each chain is checked against what it can pay for all its legs together
  (hot wallet, vaults, deposits not yet swept, less what is already owed). The
  account is debited, then each leg is burned from the hot wallet on SecureX and only
  afterwards paid on its chain, net of 0.2%: from the Stellar treasury with the burn's
  reference as memo, or by `RedemptionPayout` on Ethereum, which honours each
  reference once. A leg whose burn is refused is credited back.
- *A payout that cannot be made.* Once burned, a leg is owed on its chain (the
  collateral never left it) and is retried every pass. A payout that fails 20 times,
  or at once on an error that cannot clear (no such destination, no trustline, a
  payout contract declared compromised), is STUCK: still owed, no longer retried,
  shown to operators on the map. An operator either retries it, or returns it
  (passkey): the payout is first proven unpaid on its chain (a payout found there is
  marked paid instead), the leg is closed for good, the amount is minted again on
  SecureX into the hot wallet under the same chain's origin, and the account is
  credited back.
- *The global map.* Operators see, on the Treasury screen, where every unit is: per
  chain, deposit addresses not yet swept, the hot wallet, the vaults, what is owed to
  withdrawals and what SecureX minted against that chain; on SecureX, the total
  minted, the platform hot wallet, company accounts, escrow and deal addresses. Two
  checks must always hold: everything minted is backed, and the hot wallet holds
  exactly what company accounts add up to (`GET /v1/rails/map`).
- The Issuer refuses to burn more than an origin backs. The backing is pooled per
  origin, not per holder.
- *Cash.* The same structure, once the bank's API exists: a bank transfer in credits
  the account; a withdrawal to a bank account debits it.

**Where the reserves sit.** No single wallet holds a rail's reserves:

- a **hot wallet** (the Stellar treasury account; the Sepolia payout contract) pays
  withdrawals at once and is kept at a target: 5% of the rail's reserves, at most
  500,000, plus whatever burned withdrawals are still owed. Its key is the only one
  the server uses unattended, so a stolen server key loses at most that;
- the rest is spread over **vaults** of at most 500,000 each. A vault has three owner
  keys and needs two to start a transfer out; the transfer then waits a delay (24 h;
  1 h on the devnet), during which any ONE owner can cancel it. On Sepolia a vault is
  a `ReserveVault` contract and can only pay addresses listed in the `VaultRegistry`
  (other vaults, the payout contract), and a newly listed address only counts after
  the same delay -- so two stolen keys still cannot pay anyone outside the platform's
  own wallets, and never without a visible wait. On Stellar a vault is an account
  with native multisig (low threshold 1, medium 2): a transfer out is pre-signed with
  a time bound that only becomes valid after the delay, and any one owner cancels it
  by moving the account's sequence number on;
- deposits are swept into the vault with the most room (on Sepolia, straight from the
  deposit contract with `sweepTo`; on Stellar via the hot wallet); as many new vaults
  are opened as money without room needs;
- when withdrawals need more than the hot wallet holds, a refill from the fullest
  vault is proposed; a large withdrawal is burned at once and paid when the refill
  lands, so the screen shows per rail what is payable now and what within the delay;
- **every vault is rotated after a month**: a fresh vault with new keys is opened, the
  old one is emptied into it through the same delayed 2-of-3 transfer, and is retired
  once empty. Operators can also rotate a rail at once (Treasury page, passkey).

The Treasury page lists every wallet with its balance, cap, status and age, the
transfers between them and when each may run, and checks continuously that what is
held covers everything minted on the rail and everything owed (proof of reserves).
On the devnet all three owner keys of each vault are generated and kept (encrypted)
by the server; in production each belongs to a different holder -- SettlX, a
custodian, a trustee -- and none is in the database. The hot wallet's own key is not
rotated yet.

**Nobody but the counterparties can read your deal.** Records the law requires are
kept by compliance alone, for the legal retention period only, and then destroyed
verifiably. Each deal is split in two:

- the **compliance record**: who and when and how much, nothing commercial. The
  parties with their verified identities and screening results, the amounts and
  dates, each tranche paid out, the goods only as category and HS code, the
  countries they leave and reach, and every deposit and withdrawal on every chain
  (addresses, amounts, transaction hashes). Required to open a deal: the HS code
  and the origin and destination countries. Both parties are screened again against
  the sanctions lists before any money comes in (`SCREENING_REVIEW` holds the
  funding until compliance clears a potential match). The record lives in
  `compliance_records`, encrypted under a key derived from its own root
  (`COMPLIANCE_ROOT_KEY`, not the application's) and its own random secret; it is
  brought up to date every minute and just before a deal is erased. SettlX
  operators open it from the deal's **Compliance** tab, with a stated reason and a
  passkey; every opening is written to `compliance_access` before anything is
  decrypted, and shown on the tab. It is kept until the deal's close plus
  `COMPLIANCE_RETENTION_YEARS` (ten by default: Switzerland, AMLA art. 7; to be
  confirmed by counsel), then destroyed: its secret and payload are deleted, so it
  can never be decrypted again, and the platform log records that it was.
- the **commercial content**: the description, terms, milestones' wording,
  documents and history. Encrypted under the deal's own key, and erased with it.

**Erasing a closed deal.** Only where `SECUREX_ERASE=on` and compliance records are
kept. When the escrow has closed the deal (Settled or Refunded), nothing is left on
either party's deal address, no withdrawal is still running, and a short grace
period has passed (`SECUREX_ERASE_AFTER_SECS`), SettlX brings the compliance record
up to date (a deal whose record cannot be kept is not erased), then erases it:

- on SecureX, its own seat and one party attest that they destroyed their share
  (two of three), which marks the deal Shredded, and the escrow record is purged:
  parties and amounts become zero. The party's attestation is signed with their
  last withdrawal, or with **Erase this deal now** on the deal page;
- in SettlX's database, every record that exists because of the deal is deleted
  (deposits, withdrawals, signatures, deal keys, proposals, amendments, documents,
  missions, milestones, its audit chain), the amounts, parties and reference on
  the deal row are overwritten, and the deal's own secret is destroyed. Without it
  the deal's key cannot be derived again, so anything still encrypted under it,
  including in backups once they rotate, is unreadable. What remains is the deal's
  id, state and dates, a platform log line, and the compliance record.

What it does not erase: the public chains. A deposit and a withdrawal stay on
Stellar or Ethereum for ever (the deposit account or contract, the treasury, the
destination, the amounts). And on SecureX the token ledger keeps its mints,
transfers and burns between per-deal addresses, with amounts. Only the platform can
read them: the SecureX node listens on loopback, nginx serves no RPC (`/rpc` is a
404), and no browser reads the ledger. A customer's Wallet balance comes from
`GET /v1/securex/my-balance` (their own wallet only); the settlement walkthrough is
for SettlX operators and its JSON-RPC goes through `POST /v1/securex/rpc` (SettlX
operators only, chain methods only). Every node is run by the platform.

To confirm with counsel before production: the retention period, and whether a
regulator expects the underlying contract or invoice to be kept too (trade-based
money-laundering guidance sometimes does). If so, those documents move into the
compliance record and only the rest is erased.

On the devnet the rails are the Stellar test network and Ethereum Sepolia, each with
SettlX's own test USDC: the app can make a deposit for the buyer, hand test USDC to an
Ethereum wallet, and create a Stellar test account to withdraw to. The Stellar
accounts are made on the server by `pnpm rails:stellar:setup`; the Sepolia contracts
by the chain repo's `scripts/deploy-origin-sepolia.ts`, run on the server. No key
leaves the server. A background loop in the deal engine (every 15 s) credits, sweeps,
burns and pays on each rail; one rail being down does not stop the other.

**The escrow.** One `DealEscrow` contract holds every SecureX deal. As on Stellar,
the signer set is buyer, seller and SettlX, and money only moves on two of the three
signatures. The buyer keeps a refund path after the deadline.

**Money in a deal.**
- When the buyer funds a deal, they send the price plus a **guaranty fund of 10%**.
- The **2% platform fee** comes out of that fund. It is paid when the deal is
  activated, after both buyer and seller have approved it.
- Any other costs during the deal (inspection, customs and similar) also come out
  of the fund. Every such payment needs two signatures, and **one of them must be
  the buyer's**. SettlX and the seller cannot spend the fund between them.
- The seller is always paid the full price. Whatever is left in the fund goes back
  to the buyer on release, and on refund.

**Moving value on and off the chain** costs 0.2% in and 0.2% out. These rates are
fixed in the bridge contracts and can only change by redeploying them.

**What the chain does not show.**
- Events carry no amounts, parties or terms: a new deal records its id and a hash
  of its terms, and nothing more.
- Each party uses a **new address for every deal**. The contract refuses an
  address that has already been used, so no two deals can be linked through a
  shared wallet.
- The deal's terms go on chain **encrypted**. Their key is split into shares, and
  any two shares rebuild it. Once the deal is closed the holders destroy their
  shares and record that on chain (**crypto-shredding**): the terms stay in the
  chain's history but nobody can read them again. The amounts can also be
  **purged**, which zeroes them on chain. The hash of the terms stays, so the
  record still proves what was agreed. Who traded, when and how much is kept apart,
  in the deal's compliance record (see "Nobody but the counterparties can read
  your deal" above), never the terms.
- The chain's nodes are not reachable from the internet. Every node is run by
  SettlX, and only the SettlX application talks to them.

**Keys.** Parties sign with keys generated in their browser and kept in a key vault
that only their passkey can open. SettlX cannot open it. The user is shown a
recovery share once, to keep outside the browser.

## Compliance and confidentiality

- KYC is a gate: a party must be verified before it can create deals.
- A deal cannot be opened without the goods' HS code and the countries of origin and
  destination, and both parties are screened again against the sanctions lists before
  any money comes in (`SCREENING_REVIEW` holds the funding).
- Each deal's compliance record (who, when, how much) is kept apart under its own key
  for the legal retention period, opened by SettlX compliance alone with a reason and a
  passkey, every opening logged, then destroyed. See "Nobody but the counterparties can
  read your deal" above.
- Sensitive columns are encrypted at rest and decrypted per request. Identity checks
  in authorisation code compare `userId`, never email or display name, so no path
  can accidentally compare ciphertext.
- Positions and specifications: `Confidentiality-Position.md`,
  `Confidentiality-Spec.md`, `Authentication-Spec.md`.
- Most recent security assessment: `Security-Assessment-2026-08.md`.

## Implementation status (what is built today)

| Component | Status |
|---|---|
| Monorepo (pnpm + Turborepo + TS project refs) | Built |
| Domain state machine (`@settlx/shared`) | Built + tested |
| Postgres persistence + hash-chained audit ledger | Built + verified |
| Per-deal Soroban escrow contract, 2-of-3 threshold | Built + verified on testnet |
| Rolling timelock + absolute lifetime cap + permissionless refund | Built + tested |
| Buffer held inside the escrow contract | Built |
| Same-currency release (1 sig rejected, 2 accepted) | Verified on chain |
| Cross-currency EURC to USDC path payment | Verified on chain |
| End-to-end orchestration (deal to on-chain release) | Verified |
| HTTP API (Fastify) over the full lifecycle | Built + verified |
| MFA / WebAuthn / step-up on money-moving operations | Built + tested |
| Encryption at rest for sensitive columns | Built + verified |
| Delubac read-only posture (approves nothing) | Built + tested |
| Manual fiat deposit confirmation (operator matches statement) | Built, demo bank details |
| SecureX private chain + single `DealEscrow`, 2-of-3 | Built + verified on devnet |
| SecureX guaranty fund (10%), 2% fee at activation, buyer-approved costs | Built + verified on devnet |
| SecureX metadata-free events, one address per deal, purge | Built + tested |
| SecureX on/off-chain bridge at 0.2% each way | Built + verified on devnet |
| Company SecureX accounts: bring in from any rail, deals funded from the account, payouts returned to it, take out split over up to ten wallets | Built on devnet (October 2026) |
| Global bridge map and reconciliation checks (operators) | Built on devnet (October 2026) |
| Cash into and out of the account | Waiting for the bank's API |
| Browser key vault opened by passkey | Built |
| Compliance record per deal: own key, reason + passkey to open, access log, retention then destruction | Built + verified on devnet |
| Sanctions re-screening of both parties before funding; HS code and countries required | Built |
| SecureX ledger readable by the platform alone (no public RPC) | Built + verified on devnet |
| Erasure of closed SecureX deals' commercial content | Built, on where compliance records are kept |
| KYC in house, checked on the server: document OCR and check digits, selfie liveness and face match, sanctions lists | Built |
| KYB: company documents, beneficial owners and directors (each identified and screened), registry check (GLEIF, SIRENE, Companies House); PEP screening (OpenSanctions) | Built on devnet (October 2026) |
| Inspection gateway (Vallis / Outspection) | Stubbed |
| Delubac co-signing model in a regulated custody environment | To confirm with bank |
| Delubac on-ramp/off-ramp application integration | To confirm with bank |
| Fiat Escrow with Delubac as *tiers de confiance* | To confirm with bank |
| Mainnet operation | Not started; see `docs/Mainnet-Readiness.md` |

## Open dependencies

- Confirm the Banque Delubac co-signing model: whether its key is held in a regulated
  custody environment and whether co-signature is by hand-off of the unsigned
  transaction or through a policy engine.
- Confirm the structure of any Fiat Escrow — account holder, allocation to individual
  transactions, interest and fees, insolvency treatment — and that the mandate is
  release-against-conforming-instruction, not condition-verification.
- Confirm the on-ramp/off-ramp integration surface and reconciliation record.
- Confirm anchor coverage (SEP-24/31) for target fiat corridors (XOF, INR, EUR, USD).
- Seat an independent arbitration operator, so the second approval on a refund is not
  the buyer.
- Production migration: key management, monitoring, operational readiness.

## Tech stack

- Backend: TypeScript / Node, Fastify HTTP layer.
- Persistence: PostgreSQL via Drizzle ORM.
- Contracts: Rust / Soroban (`contracts/escrow`).
- SecureX: Solidity on Hyperledger Besu, `ethers` from the app (`services/securex`).
- Settlement: `@stellar/stellar-sdk`, Horizon and Soroban RPC, path payments.
- Domain: pure state machine in `@settlx/shared`.
- Monorepo: pnpm workspaces + Turborepo + TypeScript project references.

## Note on testnet

The Stellar **testnet resets periodically** (next scheduled reset: 16 December 2026).
A reset wipes all accounts and balances, so escrow accounts and their funding must be
re-created with `keygen.ts` + Friendbot after any reset.

> Diagram note: GitHub renders Mermaid only inside flush-left ` ```mermaid ` fences.
> Keep each diagram in its own fenced block.
