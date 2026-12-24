# How SettlX Is Secured — and How Confidential It Really Is

*Plain-language explanation. No cryptography background needed.*

> **Circulation:** internal and partner use. Section 6 lists what is live and what is
> still being built. Do not publish externally until everything there is green.

---

## The short version

Your money sits in an escrow that needs **two signatures out of three** to move —
yours, your counterparty's and SettlX's — and SettlX only holds one of them. Your
documents are encrypted before they are stored. The public ledger records that a
payment happened and how much, but **never who you are, what you are shipping, or
where it is going**.

Every deal runs in one of two modes, agreed with SettlX before you trade:

- **Private** (shown as *Privé*): **only the counterparties and SettlX can read your
  deal, and once it closes its content is erased, beyond anyone's reach, ours
  included.** Records the law requires are kept by compliance alone, for the legal
  retention period only, and then destroyed verifiably. Those records are who traded,
  when, and how much — never what was agreed *(section 2)*.
- **Public**: the deal is kept for good, encrypted on our disks and readable by you,
  your counterparty, SettlX and compliance. It can be paid in fiat through the bank as
  well as in crypto, and each payment goes straight to your wallet or bank account.

There is a limit to that confidentiality, and this document is specific about where
it is. Section 3 is the part most vendors leave out.

We are also preparing for **quantum computers**, which may one day break the locks most
of the internet uses. The signatures on your escrow and the way back into your key vault
already have a second lock of a new kind. Section 4 says which parts, and which not.

---

## 1. Your money

### Nobody can move it alone — including us

Every deal has its own escrow. Three keys can sign for it:

- **The buyer**
- **The seller**
- **SettlX**

**Any payment needs two of those three.** SettlX has one key, so SettlX cannot move
your money on its own. Neither can an attacker who steals one key. Buyer and seller
together can settle a deal without SettlX at all; SettlX's key is the tie-breaker
when one side stalls or a dispute is resolved.

**Banque Delubac holds no key.** It is the fiat custodian: on a deal paid in euros it
holds the money and sends the wires SettlX orders, but it is not a signer on the
escrow and approves nothing. *(Escrows opened on Stellar before 18 September 2026
were built with a different set — SettlX, Banque Delubac and an offline arbitration
key. Those keep the set they were created with; a deployed escrow's signers cannot be
changed.)*

There is no override, no administrator who can move money, no "exceptional
circumstances" path. The escrow has one administrative role: it opens deals, and it
can cancel a deal only while nothing has been paid into it. Replacing a party's
address after they lose their key needs a signature from that address and one from
their counterparty, and then waits a fixed period during which the counterparty can
still cancel it. The two-signature rule is the only way funds move.

This is what *non-custodial* means in practice: while your money is in a deal it is
never on SettlX's balance sheet, and SettlX going bankrupt, being hacked, or simply
disappearing does not put it at risk.

**Between deals, the two modes differ.** A public deal keeps no balance at all: each
payment goes from the escrow straight to the wallet or bank account named on the
deal. In private mode a company keeps a balance between deals, and that balance is
held by SettlX on its behalf — in SettlX's own wallet on SecureX, backed by vaults on
each chain that need two of three keys and a 24-hour wait to move. That is custody,
and we say so.

### The rules are enforced by code, not by our word

The escrow is a program. Before any version of it can be used, it must pass a test
for every rule below. These are not policies we promise to follow — they are
conditions that are checked on every single payment, by the network, automatically.

**Money cannot go where it should not:**

- The price can only ever be paid to the buyer or the seller. No combination of
  signatures, SettlX's included, can send it anywhere else. The one exception is
  signed by the seller alone, in advance: in a back-to-back sale the seller (the
  trader) approves once that the supplier's share of each payment to them goes to
  SettlX for the supplier (see *Back-to-back deals* below).
- A release can never exceed the invoice total.
- The contingency buffer cannot be spent on the seller's invoice, and the seller's
  invoice cannot be paid out of the buffer. The two pots stay separate.
- The platform fee is fixed when the deal is created and can never be raised
  afterwards. It is taken out of the guaranty fund at the moment buyer and seller
  both sign to activate the deal — never out of the price.
- Combined buffer payouts can never exceed the agreed allowance.
- Every payout carries a reference that can only ever execute once — the same payment
  cannot be made twice, by accident or otherwise.
- A third-party payout (for example, paying an inspector) requires the **buyer's own**
  authorisation and can only draw on the buffer.

**Two signatures always means two:**

