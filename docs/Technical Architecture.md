# SettlX — Technical Architecture

SettlX is trust infrastructure for global trade. Every new deal settles in a
two-of-three escrow on SecureX, SettlX's private chain, between the buyer, the seller
and SettlX, with physical-inspection inputs as release conditions and a
tamper-evident audit trail over the whole deal. Money enters and leaves through
public chains (Stellar, Ethereum) or, for fiat, through a partner bank. Each deal
runs in one of two modes, public or private (*Two modes, two rails*). Deals created
earlier on Stellar keep settling in their own Soroban escrow.

## Principles

- **No one moves the money alone.** Inside a deal the money sits in the escrow, and
  every movement needs two distinct signatures out of the buyer's, the seller's and
  SettlX's. SettlX alone cannot move it, the price can only ever be paid to the buyer
  or the seller, and once the deal's refund window has passed SettlX's signature
  stops counting. Between deals the modes differ: a public deal holds no balance, its
  money going straight to the wallet or bank account stamped on the deal; a private
  company keeps a balance that SettlX holds for it in its SecureX hot wallet and
  vaults. That is custody, and the licence position for it is open
  (`Mainnet-Readiness.md` A1).
- **Custody is separate from decision.** The party that holds the funds does not
  decide whether the conditions of the trade are met, and the party that decides
  does not hold the funds. Banque Delubac holds no key in any escrow and approves
  nothing: it holds the fiat of public fiat deals and executes the wire orders SettlX
  sends it. See *Who decides, and who signs*.
- **Compliance-first.** KYC/KYB, sanctions and PEP screening are gates, not
  afterthoughts: a party is verified before it can create a deal and screened again
  before any money comes in. Travel Rule data on the crypto legs is still open
  (`Mainnet-Readiness.md` A2).
- **Append-only audit.** Every state transition and on-chain event is written to a
  hash-chained ledger that can be independently verified.
- **Physical-world input.** Inspection reports (Vallis / Outspection) are first-class
  release conditions, hash-anchored for integrity.
- **Rail-agnostic core, settlement on SecureX.** The domain logic is independent of
  the chain. Deposits and payouts run on each public chain's own rail; the escrow
  runs on SecureX, where the deal is not visible on any public ledger.

## Two modes, two rails

Every user and every deal carries a mode, and every deal a rail. Both are stamped on
the deal when it is created and never change afterwards; buyer and seller must share
the mode and the rail, and the server enforces it on creation, acceptance and
invitation.

|  | Public | Private (shown as *Privé*) |
|---|---|---|
| Who | Every new user | Users a SettlX operator has made private |
| Rail | Fiat or crypto, one per deal | Crypto only |
| Money in | To the deal itself: a deposit on the deal's chain, or a bank wire | Into the company's SecureX account, from any chain |
| Money out | Automatically at each release, to the wallet or bank account stamped on the deal | Back to the company's account; withdrawn on demand, in parts, to any chains |
| After closing | Kept for good, encrypted on disk | Commercial content erased; compliance record kept |
| Deal fee | 1% | 2% |

In both modes the escrow is the same SecureX contract with the same two-of-three
rule, the buyer funds the price plus a 10% guaranty fund, and 0.2% is charged on
every transfer in and out. The design is in
`docs/superpowers/specs/2026-10-30-platform-modes-part-{a,b,c}-design.md`.

The rails are not equivalent in what backs the money, and should never be presented
as if they were. On a crypto deal the escrow holds tokens minted against stablecoins
held in that chain's vaults. On a fiat deal it holds a currency's mirror token,
issued against money in the bank's custody account; what makes those tokens good is
the bank's custody, checked against the tokens in circulation (*The fiat rail*).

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
- **Trade finance** — back-to-back deals (`b2b/`) and deal loans (`loans/`); see
  *Trade finance*.
- **Audit Ledger** — hash-chained, tamper-evident event log over Postgres.

### 3. Settlement layer
- **Escrow.** One `DealEscrow` contract on SecureX holds every new deal. Deals
  created earlier on Stellar keep their own Soroban contract, funded in USDC or EURC,
  with cross-currency payout via `pathPaymentStrictReceive` and a slippage guard.
- **Crypto rails.** Deposits and payouts on Stellar and Ethereum (Sepolia on the
  devnet), each chain's money held in its own vaults; SecureX mints on the way in
  and burns on the way out.
- **Fiat rail.** A partner bank, Banque Delubac first, holds each currency, and
  SecureX mirrors it with a token per currency. The bank's own operators confirm
  arrivals and send wires until its API exists. See *The fiat rail*.

```mermaid
flowchart TB
    subgraph EXP["Experience layer"]
        WEB["Web app"]
        INS["Inspector app"]
        CON["Bank desk - read only, plus arrivals and wires for its currencies"]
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
        ESC["SecureX DealEscrow - every new deal"]
        RAILS["Crypto rails - Stellar and Ethereum vaults"]
        FIAT["Fiat rail - bank custody, mirror token per currency"]
    end
    EXP -->|REST| ORCH
    ORCH --> AL
    SO --> ESC
    SO --> RAILS
    SO --> FIAT
```

## The Stellar escrow contract (Soroban)

Deals created on Stellar settle in one Soroban contract per deal (`contracts/escrow`).
New deals settle on SecureX instead; see *The SecureX settlement path* and *Who
decides, and who signs*. Everything that bounds the money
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
    S1["Buyer"] --> ESC
    S2["Seller"] --> ESC
    S3["SettlX"] --> ESC
    ESC["Soroban escrow contract<br/>signer set fixed at construction<br/>threshold 2 of 3"]
    ESC -->|"release_amount - needs 2 of 3, ceiling Total"| OUT["Payout to verified seller"]
    ESC -->|"refund - 2 of 3, or permissionless past deadline"| BUY["Back to buyer"]
