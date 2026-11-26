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
