# Back-to-back deals

> **Superseded by `2026-11-26-escrow-supplier-carveout-design.md` for the split.** The escrow now pays the supplier's share of each released sale milestone to SettlX's collection address in the release itself (a rider the trader signs at acceptance). The collection-time split, the money held on the link, the chain-ahead guard and `B2B_TRANCHE_DIVERTED` are removed wherever this spec describes them. The rest of this spec stands.

Date: 2026-11-24. Status: approved. The business decisions are the user's, made in conversation on 2026-11-24. The implementation decisions marked *(decided)* were taken while the user was away, under their instruction to decide and deploy.

## Why

A trader buys goods from a supplier and sells them to an end buyer. A bank does this with a back-to-back letter of credit: the end buyer's LC secures a second LC to the supplier, so the trader puts up no cash, and neither outside party learns who the other is or what they pay. SettlX does the same with two linked deals and one escrow.

## Decisions taken

1. **A trader status.** A SettlX operator grants it on the admin user page. SettlX itself trades through its own company account, which carries the flag.
2. **Two linked deals.** The trader is seller on the **sale** deal with the end buyer, and buyer on the **purchase** deal with the supplier. The purchase deal is always private: encrypted, and erased at close.
3. **One rail end to end.** A crypto sale has a crypto purchase. A fiat sale has a fiat purchase in the same currency; that money is held in the bank and mirrored on SecureX by the currency's mirror token. There is no currency exchange between the two legs.
4. **The end buyer's escrow pays the supplier.** The trader puts up no cash. Only the sale deal holds money (option 1: one escrow, split release).
5. **The supplier is paid when the matched sale milestone is released**, never before. If the sale is refunded, the supplier's unreleased milestones are not paid. Whatever the trader and supplier still disagree on is recorded as a dispute on the purchase deal, which holds no money.
6. **Fee.** The end buyer pays an extra **1%** of the sale amount on top of the usual deal fee. The fee shows as its own line, so the end buyer knows the sale is back-to-back. It applies when SettlX is the trader too.
7. **Privacy.** Each party sees only their own deal (section 3). The purchase deal is private even when the supplier is a public user. The on-chain trace of a public-crypto supplier payout is an accepted gap.

## 1. The trader status

- New column `customers.trader boolean not null default false`. Only `requireSettlx` changes it: `PUT /v1/admin/people/:userId/trader {trader}`, with step-up `admin-trader`. Each change writes audit event `CUSTOMER_TRADER_CHANGED {userId, from, to}`.
- Granting the status needs approved KYC (`TRADER_KYC_REQUIRED`).
- Revoking it is refused while the trader has a linked pair that isn't closed (`TRADER_HAS_OPEN_PAIRS`).
- *(decided)* A trader passes the route checks that test `u.party`: creating a deal as buyer, claiming a milestone as seller, and accepting or disputing a milestone as buyer. These checks become `u.party === X || u.trader`. The `userId` checks, which compare the caller with the deal's buyer or seller, are unchanged.
- The admin user page (`AdminUser.tsx`) gets a "Trader" switch with a confirmation, next to the mode switch.

## 2. Linking a pair

*(decided)* **The end buyer creates the sale deal**, as for any deal, with the trader as seller. Deal creation stays with the buyer, together with its KYC and milestone checks. The trader links the purchase deal while the sale is PROPOSED, before accepting it.

### Creating the purchase deal

`POST /v1/deals/:saleId/purchase` is open to the sale's seller when that seller has `trader = true` and the sale is PROPOSED with no link yet. The body is `{supplierId, assetDescription?, amounts: [{seq, amount}]}`, with one amount per sale milestone.

The new deal is created as follows:
- **Parties:** the buyer is the trader; the seller is the supplier, an existing customer or a pending invitee as today.
- **Stamp:** `privacy = 'SECURE'`. `rail`, `currency`, `bankId`, `fundingCurrency`, `payoutCurrency` and `settlementChain` are copied from the sale. `chain` is null. `feeBps = 0`: a purchase deal carries no fee.
- **`totalAmount`:** the sum of the amounts.
- **Milestones:** one per sale milestone, with the same `seq` and `title`. Each one's amount goes into `milestones.tranche_amount`, a column that exists but has never been written. `pct` is set for display only, from the amounts rounded so they total 100. Every money calculation reads `tranche_amount`.
- **Inspections:** none on the purchase deal (`inspection_required = false`).
- **State:** the deal starts in DRAFT. The trader submits it through the existing `POST /v1/deals/:id/submit`, which moves it to PROPOSED for the supplier.