```

Escrows created on Stellar before 18 September 2026 were built with SettlX, Banque
Delubac and an arbitration key as signers, and keep that set: a deployed escrow's
signers cannot change.

## Who decides, and who signs

This distinction is the one most often collapsed, and it is the one that matters to
the bank.

**On chain, on SecureX.** A deal's three signers are the buyer, the seller and
SettlX, fixed when the deal is created. The parties sign every money step themselves,
in their browser, with the key their vault derives for that one deal; SettlX cannot
sign for them. `DealEscrow` enforces:

| Step | Who must sign |
|---|---|
| Activate | Buyer and seller. SettlX is not a signer here; the deal fee is paid out of the guaranty fund at this moment. |
| Release a tranche | Any two of the three, distinct. The destination must be the buyer or the seller, and releases can never exceed the price. On a back-to-back sale, a release to the seller pays the supplier's carve-out to the payee the seller approved in the deal's rider, and the rest to the seller (*Trade finance*). |
| Pay a cost from the guaranty fund | Any two, **one of whom must be the buyer**. The payee and amount are bound into the signatures, and the fund is the ceiling. |
| Refund | Any two. Everything not yet released, and the unspent fund, goes to the buyer. |
| Dispute | Either party alone. SettlX cannot open one. |
| After the refund window | SettlX's signature stops counting: only buyer and seller can release, refund or pay a cost. |

There is no refund the buyer can take alone on SecureX: every movement needs two
signatures. The window's job is to take SettlX out once it has passed, not to hand the
buyer a unilateral exit. A buyer whose seller has disappeared needs SettlX's signature
before the window ends.

No administrator can move money. The contract's registrar role creates deals, and can
cancel one only while nothing has been paid into it. Replacing a party's address after
they lose their key needs a signature from that address and one from the
counterparty, then waits a fixed delay during which the counterparty can cancel it.

**In the platform**, the approvals that lead to those signatures follow the same
rule: a release or a refund needs any two of buyer, seller and SettlX. `FINALISE`,
which commits the buyer's money to the escrow, needs the buyer and SettlX: seller and
SettlX must not be able to commit funds the buyer has not agreed to put up. Operator
sessions casting an approval must have been established with a security key —
WebAuthn is enforced at the approval, not merely at login, because the routes that
move money are reachable by customers too.

**Banque Delubac approves nothing and holds no key.** It sees what an operator sees
and changes nothing about a deal. Its writable surface is its bank desk, for the
currencies it holds: confirming the arrivals it has seen land, sending back wires it
cannot match, marking wire orders sent or returned, and reporting its custody balance.
The guard is one predicate over method and route rather than a per-route allowlist,
so read-only holds for routes nobody has written yet, and each desk route checks
again that the caller acts for the bank concerned. Executing a wire order is an act
of custody, not a commercial, documentary or compliance validation of the trade.

**Named residual risk.** Before the window ends, SettlX and one party form a quorum:
SettlX and the buyer can refund what is left, SettlX and the seller can release what
is due. That is the tie-breaker, and it is bounded: the price can only go to a party,
SettlX can never take it, and the power ends with the window. An independent
arbitration operator is what would properly hold that seat (`Mainnet-Readiness.md`
A8).

**On Stellar**, escrows created since 18 September 2026 also have buyer, seller and
SettlX as signers. But the parties' Stellar wallets are custodial by default, so
SettlX's software signs for the buyer's and seller's seats and the two-of-three rule
is enforced by the application rather than by the contract
(`How-SettlX-Is-Secured.md`, section 6).

## The fiat rail

Fiat is a public-mode rail (`platform-modes-part-c`); private deals are crypto only.

- **A bank per currency.** Each currency SettlX offers is held by one partner bank,
  Banque Delubac first, and has its own mirror token on SecureX (for example `mEUR`),
  issued with the bank as its origin. A currency without a token is not offered. A
  deal is stamped with its currency's bank when it is created.
- **Funding.** The buyer wires the exact amount (price plus the 10% fund, grossed up
  for the 0.2% transfer fee) to the bank's custody account, with a reference unique
  to the deal. The bank's own operators confirm each arrival with the amount, value
  date and bank reference, after a passkey check; each bank reference is confirmed
  once. Each confirmed arrival issues the amount less 0.2% to the buyer's deal
  address. Arrivals add up, an excess is refunded, and a wire that cannot be matched
  is recorded and returned at the bank.
- **Payouts and refunds.** Each release becomes a wire order to the bank account
  stamped on the deal, less 0.2%. The tokens are burned only when the bank's operator
  marks the wire sent, so the tokens in circulation always equal what the bank holds.
  A returned wire issues the tokens again and holds the order until SettlX has
  verified the account again. An account is usable only once SettlX has checked its
  holder against the KYC company name; editing it clears that check.
- **Backing.** For each bank and currency, SettlX and the bank see the tokens in
  circulation against the custody balance the bank last reported, and the difference.

**The weak link, stated plainly.** Until the bank's API exists, an arrival exists
because the bank's operator says so: nothing on chain can contradict that
confirmation. It is now the custodian's own assertion rather than a SettlX operator's,
which is the right party to make it, but it is still a person's word. The
confirmation step is built to take the bank's API or its arrival notice as its source
instead, and closing that is a production-readiness precondition.

**Open with the bank:** the custody account's structure (holder, allocation per deal,
interest, insolvency treatment); the API or notice that replaces manual confirmation;
how a conversion between currencies would be requested, quoted and confirmed, the
point at which the rate is fixed and who bears movement between quote and execution;
and the reconciliation record. Cash into and out of private companies' accounts
through the bank waits on the same API.

## Deal lifecycle

The current path is proposal-based with milestone releases. A legacy single-shot path
is retained for deals created before the change; both are in
`packages/shared/src/state-machine.ts`.

```mermaid
stateDiagram-v2
    [*] --> DRAFT
    DRAFT --> PROPOSED: submit proposal
    DRAFT --> CANCELLED: cancelled
    PROPOSED --> DRAFT: seller rejects
    PROPOSED --> CANCELLED: cancelled
    PROPOSED --> ACCEPTED: seller accepts
    ACCEPTED --> CANCELLED: cancelled before funding
    ACCEPTED --> ACTIVE: escrow provisioned and funded
    ACTIVE --> COMPLETED: all milestones released
    ACTIVE --> DISPUTED: dispute raised
    DISPUTED --> REFUNDED: arbitration refunds
    DISPUTED --> RELEASED: arbitration rules for seller
    COMPLETED --> [*]
    REFUNDED --> [*]
    RELEASED --> [*]
