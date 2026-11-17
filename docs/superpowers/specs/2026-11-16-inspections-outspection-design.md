# Inspections through Outspection — design

**Status:** approved approach (A, one inspection order with a pluggable provider), 2026-11-16.
Amended 2026-11-16 with the answers to the plan's open questions: quantity and packing at setup,
the refund SettlX pays after a cancellation, and a guaranty-fund top-up (a contract change).
Branch: `reserve-custody`.

## Goal

A buyer can make any milestone of a deal depend on a physical inspection, ordered from
Outspection's network of inspection companies. Until Outspection offers an API, a SettlX
operator (Rémi) carries the order between SettlX and outspection.com by hand; later an
Outspection API provider replaces those operator steps. The buyer's and seller's screens
are the same in both phases.

## Decisions taken

- **Outspection replaces the in-house inspector flow.** Auto-assignment of a SettlX
  inspector at activation and the inspector screens are retired. Existing devnet mission
  rows stay as they are (devnet data is disposable).
- **Inspection is agreed at deal setup and gates release.** The buyer marks the milestones
  that need it; an inspected milestone cannot be released until its verdict allows it.
- **The inspection site is a deal term.** The seller enters where and when the goods can be
  inspected while the deal is being negotiated, before accepting it.
- **Approach A:** one inspection order per inspected milestone, moved through one state
  machine by a provider: `manual` now (the operator console), `outspection` later (API and
  webhooks).
- **Quantity and packing are deal terms.** The buyer states, with each inspected milestone,
  the quantity and packing to inspect; the seller accepts them with the rest.
- **The buyer can top up the guaranty fund mid-deal** on a SecureX deal, so an offer above
  what is left can be accepted. `DealEscrow` cannot do this today (the buffer is fixed at
  creation), so the escrow gains a buyer-signed, add-only `topUpBuffer`.
- **SettlX pays back what a cancellation after acceptance leaves owing**, outside the escrow,
  and records the payment on the order.

## The flow

1. **Drafting (buyer).** For each milestone the buyer may tick *Inspection*, then enters the
   quantity to inspect (a value and a unit: t, bags, containers, units) and the packing
   (bulk, bags, containers, with free text for detail), picks the scopes and lists the
   contract criteria (name, target, limit, unit), e.g. moisture ≤ 10 %, KOR ≥ 47 lbs.
2. **Negotiation (seller).** For each inspected milestone the seller enters the inspection
   site: country, city, site type (port, warehouse, factory, yard), address, on-site
   contact, and the window when the goods can be inspected. Buyer and seller may change
   these like any other term while the deal is a draft. The seller cannot accept the deal
   while an inspected milestone lacks a site and a window.
3. **Validation.** When the deal is validated, one inspection order per inspected milestone
   is created with status `REQUESTED` and appears in the operator queue. The buyer does
   nothing more to ask for quotes.
4. **Quotes (operator).** Rémi posts the request on outspection.com from the order's
   ready-to-copy summary and records Outspection's request reference (`QUOTING`). He enters
   each offer received (`QUOTED` from the first).
5. **Choice (buyer).** The buyer sees the offers ranked and accepts one. Accepting is signing
   the inspection fee: the accepted offer's price is charged to the guaranty fund on the
   buyer's signature, through the existing charge path (`ACCEPTED`). When the price exceeds
   what is left in the fund, the buyer is told so and tops the fund up first (see
   *Guaranty-fund top-up*). Rémi pays on Outspection and records the inspection date
   (`SCHEDULED`).
6. **Report (operator).** Rémi uploads the report PDF, photos and any lab certificate, and
   enters the result of each criterion and the overall verdict, then publishes it
   (`REPORTED`). Both parties are notified.
7. **Release.** *Pass* unlocks the milestone. *Conditional* waits for the buyer to accept
   with reserve or dispute. *Fail* blocks release; the parties go to dispute, or a refund
   of what remains within the refund window. The order is then `CLOSED`.

`CANCELLED` is reachable from any status before `REPORTED` (rules below).

## Data (deal-engine)

**On each milestone** (set at drafting, frozen when the seller accepts):

| Field | Content |
|---|---|
| `inspectionRequired` | boolean |
| `inspectionScopes` | subset of: quantity, sampling, lab, loading, documents, condition, arrival |
| `inspectionCriteria` | list of `{ name, target, limit, unit }`, encrypted like the deal terms |
| `inspectionGoods` | `{ quantity, unit, packing, packingDetail }`: unit is t, bags, containers or units; packing is bulk, bags or containers; encrypted |
| `inspectionSite` | `{ country, city, siteType, address, contactName, contactPhone }`, encrypted, entered by the seller |
| `inspectionWindow` | `{ from, to }` dates, entered by the seller |

