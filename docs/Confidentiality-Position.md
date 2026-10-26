# Confidentiality Position — Why Stellar, and Where the Real Disclosure Happens

**Status:** position paper. Companion to `Confidentiality-Spec.md`.
**Audience:** technical reviewers, Banque Delubac, SCF evaluators, and counterparties
who ask whether a "privacy blockchain" would serve them better.

`Confidentiality-Spec.md` establishes *what SettlX protects and how*. This document
answers a different and more frequently asked question:

> A counterparty does not want this trade traced back to them. Is Stellar the wrong
> chain? Should SettlX be rebuilt on a privacy-preserving ledger?

The answer is no, and the reasoning is not "Stellar is good enough." It is that the
information a counterparty actually wants hidden is **not on the ledger on any chain**,
and the one thing a privacy chain would additionally hide — the amount — is the one
piece of data that is fully disclosed, with names attached, at both ends of every
trade regardless of settlement technology.

---

## 1. The framing that resolves the question

Almost every confusion in this area comes from treating "the blockchain" as the
disclosure surface. It is not. Every cross-border trade settlement has **three
segments**, and only the middle one is on-chain.

```mermaid
flowchart LR
    subgraph L1["1 - Fiat in"]
        A["Buyer bank<br/>UAH or EUR"]
    end
    subgraph L2["2 - On-chain"]
        B["Escrow<br/>2 of 3 multisig"]
    end
    subgraph L3["3 - Fiat out"]
        C["Seller bank<br/>VND or USD"]
    end
    A -->|"on-ramp / anchor"| B
    B -->|"off-ramp / anchor"| C
```

What is visible at each segment:

| | Segment 1 — fiat in | Segment 2 — on-chain | Segment 3 — fiat out |
|---|---|---|---|
| Legal names of parties | **Yes** | No | **Yes** |
| Amount | **Yes** | Yes | **Yes** |
| Commodity, tonnage, route | **Yes** (invoice, contract) | No | **Yes** |
| Purpose of payment | **Yes** | No | **Yes** |
| Who can see it | Bank, correspondent, regulator | Anyone | Bank, correspondent, regulator |
| Changed by switching chain | **No** | Marginally | **No** |

The columns that matter are the outer two. They are identical on Stellar, on Aztec,
on a fully private permissioned ledger, and on no blockchain at all. A privacy chain
changes exactly one cell in this table: it removes "amount" from segment 2, where the
amount is attached to nothing, while leaving it in segments 1 and 3, where it is
attached to a legal entity, a purpose code, and a customs declaration.

**That is the whole argument.** Everything below is detail.

On SecureX, SettlX's own settlement chain, the "Anyone" in the middle column becomes
"the platform alone": its nodes are run by SettlX and answer nobody outside it (§2.9).
The middle segment is then the one place where even the amount is out of public view;
the deposits and payouts that cross the public chains on the way in and out still
show their amounts, attached to nothing.

One assumption is load-bearing here and is examined in §3.7: this table describes a
trade that **terminates in fiat at both ends**. A settlement that begins and ends in
stablecoin has no segments 1 and 3, and the analysis changes.

---

## 2. Why Stellar's architecture fits the requirement

### 2.1 The contract holds no commercial data, and structurally does not need any

The escrow enforces arithmetic: a total, a released running sum, a buffer allowance,
a signer threshold, a deadline. It has no reason to know what is being traded, and it
does not. No names, no commodity, no tonnage, no vessel, no route, no incoterm, no
deal reference. This is a hard invariant (`Confidentiality-Spec.md` §R9), enforced in
review, not an accident of the current implementation.

The consequence: an external observer reading every ledger entry belonging to a
SettlX escrow recovers a sequence of unattributed integers. There is nothing to
decrypt because nothing sensitive was written.

### 2.2 Native multisig means the smallest possible on-chain footprint

Stellar implements the 2-of-3 quorum at the account level — three signers, weight 1
each, thresholds set to 2, master key disabled. The core escrow therefore needs no
contract state at all. Chains without native multisig must encode the quorum, the
signer set, and the approval bookkeeping in contract storage, which then becomes a
surface to protect. The safest data is the data that was never written.

### 2.3 Sponsored reserves make per-deal address rotation genuinely workable

This is the most underrated structural advantage and it deserves explanation.

Unlinkability requires a fresh address per party per deal (§R10). The difficulty is
never generating the keypair — it is **funding** it. A new account needs a reserve
and a trustline, and if that funding arrives as a value transfer from a shared
platform wallet, the transfer itself re-links every address the platform ever funded.
This is the standard taint problem, and on most chains there is no clean answer
because gas has to come from somewhere.