- A release with one signature fails.
- The same signer cannot sign twice to fake a quorum.
- Each approver must provide genuine authorisation — a listed signer is not enough,
  they have to actually sign.

**Nobody can hold the money hostage — including us:**

This is the most important cluster, and the one worth reading twice.

- Every deal has a **refund window**, chosen when it is created: 14, 30, 60, 90, 120
  or 180 days. Until it ends, any two of the three keys decide. If the seller stalls,
  the buyer and SettlX can return what is left to the buyer; if the buyer stalls, the
  seller and SettlX can release what is due.
- **Once the window has passed, SettlX's key stops counting.** Buyer and seller decide
  between them, and nothing SettlX does — or fails to do — can block them.
- The window is fixed when the deal is created. No payment extends it, so nobody can
  keep an escrow open by drip-feeding small releases.
- Either party can raise a dispute on their own. SettlX cannot.
- Whatever is left of the guaranty fund goes back to the buyer when the deal closes,
  whether it settles or is refunded.
- A dispute mid-deal refunds only what is left, correctly, without disturbing what has
  already been legitimately released.

What the window does **not** do is give the buyer a refund on their own. Deals settle
on SecureX, and there every movement needs two signatures. A buyer whose seller has
disappeared should come to SettlX before the window ends; after it, the seller's
signature is needed.

**In plain terms: if SettlX ceased to exist tomorrow, nothing in the escrow would
depend on us once the refund window had passed. Buyer and seller could settle or
refund the deal between them, with no cooperation from us.**

*Deals settled on Stellar use a different contract with a stronger exit for the
buyer: after the deadline the buyer can recover the funds with no signatures from
anyone, and each validated milestone extends that deadline up to a hard ceiling.*

### Nothing can be quietly rewritten afterwards

Every event in a deal — a state change, an approval, an inspection result, a payment
— is written to an audit log where **each entry contains a fingerprint of the one
before it.**

The effect is that history is welded together. Altering a past record changes its
fingerprint, which breaks the next record, which breaks the one after that, all the
way to the present. You cannot edit one entry; you would have to rebuild every entry
since, and the mismatch is immediately visible.

Anyone entitled to see a deal can run the check and get a straight yes or no on
whether the record is intact.

### When SettlX finances part of your deal

A buyer who has a deal but not all the money can ask SettlX to finance part of the
price. **SettlX lends its own money, never yours or another client's.** Client
balances sit in SettlX's hot wallet, which must always hold exactly what the clients'
accounts add up to; a loan comes from a separate lender wallet, with its own key,
holding SettlX's own capital. If that key were ever set to the hot wallet's, lending
switches itself off.

- SettlX decides each loan: you ask for an amount and a term, SettlX offers a rate
  and a term or declines, and you accept the offer with your security key. Interest
  is simple, at the yearly rate offered, on what you still owe for as long as you
  owe it; a payment covers interest first.
- A loan covers part of the price only, never the guaranty fund: you always bring the
  guaranty fund and the rest of the price yourself.
- The loan is paid into your deal's own address at the moment the deal is funded,
  after your own part, and only for what is still missing. The escrow then takes the
  whole amount as it would take yours; its rules do not change.
- **Money the deal returns to you repays the loan first**: a refund, or the unused
  guaranty fund. Only the rest reaches you. You can also repay from your account or
  by a deposit.
- **Nobody else learns of the loan.** The seller sees the deal exactly as before.
  The loan is kept on SettlX's side, between you and SettlX; when the deal is erased,
  the loan and its repayments stay, as a debt is not erased with the deal's content.
- Loans are for crypto deals only for now.

### Back-to-back deals: one escrow for a trader's purchase and sale

A trader who buys goods from a supplier and sells them on to an end buyer can run
both deals through SettlX without putting up cash, as a bank's back-to-back letter of
credit does. The end buyer funds the escrow of the sale; there is no second escrow.

- **The supplier is paid only when the matching milestone of the sale is released**
  from its escrow, on two of the three signatures as for any deal, never before. If
  the sale is refunded, the supplier is not paid for the milestones that were not
  released: that money goes back to the end buyer.
- **The escrow itself pays the supplier's share.** When accepting the sale, the
  trader signs once that the supplier's share of each milestone goes to SettlX for
  the supplier. From then on, each release of the sale pays the supplier's share to
  SettlX and the rest to the trader, in the same transaction. The escrow also keeps
  the supplier's share of the later milestones set aside, so no release, to the
  trader or to the end buyer, can take it. Neither the trader nor the end buyer, nor
  both together, can redirect a released share. The trader's key never holds the
  supplier's money.