```

A deal can be cancelled until its escrow is funded, by its buyer or by SettlX with a
passkey; whatever the buyer already sent goes back. On a Stellar deal, any funded
state can also exit via `TIMELOCK_REFUND`, which needs no signer. SecureX has no such
exit: after the refund window, buyer and seller decide between them (*Who decides,
and who signs*).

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

**Money in and out for private users: the company's SecureX account.** A private
company's money enters SecureX once, into its account, and its deals draw on it; it
never goes from another chain straight to a deal address. A public deal works the
other way round, with no account behind it: its money comes in to the deal itself
and goes out to the wallet or bank account stamped on the deal (*Two modes, two
rails*). Today the chains are Stellar and Ethereum (Sepolia on
the devnet); more EVM chains, Solana and Sui are planned, each the same way: its own
deposit addresses, vaults and backing line. 0.2% is taken each way.

- *The account.* A company's balance is a ledger in SettlX's database
  (`account_entries`, one row per movement, `(kind, ref)` unique so each movement is
  recorded once). The money itself is in the platform's SecureX hot wallet
  (`SECUREX_HOT_WALLET_KEY`, its own key, never the relay's). Between deals the
  balance is held by SettlX; inside a deal it is in the two-of-three escrow. SettlX's
  own money for deal loans is in a separate lender wallet (`SECUREX_LENDER_KEY`,
  never the hot wallet's key; *Trade finance*).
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

**Nobody but the counterparties can read your deal.** This is private mode; a public
deal is kept for good, encrypted on disk and readable by its parties, SettlX and
compliance, and its compliance record is written in the same way. Records the law
requires are kept by compliance alone, for the legal retention period only, and then
destroyed verifiably. Each deal is split in two:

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
  documents and history. Encrypted under the deal's own key, and erased with it. Each stored
  document file has a random key of its own, wrapped under the deal's key on the file's row
  (`wrapped_key`), with the deal's id and the document's bound to both as associated data
  (`doc-crypto.ts`). The files are deleted, and a copy that survived no longer opens. Files
  stored before migration 0048 (`wrapped_key` null) are the exception: they share one key
  (`DOC_ENCRYPTION_KEY`, now only read with), and only their deletion removes them.

**Erasing a closed private deal.** Only private deals are erased (a public deal is
kept for good), and only where `SECUREX_ERASE=on` and compliance records are kept. When the escrow has closed the deal (Settled or Refunded), nothing is left on
either party's deal address, no withdrawal is still running, no inspection order
is open, no cancelled inspection's refund is unpaid, no guaranty-fund top-up is
unsettled, and a short grace period has passed (`SECUREX_ERASE_AFTER_SECS`), SettlX brings the compliance record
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
burns and pays on each rail; one rail being down does not stop the other. Each pass
(`railsTick`, `rails/runtime.ts`) runs in this order, each step on its own so one
failing does not stop the next: the erase pass (which first repairs half-closed
back-to-back pairs), each rail's deposits and withdrawals, back-to-back suppliers
(`payDueSuppliers`, then the watch for a sale release on chain that the database
never recorded), company accounts (`accountsTick`, with the automatic loan
repayment), public payouts (`publicPayoutsTick`, likewise for public crypto deals),
deal loans (`loansTick`), public fiat (`fiatTick`), then the reserves pass.

**The escrow.** One `DealEscrow` contract holds every SecureX deal. As on Stellar,
the signer set is buyer, seller and SettlX, and money only moves on two of the three
signatures. After the deal's refund window SettlX's signature stops counting, so buyer
and seller can still refund or release between them without it; unlike the Soroban
escrow, the buyer has no refund they can take alone.

**Money in a deal.**
- When the buyer funds a deal, they send the price plus a **guaranty fund of 10%**.
- The **deal fee** comes out of that fund: 2% on a private deal, 1% on a public one,
  set by SettlX and fixed on each deal when it is created. It is paid when the deal
  is activated, after both buyer and seller have approved it.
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
recovery code once, to write down and keep outside the browser.

## Trade finance

Two features built on the SecureX path, both on the devnet since November 2026:
back-to-back deals, where a trader buys from a supplier and sells to an end buyer
with one escrow, and deal loans, where SettlX finances part of a buyer's deal from
its own money. Deal loans work through the deal addresses, the hot wallet and the
rails loop around the escrow, and change nothing in it. Back-to-back deals add one
thing to `DealEscrow` (since 2026-11-26): a per-deal **rider** that makes the escrow
pay the supplier's share of each released sale milestone to SettlX in the release
itself. The designs are in
`docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md`,
`docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md` (the rider,
which replaced the first design's split at collection) and
`docs/superpowers/specs/2026-11-24-deal-loans-design.md`. This section describes the
code as built, which departs from them in places (a loan is paid in after the buyer's
own part, not before it, for one).

### Back-to-back deals

The module is `services/deal-engine/src/b2b/` (routes in `b2b/routes.ts`; the
carve-out table and its checks in `b2b/carve-out.ts` and `b2b/rider.ts`; the
supplier's payment in `b2b/supplier-pay.ts`, wired in `b2b/supplier-pay-live.ts`; the
release watch in `b2b/unrecorded.ts`); migrations `0039_back_to_back.sql` and
`0042_b2b_carveout.sql`. The rider is `DealEscrow.setRider` in the chain repository
(`contracts/DealEscrow.sol`).

- *The trader.* A status on the customer (`customers.trader`) that only a SettlX
  operator grants or removes, with a passkey (step-up `admin-trader`), audited as
  `CUSTOMER_TRADER_CHANGED`. It needs approved KYC (`TRADER_KYC_REQUIRED`) and is not
  removed while a pair of the trader's is open (`TRADER_HAS_OPEN_PAIRS`). A trader
  passes the buyer and seller party checks of the deal routes on either side of a
  pair; the checks that compare the caller with the deal's buyer or seller are
  unchanged.
- *The pair.* The end buyer creates the **sale** deal with the trader as seller, as
  any deal. While the sale is PROPOSED, the trader buys for it
  (`POST /v1/deals/:id/purchase`): a **purchase** deal with the supplier, one amount
  per sale milestone, each above zero and at most the sale's tranche for that
  milestone, stored in `milestones.tranche_amount`. The purchase is always private
  (`privacy = 'SECURE'`), copies the sale's rail and currency, and has no fee, no
  escrow, no inspections and no deal addresses. `deal_links` joins the two
  (`LINKED`, then `ACTIVE`, then `CLOSED`; `CANCELLED` if undone before activation),
  and `deals.b2b_role` (`SALE`, `PURCHASE`) marks each side and outlives the link.
- *Acceptance.* The supplier accepts the purchase with where they are paid,
  recorded as `deal_links.supplier_channel`: `ACCOUNT` (a private supplier's SecureX
  account), `WALLET` (a public supplier's wallet, on the sale's chain for a public
  sale) or `WIRE` (a verified bank account in the currency, on a fiat sale). The
  trader accepts the sale only once the purchase is ACCEPTED
  (`B2B_PURCHASE_NOT_ACCEPTED`), on a private sale only with the return permit
  SettlX collects their deal address with (`B2B_RETURN_PERMIT_REQUIRED`), and only
  with their signature over the supplier's carve-out (`B2B_RIDER_SIGNATURE_REQUIRED`,
  below).
  Activating the sale (`FINALISE`) moves the purchase to ACTIVE and the link to
  ACTIVE in the same database transaction. Before that, the trader cancelling the
  purchase, or the sale being cancelled or sent back to DRAFT, cancels the purchase
  and undoes the link and the fee; a supplier who rejects sends the purchase back to
  DRAFT, for the trader to change the amounts or cancel.
- *The fee.* Linking sets `deals.b2b_fee_bps` on the sale to the setting
  `b2bFeeBps` (100, 1%, by default; the whole fee is capped at 10%) and adds it to the
  sale's `fee_bps`. The escrow takes the whole fee at activation out of the guaranty
  fund, like any deal fee, so the back-to-back part needs no new money path. The
  compliance record and the generated documents show the base fee and the
  back-to-back fee on separate lines.
- *The carve-out, signed once.* The supplier's share of a sale milestone is its
  **carve-out**: the purchase amount for that milestone. The trader approves the
  whole table with one EIP-712 signature when accepting the sale,
  `ApproveRider(dealId, payee, tableHash, nonce)`. `b2b/carve-out.ts riderTable`
  builds the table from the purchase milestones' `tranche_amount`, each converted to
  the deal token's base units exactly as the supplier's `DUE` row will be, keyed by
  the sale milestone's release nonce (`100 + seq`) in milestone order; the payee is
  SettlX's collection address, the SecureX hot wallet. Only the trader can fetch it
  (`GET /v1/deals/:id/securex/sign/rider`; `403` to anyone else, before anything is
  read). The browser signs only when the table hashes to the message's `tableHash`,
  its amounts are exactly the purchase amounts the trader is shown, the token's
  decimals are the ones it pins for the currency, the deal id and signing domain are
  the deal's, and, when the web build lists SettlX's collection addresses
  (`VITE_SETTLX_COLLECTION_ADDRESSES`), the payee is the one listed for that chain. No
  other signer in the app signs an `ApproveRider` message. The accept route checks
  the signature against the trader's key for the deal and keeps it
  (`riderAcceptGate`). The end buyer neither signs nor sees the table.
- *The rider, set before any money moves.* `SecurexSettlement.fund` first runs
  `ensureRider`: it rebuilds the table, checks the stored signature against it,
  reads `riderOf`, sends `setRider` when the escrow has none, and reads it back. A
  payee or table on the escrow other than the expected one stops the funding
  (`RiderMismatchError`, platform alarm `B2B_CARVEOUT_MISMATCH`); a rider set is
  logged `B2B_RIDER_SET`. Only then are the buyer's own part, a loan and the escrow's
  pull made, so a rider failure moves no money. Every engine path that funds or
  activates a linked sale runs it first: finalisation and cosign (through `fund`),
  the legacy inspection route (through `fund`), and the relay's activate route
  (`POST /v1/securex/deals/:dealId/activate`), which can meet an escrow funded
  outside the engine, since `DealEscrow.fund` is open to anyone holding the buyer's
  allowance. The escrow takes a rider only while the deal is Created or Funded. The
  one other way to make a linked sale Active is an on-chain `activate` by someone
  holding both activate signatures, which needs node access no party has.
- *Each release.* The release routes and signatures are unchanged: the escrow
  releases the sale tranche to the trader under the milestone's release nonce.
  Because that nonce carries a carve-out, the escrow pays the carve-out to the hot
  wallet and the rest to the trader's sale deal address, in the same transaction
  (`CarveOutPaid`, which names neither). It keeps the carve-outs of the milestones
  not yet released reserved, so no release to either party can reach them.
  Recording the release (`markMilestoneReleased`) writes, in the same database
  transaction, the supplier's `DUE` row in `b2b_supplier_payouts` and marks the
  matching purchase milestone RELEASED.
- *Paying the supplier.* `b2b/supplier-pay.ts` pays a `DUE` row right after the
  release is recorded, and on every rails pass for whatever is still `DUE`
  (`payDueSuppliers`). Its proof is the escrow's state, not its logs: the release
  nonce is spent, `carveOut` for that nonce equals the row's amount, and the rider's
  payee is the hot wallet. It then pays from the hot wallet by the supplier's
  channel: an account credit of kind `B2B_SUPPLIER` on the purchase (ledger ref
  `b2b:<row id>`, no transaction hash), a payout from the hot wallet to a public
  supplier's wallet, or a wire order with party `SUPPLIER`; the last two carry the
  reference `carveout:<escrowDealId>:<releaseNonce>`, and the unique `collect_ref`
  of withdrawals and wire orders makes a second write a no-op. Each row is paid in
  one database transaction on the locked link and row, still `DUE`: the row becomes
  `PAID` under that reference and its purchase milestone PAID, so the call after the
  release and the rails pass never both pay. A carve-out on chain that differs from
  the row is not paid and is alarmed once (`B2B_CARVEOUT_MISMATCH`); a row that
  fails on 20 passes in a row is alarmed once with its reason
  (`B2B_SUPPLIER_UNPAID`); each payment is logged `B2B_CARVE_OUT_PAID`. Nothing the
  supplier can read names the sale's release transaction.
- *The trader's share.* The sale's deal address now holds only the trader's money
  and is collected like any seller's: the account sweep credits it as `DEAL_RETURN`,
  the public pass queues the trader's payout, the fiat pass orders the trader's
  wire. The guards those passes have against a collection another deal holds stay,
  and so do the loan rules (only the buyer's returns repay a loan). Money events
  about the trader of a sale (payouts queued, blocked, retried or returned, wire
  orders, collection conflicts) go to the platform log, never to the sale's history,
  which the end buyer reads (`recordPartyMoneyAudit`).
- *Reconciliation.* The bridge map's "hot wallet equals accounts" check counts the
  `DUE` supplier rows of sales that are not fiat (`b2bSupplierDue`, shown as
  `b2bSupplierDueInHotWallet`): carve-outs the escrow paid into the hot wallet that
  no supplier was paid from yet.
- *What the trader cannot do.* Withdraw from the sale's deal address
  (`B2B_SALE_WITHDRAWAL_REFUSED`): the trader is paid by SettlX's collection, so
  that the trader's amounts never enter the sale's history, where tranche minus them
  would give the supplier's price. A purchase takes no deal key, deposit, permit or
  withdrawal (`B2B_PURCHASE_MANAGED`).
- *Disputes.* The trader disputes a purchase milestone through the usual dispute
  route. While it is DISPUTED, SettlX does not sign the matching sale release
  (`B2B_PURCHASE_DISPUTED`; the end buyer is told only `B2B_RELEASE_HELD`); the end
  buyer and the trader can still release together. A SettlX operator closes the
  dispute from the purchase (step-up `b2b-resolve`). No money moves on a purchase.
- *A release the database missed.* A crash between a release on chain and its
  bookkeeping leaves the carve-out in the hot wallet with no `DUE` row. Each pass,
  `b2b/unrecorded.ts` reads the release nonce of every sale milestone not recorded
  as RELEASED, for each sale whose link is ACTIVE or CLOSED (a release can land just
  before a refund); one spent but unrecorded for 20 passes raises
  `B2B_RELEASE_UNRECORDED` once. A sale that has ended (refunded, completed,
  cancelled) is read until one pass finds nothing unrecorded, then not again until
  a restart. A SettlX operator answers the alarm from the sale's page
  (`record-release`, step-up `b2b-record-release`) once the chain shows that
  milestone's release nonce spent and the transaction named is that milestone's
  release, mined by the escrow with its `Released` log; recording it also pays the
  supplier.
- *Signing the carve-out again.* An accepted sale cannot be accepted again. When
  the table at funding no longer matches the trader's signature (the hot wallet or
  the escrow changed since acceptance, or an acceptance failed after the signature
  was kept), the funding is refused with a message asking the trader to sign again
  on the sale's page: `POST /v1/deals/:id/rider`, the trader only, the sale ACCEPTED
  and not funded, its link LINKED, checked exactly as at acceptance, audited
  `B2B_RIDER_RESIGNED` on the platform log. A new signature does not cure a token
  whose decimals no longer match the supplier rows' (the table cannot be built:
  cancelling the sale is the exit), nor a rider already on the escrow that differs
  (the escrow takes one rider: SettlX must settle it).
- *Limits.* (1) Until SettlX's collection address on each chain is published and
  pinned in the web build (`VITE_SETTLX_COLLECTION_ADDRESSES`, unset on the devnet),
  the trader's browser checks every amount but takes the payee from SettlX's own
  answer. (2) The payee is the hot wallet as it was at acceptance and funding.
  Rotating the hot wallet before funding makes the funding refuse until the trader
  signs again. Rotating it after funding sends that sale's later carve-outs to the
  old address, its supplier rows stay `DUE` (a mismatch), and no operator route
  pays them yet (`Mainnet-Readiness.md` D12). So the runbook keeps the old key until
  every rider naming it is settled or refunded (`docs/runbooks/reserve-custody.md`
  §9.21). (3) The rider protects released money only: a refund returns every
  unreleased carve-out to the end buyer, and the supplier is not paid for those
  milestones.
- *Closing and erasure.* The purchase COMPLETES, and the link CLOSES, once the sale
  is COMPLETED and every supplier row is PAID. A refunded sale marks the purchase's
  unreleased milestones REFUNDED, the purchase REFUNDED and the link CLOSED; rows
  already `DUE` are still paid. The erase pass first repairs half-closed pairs (a
  refunded sale's purchase is closed, a cancelled sale's purchase cancelled, a
  completed sale's paid purchase completed), then erases a closed purchase on its own
  branch (compliance record first) once nothing is due or moving for the supplier
  and no release of its sale is on chain unrecorded (one read of the sale's release
  nonces, failing closed). The sale is erased only after its purchase. `eraseDeal`
  deletes the link and the supplier payouts; the escrow's `purge` erases the rider
  with the deal's other amounts.

### Deal loans

The module is `services/deal-engine/src/loans/` (routes in `loans/routes.ts`, the
pass in `loans/tick.ts`); migrations `0040_deal_loans.sql` and
`0041_deal_fund_transfer.sql`.

- *The lender wallet.* SettlX's own capital on SecureX, with its own key
  (`SECUREX_LENDER_KEY`). Without it, or when it is the hot wallet's key, lending is
  off and the routes that ask for, offer, accept or repay a loan answer
  `LENDING_DISABLED`: the hot
  wallet holds exactly the client balances and is never lent. The key is never
  rotated while a loan is paid out and not seen delivered (the runbook note in
  `loans/lender-wallet.ts`).
- *Data.* `deal_loans` (one live loan per deal; the operator's note sealed under the
  borrower's key) and `loan_repayments` (interest part, principal part, what came in
  beyond the loan as `excess`, the source, and the hot wallet's transfer to the
  lender). `deposit_intents.loan_id` marks a deposit that repays a loan. Ledger kind
  `LOAN_REPAY`. Settings `loanMaxPct` (8000 bps, 80% of the price) and
  `loanMaxTermDays` (365).
- *The decision.* Crypto deals on SecureX only, while the deal is DRAFT, PROPOSED or
  ACCEPTED and its funding has not begun; never a back-to-back purchase. The buyer
  asks for an amount and a term; a SettlX operator offers a principal, a yearly rate
  in basis points and a term, or declines, with a passkey; the buyer accepts the
  terms they read, with a passkey, under the deal row's lock. Interest is simple,
  actual/365, on the principal unpaid, rounded down; a repayment pays interest first.
- *What the buyer brings.* Once a loan is ACCEPTED, every figure of what the buyer
  must bring subtracts the principal not paid in yet (`accountStillShort`, the
  deposit amount, `buyerTotalDue` on the deal page).
- *Disbursement,* inside `SecurexSettlement.fund`. The buyer's own part comes first
  (from the account, or the deposit on a public deal). The loan is paid in last,
  just before the escrow pulls the funding, and only for what the deal address still
  lacks: nothing short cancels it as not needed, less than the principal short
  writes the principal down first (`LOAN_PRINCIPAL_REDUCED`). The loan is claimed
  ACCEPTED to DISBURSED, its transfer's hash and nonce written down before it is
  broadcast, and a retry reads that transfer's receipt before sending anything. The
  balance is read again before the pull. The buyer's approval of finalisation is
  refused while the lender wallet cannot pay (`LOAN_LENDER_SHORT`), and needs at
  least 15 minutes left on the funding permit; the funding needs 10. The hot
  wallet's transfer for the buyer's own part is also written on its `DEAL_FUND`
  entry before it is broadcast (`account_entries.tx_nonce`).
- *Delivery.* Once the loan's own transfer is read paying the buyer's deal address,
  `deal_loans.delivered_at` is written, never cleared. Money returning from the deal
  repays the loan only once it is delivered, and waits uncredited until then; a
  repayment by hand or by deposit is refused before (`LOAN_NOT_DELIVERED`).
- *Repayment.* Automatic, and on the buyer's side only: in `accountsTick`, a `DEAL_RETURN` credit of the financed deal to its buyer is
  debited `LOAN_REPAY` in the same transaction for what is owed; in
  `publicPayoutsTick`, a public buyer's collected refund goes to the lender for what
  is owed and only the rest to the buyer. Never the seller's money, nor a trader's or
  supplier's share. By hand from the account (step-up `loan-repay`). By deposit,
  minted on SecureX straight to the lender wallet, after the buyer is screened
  against the sanctions lists; what it brings beyond the loan is recorded as excess
  for an operator to return.
- *The loans pass* (`loansTick`, in each rails pass): hourly it marks loans past their
  due date OVERDUE (also run when an operator opens the queue); it cancels loans their
  deal left behind; it closes a paid-out loan whose transfer is proven never to land
  on a deal that moved on, but only one with no repayment on it (otherwise it writes
  `LOAN_UNDELIVERED_WITH_REPAYMENTS` for an operator); it records deposits minted to
  the lender; and it moves each repayment from the hot wallet to the lender wallet,
  written down before it is broadcast.
- *Reconciliation.* The bridge map's "hot wallet equals accounts" check also counts
  repayments not yet moved to the lender and returns waiting on an undelivered
  loan; the map shows the lender wallet. A public financed deal's reserve on its
  chain counts the principal as funding and its `PUBLIC_RETURN` repayments as paid
  out.
- *Erasure.* The eraser waits while a deal's loan is ACCEPTED. Erasure keeps the loan
  and its repayments, pointing at the blanked deal row. The compliance record carries
  the loan as it stood at erasure and is not refreshed afterwards; later repayments
  are in `loan_repayments` and the platform log. Loan audit events are written to the
  platform log, never the deal's, since the deal's log is erased with it.

## Inviting a counterparty by email

A buyer or a trader can name a counterparty who has no SettlX account by typing their
email address. SettlX emails them an invitation; they register from the link, are
signed in at once, and find the deal that was created for them waiting. The design is
`docs/superpowers/specs/2026-11-26-invite-by-email-design.md`; the code is
`services/deal-engine/src/counterparties/` (the rules in `invites.ts`, the routes in
`routes.ts`), `src/mail/` (sender, outbox, pass, template) and the invitation methods
of `deal.repository.ts`; migration `0043_invite_by_email.sql`. The devnet scenario is
`src/e2e-invites.ts`.

- *The flow.* Typing an address in the counterparty picker calls
  `POST /v1/counterparties/lookup`: a contact the inviter already sees is offered for
  selection, an unknown address is `invitable`, anything else is
  `COUNTERPARTY_NOT_INVITABLE`. `POST /v1/counterparties/invite` then provisions the
  invitee's wallet, creates their contact (so a deal can name them at once) and a
  single-use invitation valid 7 days. The deal is created as for any counterparty and
  waits for them. The invitee opens the link; the register page shows who invited
  them, their role and the deal reference (`POST /v1/counterparties/invite/view`);
  `POST /v1/counterparties/accept` sets their password and rails, opens the account
  with the invited role as its party (public mode) and answers with the same session
  as self-registration, plus the `dealId` of the latest deal naming them.
- *When the email goes.* A plain public seller's invitation is emailed when the first
  deal naming them is created, with that deal's reference (the hook is in
  `DealRepository.create`; the back-to-back purchase and the SecureX relay opt out of
  it and queue the email after their own last step that can fail). A later deal sends
  nothing more. An invitation no deal can name before the invitee registers is emailed
  at once, without a reference: a trader's end buyer (role BUYER), and a secure
  inviter's seller (whose deal waits as `SECURE_PENDING_FOR_SELLER`). A resend, or a
  re-invite of the same address by the same inviter, is emailed at once, naming the
  stored reference, else the latest live deal between the two, else none.
- *The outbox.* Email is never sent inline. It is queued in `outbound_emails`,
  deduplicated by key (`invite:<invitation id>:<resend count>`), and a pass every 15
  seconds claims each due row (SENDING, leased 10 minutes) and sends it. A failure is
  retried after 1 minute, 5 minutes, 30 minutes, 2 hours and then every 6 hours; after
  the 8th failure the row is DEAD and `EMAIL_FAILED` goes to the platform log (outbox
  id, kind, attempts, the error with anything address-shaped removed). The outbox id
  is Resend's `Idempotency-Key`, so a reclaimed row is not delivered twice. The pass
  is not locked across processes: one engine process is assumed, as for the other
  passes.
- *Transports.* `MAIL_TRANSPORT=capture` (the devnet) posts nothing: the outbox row is
  the capture, marked SENT and kept readable for the e2e scripts (`readCaptured`).
  Otherwise `RESEND_API_KEY` sends through Resend's HTTPS API from `MAIL_FROM`
  (default `SettlX <no-reply@settlx.co>`), and a SENT row's address, subject and
  bodies are replaced by sealed empty strings. With neither, the engine runs and the
  queue waits.
- *Sealed storage.* The outbox row's address, subject and bodies are sealed like other
  personal data (global scope). The invitation row (`seller_invites`) keeps the
  address sealed under the invitee's key and found by its blind index, the deal
  reference sealed, and its role, status, resend count and send times in the clear.
- *The token.* 24 random bytes. At rest it is only an HMAC digest (`token_digest`),
  plus a sealed copy (`mail_token`) kept only until its email is queued: it is blanked
  when the email is queued, when the invitation is accepted, and by a sweep with every
  outbox pass for any invitation that ended. A new token (a resend) replaces the
  digest, which voids the old link. The link is `APP_ORIGIN/register#token=…`: the
  token is in the fragment, which a browser never sends to a server, so no web or
  engine access log holds it. The register page reads it, drops it from the address
  bar, and sends it to the engine only in a POST body (view and accept). The engine's
  request log, and its 404 handler, write any path segment after `/invite/` and any
  `token` query parameter as `[redacted]`. No reply to the inviter carries the link;
  only under capture do the invite and resend replies add it, as `devLink`.