The route checks, in this order:
- The sale is at least as far as PROPOSED and is a SecureX deal (`settlementChain = 'securex'`); otherwise `B2B_SALE_NOT_LINKABLE`.
- The caller is a trader (`TRADER_REQUIRED`).
- The supplier is neither the end buyer nor the trader (`B2B_SUPPLIER_INVALID`).
- There is one amount per sale milestone (`B2B_MILESTONES_MISMATCH`).
- Every amount is above 0, and at or below the sale tranche for that `seq` (`B2B_MARGIN_NEGATIVE`). The sale tranche is `trancheOf(sale, seq)` in the token's base units. Each amount is converted to base units before the comparison.
- For a fiat sale, the supplier is a FIAT or BOTH user with a bank account in the currency (`CURRENCY_NOT_OFFERED`). Whether that account is verified is checked when the supplier accepts.

### The link and the fee

- New table `deal_links`: `saleDealId` (unique), `purchaseDealId` (unique), `traderId`, `createdAt`, and `state` (`LINKED`, `ACTIVE`, `CLOSED` or `CANCELLED`).
- Linking sets `deals.b2b_fee_bps` on the sale to the setting `b2bFeeBps`. This is a new key in `platform_settings`, default 100 and range 0–1000, editable in the admin fees panel. The sale's `feeBps` becomes the base fee plus `b2bFeeBps`.
- The extra fee is collected with the usual fee: on chain, at activation, out of the guaranty fund. It therefore needs no new money path. `create` requires `fee <= buffer`, and 3% is under the 10% buffer.
- `GET /v1/deals/:id` returns `b2bFeeBps` and `b2bFeeAmount` beside `feeAmount`, so the end buyer sees two fee lines. It also returns `backToBack: true` for the end buyer, and the link details for the trader.

### Supplier acceptance

The supplier accepts the purchase deal through the existing `POST /v1/deals/:id/accept`. For a purchase deal this:
- skips the SecureX activate signature and the party permit, since the purchase has no escrow;
- skips the mode match: the purchase is private whatever the supplier's mode;
- requires the supplier's **payout channel** to be set. *(decided)*:
  - **Fiat:** a verified bank account in the currency, as for a public fiat seller (`BANK_ACCOUNT_REQUIRED`, `BANK_ACCOUNT_UNVERIFIED`), stored in the purchase deal's `sellerBankAccountId`.
  - **Crypto, secure supplier:** their SecureX account. Nothing more to give.
  - **Crypto, public supplier:** a wallet and a chain. For a public sale this is the sale's chain; for a secure sale, any chain in `availableRails()`. It is stored in the purchase deal's `sellerPayoutWallet` and `chain`, checked with `walletValidForChain` and `refuseWalletCannotReceive`.
  - The channel is stored in `deal_links.supplierChannel` (`ACCOUNT`, `WALLET` or `WIRE`).

### Activating the pair

- The trader can accept the sale only once the purchase is ACCEPTED (`B2B_PURCHASE_NOT_ACCEPTED`).
- When the sale is activated (`finalizeActivation`), the purchase deal goes to ACTIVE in the same database transaction, through a direct state write: it has no escrow, so `FINALISE` doesn't apply. The link becomes ACTIVE.

### Before activation

- **Trader cancels the purchase.** This is allowed while the sale is not ACTIVE. The purchase goes to CANCELLED, the link to CANCELLED, and the sale's `b2b_fee_bps` to 0 with `feeBps` back to the base fee. The sale is then an ordinary deal.
- **Supplier rejects the purchase.** It goes back to DRAFT as any rejected deal does. The trader may edit the amounts and submit again, or cancel.
- **The sale goes back to DRAFT** (trader rejects it) **or is cancelled.** The purchase is cancelled, as above.
- **Once the pair is ACTIVE**, neither deal can be cancelled on its own. The sale's milestones were fixed when it was submitted.

## 3. What each party sees

| | Sale deal | Purchase deal | The link |
|---|---|---|---|
| End buyer | Everything; a back-to-back fee line | Nothing | That the sale is back-to-back |
| Supplier | For each matched milestone: waiting, released or refunded, and the inspection outcome | Everything; amounts covered in escrow once the sale is funded | That they are paid when the matched sale milestone is released |
| Trader | Everything | Everything | Margin per milestone, supplier payout status |
| SettlX operators | As today | As today for a private deal | Yes |

