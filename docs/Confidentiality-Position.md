# Confidentiality Position — Why SecureX, and Where the Real Disclosure Happens

**Status:** position paper. Companion to `Confidentiality-Spec.md`.
**Audience:** technical reviewers, Banque Delubac, grant and investment evaluators, and
counterparties who ask whether a "privacy blockchain" would serve them better.

`Confidentiality-Spec.md` establishes *what SettlX protects and how*. This document
answers a different and more frequently asked question:

> A counterparty does not want this trade traced back to them. Should SettlX settle on
> a privacy-preserving ledger instead?

The short answer: SettlX already settles on a ledger nobody outside it can read. Deals
settle on **SecureX**, a chain the platform alone runs. Money only crosses the public
chains on the way in and out (today Stellar and Ethereum; more EVM chains, Solana and
Sui are planned), as an amount between addresses that name no one. And the information a counterparty actually wants hidden (who they are,
what they trade, with whom) is **not on any ledger**. It is disclosed, with names
attached, in the fiat and customs paperwork at both ends of every trade, whatever the
settlement technology.

> **Nobody but the counterparties can read your deal. Records the law requires are
> kept by compliance alone, for the legal retention period only, and then destroyed
> verifiably.**

---

## 1. The framing that resolves the question

Almost every confusion in this area comes from treating "the blockchain" as the
disclosure surface. It is not. A cross-border trade settled through SettlX crosses
five segments, and only the middle one is SettlX's own ledger.

```mermaid
flowchart LR
    A["Buyer bank<br/>fiat"] -->|"on-ramp"| B["Public rail in<br/>USDC on a public chain"]
    B -->|"mirrored, 0.2%"| C["SecureX<br/>2-of-3 escrow"]
    C -->|"burned, 0.2%"| D["Public rail out<br/>USDC on a public chain"]
    D -->|"off-ramp"| E["Seller bank<br/>fiat"]
```

What is visible at each segment:

| | Fiat in | Public rail in | Settlement on SecureX | Public rail out | Fiat out |
|---|---|---|---|---|---|
| Legal names of parties | **Yes** | No | No | No | **Yes** |
| Amount | **Yes** | Yes | Yes | Yes | **Yes** |
| Commodity, tonnage, route | **Yes** (invoice, contract) | No | No (sealed) | No | **Yes** |
| Purpose of payment | **Yes** | No | No | No | **Yes** |
| Who can see it | Bank, correspondent, regulator | Anyone | **The platform alone** | Anyone | Bank, correspondent, regulator |
| Changed by switching chain | **No** | No | — | No | **No** |

The columns that matter are the outer two. They are the same whatever the settlement
chain, and the same with no blockchain at all. The middle column is already closed to
the public: SecureX's nodes are run by SettlX and answer nobody outside it (§2.6). The
public rails show what any payment shows: an amount and a date between addresses used
once, attached to no deal and no name.

**That is the whole argument.** Everything below is detail.

One assumption is load-bearing here and is examined in §3.7: this table describes a
trade that **terminates in fiat at both ends**. A settlement that begins and ends in
stablecoin has no outer columns, and the analysis changes.

---

## 2. Why SecureX fits the requirement

### 2.1 The escrow holds no commercial data, and structurally does not need any

`DealEscrow` enforces arithmetic: a total, a released running sum, a guaranty-fund
allowance, a two-of-three signature rule, a deadline. It has no reason to know what is
being traded, and it does not. No names, no commodity, no tonnage, no vessel, no
route, no incoterm, no deal reference. This is a hard invariant
(`Confidentiality-Spec.md` §R9), enforced in review, not an accident of the current
implementation.

The terms themselves go on chain only as a ciphertext and its hash: sealed in the
counterparty's browser before anything is sent, under a key split three ways between
buyer, seller and SettlX. Any two can open them while the deal runs; no one alone can.

### 2.2 Events never name the parties or the amount

Storage can be erased; an event cannot. So the escrow never emits the counterparties
or the amount in the first place. This is checked, not asserted: a scan of every event
the escrow has ever written, from block 0, finds the buyer, the seller and the total
in none of them (`scripts/demo-shred.ts`; the most recent run is in
`Crypto-shredding-on-SecureX.pdf`).

### 2.3 A fresh address for every deal, enforced by the contract

Unlinkability requires a fresh address per party per deal (§R10). Each party's deal
address is derived in their own browser from their key vault, used for one deal, and
never again. On SecureX this is **enforced by the escrow, not merely followed**: the
contract keeps every counterparty address it has ever seen and refuses a deal that
reuses one. If SettlX's own code regressed and started reusing an address, deal
creation would fail loudly instead of quietly producing a linkable book.

Funding those addresses never re-links them. The classic taint problem (a new address
needs gas, and gas from a shared wallet ties every address together) does not arise:
the platform relays every transaction and pays for it, so a deal address never
receives anything but the deal's own money.