- *Limits.* At most 20 invitations created per inviter in a rolling 24 hours
  (`INVITE_RATE_LIMITED`), counted under a per-inviter lock before anything about the
  address is read. A resend at most once per 24 hours (`INVITE_RESEND_TOO_SOON`) and
  3 times in all (`INVITE_RESEND_LIMIT`), each one extending the expiry to 7 days from
  then. Request limits: lookup 30 per 15 minutes per user; the invite route and its
  alias one shared budget of 20 per 15 minutes per user; resend 20 per 15 minutes per
  user; the view 30 per 15 minutes per IP; accept 5 an hour per IP, as
  self-registration.
- *Roles.* Whoever acts as a buyer (a buyer, or a trader on a purchase) may invite a
  SELLER; only a trader may invite a BUYER, their end buyer
  (`ONLY_TRADERS_INVITE_BUYERS`). Trader status on an invitee is still granted by an
  operator. `POST /v1/sellers/invite` and `POST /v1/sellers/register` remain as aliases
  for a seller's invitation.
- *What an inviter sees.* Their invitee's contact (`registered: false`) and, for their
  own invitees only, the invitation's state: PENDING or EXPIRED, resends left, and when
  the next resend is allowed (on the deal view as `counterpartyInvite`, and in the
  contact book). Never the link or the token, and nothing of another inviter's
  invitation. An address that is an operator, a customer the inviter cannot see, the
  inviter themself, or another inviter's invitation gets the one identical
  `COUNTERPARTY_NOT_INVITABLE` reply, and the lookup does the same reads in the same
  order on every branch, so neither the answer nor its timing tells them apart. The
  invitee, holding the token, sees only their own address, the inviter's display name,
  the role and the deal reference; the email names no amount, goods or terms.