- The supplier's view of the purchase deal carries `saleStatus` for each milestone (`WAITING`, `RELEASED`, `PAID` or `REFUNDED`) and `inspectionOutcome` (`PASS`, `FAIL`, `CONDITIONAL` or null), read from the sale's inspection order for that `seq`. No other sale field reaches the supplier: no amount, no name, no deal id.
- **Covered.** Once the sale is ACTIVE, the purchase deal reports `covered: true`.
- **Documents.** The trader forwards a purchase-deal document to the sale deal with `POST /v1/deals/:purchaseId/documents/:docId/forward`. This writes a new `deal_documents` row on the sale, with its own blob copy and SHA-256, and audit `B2B_DOCUMENT_FORWARDED`. Before forwarding, the web app warns "this document may name your supplier". The trader can still upload their own invoice on the sale, as today.
- **Public-crypto trace.** The supplier's payout on a public-crypto sale is a separate vault payout on the chain. Nothing on chain names the supplier or the deal, but anyone reading the chain can see the payout reach a second wallet. This is accepted (decision 7).

## 4. The split release

Releases stay exactly as today. The end buyer and one other signer release a sale milestone, and the escrow pays the whole tranche to the trader's deal address for the sale. The split happens when the engine collects that address, in the 15-second passes. The escrow is unchanged, so no contract changes.

### What the supplier is owed

The supplier is owed, for each sale milestone in state RELEASED, the `tranche_amount` of the purchase milestone with the same `seq`, minus what has already been paid for it.

New table `b2b_supplier_payouts`:
- `id`, `linkId`, `saleDealId`, `purchaseDealId`, `seq`
- `amount` (base units, text)
- `channel`: `ACCOUNT`, `WALLET` or `WIRE`
- `status`: `DUE` or `PAID`
- `ref`: the ledger ref, withdrawal id or wire order id
- `createdAt`, `paidAt`
- unique on `(purchaseDealId, seq)`

`recordMilestoneReleased` inserts the `DUE` row for a linked sale milestone in the same database step that sets the sale milestone RELEASED. It also sets the purchase milestone RELEASED. `ON CONFLICT DO NOTHING` makes this idempotent.

### Collecting and splitting

Each pass that collects the trader's sale deal address handles a linked sale in this order:

1. **Guard: bookkeeping must have caught up with the chain.** The pass reads the escrow's released total on chain. If it is above the sum of the tranches of the sale milestones the database marks RELEASED, the release was done on chain but its bookkeeping hasn't run yet, for example after a crash. The pass then collects nothing from this deal and tries again next pass. Without this guard, the pass would pay the trader money that belongs to the supplier.
2. **Pay the supplier first.** The collected amount C goes to the `DUE` rows in `seq` order, each one paid in full or not at all. Then the trader gets C minus the supplier rows paid. If C can't cover the next `DUE` row, which can't happen when amounts are within their tranches, the rest stays uncollected on the deal address and the pass logs it.

The pass that collects is the one for the sale's mode: `accountsTick` for a secure sale, `publicPayoutsTick` for a public crypto sale, `fiatPayoutsTick` for a public fiat sale. The trader's part is paid exactly as today: a `DEAL_RETURN` credit, a `PUBLIC_PAYOUT` row to `sellerPayoutWallet`, or a wire order, for C minus the supplier part.

The supplier's part follows the supplier's channel, fixed when they accepted:
- **`ACCOUNT`** (crypto, secure supplier): `credit` of kind `B2B_SUPPLIER` to the supplier's account, ref `b2b:<payoutId>`.
- **`WALLET`** (crypto, public supplier): a `securex_withdrawals` row from the hot wallet to the supplier's wallet on their chain, party `SUPPLIER`, purpose `B2B_SUPPLIER`, with the 0.2% transfer fee as on any payout, `collectRef = <collectRef>#b2b:<payoutId>`. The existing payer burns and pays it.
- **`WIRE`** (fiat): a `fiat_wire_orders` row with party `SUPPLIER` (a new value), the supplier's `userId` and the purchase deal's `sellerBankAccountId`, purpose `PAYOUT`, `collectRef` as above. `accountProblem` checks the supplier's account the same way, and a problem holds the order as it does today.

