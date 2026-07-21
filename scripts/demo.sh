#!/usr/bin/env bash
# SettlX end-to-end demo (bash)
# Prerequisite: the deal-engine API must be running on http://localhost:3000
#   cd services/deal-engine && npx tsx src/server.ts
# Requires: curl, jq

set -euo pipefail
BASE="${SETTLX_API:-http://localhost:3000}"

step() { printf "\n=== %s ===\n" "$1"; }
post() { curl -sS -X POST "$BASE$1" -H "Content-Type: application/json" ${2:+-d "$2"}; }

step "Health check"
curl -sS "$BASE/health" | jq -r '"  service: \(.service)  status: \(.status)"'

step "Create deal (EU buyer EURC -> US seller USDC, 1,000,000 invoice, 200 bps fee)"
DEAL=$(post /v1/deals '{
  "buyerId":"00000000-0000-0000-0000-000000000001",
  "sellerId":"00000000-0000-0000-0000-000000000002",
  "fundingCurrency":"EURC",
  "payoutCurrency":"USDC",
  "totalAmount":"1000000.00",
  "feeBps":200
}')
ID=$(echo "$DEAL" | jq -r '.id')
echo "$DEAL" | jq -r '"  deal id      : \(.id)\n  state        : \(.state)\n  fxMode       : \(.fxMode)\n  invoice      : \(.totalAmount)\n  funded(escrow): \(.fundedAmount)\n  platform fee : \(.feeAmount) (payer: \(.feePayer))"'

step "Clear compliance (KYC + sanctions) -> AGREED"
post "/v1/deals/$ID/compliance" | jq -r '"  state: \(.state)"'

step "Provision on-chain 2-of-3 escrow -> ESCROW_READY"
post "/v1/deals/$ID/escrow" | jq -r '"  escrow : \(.escrowAddress)\n  signers: \(.signers)  threshold: \(.threshold)\n  state  : \(.state)"'

step "Inspection passed + funded -> FULLY_FUNDED"
post "/v1/deals/$ID/inspection" | jq -r '"  state: \(.state)"'

step "Confirm docs/conditions -> RELEASE_PENDING"
post "/v1/deals/$ID/conditions" | jq -r '"  state: \(.state)"'

step "Release: SettlX signs + Banque Delubac co-signs -> RELEASED (on-chain)"
REL=$(post "/v1/deals/$ID/release")
echo "$REL" | jq -r '"  state        : \(.state)\n  seller payout: \(.sellerPayout)  (full invoice amount)\n  platform fee : \(.platformFee)  (payer: \(.feePayer))\n  tx hash      : \(.txHash)\n  explorer     : \(.explorer)"'

step "Audit trail + integrity check"
AUDIT=$(curl -sS "$BASE/v1/deals/$ID/audit")
echo "$AUDIT" | jq -r '"  events: \(.count)  chain intact: \(.chainIntact)"'
echo "$AUDIT" | jq -r '.events[] | "    [\(.actor)] \(.eventType)"'

printf "\nDemo complete. Open the explorer link above to verify the on-chain 2-of-3 release.\n"