### 2.4 Two of three, checked by the contract

Release needs two of buyer, seller and SettlX. Each party signs typed data that shows
what it is approving, including the amount, in their own browser; the escrow checks
the signatures itself. The platform can relay a signature; it cannot produce one.
After the deal's deadline the platform's signature stops counting, so buyer and seller
can close without SettlX if it disappears or refuses to cooperate.

Banque Delubac has no seat on a SecureX deal (the approval route refuses it with
`NO_SECUREX_SEAT`). It custodies fiat and executes the bank transfers it is there to
execute. So there is no third institution that must be able to read the ledger in
order to co-sign, which is what made amounts-in-the-clear a requirement on the
earlier Stellar design.

### 2.5 The money stays where it is regulated

USDC arrives on a public chain (Stellar or Ethereum today; more EVM chains, Solana and
Sui to come), where it is Circle-issued and attested, and it
**stays there**: in SettlX's reserve vaults on that chain (spread over several 2-of-3
vaults, rotated monthly). SecureX carries a claim on it, minted once per deposit and
burned before any payout, with backing tracked per origin chain so a withdrawal can
only leave by a chain that holds enough. Each new rail (another EVM chain, Solana, Sui) works the same way: its own deposit
contract or accounts, its own vaults, its own backing line. No bridge, no wrapped asset defending a peg,
and no unregulated synthetic dollar: the thing being settled is a claim on regulated
stablecoin that never left its issuing chain.

### 2.6 A ledger read by the platform alone

Every SecureX node is the platform's, and no node answers anyone outside it. The node
listens on the server only, there is no public RPC endpoint (`/rpc` answers 404), and
no browser queries the ledger. A customer's own balance is read for them by the
platform, for their own wallet and nothing else. The settlement walkthrough that
drives the chain from a browser is for SettlX operators only, through an
authenticated gateway that passes chain calls and nothing else.

What this changes, and what it does not:

- The SecureX token ledger still holds every mint, transfer and burn between per-deal
  addresses, with amounts. Those addresses are linked to nobody outside SettlX's
  compliance record (§3.8), and only the platform can read them.
- With no public node there is no public pending pool either: a transaction reaches
  the platform's validators and nobody else before it is included.
- Anyone who runs a SecureX node holds the chain's data. The protection is that only
  the platform runs one. A SecureX operated by several parties would need hidden
  amounts on the ledger itself (commitments and range proofs), a separate cryptography
  programme.

### 2.7 When the deal closes, its content becomes unreadable

Once a deal is settled or refunded and nothing is left on it, two of the three key
holders destroy their share and sign to say so. Below two shares the key cannot be
rebuilt, so the sealed terms on chain can never be opened again, by the parties, by
SettlX, or by anyone who kept a copy. The escrow record is then purged (parties and
amounts set to zero), and SettlX deletes the deal's records and its own key.

What survives is a deal id, a hash that still proves what was agreed to anyone who
kept a copy of the terms, a ciphertext nobody can open, and the compliance record that
the law requires (§3.8).

### 2.8 Zero cost per transaction, so rotation never gets cut

Settlement transactions on SecureX cost the parties nothing; deposits and withdrawals
cost 0.2% each way, the escrow 2%. This matters more than it sounds: on chains where
each transaction has a real cost (including most privacy layer-2s, where proving is
the expense), a fresh address per deal is a line item that eventually gets cut, and
unlinkability quietly disappears. Here it does not.

---

## 3. The fiat legs are the real disclosure surface — on every chain

### 3.1 Both ends are mandatory and both are regulated

The buyer funds in fiat. The seller is paid in fiat. Money has to become money, and
that conversion runs through a regulated intermediary at both ends. This is true
whether settlement happened on SecureX, on a zero-knowledge rollup, on a public chain,
or by telex in 1985.

### 3.2 On the fiat leg, the amount is disclosed *with names attached*

An MT103 or SEPA instruction carries ordering customer, beneficiary customer, amount,
value date, and purpose. The correspondent bank sees all of it. So does the receiving
bank, its compliance function, and (on request or above a reporting threshold) the
regulator.

The number that even a fully private ledger hides in the middle is therefore fully
visible, fully attributed, and permanently recorded at both ends, held by exactly the
institutions with the power to act on it.

### 3.3 The Travel Rule applies to the crypto leg regardless of chain

FATF Recommendation 16 requires originator and beneficiary information to accompany
virtual-asset transfers. In the EU, Regulation (EU) 2023/1113 implements this for
crypto-asset transfers with **no de minimis threshold**: full originator and
beneficiary data on every transfer between service providers.

A private ledger does not exempt the transfer. The data is supplied to whoever is
entitled to it, through the compliance record (§3.8), rather than being inferable on
chain. The disclosure obligation is the same either way.