Stellar's `beginSponsoringFutureReserves` / `endSponsoringFutureReserves` (CAP-33)
creates a funded, trustline-enabled account **with no value transfer at all**. The
sponsoring relationship is recorded in the account entry, but it is recorded
identically for every account SettlX provisions. An observer learns that an address
is a SettlX deal address. They do not learn which other addresses belong to the same
trading house.

This is exactly the property §R10 asks for, and Stellar provides it as a protocol
primitive rather than something SettlX has to engineer around.

### 2.4 The anonymity set is the platform's whole deal flow

Because every per-deal address is provisioned by the same sponsor, with the same
trustlines, in the same operation sequence, they are mutually indistinguishable.
There is no fingerprint that separates one party's addresses from another's.

An observer therefore sees a uniform population of anonymous escrows. Picking a
specific trading house out of that population requires information from outside the
ledger. The set grows with adoption, so this protection strengthens over time — and
is correspondingly weaker at low deal volume, which §5 states plainly.

### 2.5 Fees make address rotation economically real

A base fee of 100 stroops per operation means provisioning a fresh keypair per party
per deal costs effectively nothing. This matters more than it sounds: on chains with
meaningful per-transaction cost — including most privacy L2s, where proving is the
expense — address rotation is a line item that eventually gets cut for cost, and the
unlinkability quietly disappears. Here it does not.

### 2.6 No long-lived public pending pool

Transactions are submitted and included in the next ledger, roughly five seconds
later. There is no globally-broadcast mempool sitting open for observers to scrape
intent from before inclusion. This is a minor point relative to the others, but it
removes a pre-confirmation leak that exists on EVM chains and rollup sequencers.

### 2.7 Regulated stablecoins mean confidentiality does not fight compliance

USDC and EURC on Stellar are Circle-issued, attested, and MiCA-compliant. SettlX can
therefore make a confidentiality claim and a regulated-settlement claim at the same
time, without the two undermining each other.

This is not available elsewhere. No confidential USDC or EURC exists on any chain. A
privacy-chain deployment would settle in a wrapped or synthetic dollar with no issuer
attestation, no redemption guarantee, and no MiCA pathway — trading confidentiality
for the property that makes the escrow trustworthy in the first place.

### 2.8 Public amounts are what make independent co-signer verification possible

This is the strongest argument and the one most often missed.

Banque Delubac's co-signature is only worth something if Delubac can **independently
verify what it is signing**. Before adding weight to a release, the bank reads the
escrow account from Horizon: current balance, signer set, thresholds, and the amount
of the proposed payment. That verification is what converts the 2-of-3 from a
procedure into a control.

On a confidential ledger, the bank has two options and both are bad:

1. **Give the bank decryption rights.** The escrow state is then readable by the
   institution the counterparty was most concerned about disclosing to — and by
   whoever compels or compromises it. The confidentiality gain is nil.
2. **Have the bank co-sign blind.** The bank is attesting to a state it cannot
   verify. The control becomes theatre, and no regulated custodian will accept the
   liability.

Confidentiality and independent co-signer verification are in genuine tension. The
SettlX design resolves it deliberately and in the right place: **identity and
commercial substance private, amounts public.** The amounts are what the bank needs;
the identities are what the counterparty wants protected. These are different fields,
and the architecture separates them correctly.

### 2.9 On SecureX: a ledger read by the platform alone

Deals that settle on SecureX settle on a chain SettlX runs. Every node is the
platform's, and no node answers anyone outside it: the node listens on the server
only, there is no public RPC endpoint, and no browser queries the ledger. A customer's
own balance is read for them by the platform, for their own wallet and nothing else;
the settlement walkthrough that drives the chain from a browser is for SettlX
operators only and goes through an authenticated, operator-only gateway that passes
chain calls and nothing else.

What this changes, and what it does not:

- The SecureX token ledger still holds every mint, transfer and burn between per-deal
  addresses, with amounts. Those addresses are linked to nobody outside SettlX's
  compliance register (§3.8), and only the platform can read them.
- Erasing a closed deal purges its escrow record on SecureX (parties and amounts set
  to zero) and destroys its key, so its commercial content can never be read again.
- Money still enters and leaves through Stellar or Ethereum, and those legs remain
  public in the usual way: an amount and a date between addresses that name no one.
- Anyone who runs a SecureX node holds the chain's data. The protection is that only
  the platform runs one; a SecureX operated by several parties would need hidden
  amounts on the ledger itself, which is a separate cryptography programme.

---

## 3. The fiat legs are the real disclosure surface — on every chain