- *Audit.* `COUNTERPARTY_INVITED`, `COUNTERPARTY_INVITE_RESENT` and
  `COUNTERPARTY_REGISTERED` in the platform log carry the inviter, the invitee's user
  id and the email's blind index, never the address.
- *Contact names.* Contact names are no longer unique (two invitees may bear the same
  name): the unique index on `contacts.name_bidx` became a plain index. The operator's
  create-person route and the `create-account` CLI still refuse an ambiguous name.

## The Bitcoin rail

Bitcoin comes in and goes out the way Stellar and the EVM chains do: a deposit to a
fresh address, the 0.2% fee, a one-for-one mint on SecureX, and a withdrawal that burns
and pays out on Bitcoin. SecureX stays the private ledger; Bitcoin is used only at the
edges. The design is `docs/superpowers/specs/2026-11-27-bitcoin-rail-design.md`; the
code is `services/deal-engine/src/rails/bitcoin/`, `rails/rail.ts` and
`packages/shared/src/bitcoin.ts`; the tables are in migration `0045_bitcoin_rail.sql`.

**Status, 2026-11-27.** Built and reviewed on the branch `bitcoin-rail`, deployed
nowhere: the rail interface, chain access and derivation, deposits and sweeps,
withdrawals and the payment record, the adapter with the reserve report, the rails map
and the operator routes, and a run of the stores against a real Postgres. Not built:
the web app, a devnet run, the Phase B vaults, and BTC as an account currency. The rail
has since been run whole on regtest, public BTC deals included
(`services/deal-engine/e2e/README.md`). **Phase A is a treasury hot wallet held by the engine, for
test networks only; the engine refuses `RAILS_BITCOIN_NETWORK=bitcoin`.** What stands
between this and mainnet is `docs/Mainnet-Readiness.md`, section H.