### 3.4 This corridor is currency-controlled at every end

For a Vietnam–Ukraine trade with Chinese upstream involvement, three separate FX
regimes apply:

- **Ukraine**: NBU restrictions in force since February 2022 govern cross-border
  payments and require documentary support for outbound currency.
- **Vietnam**: SBV foreign-exchange rules govern export proceeds and their
  repatriation.
- **China**: SAFE administers cross-border settlement and reporting.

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

A ledger's privacy applies only to the middle segment, where on SecureX the parties
are already pseudonymous, the commercial substance is sealed, and the public cannot
look. The segments where real disclosure occurs are chain-independent and legally
mandatory.

### 3.7 The exception: a settlement that never touches fiat

Everything in §3 assumes the trade terminates in fiat at both ends. That is the
normal case, but it is an assumption and it must be stated, because there is one
scenario where the argument changes:

> **If the buyer pays in USDC from a wallet they already hold, and the seller keeps
> the USDC without off-ramping, the fiat segments do not exist.** The public rails
> become the only place an outsider can see anything: the deposit going in and the
> payout coming out, each an amount and a date.

Four things still hold:

**(a) The off-ramp is deferred, not eliminated.** A Vietnamese manufacturer pays
suppliers, staff, and tax in VND. A Ukrainian buyer's accounts are denominated in
UAH. Stablecoin held on the balance sheet has to become spendable money eventually,
and a large unexplained conversion draws more scrutiny than a trade payment with a
bill of lading behind it.

**(b) The physical trade is unaffected.** The goods still cross a border, and customs
is where trade attribution actually lives.

**(c) The Travel Rule applies to crypto transfers *because* they are crypto.** A fully
crypto-native settlement does not escape originator and beneficiary disclosure; it is
the transaction type that obligation was written for.

**(d) SettlX still knows everyone, by design and by regulation.** Identity
verification, sanctions screening before any money comes in, and the compliance
record are product gates, not options. A counterparty seeking to be unknown *to the
escrow agent* is not describing SettlX, on any chain.

**What a crypto-native counterparty can do about the public rails.** Pay in from a
wallet not publicly tied to them, and withdraw to fresh addresses (a withdrawal can be
split over up to ten destinations). The deposit lands in a one-off account and the
payout leaves from a shared treasury, so neither leg names the deal.

### 3.8 The record SettlX itself keeps — for the law, by compliance alone

Anti-money-laundering law requires a regulated intermediary to keep the record of
each transaction for years after it ends (Switzerland, AMLA art. 7: ten years). So
SettlX does not forget a deal entirely, and does not claim to.

Each deal is split in two:

- **The compliance record**: who, when, how much. The parties with their verified
  identities and sanctions screening results, the dates, the amounts and each tranche
  paid, every deposit and withdrawal with its references, addresses and transaction
  hashes, and the goods only as category, HS code and countries of origin and
  destination. Nothing commercial.
- **The commercial content**: description, terms, unit prices, milestone wording,
  documents, history. Erased with the deal's key once the deal is closed and nothing
  is left on it.

The record is encrypted under its own root key (`COMPLIANCE_ROOT_KEY`) and a secret of
its own, never the application's or the deal's key. SettlX operators open it from the
deal's Compliance tab with a stated reason and a passkey; Banque Delubac cannot. Every
opening is logged before anything is decrypted, and the log is shown beside the record.
After the deal's close plus the retention period, the record's secret and payload are
deleted (it can never be decrypted again) and the platform log records that it was.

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

## 4. Why a public privacy chain would make the position worse

Not neutral. Worse, on four counts.

**4.1 It would move the money off regulated stablecoin.** No confidential USDC or
EURC exists. Settling on a privacy chain means settling in a wrapped or synthetic
dollar with no issuer attestation, no redemption guarantee and no MiCA pathway. SecureX
avoids this by never moving the collateral (§2.5).

**4.2 It would hide amounts from the wrong people.** On SecureX the only party that
can read amounts is the platform, which must know them anyway (to escrow, to screen,
to keep the compliance record). A public privacy chain would add hidden amounts for
an audience that already cannot see them, at the cost of everything below.

**4.3 It is a supervisory red flag, not a neutral technical choice.** EU rules
restrict the admission of crypto-assets with built-in anonymisation functions, and
the broader supervisory direction is firmly against anonymised transfer. A regulated
banking partner will treat a privacy-chain settlement layer as an escalation trigger.

**4.4 On FHE specifically, it degrades the escrow's guarantees.** The escrow is
guard-heavy: `released + amount <= total`, guaranty-fund ceilings, deadline hard caps,
single-execution payout references. Under fully homomorphic encryption those
comparisons produce *encrypted* booleans, and reverting on an encrypted condition is
itself a public signal, since the revert leaks the comparison result.