**`inspection_orders`** — one per inspected milestone:
`id`, `dealId`, `milestoneSeq`, `provider` (`manual` | `outspection`), `externalRef`
(Outspection request id), `status` (`REQUESTED`, `QUOTING`, `QUOTED`, `ACCEPTED`,
`SCHEDULED`, `REPORTED`, `CLOSED`, `CANCELLED`), `acceptedOfferId`, `feeAmount`,
`scheduledFor`, `verdict` (`PASS` | `CONDITIONAL` | `FAIL`), `conditionalAcceptedAt`,
`cancellationFee` (what Outspection kept), `refundDue` (what a cancellation after acceptance
leaves owing the buyer), `refundPaidAt` and `refundRef` (SettlX's payment of it),
`chargeSlot` (which order of its milestone this is: each has its own charge nonce),
`inviteList` (API phase: inspectors the buyer invites, empty now), timestamps.
Unique on (`dealId`, `milestoneSeq`) among orders neither `CLOSED` nor `CANCELLED`, so a
re-inspection is a new order after the previous one closed.

**`inspection_offers`**: `id`, `orderId`, `company`, `providerRef`, `price`, `currency`
(must equal the deal's currency; the operator converts when entering), `includes`,
`excludes`, `proposedDate`, `accreditation`, `rating`, `validUntil`, `status` (`OPEN`,
`ACCEPTED`, `DECLINED`, `EXPIRED`).

**`inspection_results`**: one row per criterion of the order: `criterion`, `measured`,
`limit`, `ok`, `comment`.

**`inspection_files`**: `orderId`, `kind` (`REPORT_PDF`, `PHOTO`, `LAB_CERT`, `OTHER`),
encrypted blob stored like deal documents, `sha256`, `version`, `uploadedBy`, `at`. Every
upload writes its SHA-256 to the deal's audit log (`INSPECTION_FILE_ANCHORED`). A revised
report adds a version; nothing is overwritten.

**State machine** (`inspections/order-machine.ts`): the only code that changes an order's
status, with one function per transition. The operator endpoints call it now; the
Outspection webhook handler calls the same functions later. Each transition writes an
audit event (`INSPECTION_REQUESTED`, `…_QUOTED`, `…_ACCEPTED`, `…_SCHEDULED`,
`…_REPORTED`, `…_CLOSED`, `…_CANCELLED`, `…_REFUND_PAID`).

**`fund_top_ups`**: one row per guaranty-fund top-up: `dealId`, `seq` (picks the top-up's
nonce and is kept across retries), `amountBase`, `status` (`SIGNED`, `DONE`, `UNCONFIRMED`,
`FAILED`), `source` (deal address, account, devnet test money, or already landed), the
buyer's signatures (kept for a retry while the permit is good), `txHash`. At most one
`SIGNED` or `UNCONFIRMED` per deal. Audited `FUND_TOPPED_UP`.

**`inspection_orders.refundRef`** (the reference of SettlX's refund payment) is sealed under
the deal's key like the other confidential columns.

**Provider interface** (`inspections/provider.ts`): `submit(order)`, `cancel(order)`; the
`manual` provider does nothing on submit (the order waits in the operator queue); the
`outspection` provider will post the request through their API. Inbound events (offers,
status, report) arrive through the state machine either way.

## Rules

- **Release gate.** For a milestone with `inspectionRequired`, the platform refuses to build
  or accept a release signature request unless the order's verdict is `PASS`, or
  `CONDITIONAL` with `conditionalAcceptedAt` set, or the buyer has waived the inspection
  for that milestone (an explicit, audited `INSPECTION_WAIVED` by the buyer). The gate is
  in the platform, not the escrow contract: the inspection protects the buyer, who can
  always waive it. After a failed inspection only the buyer decides whether to accept the
  shipment (by waiving, or by ordering a new inspection that passes); SettlX's arbitration
  cannot release the milestone over a `FAIL` (decided 2026-11-17).
- **Fee.** The accepted offer's price, charged from the guaranty fund on the buyer's
  signature through the existing SecureX charge path. An offer whose price exceeds what is
  left in the fund cannot be accepted until the buyer tops up the fund; the refusal says so
  and leads to the top-up.
- **Cancellation.** Free before the buyer accepts an offer. After acceptance the whole price
  has been charged, and Outspection's cancellation terms decide what it keeps: the operator
  enters that, and the order records the rest as `refundDue`. The escrow cannot put money
  back into the fund, so SettlX pays `refundDue` to the buyer by an operator payment outside
  the escrow and records it on the order (`refundPaidAt`, the payment's reference, audited
  `INSPECTION_REFUND_PAID`), once.
- **Re-inspection.** After a `FAIL` (or a cancellation), the buyer may open a new order on
  the same milestone (contested result, or goods replaced); it goes through the same flow.
- **Offer expiry.** An offer past `validUntil` becomes `EXPIRED` and cannot be accepted.

## Guaranty-fund top-up

`DealEscrow` fixes `buffer` at `create`, and only `fund` pulls money in, so a live deal's fund
could not grow. The escrow gains `topUpBuffer(dealId, amount, nonce, sig)`:

- the buyer signs `TopUpBuffer(dealId, amount, nonce)` with the deal's key, and the escrow
  pulls `amount` from the buyer's own allowance (an EIP-2612 permit the buyer also signs,
  relayed by the platform: the buyer sends nothing);
- it only adds to `buffer`: the price, what was released, the fee and the parties never
  change, `bufferSpent <= buffer` still holds, and the unspent rest goes back to the buyer at
  settlement or refund as before;
- live deals only (`Active`, `Disputed`), each nonce once (top-up nonces `2000 + n`, clear of
  every other action); the event carries the deal id only.

A top-up lands at most once. A relay whose outcome is unknown (a lost confirmation) leaves
the top-up `UNCONFIRMED`, never failed; the buyer cannot start another top-up of the deal
while it is pending; its retry keeps the same row, number and escrow nonce (and the stored
signatures while the permit is good) and first asks the escrow whether that nonce was taken:
taken means it landed and nothing more moves, not taken means it is relayed again under the
same nonce, which the escrow accepts once. Only a top-up refused before anything was relayed
is `FAILED` and lets the next one take a new number. While a top-up is pending, the account
sweep leaves the buyer's deal address alone, so its money is not collected back mid-way.

The deal address is brought up to the amount as funding does: what it already holds, then
the buyer's SecureX account on a secure deal, then test money on the devnet. A public deal is
topped up only from what its deal address holds for now. A contract change means
redeploying `DealEscrow` on the SecureX devnet: every deal on the old escrow is orphaned,
which is accepted because devnet data is disposable.

## Screens (apps/web)

- **Deal setup, buyer:** per milestone, an *Inspection* toggle opening the quantity, unit,
  packing and packing detail, scope checkboxes and criteria rows.
- **Deal negotiation, seller:** per inspected milestone, the inspection site and window
  form; the seller's *Accept* stays disabled until each is complete.
- **Active deal, buyer and seller:** per inspected milestone, an inspection card: status
  timeline; the offers ranked by price, then proposed date, with accreditation and rating
  (buyer: *Accept and sign fee*); the report (verdict, criteria table, files); on a
  conditional, the buyer's *Accept with reserve* or *Dispute*; the buyer's *Waive
  inspection* behind a confirmation; on a cancelled order, the refund due, then paid; on a
  `FUND_SHORT` refusal, a way to the fund's top-up.
- **Active SecureX deal, guaranty fund:** what is left in the fund; for the buyer, an amount
  and *Top up* (signed with the deal's key) and the top-ups made.
- **Operator console (Rémi):** a queue of orders by status; an order page with a
  ready-to-copy summary laid out as Outspection's request form (title, product category,
  total quantity and unit, packing, description, what the inspector should look out for,
  reporting format, job type, quote deadline, then site and window), fields for the
  Outspection reference and offers, *Paid / scheduled*, file upload, the verdict per
  criterion, *Publish report*, *Cancel*; the summary's quantity and packing come from the
  buyer's terms. Cancelled orders that still owe the buyer a refund stay in the queue until
  Rémi records the payment's reference (*Mark the refund paid*).
- **Notifications:** each transition notifies whoever acts next (operator, buyer or seller).

## The API phase (later, not built now)

The `outspection` provider replaces the operator's steps one at a time: posting the
request, receiving offers and statuses by webhook, collecting the report and its structured
results. The buyer may then pick inspectors near the site from a ranked list, stored as the
order's `inviteList`. No buyer or seller screen changes. Requirements for Outspection are
in the shared document "SettlX × Outspection — Cahier des charges inspections".

## Retiring the in-house inspector flow

- `finalizeActivation` no longer calls `assignController`.
- The controller routes (`/v1/missions/*`, controller ranking and assignment) and the
  inspector app screens are removed from navigation and refuse new missions; existing rows
  are left untouched.
- `PartyType 'INSPECTOR'` users can no longer be created from the admin screens.

## Testing

- **Unit:** every state-machine transition and refusal (wrong status, expired offer, price
  above the fund, duplicate order); the release gate (pass, conditional accepted or not,
  fail, waived, milestone not inspected); the fee charged at the accepted price; each file
  upload anchors its SHA-256 in the audit log; the seller's accept refused without site
  and window; the quantity and packing rules; the refund due after a cancellation and its
  payment recorded once; the top-up's two signatures, nonce and funding source; a retry
  after a lost confirmation reusing the same nonce, and a second top-up refused while one
  is pending; the refund reference sealed.
- **Contract (Hardhat):** `topUpBuffer` adds to the buffer only, pays a cost the fund could
  not cover before, returns an unspent top-up at settlement and refund, is the buyer's alone
  to sign, binds deal and amount, takes each nonce once, pulls nothing not approved, and is
  refused on zero and outside `Active`/`Disputed`.
- **End to end on the devnet:** setup with an inspected milestone → seller enters the site
  → validation → operator enters offers → buyer accepts and signs → operator publishes a
  pass → release; plus a fail path, a conditional accepted with reserve, a waiver, an offer
  above the fund accepted after a top-up, and a cancellation after acceptance with its
  refund recorded paid. Run after redeploying `DealEscrow` on the devnet.