- *BTC stays BTC.* The platform keeps no price for BTC and never converts it. A deposit
  mints the mBTC mirror (`SECUREX_BTC_TOKEN`, deployed by `npm run btc:token`, its
  address recorded in the environment and an audit row), a withdrawal burns it. No
  Bitcoin deposit is ever minted in the USD mirror: the rail stays off without a valid,
  different `SECUREX_BTC_TOKEN` that carries 6 decimals and that the Issuer can mint.
- *On, or off and loud.* Before the engine listens, and every minute until it holds,
  `boot.ts` checks the rail's settings, its token on SecureX, and that the seed derives the
  newest address on record. Anything missing or wrong keeps the rail off: BTC is offered to
  nobody, a BTC deal is left alone, the reason is an error-level message repeated every 15
  minutes, and the other rails run. Only `RAILS_BITCOIN_NETWORK=bitcoin` stops the engine.
  How to turn it on, stop it and answer its alarms is `docs/runbooks/bitcoin-rail.md`.
- *The mirror and the rounding.* mBTC has 6 decimals like every mirror, so one mirror
  unit is 100 satoshis. What comes in is rounded down to 100 satoshis (the rest stays
  where it landed, like a fee) and the 0.2% is then taken on the mirror amount,
  truncated: the Stellar order, not the EVM escrow's (`rails/bitcoin/fees.ts`). A
  deposit's quote is therefore `btcDepositSats`, never `depositGrossOn`, which can be one
  unit off here. A payment netting no unit (under 100 satoshis) is `DUST`: recorded, not
  minted.
- *The origin.* The Issuer keeps backing per origin. Bitcoin's is
  `keccak256("bitcoin:<network>:<genesis hash>")`, so regtest and testnet never share a
  backing bucket and a chain that took another's name would not share its either. The
  Issuer needed no change: it takes any non-zero `bytes32`. The networks are
  `bitcoin`, `bitcoin-testnet` (the classic testnet) and `bitcoin-regtest`, with their
  genesis hashes pinned in `packages/shared/src/bitcoin.ts`.

### The rail interface