Each guard must therefore become a saturating select: *silently pay the lesser
amount* rather than *reject the invalid release*. That is not a port; it is a change
to what the escrow guarantees. Every property the escrow's tests assert about
**rejection** (a fund payout cannot eat the price, combined payouts cannot exceed the
allowance, dust releases cannot push the deadline past its cap) would be lost or
weakened in translation.

---

## 5. What this position does not claim

Maintaining the same discipline as `Confidentiality-Spec.md` §6, because credibility
in front of a technical reviewer is the asset being protected here.

- **Amounts are on the SecureX ledger in the clear, for the platform.** They are out
  of public view because no outside node exists (§2.6), not because they are
  encrypted. Hiding them from the platform itself would need commitments and range
  proofs: a cryptography programme, not a setting.

- **The public rails are public.** Each deposit and payout on a public chain shows
  its amount and date for ever. Someone who learns a deposit account or a payout
  address from outside the chain can read that leg. Deposit accounts, deal addresses
  and payout addresses are therefore sensitive data and must not appear in invoices,
  contracts, customer-facing URLs or shared documents.

- **Unlinkability is statistical, not absolute.** Fresh addresses per deal stop a
  reader from grouping deals by address; a reader with outside information about one
  deal still learns that deal. The anonymity set is the platform's whole deal flow and
  is smaller at today's volume than it will be at scale.

- **SettlX can read deal content by design while the deal runs** (spec §R2, Tier A):
  it holds one of the three key shares and documents are encrypted under keys the
  platform manages. This is not end-to-end encryption. It is a regulated intermediary
  with authenticated, audited, attributable access. Once a closed deal is erased,
  nobody can read its content, SettlX included.

- **SettlX does not forget who traded, when, or how much.** The compliance record
  (§3.8) keeps it for the legal retention period, readable by compliance alone. "Your
  deal is forgotten" is never the claim; "what you agreed is gone, and what the law
  requires is kept by compliance alone, then destroyed" is.

- **Key-share destruction is attested, not enforced.** A share lives with its holder;
  the chain records a signed statement that it was destroyed. A holder who lied would
  still hold one share, and would still need a second to read anything.

- **The §3 argument assumes a fiat-terminated trade.** For a counterparty who funds
  from an existing stablecoin balance and never off-ramps, the public rails are the
  only outside view and their amounts are a genuine residual exposure. See §3.7. Do
  not use the first §7 script with such a counterparty.

- **Deals settled on Stellar before SecureX** keep that design: the escrow is a
  public Stellar account, its amounts are public, and it is not erased. Every new deal
  settles on SecureX.

---

## 6. Outstanding work implied by this position

1. **R8 — document authorization. Done.**
   `GET /v1/presented-documents/:docId/content` once decrypted for any authenticated
   user (`Security-Assessment-2026-08.md` §3.8). It now serves a document only to
   someone allowed to see its deal, and refuses one not linked to a deal. Under the
   Tier A model this access check *is* the confidentiality boundary, so it stays on
   the review list for every change to that route.

2. **The payer in the compliance record.** Deposits are recorded by their reference,
   deposit account and amounts; recording the paying address and the public source
   transaction hash as well (the Travel Rule's originator) is in progress.

3. **Hidden amounts on SecureX**, only if SecureX is ever run by more than the
   platform (§2.6).

---

## 7. How to answer the question in a customer conversation

**For a counterparty settling to fiat (the normal case):**

> Your deal settles on our own chain, which nobody outside SettlX can read, and even
> there it never says who you are or what you are trading. The terms are sealed, and
> once the deal is done they can never be opened again, by anyone, us included. Your
> money enters and leaves through a public chain of your choice as an amount between addresses
> used once. The places your name and the amount actually appear together are your
> bank and your customs paperwork, and that is true whatever technology settles the
> trade.

**For a counterparty who funds from stablecoin and intends to hold the proceeds:**

> On our chain, nobody but the platform can see anything, and it never sees your terms
> once the deal is closed. What an outsider can see is the payment going in and the
> payment coming out on the public chain: an amount and a date between addresses that
> name no one. Pay in from a wallet not tied to you and withdraw to fresh addresses
> (you can split a withdrawal across up to ten), and those amounts are attached to
> nothing.

**If pressed on whether the amount can be hidden from SettlX itself:** no. We escrow
it, screen it and must keep it for the regulator. What we do is make sure nobody else
can read it on our chain, and that the law's copy is kept by compliance alone.

**If asked what SettlX keeps once the deal is over:**

> Nobody but you and your counterparty can read your deal. Records the law requires
> (who traded, when, and how much) are kept by our compliance function alone, for the
> legal retention period only, and then destroyed verifiably. What you agreed is not
> part of them.