- **SettlX then pays the supplier**, right after it records the release: to their
  SettlX account, to their wallet, or by bank transfer. For this last step the
  supplier relies on SettlX, as every account holder does for their balance, and the
  money is counted in SettlX's check that its wallet holds exactly what it owes.
- **Neither outside party learns who the other is or what they pay.** The end buyer
  sees their own deal and a separate back-to-back fee line (1% on top of the usual
  fee); the supplier sees their own deal, and for each milestone only whether the
  sale has released it and the inspection's result, never the sale's amounts, names
  or reference.
- The supplier's deal is always private, whatever the supplier's own mode, and is
  erased when it closes. Its compliance record keeps which sale it served and how the
  supplier was paid.
- On a public crypto deal the supplier's payment is a second payout on the public
  chain, to a second wallet. Nothing there names anyone, but an observer can see two
  payouts where an ordinary deal has one. And the trader's own payment is a payment
  on that public chain: someone who knows the trader's wallet and the amount of a
  milestone could work out the supplier's share from it. SettlX does not show the end
  buyer where the trader is paid, and never shows them the release itself.

---

## 2. Your information

Information about a deal lives in four places. Each is protected differently.

### Documents — contracts, bills of lading, LCs, inspection photos

Every document is encrypted before it is stored, and is held outside any public
storage. A stolen backup of the files, or a copy of the database, yields unreadable data.

**Each deal document has a key of its own, tied to its deal.** The key is random, made for
that one document, and is itself locked under a key that belongs to the deal. So one
deal's key opens nothing of another's, and a file moved to another deal, or passed off as
another document, does not open. Documents stored before this was built stay under the
single key they then shared, which now only reads them. The identity documents you give us
to be verified are apart: each customer's are under a key of their own.

When a private deal is erased, its documents are deleted and the deal's key is destroyed
with it. A copy of the encrypted files that survived somewhere could then no longer be
opened. One limit: a database backup made before the erasure still holds part of what that
key is made from, until the backup is itself deleted. On its own it opens nothing: the other
part is in SettlX's key manager.

Each document also carries a fingerprint of its content, so a file that was altered or
swapped does not match its record.

### Deal details — the commercial substance

Commodity, tonnage, ports, prices, milestone conditions, inspector notes, dispute
reasons, filenames, even the GPS coordinates on inspection photographs — all of it is
encrypted field by field in the database, under a key specific to that deal.

The test we hold ourselves to: **a complete dump of the production database contains
no readable business content.** Not descriptions, not names, not emails, not
locations.

### The compliance register — what the law requires us to keep

Anti-money-laundering law requires an intermediary to keep a record of every
transaction for years after it ends. So every deal is split in two.

- **The compliance record:** who, when, and how much. The two parties with their
  verified identities and the result of their sanctions screening; the dates; the
  amounts, each payment out of the escrow, and every deposit and withdrawal on every
  chain, with its addresses and transaction reference; the goods only as a category
  and a customs (HS) code, with the countries they leave and reach. Nothing commercial:
  not the description, not the prices, not the terms, not the documents.
- **The commercial content:** everything else. In private mode it is erased with the
  deal's key once the deal is closed and nothing is left on it *(section 3.5)*. In
  public mode it is kept for good, encrypted, and readable by the parties, SettlX and
  compliance.

The record is encrypted under a key of its own — not the application's key and not
the deal's key, so destroying a deal never destroys it. Only SettlX compliance can open
it: not the counterparties, not Banque Delubac. Opening it needs a stated reason and a
security key, and every opening is logged *before* anything is decrypted. It is kept
for the legal retention period after the deal closes (ten years by default, the Swiss
standard), then destroyed: its key material is deleted, so it can never be read again,
and the deletion is logged.

Because the law asks for it at the start, a deal cannot be opened without the goods'
HS code and the countries of origin and destination. And both parties are screened
again against the sanctions lists **before any money comes in** — someone cleared at
sign-up may have been listed since. A possible match holds the funding until
compliance clears it.

### The public ledger — what the world can see

The blockchain record contains **no names, no company identities, no commodity, no
tonnage, no vessel, no route, no incoterm, and no deal reference.** Not encrypted —
simply never sent there in the first place. The escrow does arithmetic; it has no
reason to know what is being traded, so it is never told.