### 3.1 Both ends are mandatory and both are regulated

The buyer funds in fiat. The seller is paid in fiat. Money has to become money, and
that conversion runs through a regulated intermediary at both ends. This is true
whether settlement happened on Stellar, on a zero-knowledge rollup, on a permissioned
enterprise ledger, or by telex in 1985.

### 3.2 On the fiat leg, the amount is disclosed *with names attached*

An MT103 or SEPA instruction carries ordering customer, beneficiary customer, amount,
value date, and purpose. The correspondent bank sees all of it. So does the receiving
bank, its compliance function, and — on request or by reporting threshold — the
regulator.

The number that a privacy chain would hide in segment 2 is therefore fully visible,
fully attributed, and permanently recorded in segments 1 and 3, held by exactly the
institutions with the power to act on it. **Encrypting the amount on-chain protects a
value that is already disclosed where disclosure has consequences.**

### 3.3 The Travel Rule applies to the crypto leg regardless of chain

FATF Recommendation 16 requires originator and beneficiary information to accompany
virtual-asset transfers. In the EU, Regulation (EU) 2023/1113 implements this for
crypto-asset transfers with **no de minimis threshold** — full originator and
beneficiary data on every transfer between service providers.

A confidential ledger does not exempt the transfer. It only means the data is
supplied through an off-chain channel instead of being inferable on-chain. The
disclosure is identical; the engineering is harder; the compliance posture is worse
because the supervisory expectation is now met by assertion rather than by an
independently verifiable record.

### 3.4 This corridor is currency-controlled at every end

For a Vietnam–Ukraine trade with Chinese upstream involvement, three separate FX
regimes apply:

- **Ukraine** — NBU restrictions in force since February 2022 govern cross-border
  payments and require documentary support for outbound currency.
- **Vietnam** — SBV foreign-exchange rules govern export proceeds and their
  repatriation.
- **China** — SAFE administers cross-border settlement and reporting.

Each requires the underlying contract and commercial invoice to be presented to a
bank. **The commercial substance of the deal is disclosed to a regulated institution
by law, on paper, before any ledger is involved.** No settlement technology alters
this, and a technology that appeared to circumvent it would be a liability rather
than a feature.

### 3.5 The physical trade discloses origin independently

Bill of lading, certificate of origin, HS classification, the customs declaration at
the port of entry, and the vessel's AIS track. For any physical shipment, the routing
and origin are recorded in systems that have nothing to do with payment. A
counterparty concerned about trade attribution is looking at the wrong layer if they
are looking at the ledger.

### 3.6 Conclusion of this section

The chain's privacy applies only to the middle segment — where the parties are
already pseudonymous and the commercial substance is already absent. That is the
segment where the SettlX design is strong. The two segments where real disclosure
occurs are chain-independent and legally mandatory.

### 3.7 The exception: a settlement that never touches fiat

Everything in §3 assumes the trade terminates in fiat at both ends. That is the
normal case, but it is an assumption and it must be stated, because there is one
scenario where the argument genuinely weakens:

> **If the buyer pays in USDC from a wallet they already hold, and the seller keeps
> the USDC without off-ramping, segments 1 and 3 do not exist.** Segment 2 becomes
> the entire disclosure surface, and the on-chain amount becomes the only figure
> anyone outside the deal can see.

In that world the case for amount confidentiality is real, and this document should
not pretend otherwise. Four things still hold, though, and they matter:

**(a) The off-ramp is deferred, not eliminated.** A Vietnamese manufacturer pays
suppliers, staff, and tax in VND. A Ukrainian buyer's accounts are denominated in
UAH. Stablecoin held on the balance sheet has to become spendable money eventually.
When it does, it converts **in aggregate** rather than matched to an invoice — and a
large unexplained conversion draws considerably more scrutiny than a trade payment
with a bill of lading behind it. Deferring the fiat leg often worsens the disclosure
rather than avoiding it.

**(b) The physical trade is unaffected.** The goods still cross a border. The
importer still files a customs declaration, the certificate of origin still names an
origin, and the vessel still has a track. Paying in crypto removes the bank from the
picture; it does not remove the customs authority, and customs is where trade
attribution actually lives.

**(c) The Travel Rule applies to crypto transfers *because* they are crypto.** FATF
R.16 and Regulation (EU) 2023/1113 govern transfers between service providers with no
fiat leg required and, in the EU, no de minimis threshold. A fully crypto-native
settlement does not escape originator/beneficiary disclosure — it is the precise
transaction type that obligation was written for.