- **Ledger invariant.** The ledger still equals the hot wallet on secure deals, because the credits add up to C.
- **Paid.** A supplier row is `PAID` once its ledger entry, withdrawal row or wire order exists, written in the same transaction as the trader's part.
- **Completion.** When every purchase milestone is PAID and the sale is COMPLETED, the purchase deal goes to COMPLETED and the link to CLOSED.

### Refunds and disputes

- **Sale refunded.** When the sale is REFUNDED, every purchase milestone not yet released becomes `REFUNDED`, and the purchase deal goes to REFUNDED. No money moves on the purchase deal, and the link goes to CLOSED. Supplier rows already `DUE` are still paid: their milestones were released before the refund.
- **Purchase milestone disputed.** The trader can dispute a purchase milestone through the existing dispute route, for example because the supplier's documents don't comply. *(decided)* While a purchase milestone is DISPUTED, SettlX refuses to be a signer on the matching sale release (`B2B_PURCHASE_DISPUTED`). The end buyer and the trader can still release together: the trader's signature means they accept. A SettlX operator closes the dispute from the purchase deal (`POST /v1/deals/:purchaseId/milestones/:seq/resolve`, SETTLX with step-up), which sets the milestone back to its earlier state. No money moves.

## 5. Erasure and compliance

- **The purchase deal is erased when it closes** (COMPLETED, REFUNDED or CANCELLED) and none of its supplier payouts is `DUE`. It has no escrow, so `eraseTick` takes it through a separate branch: no chain read, no share-destroyed attestations, `recordCompliance` first, then `eraseDeal`.
- **What erasure removes.** `eraseDeal` also deletes the `deal_links` row and the `b2b_supplier_payouts` rows, whichever side is erased first. A sale deal that is kept (public) keeps `b2b_fee_bps` but loses its link once the purchase is erased.
- **The compliance snapshot of a purchase deal** includes the link (`saleDealId`), the supplier payouts and their channels.
- **The sale's eraser guard** (`owedOnInspectionsOrTopUps`, renamed `owedBeforeErase`) also waits while a supplier payout is `DUE`.

## 6. Screens

- **Admin user page:** the Trader switch.
- **Admin fees panel:** "Back-to-back fee".
- **Sale deal page, trader:** a "Back-to-back" panel.
  - While the sale is PROPOSED with no link: "Buy for this sale". This opens a form with the supplier picker and an amount per milestone, showing the margin per milestone as the trader types.
  - Once linked: the purchase deal's state, a link to it, margin per milestone, and supplier payout status.
- **Sale deal page, end buyer:** a "Back-to-back" pill. The fee grid shows the deal fee and the back-to-back fee on separate lines.
- **Purchase deal page, supplier:**
  - the "Privé" pill
  - "Covered in escrow" once the pair is active
  - the sale status and inspection outcome per milestone
  - the payout channel: entered at acceptance and shown afterwards
- **Purchase deal page, trader:** a Forward button on each document, with the warning.
- **Locales:** every new string in en, fr, zh, uk and ru, and every new error code handled in `mode-refusal.ts` or listed as needing no extra message (`error-code-coverage.test.ts`).

## 7. Out of scope

- Currency exchange between the legs.
- A purchase amount above the sale tranche, where the trader would cover the gap. That comes with deal loans.
- An inspection ordered on the purchase deal.
- One sale backed by several purchases.
- A per-milestone refund: SecureX refunds what is left of the whole deal.
- Moving money on a purchase-deal dispute.

## 8. Testing

- **Unit tests**, with pure functions where the code allows:
  - the purchase validation, with every refusal code
  - the split planner: amounts collected, the `DUE` rows, the chain-ahead-of-database guard, several releases bundled into one collection, a short collection
  - the fee with and without the link
  - the visibility filter for each viewer
  - each pass's split, with fakes: account credit, public payout, wire order
  - the purchase erasure branch
  - the trader party checks
  - the new routes in a `registerB2bRoutes(app, deps)` module tested with `app.inject`, following `inspections/routes.ts`
- **End to end on the devnet** (`src/e2e-b2b.ts`):
  - a secure crypto pair with a secure supplier: two milestones released, supplier account credits, trader remainder, fee on chain equal to base plus 1%
  - a secure sale with a public supplier paid to a wallet
  - a public crypto pair
  - a public fiat pair with an operator-confirmed wire and two wire orders
  - a sale refunded after one release: the supplier is paid for the first milestone only
  - refusals: negative margin, accepting the sale before the purchase is accepted, revoking a trader with an open pair
  - the purchase deal erased after closing