A useful way to picture it: the public ledger is a bank statement with the payee
names torn off and the reference line blank. You can see that a payment of a certain
size happened on a certain date. You cannot see who, or what for.

**On SecureX the settlement ledger is not public at all.** Every SecureX node is run by
SettlX, and no node answers anyone outside the platform: there is no public access
point to query it. Your own balance is shown to you by the platform, for your own
wallet and nothing else. What does stay public is the money entering and leaving
through Stellar, Ethereum or Bitcoin *(section 3.1)*.

---

## 3. Where confidentiality stops

Five boundaries. All of them are deliberate, and all of them are things a technical
reviewer will find anyway — so we state them first.

### 3.1 Amounts and dates are public

The escrow works because thousands of independent computers each verify every
payment: *is this within the agreed total? has the buffer allowance been exceeded? is
the quorum satisfied?* They cannot check a number they cannot read. Hiding the amount
would mean nothing could enforce the rules — and it would mean nobody outside the
deal, an auditor included, could check that the escrow did what it was told.

**What this means for you in practice:** an observer of the ledger sees that some
amount moved on some date between two anonymous addresses. They cannot connect it to
you, your counterparty, or your cargo.

*On SecureX* this applies to the deposits and withdrawals on the public chains (a
deposit arriving on Stellar, Ethereum or Bitcoin, a payout leaving it), not to the deal itself:
the SecureX ledger, where the deal settles, is read by the platform alone.

**The one caution:** anyone who already knows your escrow address can read that
deal's amounts and schedule. So the address is confidential information. It should
never appear in an invoice, a contract, an email footer, or a shared link. Because
every deal has its own addresses *(section 3.4)*, a leaked address exposes that one
deal — not the rest of your book.

### 3.2 SettlX can read your documents

This is by design, and it is the honest limit of the encryption.

As escrow agent, SettlX has to be able to open a bill of lading to arbitrate a
dispute, review documents for compliance, and help when something goes wrong. An
escrow agent who is cryptographically blind cannot do its job.

So the accurate statement is: **your documents are unreadable to everyone outside
SettlX and the deal's own participants.** Every access by SettlX is authenticated,
logged with the person, the document, and the reason, and unusual bulk access raises
an alert.

In private mode this lasts while the deal does. Once a closed deal is erased, its
documents are deleted and the key to its terms and documents is destroyed, so neither can
be opened by anyone, SettlX included; what remains is the compliance record *(section 2)*, which holds none of them. A public deal is
never erased, so this access lasts as long as the deal is kept.

What we will never claim: "end-to-end encrypted" or "zero-knowledge." We hold keys.
Anyone in this market telling you otherwise while also offering arbitration is
describing something that cannot be true at the same time.

### 3.3 Your bank and your customs authority see everything

When money becomes euros, hryvnia, or dong, the bank sees the sender, the recipient,
the amount, and the purpose. When goods cross a border, customs sees the origin
certificate, the commodity code, and the declared value.

**This is true of every payment method ever invented.** It is not a blockchain
limitation, and no blockchain — public, private, or encrypted — changes it. Anyone
selling you a ledger that removes this is either misinformed or describing something
you should not want to be part of.

*A note if you never convert to fiat:* if you fund from an existing stablecoin balance
and hold the proceeds, there is no bank in the picture and this boundary does not
apply at the time of the trade. Two things still do. The customs record is unaffected
— the goods still cross a border. And the conversion is deferred, not avoided: staff,
suppliers, and tax are paid in local currency eventually, and a large lump conversion
with no invoice behind it attracts more attention than a matched trade payment, not
less.

### 3.4 Every deal gets its own addresses — single-use, never repeated

The buyer and the seller each receive a **fresh address for every deal**. It is used
for that one deal and never again. So there is no wallet that carries a company's
trades from one deal to the next — and nothing on the ledger to group.

This matters more than it sounds. Even with every amount and name hidden, a single
address that appeared on twenty deals would tie those twenty deals together, and a
patient observer could estimate a company's whole trading volume without ever learning
its name. Single-use addresses remove the thread that would join them.

**You do not manage these addresses.** Each one is derived in your own browser from
your key vault, so there is nothing extra to store, back up, or remember — one vault
produces a different address for every deal, and only you can produce yours.

**On SecureX it is enforced, not just followed.** The escrow contract keeps a record
of every counterparty address it has ever seen and **refuses a deal that reuses one**.
So this is not a policy SettlX promises to keep; it is a condition of the deal being
accepted at all. If our own software ever regressed and tried to reuse an address,
creating the deal would fail outright rather than quietly producing a linkable record.