**(d) SettlX still knows everyone, by design and by regulation.** KYB, sanctions
screening, and Travel Rule data are product gates, not optional (`Technical
Architecture.md`, "Compliance-first"). Delubac still co-signs and still sees the
parties. A counterparty seeking to be unknown *to the escrow agent and its banking
partner* is not describing SettlX — on any chain.

**Where this leaves the position.** A 100% crypto settlement narrows the disclosure
surface to segment 2 plus the platform plus customs, and in that configuration the
public amount is a genuine residual exposure. The correct response is §2.4 and §R10 —
make the amount unattributable through address unlinkability — rather than migrating
to a chain that hides the amount at the cost of the bank co-signature (§2.8) and the
regulated stablecoin (§2.7). And it is worth being clear internally that a product
sold to fully crypto-native counterparties who never off-ramp is a **different
product** from a regulated trade escrow with a bank in the quorum. The two have
different privacy ceilings and should not be sold with the same script.

### 3.8 The record SettlX itself keeps — for the law, by compliance alone

Anti-money-laundering law requires a regulated intermediary to keep the record of
each transaction for years after it ends (Switzerland, AMLA art. 7: ten years). So
SettlX does not forget a deal entirely, and should not claim to. The position is:

> **Nobody but the counterparties can read your deal. Records the law requires are
> kept by compliance alone, for the legal retention period only, and then destroyed
> verifiably.**

Each deal is split in two:

- **The compliance record** — who, when, how much: the parties with their verified
  identities and sanctions screening results, the dates, the amounts and each tranche
  paid, every deposit and withdrawal on every chain with its addresses and transaction
  hashes, and the goods only as category, HS code and countries of origin and
  destination. Nothing commercial.
- **The commercial content** — description, terms, unit prices, milestone wording,
  documents, history. Erased with the deal's key once the deal is closed and nothing
  is left on it.

The record is encrypted under its own root key (`COMPLIANCE_ROOT_KEY`) and a secret of
its own, never the application's or the deal's key. SettlX operators open it from the
deal's Compliance tab with a stated reason and a passkey; Banque Delubac cannot. Every
opening is logged before anything is decrypted, and the log is shown beside the record.
After the deal's close plus the retention period, the record's secret and payload are
deleted — it can never be decrypted again — and the platform log records that it was.

Two dependencies follow. The HS code and the countries of origin and destination are
required to open a deal, because the record needs them. And both parties are screened
again against the sanctions lists before any money comes into a deal; a potential
match holds the funding until compliance clears it.

Erasing a closed deal runs only where compliance records are kept: the record is
brought up to date just before the deal goes, and a deal whose record cannot be kept
is not erased.

To confirm with counsel: the retention period per jurisdiction, and whether a
regulator expects the contract or invoice itself to be kept (trade-based
money-laundering guidance sometimes does). If so, those documents move into the
compliance record and only the rest is erased.

---

## 4. Why migrating to a privacy chain would make the position worse

Not neutral. Worse, on four counts.

**4.1 It breaks the bank co-signature.** See §2.8. This alone is disqualifying for a
regulated escrow.

**4.2 It breaks regulated settlement.** No confidential USDC or EURC exists. See §2.7.

**4.3 It is a supervisory red flag, not a neutral technical choice.** EU rules
restrict the admission of crypto-assets with built-in anonymisation functions, and
the broader supervisory direction is firmly against anonymised transfer. A
MiCA-regulated banking partner will treat a privacy-chain settlement layer as an
escalation trigger. SettlX would be adopting a technology whose principal effect is
to make its compliance partner uncomfortable, in order to conceal a figure that
partner's own systems already receive.

**4.4 On FHE specifically, it degrades the escrow's guarantees.** The escrow contract
is guard-heavy: `released + amount <= total`, buffer allowance ceilings, deadline
hard caps, single-execution payout references. Under fully homomorphic encryption
those comparisons produce *encrypted* booleans, and reverting on an encrypted
condition is itself a public signal — the revert leaks the comparison result.

Each guard must therefore become a saturating select: *silently pay the lesser
amount* rather than *reject the invalid release*. That is not a port; it is a change
to what the escrow guarantees. The contract's own test suite names the properties
that would be lost — `buffer_payouts_cannot_eat_the_invoice`,
`combined_buffer_payouts_cannot_exceed_the_allowance`,
`dust_releases_cannot_push_the_deadline_past_the_hard_cap`. Every one of those is an
assertion about **rejection**, and none survives the translation unchanged.

---

## 5. What this position does not claim

Maintaining the same discipline as `Confidentiality-Spec.md` §6, because credibility
in front of a technical reviewer is the asset being protected here.

