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