*One honest qualification, for deals settled on Stellar:* fresh addresses apply to
deals created since the feature was switched on. A deal's escrow addresses are fixed
when its contract is deployed, so deals opened before then keep the single address
they were created with.

### 3.5 The law's record outlives the deal

Erasing a closed private deal removes what was agreed — never the fact that it
happened. *(Public deals are not erased at all.)*
Who traded with whom, when, and how much stays in the compliance register for the
legal retention period, readable by SettlX compliance alone and handed to a regulator
who asks with legal standing. Then it is destroyed.

Two things are still to be confirmed with counsel before production: the exact
retention period for each jurisdiction, and whether a regulator expects the contract
or invoice itself to be kept too (guidance on trade-based money laundering sometimes
does). If it does, those documents move into the compliance record and only the rest
is erased.

Erasing runs only where compliance records are being kept. The record is brought up
to date just before a deal goes, and a deal whose record cannot be kept is not erased.

---

## 4. Quantum computers: what is protected, and what is not

### Why this matters before they exist

Most of the locks on the internet rest on sums that an ordinary computer cannot do and a
large quantum computer could. No machine able to break them exists today. Two things make
it worth acting now:

- **What is copied today can be opened later.** Someone can record encrypted traffic, or
  steal an encrypted backup, and simply wait.
- **A signature can be forged** by whoever can work out the secret key behind it. An
  escrow that moves on signatures has to think about that before the day comes.

### Two locks instead of one

New kinds of lock, built to resist quantum computers, were standardised in 2024. They are
young, and young locks sometimes turn out to have flaws. So we do not replace the old lock
with the new one: we use **both, and both must be opened**. If quantum computers break the
old one, the new one still holds. If a flaw is found in the new one, the old one still
holds.

| What | What that means for you |
|---|---|
| **The signatures on your escrow** | You, your counterparty and SettlX each sign with both kinds of key at once. The escrow itself refuses a signature that has only the old kind. A forger would have to break both. |
| **The connection to SettlX** | What passes between your browser and us is closed with both kinds of lock, so a recording made today should stay closed. Current browsers do this by themselves; an old one gets the old lock only. |
| **The way back into your key vault** | If you lose your security key, your vault is rebuilt from two of three sealed parts. Each part is sealed twice, once with each kind of lock, so a stolen copy of our database does not open them, now or later. |
| **What we store** | Documents, deal details and records use a kind of encryption that quantum computers do not break at the strength we use. Nothing had to change. |

You have nothing to do. Your browser makes and uses the new keys on its own.

### What is not protected

- **The public blockchains.** Stellar, Ethereum and Bitcoin still use the old kind of
  signature. So does the money held there, on its way in or out and in our vaults. Those
  networks have to change first; no company can do it for them.
- **Your security key** (the passkey you sign in with) uses the old kind of signature, as
  all of them do today. Your vault does not rest on that signature: it is opened by a
  secret the security key works out, which is of the kind quantum computers do not break.
- **The keys SettlX runs SecureX with**, including the one that creates the tokens that
  mirror your deposits, are still of the old kind. The double signature protects what
  leaves your escrow, not these.
- **What came before.** Deals opened before 12 December 2026 and vaults created before
  14 December 2026 keep the single lock they were created with.

### What we do not claim

We do not call SettlX "quantum-safe" or "quantum-proof". The program that checks the new
signatures was written by others and **has had no outside audit yet**; it runs on our test
network only until it has. And researchers are still testing the new locks: work published
in 2026 describes a possible line of attack on this family, one that is far out of reach
at the sizes used. That is exactly why we never rely on them alone, and why the escrow can
use a different one for new deals: a second, built on entirely different mathematics, is
already installed beside the first.

---

## 5. What this adds up to

For a counterparty worried that a trade will be traced back to them, here is the
honest picture.

| Could someone find out… | From the public ledger? |
|---|---|
| Who the buyer is | **No** |
| Who the seller is | **No** |
| What commodity, tonnage, or vessel | **No** |
| The route, ports, or incoterm | **No** |
| The deal reference or contract number | **No** |
| Who inspected the cargo | **No** |
| Which other deals belong to the same company | **No** — every deal uses its own single-use addresses *(section 3.4)* |
| The amount, and the date it moved | **Yes** — but attached to nothing |