- **On-chain amounts and timing are public, and this is not fixable on Stellar.**
  Two independent reasons, either sufficient: the contract must compare values in the
  clear because every validator re-executes it, and SAC token transfers move real
  balances whose amounts are ledger data. See §4.1 of the spec. On SecureX the
  settlement ledger is read by the platform alone (§2.9), but the deposits and payouts
  on the public chains are still public.

- **Anyone who already knows an escrow address belongs to a specific deal can read
  that deal's amounts and schedule.** Contract addresses and per-deal party addresses
  are therefore sensitive data. They must not appear in invoices, contracts,
  customer-facing URLs, or shared documents.

- **Unlinkability is statistical, not absolute.** The protection in §2.4 scales with
  the size of the anonymity set. At current deal volume it is meaningfully weaker
  than it will be at scale. State this rather than implying otherwise.

- **SettlX can decrypt documents and deal content by design** (spec §R2, Tier A),
  while the deal runs. This is not end-to-end encryption and not zero-knowledge. It is
  a regulated intermediary with authenticated, audited, attributable access. Once a
  closed SecureX deal is erased, nobody can, SettlX included.

- **SettlX does not forget who traded, when, or how much.** The compliance record
  (§3.8) keeps it for the legal retention period, readable by compliance alone. "Your
  deal is forgotten" is never the claim; "what you agreed is gone, and what the law
  requires is kept by compliance alone, then destroyed" is.

- **§R10 applies to new deals only.** Fresh per-deal addresses are live (§6, item 1),
  but a Stellar deal created before `PER_DEAL_ADDRESSES` was switched on keeps the
  addresses it was deployed with, and those may be shared with other old deals.

- **The §3 argument assumes a fiat-terminated trade.** For a counterparty who funds
  from an existing stablecoin balance and never off-ramps, segments 1 and 3 do not
  exist and the public on-chain amount is a genuine residual exposure rather than a
  duplicate of something their bank already holds. See §3.7. Do not use the §7 script
  with such a counterparty without the qualifier.

---

## 6. Outstanding work implied by this position

Two items, both scoped in `SCF-Submission-Draft.md`. The first has since landed; the
second must land before the claims in §2 can be made about the live system rather
than the design.

1. **R10 — unlinkable per-deal addresses (Tranche 2). Done, October 2026.** Every
   party now gets a fresh address per deal — on Stellar for deals provisioned since
   `PER_DEAL_ADDRESSES` was switched on, and on SecureX enforced by the escrow, which
   refuses an address it has seen before. It is the entire on-chain answer to a
   counterparty concerned about attribution.

2. **R8 — document authorization (Tranche 1).**
   `GET /v1/presented-documents/:docId/content` currently decrypts for any
   authenticated user; the check is an unimplemented `// TODO`
   (`Security-Assessment-2026-08.md` §3.8). Under the Tier A model the access-control
   layer *is* the confidentiality boundary. Until this is closed, a counterparty's
   documents are protected by strong encryption that anyone with a login can bypass —
   an exposure far larger than any figure visible on the ledger.

---

## 7. How to answer the question in a customer conversation

**For a counterparty settling to fiat — the normal case:**

> The ledger never sees who you are or what you are trading. The one thing it does
> see — the amount — is a number your own bank already holds, with your name on it,
> on both sides of the trade. Moving to a privacy chain would hide that number from
> people who cannot act on it, while costing us the regulated stablecoin, the bank
> co-signature, and the audit trail that make the escrow worth using.

**Do not use that script unqualified.** It rests on the fiat legs existing. If the
counterparty funds from an existing stablecoin balance and intends to hold the
proceeds, the second sentence is false and they will know it. Switch to:

> The ledger never sees who you are or what you are trading — no names, no commodity,
> no tonnage, no route, no reference. What stays visible is an amount and a date,
> attached to an address used for this deal and no other. If you never convert to
> fiat, that amount is the one thing an outside observer can see, and we do not
> pretend otherwise; what we remove is the ability to attach it to you or to
> aggregate it with your other deals.

If pressed on whether the amount itself can be hidden: the honest answer is no, not
on Stellar and not usefully anywhere that still has a bank in the quorum — then §1's
table and §2.8. On SecureX: the settlement ledger is read by SettlX alone, so the
amount is out of public view there; the deposit and payout on the public chains are
not.

**If asked what SettlX keeps once the deal is over:**

> Nobody but you and your counterparty can read your deal. Records the law requires —
> who traded, when, and how much — are kept by our compliance function alone, for the
> legal retention period only, and then destroyed verifiably. What you agreed is not
> part of them.
