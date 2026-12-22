Domain model (`docs/03-domain-model.md`)

Core entities (full SQL in the file; summarized here): **Party** (buyer/seller/inspector/partner/bank, with KYC status and verified wallet), **Deal** (the central aggregate, with funding & payout currency, fee bps, escrow address, state), **ReleaseCondition** (per-deal, machine-evaluable, with evidence hash), **Inspection** (provider, status, report URI + hash, geo-coords), **EscrowTransaction** (kind, XDR, Horizon tx hash, signatures collected vs. threshold), and **AuditEvent** (append-only, hash-chained).

```sql
CREATE TABLE deals (
  id UUID PRIMARY KEY,
  reference TEXT UNIQUE NOT NULL,
  buyer_id UUID REFERENCES parties(id),
  seller_id UUID REFERENCES parties(id),
  corridor TEXT,
  asset_description TEXT,
  funding_currency TEXT CHECK (funding_currency IN ('USDC','EURC')),
  payout_currency  TEXT CHECK (payout_currency  IN ('USDC','EURC')),
  fx_mode TEXT CHECK (fx_mode IN ('NONE','PATH_PAYMENT')) DEFAULT 'NONE',
  max_slippage_bps INT DEFAULT 50,
  total_amount NUMERIC(20,2) NOT NULL,
  partial_pct NUMERIC(5,2) DEFAULT 0,
  fee_bps INT NOT NULL,                  -- 100–300
  state TEXT NOT NULL,
  escrow_address TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
-- (parties, release_conditions, inspections, escrow_transactions, audit_events
--  as previously specified, with Stellar fields)

Trade finance (November 2026: back-to-back deals, migrations `0039_back_to_back.sql` and `0042_b2b_carveout.sql`; deal loans, `0040_deal_loans.sql`; the schema is `services/deal-engine/src/db/schema.ts`):

- **`customers.trader`** (boolean, default false): the trader status, set only by a SettlX operator. A trader is the seller of a sale deal and the buyer of its purchase deal.
- **`deals.b2b_role`** (`SALE`, `PURCHASE` or null) and **`deals.b2b_fee_bps`** (the back-to-back part of a sale's `fee_bps`; 0 on any other deal). The role outlives the link; the fee rate stays on the sale after its link is erased.
- **`deal_links`**: one sale deal ↔ one purchase deal, with the trader (`trader_id`), `state` (`LINKED`, `ACTIVE`, `CLOSED`, `CANCELLED`), the supplier's payout channel (`supplier_channel`: `ACCOUNT`, `WALLET`, `WIRE`). One live link per sale; a purchase belongs to one link. Migration `0042_b2b_carveout.sql` dropped `b2b_held` and `b2b_split_refs`: nothing is split at collection or held on a link any more.
- **`b2b_supplier_payouts`**: one row per released sale milestone of a linked pair (link, sale, purchase, `seq`), with the amount owed to the supplier in base units (equal to that milestone's carve-out on the escrow), the channel, `status` (`DUE`, `PAID`), `ref` (the ledger ref `b2b:<row id>`, withdrawal id or wire order id once paid) and `collect_ref`, the carve-out's reference `carveout:<escrowDealId>:<releaseNonce>`. Unique on (purchase, `seq`).
- **The rider** (the supplier's carve-out per sale milestone and SettlX's collection address it is paid to) lives on chain only, in `DealEscrow` (`riderOf`, `carveOut`), until the escrow deal is purged. The database keeps no copy: the table is rebuilt from the purchase milestones' `tranche_amount` when needed. The trader's `ApproveRider` signature is kept with the deal's other party signatures (`securex_signatures`, action `rider`, party `SELLER`).
- **`milestones.tranche_amount`**: written for purchase-deal milestones (the supplier's amount for that milestone); every money calculation on a purchase reads it. `milestones.pre_dispute_state` keeps a disputed purchase milestone's earlier state.
- **`deal_loans`**: a loan on one deal (`deal_id`) to its buyer (`borrower_id`): requested amount, principal, yearly rate (`apr_bps`), term, status, dates (requested, offered, accepted, disbursed, due, delivered, closed), the lender's transfer (`disburse_tx`, `disburse_nonce`) and the operator's note (encrypted under the borrower's key). One live loan per deal (any status but `DECLINED`, `CANCELLED`). Kept when the deal is erased.
- **`loan_repayments`**: each repayment of a loan (`loan_id`): amount, interest part, principal part, excess, source (`ACCOUNT`, `DEAL_RETURN`, `DEPOSIT`, `PUBLIC_RETURN`), a unique ref, and the hot wallet's transfer to the lender (`transfer`, `tx`, `tx_nonce`).
- **`deposit_intents.loan_id`**: a deposit that repays a loan, minted to the lender wallet and never credited to an account.
- **`account_entries`** kinds `B2B_SUPPLIER` (a credit to a private supplier's account, on the purchase, from a carve-out the escrow paid into the hot wallet) and `LOAN_REPAY` (a debit from a private buyer's account repaying a loan); `account_entries.tx_nonce` (migration `0041`) on a `DEAL_FUND` entry.
- **`platform_settings`** keys `b2bFeeBps` (default 100), `loanMaxPct` (default 8000, basis points of the price) and `loanMaxTermDays` (default 365).

Relations: deal 1–0..1 live `deal_links` row as sale, 1–0..1 as purchase; `deal_links` 1–n `b2b_supplier_payouts`; deal 1–n `deal_loans` (at most one live); `deal_loans` 1–n `loan_repayments`; `deal_loans` 1–n `deposit_intents`. Erasing either deal of a pair deletes its link and supplier payouts; erasing a financed deal keeps its loans and repayments.

Invite by email (November 2026, migration `0043_invite_by_email.sql`; the schema is `services/deal-engine/src/db/schema.ts`):

- **`seller_invites`** (one row per invited address, any role despite the name): the invitee's future `user_id`, the inviter (`invited_by`), the address (encrypted under the invitee's key; `email_bidx`, its blind index, unique), the name, `token_digest` (an HMAC of the token, unique; the token itself is never stored in a form that can be read back), `for_mode` (the inviter's mode when invited: `SECURE` means the invitee waits for SettlX to make them secure), `status`, `expires_at` (7 days, extended by a resend), `created_at`, and since 0043: `role` (`SELLER` or `BUYER`, default `SELLER`: the invitee's party once registered), `deal_ref` (the reference the email named, encrypted, as `deals.reference` is), `email_queued_at` (when the email for the current token was queued; null until then), `resend_count` (0 to 3), `last_sent_at` (the last resend or re-invite), `mail_token` (the current token, encrypted, kept only until its email is queued; null once queued, accepted or ended). Index `(invited_by, created_at)` for the 20-per-24-hours cap.
- **The invitation's lifecycle.** `PENDING` from the invitation; a pending row past `expires_at` reads as `EXPIRED` (the row is not rewritten); `ACCEPTED` when the invitee registers (one transaction with the customer's creation; `mail_token` blanked); `REVOKED` is a valid status that nothing sets yet. A resend, or a re-invite by the same inviter, moves a `PENDING`, `EXPIRED` or `REVOKED` row to `PENDING` with a new token digest (the old link void), a new expiry, `resend_count` + 1, `last_sent_at` now and `email_queued_at` cleared until its email is queued; at most once per 24 hours and 3 times. An `ACCEPTED` row is final, and another inviter can never take the address.
- **`outbound_emails`**: the mail outbox. `kind` (`invite`), the address, subject, text and html bodies (all encrypted, global scope), `dedupe_key` (unique; `invite:<invitation id>:<resend count>`, so one token is mailed once), `status` (`PENDING`, `SENDING` while a pass holds it, `SENT`, `FAILED` to be retried, `DEAD` after 8 attempts), `attempts`, `next_attempt_at` (the backoff), `sent_at`, `last_error` (at most 200 characters, address-shaped text removed), `created_at`. Under Resend a `SENT` row's address, subject and bodies are overwritten with encrypted empty strings; under `MAIL_TRANSPORT=capture` they are kept, as the capture. Partial index on `next_attempt_at` for `PENDING`, `FAILED` and `SENDING`.
- **`contacts.name_bidx`** is no longer unique (0043): two invitees may bear the same name. A plain index replaces the unique one.

Relations: an invitee's `seller_invites.user_id` is their `contacts.user_id` from the invitation, and their `customers.user_id` once they register; `seller_invites` 1–n `outbound_emails` through the dedupe key (one per token mailed). Audit events `COUNTERPARTY_INVITED`, `COUNTERPARTY_INVITE_RESENT` and `COUNTERPARTY_REGISTERED` are in the platform log, with the address's blind index, never the address.

Bitcoin rail (November 2026, migrations `0045_bitcoin_rail.sql` and `0047_bitcoin_review.sql`, with `0046_deal_amount_precision.sql` for a deal's amount in BTC; the schema is `services/deal-engine/src/db/schema.ts`; customers reach it through a public deal in BTC, and nothing else does):

- **`bitcoin_deposit_addresses`**: one row per Bitcoin deposit (`deposit_id`): its Taproot `address` (unique), `derivation_index` (unique per network) and `attempt` (0 to 7, the draw that avoided a collision), when it was last read and last tried. A deposit's intent is a `deposit_intents` row with the same id.
- **`bitcoin_deposit_credits`**: one row per output paying a deposit address (`txid`, `vout`, `sats`; unique per outpoint and per `deposit_ref`), with its `state` (`PENDING`, `HELD`, `DUST`, `EXPIRED_INTENT`, `MINTING`, `CREDITED`, `REORGED_AFTER_CREDIT`), the block it is in, the mBTC `mint_tx` and the sweep that took it (`sweep_id`). A credit is also a `rail_deposit_credits` row, which the account ledger skips for Bitcoin.
- **`bitcoin_sweeps`**: the batch transaction that moves credited deposits to the treasury: `txid`, `raw_tx`, `inputs`, amounts, `state` (`PLANNED`, `BROADCAST`, `CONFIRMED`, `ABANDONED`), and the block a confirmed one is in (`block_hash`, `block_height`; null once it has left the chain). A partial unique index allows one open sweep per network.
- **`bitcoin_payments`**: the payment record of a withdrawal, unique on `redemption_ref` (and naming the `withdrawal_id`): destination, `net_sats`, the fee ceiling and what of it is the platform's above the quote (`platform_fee_sats`), the treasury outputs spent (`inputs`), `txid` and `raw_tx` once signed, earlier versions after a replacement by fee (`replaced`), `state` (`PLANNED`, `SIGNED`, `BROADCAST`, `CONFIRMED`, `REORGED_AFTER_PAY`, `ABANDONED`, `ABANDONED_CONFLICTED`) and a `version` every write compares and bumps.
- **`bitcoin_payment_claims`**: one row per treasury outpoint a payment has claimed (primary key network, `txid`, `vout`), written with the record, so no output is spent by two payments.

Amounts in the Bitcoin tables are satoshis (bigint); the withdrawal and credit rows elsewhere are in mBTC mirror units, 100 satoshis each. BTC is not a `fiat_currencies` row and not a `Currency`; its mirror token is `SECUREX_BTC_TOKEN`.