`rails/rail.ts` is what a rail is to the rest of the engine: a `RailAdapter` per kind
(`stellar`, `evm`, `bitcoin`) in a registry (`registerRail`, `railFor`, `knownRail`,
`configuredRail`, `availableRailAdapters`, `railAdaptersOf(currency)`), so the routes ask
the adapter of a network instead of branching on its kind. An adapter answers its label,
block time, asset code, origin, token units, hot balance, per-payment cap, destination
check, permanent-error check, `describe` and `view`, `openDeposit`, `devnetDeposit`,
`prepareWithdrawal`, `publicRedemption` and `findPayment`. Two members are optional and
only Bitcoin has them: `currency` (absent means the deployment's USD mirror) and
`mirrorToken()`. `availableRails()` lists the USD-currency rails only, and every account,
loan and secure-withdrawal route reads it; a deal's rails come from its currency
(`dealRails`), so **only a public deal in BTC reaches Bitcoin, and it reaches nothing
else** (`rails/deal-rail.ts` for its deposits). `runningRails()`
lists every rail and feeds the operator views. `modes.ts`, `public-payouts.ts` and the
per-kind tick wiring in `runtime.ts` still branch on the kind.

### What is in `rails/bitcoin/`

| File | What it does |
|---|---|
| `config.ts` | Reads `RAILS_BITCOIN_*` (network, Esplora URLs, the seed, the treasury key, confirmations, the treasury ceiling in satoshis). Null while incomplete; a value set but wrong throws, naming the variable and never its value. `MAINNET_ENABLED = false` makes `bitcoin` throw. |
| `address.ts` | Validates an address for a network: P2PKH, P2SH, P2WPKH, P2WSH, P2TR, with the bech32 and bech32m rules, the network's prefix, and the pay-to-anchor output refused. |
| `derive.ts` | The deposit addresses (below) and the key that spends one. |
| `esplora.ts` | The Esplora client: several base URLs tried in order, structural validation of every answer, `tip`, `addressTxs`, `tx`, `txAnywhere`, `outspend`, `utxos`, `blockHash`, `feeEstimates`, `broadcast`. Errors name hosts only. |
| `fees.ts` | Satoshis to mirror units, the deposit split and quote, the BIP-21 request. Integer arithmetic only. |
| `open-deposit.ts` | Opens a deposit: reserves an address under a UNIQUE constraint, retrying the next draw on a collision, and returns the address, origin, quote and BIP-21 request. |
| `deposits.ts` | The credit pass: finds payments, holds them to N confirmations, mints, flags reorgs. |
| `sweep.ts` | Sweeps credited deposits into the treasury, one open sweep per network; the operator's sweep abandon. |
| `payments.ts` | Withdrawals: the quote, the payment record and its state machine, the replacement by fee, the watch, the abandons, the dependencies of the withdrawal runner. |
| `store.ts` | The Drizzle stores behind all three. |
| `tick.ts` | One pass: check every Esplora URL, then credit, sweep, pay and watch under one lock. `bitcoinRuntime` is the boot check. |
| `alarms.ts` | Per-key rate limits for alerts and consecutive-failure counts. |
| `adapter.ts` | `BitcoinAdapter`, one per network, registered in `rail-of.ts`. |
| `operator.ts` | The three operator actions, and what the payment watch writes back to a withdrawal row. |
| `reserve.ts` | The reserve report and the map entry of a Bitcoin rail. |
| `mirror.ts`, `deploy-mirror.ts` | Where the mBTC token is recorded and the script that deploys it. |

Tables (0045): `bitcoin_deposit_addresses`, `bitcoin_deposit_credits`, `bitcoin_sweeps`,
`bitcoin_payments`, `bitcoin_payment_claims`; the pass's cursor is a `rail_cursors` row.
A credit is also a `rail_deposit_credits` row, as on the other rails.

### A deposit

- *The address.* One Taproot address per deposit (BIP-86, key-path spend), derived from
  the seed at `m/86'/coin'/0'/0/index` (coin 0 on mainnet, 1 on test networks). The
  index is the first 31 bits of HKDF-SHA256 of the deposit id, with the seed as key
  material and a salt, over an `info` that carries a version tag, the id's length, the id
  and the attempt number. The encoding is versioned and **must never change** once an
  address exists: the address is re-derived from it, and `derive.test.ts` pins values.
  No per-deposit secret is stored. Two deposits can draw the same index (about 54,600
  deposits for even odds), so the address and the index are stored under UNIQUE
  constraints and a collision draws the next attempt, up to 8; the stored attempt
  re-derives the key. A colliding address is never shown to anyone.
- *Attribution.* By the address paid, matched on the output's script, never on the
  explorer's address string. Each output is a payment of its own, keyed by
  `keccak256("settlx-bitcoin-deposit:" + origin + ":" + txid + ":" + vout)`; the Issuer
  mints once per reference and the credit row is unique on it.
- *Crediting.* A payment is credited when its transaction is N blocks deep in the best
  chain (N: 1 regtest, 2 testnet, 6 mainnet by default); one in the mempool never is,
  so a transaction replaced by fee before it is mined is simply not credited. The pass
  mints the net, to the intent's recipient, in mBTC through `sx.withToken(mirrorToken)`,
  then writes the `rail_deposit_credits` row.

```mermaid
stateDiagram-v2
    [*] --> PENDING: payment seen
    PENDING --> HELD: N deep, treasury ceiling reached
    PENDING --> DUST: N deep, nets no unit
    PENDING --> EXPIRED_INTENT: N deep, intent expired or unknown
    PENDING --> MINTING: N deep
    HELD --> MINTING: room under the ceiling
    MINTING --> CREDITED: minted, credit row written
    CREDITED --> REORGED_AFTER_CREDIT: left the best chain
    REORGED_AFTER_CREDIT --> CREDITED: N deep again, never minted again
```

*Deposit states.* A payment that leaves the chain before it is minted is un-pended (its
row is deleted) only when the tip has moved N blocks and two reads agree it is gone: a
lagging or failing backend decides nothing. `MINTING` is written before the mint, so a
crash re-mints under the same reference, which the Issuer refuses, and a `MINTING` row
is never deleted. `EXPIRED_INTENT` (an address with no live intent, or a payment first
seen more than 30 days after its deposit opened) is alerted, never minted, never
deleted. `HELD` waits for room under `RAILS_BITCOIN_MAX_TREASURY`.

- *The sweep.* A credited deposit's output is swept into the treasury address (the
  treasury key's key-path Taproot address) in one batched transaction, signed with each
  deposit's derived key and paid by the platform. The sweep record is written before the
  broadcast (`PLANNED`, `BROADCAST`, `CONFIRMED`, and `ABANDONED` by an operator); at most
  one sweep is open per network, enforced by a partial unique index, and an open sweep is
  only ever sent again as recorded, never rebuilt. A confirmed one is read again for 2 x N
  blocks: gone from the chain, it is raised and sent again as recorded. A deposit whose
  index does not derive its address is left out and raised, and the others are swept.

### A withdrawal

Bitcoin has neither a Stellar memo nor an EVM `paid(ref)`, so the engine keeps its own
record. The withdrawal runner is the one the other rails use; only its payment differs.

- *The quote.* At the request the adapter validates the address, asks `quoteMinerFee`
  for the miner fee (the 3-block estimate, 150% of it, two assumed inputs, rounded up to
  a mirror unit; refused above 100 sat/vB or with no estimate), and refuses an output
  under the payee type's dust limit, the treasury, or one of our own deposit addresses.
  The row is written with `fee` = the 0.2% plus the miner fee and `net` = gross less
  `fee` (`bitcoinWithdrawalSplit`), and the request answers with `quotes`. The payee
  receives exactly `net` x 100 satoshis; the miner fee is only a ceiling on what the
  payment may spend, and what is not spent stays in the treasury as change. A row
  written without the quote is refused for good by the payer after its burn.
- *Ready before the burn.* Nothing of a payout is burned until the treasury's outputs, N
  deep and unclaimed, can pay it within its quote and what the platform may add to it (below).
  Until then it waits as `REQUESTED`.
- *The burn.* The runner burns the gross from the hot wallet in mBTC
  (`redeemWithPermit` through `sx.withToken(mirrorToken)`); a public payout first has the
  Issuer approved on the mBTC token. The row is `PAID` once a node has the payment
  (`BROADCAST`), not once it confirms: the payment record is the truth, and the watch
  moves the row on if a replacement or a late confirmation changes the txid.
- *The record.* A `bitcoin_payments` row, unique on the redemption reference, with a
  `bitcoin_payment_claims` row per treasury output it spends (unique per outpoint,
  written in the same database transaction). Every write is a compare-and-set on the
  state and a version.

```mermaid
stateDiagram-v2
    [*] --> PLANNED: outputs claimed, nothing signed
    PLANNED --> SIGNED: signed bytes and txid written
    SIGNED --> BROADCAST: a node has it
    BROADCAST --> CONFIRMED: a version N deep
    CONFIRMED --> REORGED_AFTER_PAY: no version in the best chain
    REORGED_AFTER_PAY --> CONFIRMED: a version N deep again
    PLANNED --> ABANDONED: operator, nothing signed
    SIGNED --> ABANDONED_CONFLICTED: operator, input spent elsewhere N deep
    BROADCAST --> ABANDONED_CONFLICTED: operator, input spent elsewhere N deep
    ABANDONED --> PLANNED: retry
    ABANDONED_CONFLICTED --> PLANNED: retry
```

*The payment record.* The txid is written before any broadcast. A retry first looks the txid up on the chain,
and "already in the mempool" counts as success; only a stored `SIGNED` transaction is
ever sent, so a payment is never rebuilt while a signed one may be in a mempool. A
payment unconfirmed for 30 minutes is replaced by fee (BIP125): the replacement spends
exactly the same inputs in the same order to the same payee for the same amount, takes
its higher fee from the change, up to the quoted ceiling and 5 replacements, and the
record keeps every version's txid so any of them confirming is the payment. Only
treasury outputs N deep are spent, never an unconfirmed change, and a payment takes at
most 20 of them. `findPayment` answers the txid once a version is N deep, null only
when no payment can ever pay the row (no record, `ABANDONED`, `ABANDONED_CONFLICTED`),
and **throws** while one is planned, signed or shallow: a null would let a stuck row be
returned to the ledger while its payment can still confirm, a double pay.
`ABANDONED_CONFLICTED` needs the chain's proof: every version unknown to every backend
and an input spent N deep, in a block on the best chain, by another transaction.

- *The treasury needs a float.* A payout waits until treasury outputs N deep cover its net,
  its miner fee and one dust output. Nothing refills this rail, and the 0.2% kept of a small
  deposit does not cover its sweep and that change: a payout the treasury cannot pay
  whatever confirms, credited deposits not swept yet included, is raised at error level
  (`raiseTreasuryShort`) until someone sends it bitcoin.
- *Many small outputs.* A quote assumes two treasury outputs. A payout that needs so many
  that its quote is under the relay floor is paid all the same: the platform adds to the
  quote, at most `RAILS_BITCOIN_MAX_PLATFORM_FEE` satoshis (2 000 unless set, never above
  100 000), and the payee still gets the row's `net`. The allowance is on the payment
  (`platform_fee_sats`), each use is raised, and the reserve report counts what was paid
  (`platformFeeSats`). One that even this does not cover, or that needs more than 20
  outputs, is not started, nothing of it is burned, and that is raised. Consolidating the
  treasury is still to be built.
- *A Bitcoin payout is never returned to the ledger.* There is no BTC ledger, and the
  return would re-mint in the USD mirror, so a STUCK Bitcoin payout is retried (an
  operator can first abandon its payment) and `returnStuckPayout` refuses it.

### A public deal in BTC

A BTC deal settles in mBTC on SecureX (`dealToken`: the mirror of the Bitcoin rail of the
deal's own chain) and is paid out by the same pass as a USD one, `publicPayoutsTick`, in
its own token.

- *In the deal's token.* The balances, the party's permit, the collection into the hot
  wallet and its log are read and made in mBTC (`publicPayoutDeps` `inDealToken`), with
  the hot wallet's one key and nonce counter. The platform's fee is taken by the escrow
  from the guaranty fund, in mBTC, to SettlX's seat. Loans are never asked: they are in USD.
- *Held, never failed.* A payout that does not cover the miner fee quoted now and the dust
  limit, or for which no fee can be quoted, stays on the deal address, is tried again every
  pass and is raised at error level at most once an hour. One whose fee rises between the
  collection and its row waits in the hot wallet the same way. A deal whose rail is off
  (`CURRENCY_TOKEN_MISSING`), or whose currency and chain disagree, is left alone, and the
  pass goes on.
- *Amounts that can be paid.* The escrow takes the platform fee out of the guaranty fund and
  returns the rest to the buyer at the end, so at creation the rest must be zero or enough
  for Bitcoin to carry to their wallet (`refundsTooSmall`); at acceptance so must the
  smallest tranche and the smallest refund, and the rest of the fund again, since a miner
  fee can rise in between (`acceptTooSmall`); and a deposit that does not complete the
  funding must be worth returning (`partDepositTooSmall`). All are `409 BTC_AMOUNT_TOO_SMALL` with the figures.
  Nothing else takes from the fund: inspections and top-ups refuse a BTC deal, as loans and
  back-to-back do (`CURRENCY_NOT_SUPPORTED`).
- *Closed late.* A row is `PAID` at its broadcast, so a BTC deal's addresses close only once
  every payout is `CONFIRMED`, and the buyer's only once no Bitcoin deposit of the deal can
  still be minted to it (31 days after the last was opened, or later with a payment not
  final). A deposit being opened and that address closing lock the same row, so one always
  sees the other.
- *Sums.* Every sum of base units names its mirror (`rails/mirror-currency.ts`): the public
  payouts in the hot wallet and the public reserve answer a USD figure without any Bitcoin
  row, and a BTC figure of their own; the loan deposits and the back-to-back carve-outs
  leave Bitcoin out. The rails map and the treasury overview show the mBTC in the escrow,
  the hot wallet and the deal addresses beside the USD figures, never added.

### Reorgs and finality

A reorg is never reversed automatically. Before a deposit is minted it is simply
un-pended. After, `REORGED_AFTER_CREDIT` is alerted at error level and nothing is burned
or reversed: the loss is the platform's, which is why N is not small on mainnet. A
confirmed payout that leaves the best chain is `REORGED_AFTER_PAY`: alerted, nothing
rebuilt, the recorded bytes sent again, `CONFIRMED` once a version is N deep. Credited
deposits and confirmed payouts are re-read for 2 x N blocks. Alerts go to the engine's
error log, rate-limited per key to one every 15 minutes; nothing pages on them yet.

### The pass lock and the cadence

The rails loop runs every 15 seconds. The Bitcoin pass first asks every Esplora URL for
the network's genesis block and uses only those that answer it (none left: nothing is
credited, swept or paid), then takes a Postgres session advisory lock of its own
(`rails-bitcoin-deposits:<network>`) and, under it, credits, sweeps, runs the
withdrawals and watches the payments; the sweep and the payouts are skipped while the
explorer's tip is behind the previous pass's. The operator's abandons take the same lock and answer
`BITCOIN_PASS_RUNNING` rather than wait. A pass reads the addresses opened in the last
30 days, those with a payment not final, and the older ones round-robin, within a budget
of 150 reads or 5 seconds, so its reads cannot hold up the others; an explorer that hangs still does, about 10 seconds a
pass for each URL. Each step (deposits, sweep, withdrawals, the payment watch) fails on its
own, and one that fails three passes in a row is raised.

### Custody, the reports and the operators

Phase A custody is one treasury key and one deposit seed, both read through the secrets
provider. The reserve report and the rails map show the whole treasury as `atRisk` with
`protected: false`; the rail is a report, not a `ReserveDriver`, so it does not feed the
vault planning. Three operator routes (abandon a sweep, an unsigned payment or a
conflicted payment) change records only, under operator auth and a passkey step-up bound
to what they give up. BTC is reserved in the fiat currency routes: it cannot be listed, moved or removed
as a fiat currency.

### What is deliberately not built

- Phase B custody: Taproot two-of-three vaults, the co-signer's Bitcoin signer, listed
  destinations, the reserve driver's full cycle, the monitor's paging.
- Mainnet: the switch is off, and the mainnet-only rules (https Esplora URLs, a required
  treasury ceiling) wait behind it.
- BTC as an account currency: no account or loan route offers a Bitcoin rail and there is
  no BTC ledger. A public deal can be in BTC (above); a secure one cannot
  (`docs/superpowers/plans/2026-11-27-bitcoin-rail-btc-currency-followup.md`).
- A node of our own, a cross-check of backends, price conversion and hedging, Lightning,
  Liquid, a Bitcoin escrow, `testnet4` and `signet`.
- The web app and the devnet run.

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
| Soroban: rolling timelock + absolute lifetime cap + permissionless refund | Built + tested |
| Buffer held inside the escrow contract | Built |
| Same-currency release (1 sig rejected, 2 accepted) | Verified on chain |
| Cross-currency EURC to USDC path payment | Verified on chain |
| End-to-end orchestration (deal to on-chain release) | Verified |
| HTTP API (Fastify) over the full lifecycle | Built + verified |
| MFA / WebAuthn / step-up on money-moving operations | Built + tested |
| Encryption at rest for sensitive columns | Built + verified |
| Delubac approves nothing; its bank desk confirms arrivals and sends wires for its currencies | Built + tested |
| SecureX private chain + single `DealEscrow`, 2-of-3 | Built + verified on devnet |
| SecureX guaranty fund (10%), deal fee at activation, buyer-approved costs | Built + verified on devnet |
| Public and private modes: user mode, deal stamp, matching rules, *Privé* badge | Built on devnet |
| Deal fees as admin settings (2% private, 1% public) | Built |
| Public crypto deals: funded on the deal's chain, money set aside there, automatic payouts and refunds to stamped wallets | Built + verified end to end on Sepolia and Stellar testnet |
| Public fiat deals: mirror token per currency, arrivals confirmed by the bank's own operators, wire orders out, backing check | Built + verified end to end on devnet |
| SecureX metadata-free events, one address per deal, purge | Built + tested |
| SecureX on/off-chain bridge at 0.2% each way | Built + verified on devnet |
| Company SecureX accounts: bring in from any rail, deals funded from the account, payouts returned to it, take out split over up to ten wallets | Built on devnet (October 2026) |
| Global bridge map and reconciliation checks (operators) | Built on devnet (October 2026) |
| Cash into and out of the account | Waiting for the bank's API |
| Browser key vault opened by passkey | Built |
| Compliance record per deal: own key, reason + passkey to open, access log, retention then destruction | Built + verified on devnet |
| Sanctions re-screening of both parties before funding; HS code and countries required | Built |
| SecureX ledger readable by the platform alone (no public RPC) | Built + verified on devnet |
| Erasure of closed private deals' commercial content | Built, on where compliance records are kept |
| KYC in house, checked on the server: document OCR and check digits, selfie liveness and face match, sanctions lists | Built |
| KYB: company documents, beneficial owners and directors (each identified and screened), registry check (GLEIF, SIRENE, Companies House); PEP screening (OpenSanctions) | Built on devnet (October 2026) |
| Inspections ordered through Outspection, carried by SettlX's operator; fees charged from the guaranty fund | Built on devnet; the API integration with Outspection is open |
| Back-to-back deals: trader status, private purchase deal linked to the sale, the supplier's share of each release paid by the escrow to SettlX for the supplier (the rider), 1% back-to-back fee | Built + verified end to end on devnet (November 2026; the rider since 2026-11-26) |
| Deal loans from SettlX's lender wallet: crypto deals on SecureX only, operator's offer, paid in at funding, repaid first from the deal's returns | Built + verified end to end on devnet (November 2026); fiat loans out of scope |
| Inviting a counterparty by email: lookup, invitation of a seller or (by a trader) an end buyer, emailed through an outbox via Resend, a register link that signs the invitee in, resend | Built (November 2026); devnet scenario `e2e-invites.ts`, mail captured until the Resend sender is verified |
| Bitcoin rail: the rail interface, deposits to Taproot addresses minted as mBTC, sweeps, withdrawals paid from a treasury hot wallet with a payment record, reorg alerts, operator abandon routes, reserve report | Built and reviewed on the branch `bitcoin-rail` (2026-11-27), test networks only, deployed nowhere; SQL run on a real Postgres; web, regtest end to end, Phase B vaults and BTC as a deal and account currency not built; see `docs/Mainnet-Readiness.md`, section H |
| The bank's API or arrival notice, replacing manual confirmation of arrivals | To confirm with bank |
| Fiat Escrow with Delubac as *tiers de confiance* | To confirm with bank |
| Mainnet operation | Not started; see `docs/Mainnet-Readiness.md` |

## Open dependencies

- Confirm the bank's API or arrival notice that will replace the manual confirmation
  of arrivals by its operators.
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