The information that identifies a trade is not on the ledger. What remains is a
number with nothing to connect it to.

And inside SettlX, after a private deal closes and is erased:

| Could someone find out… | After erasure? |
|---|---|
| What was agreed — description, prices, terms, documents | **No one**, SettlX included |
| Who traded with whom, when, and how much | **SettlX compliance only**, for the retention period, then no one |

---

## 6. What is live today, and what is still being built

Confidence in the above depends on knowing which parts are running.

| | Status |
|---|---|
| Escrow needing two of three signatures (buyer, seller, SettlX); no administrator able to move money | **Live**, verified on-chain |
| All escrow rules in section 1, enforced by contract | **Live**, full test coverage |
| Refund window: once it has passed, SettlX's key no longer counts | **Live** on SecureX. On Stellar the buyer can also refund alone after the deadline |
| Public and private modes; public deals paid out automatically to the wallet or bank account named on the deal | **Live on the devnet** |
| Hash-chained audit log with verification | **Live** |
| Document encryption | **Live**; each customer's identity documents have a key of their own |
| An individual key per document, tied to its deal | **Live** for new documents. Documents stored before it remain readable under the one key they shared |
| Field-level encryption of deal content and PII | **Partly wired** — core tables done, several remaining |
| Encrypted documents held outside public storage | **Live** for new documents. Documents stored before the move are still on public IPFS, encrypted |
| Document access control (who may open what) | **In progress** — being hardened, not yet complete |
| Fresh, single-use address per deal *(section 3.4)* | **Live** — enforced by the escrow on SecureX; on for new deals on Stellar |
| Buyer and seller hold their own escrow keys *(section 1)* | **Live on SecureX** — derived in your browser from your key vault; SettlX never holds them. **On Stellar, not yet by default** — see below |
| Platform fee and costs paid out of a guaranty fund, never out of the price | **Live** on both |
| Compliance register: separate key, reason + security key to open, every opening logged, destroyed after retention *(section 2)* | **Live** on the devnet |
| Sanctions re-screening of both parties before funding | **Live** |
| HS code and countries of origin and destination required to open a deal | **Live** |
| Erasure of a closed private deal's commercial content | **Live on the devnet**, only where compliance records are kept |
| SecureX ledger readable by the platform alone (no public node access) | **Live** |
| SettlX financing part of a deal from its own lender wallet, never client money; repaid first from what the deal returns; crypto deals only | **Live on the devnet** |
| Back-to-back deals: one escrow, which pays the supplier's share of each released sale milestone to SettlX for the supplier in the release itself; each party seeing only their own deal; the supplier's deal erased at close | **Live on the devnet**. The trader's key never holds the supplier's money. SettlX makes the last payment to the supplier, from its own wallet. The escrow's new part is not yet externally audited |
| Two kinds of signature on the escrow, against quantum computers *(section 4)* | **Live on the devnet** for new deals on SecureX. The program that checks them is not yet externally audited |
| Connection protected against being recorded now and opened later *(section 4)* | **Live on the devnet**, with any browser that supports it |
| Recovery of your key vault sealed with both kinds of lock *(section 4)* | **Live on the devnet** for new vaults |
| Platform keys held in a dedicated key manager instead of in files | **Live on the devnet**, on the same server as the application. A server of its own is needed before production |

**The custody row deserves a plain explanation.** Section 1's promise — *SettlX cannot
move your money on its own* — depends on the buyer and the seller each holding their
own key. On SecureX they do. On Stellar the default configuration still has SettlX
operate custodial wallets that sign for the buyer's and seller's seats, which means the
two-of-three rule is enforced by SettlX's software rather than by the escrow itself.
Self-custody on Stellar is only partly built: a deal's addresses can already come
from your own vault, but signing has not yet moved to you, so it is not offered. Until
it is, a Stellar customer should treat section 1 as a description of the design, not
of their deal.

The gaps are funded work with a defined scope, not open questions. But until the
access-control item is finished, the accurate statement to a customer is *"this is
how it is built and here is what is still landing"* — not *"this is how it works
today."*

---

## Related documents

- `Confidentiality-Spec.md` — the full technical specification, requirement by
  requirement
- `Confidentiality-Position.md` — the detailed argument for why Stellar, aimed at
  technical reviewers who ask about privacy chains
- `Technical Architecture.md` — system architecture and diagrams
- `Key-Vault.md` — how your keys are held and recovered, for a technical reader
- `Security-Assessment-2026-08.md` — the assessment the in-progress items come from
