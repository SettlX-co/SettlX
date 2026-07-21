# SettlX end-to-end demo (PowerShell)
# Prerequisite: the deal-engine API must be running on http://localhost:3000
#   cd services\deal-engine ; npx tsx src/server.ts

$ErrorActionPreference = "Stop"
$base = $env:SETTLX_API
if (-not $base) { $base = "http://localhost:3000" }

function Step($msg) { Write-Host "`n=== $msg ===" -ForegroundColor Cyan }

Step "Health check"
$health = Invoke-RestMethod -Uri "$base/health"
Write-Host "  service: $($health.service)  status: $($health.status)"

Step "Create deal (EU buyer EURC -> US seller USDC, 1,000,000 invoice, 200 bps fee)"
$deal = Invoke-RestMethod -Method Post -Uri "$base/v1/deals" -ContentType "application/json" -Body @'
{
  "buyerId": "00000000-0000-0000-0000-000000000001",
  "sellerId": "00000000-0000-0000-0000-000000000002",
  "fundingCurrency": "EURC",
  "payoutCurrency": "USDC",
  "totalAmount": "1000000.00",
  "feeBps": 200
}
'@
$id = $deal.id
Write-Host "  deal id      : $id"
Write-Host "  state        : $($deal.state)"
Write-Host "  fxMode       : $($deal.fxMode)"
Write-Host "  invoice      : $($deal.totalAmount)"
Write-Host "  funded(escrow): $($deal.fundedAmount)"
Write-Host "  platform fee : $($deal.feeAmount) (payer: $($deal.feePayer))"

Step "Clear compliance (KYC + sanctions) -> AGREED"
$r = Invoke-RestMethod -Method Post -Uri "$base/v1/deals/$id/compliance" -ContentType "application/json"
Write-Host "  state: $($r.state)"

Step "Provision on-chain 2-of-3 escrow -> ESCROW_READY"
$e = Invoke-RestMethod -Method Post -Uri "$base/v1/deals/$id/escrow" -ContentType "application/json"
Write-Host "  escrow : $($e.escrowAddress)"
Write-Host "  signers: $($e.signers)  threshold: $($e.threshold)"
Write-Host "  state  : $($e.state)"

Step "Inspection passed + funded -> FULLY_FUNDED"
$r = Invoke-RestMethod -Method Post -Uri "$base/v1/deals/$id/inspection" -ContentType "application/json"
Write-Host "  state: $($r.state)"

Step "Confirm docs/conditions -> RELEASE_PENDING"
$r = Invoke-RestMethod -Method Post -Uri "$base/v1/deals/$id/conditions" -ContentType "application/json"
Write-Host "  state: $($r.state)"

Step "Release: SettlX signs + Banque Delubac co-signs -> RELEASED (on-chain)"
$rel = Invoke-RestMethod -Method Post -Uri "$base/v1/deals/$id/release" -ContentType "application/json"
Write-Host "  state        : $($rel.state)"
Write-Host "  seller payout: $($rel.sellerPayout)  (full invoice amount)"
Write-Host "  platform fee : $($rel.platformFee)  (payer: $($rel.feePayer))"
Write-Host "  tx hash      : $($rel.txHash)"
Write-Host "  explorer     : $($rel.explorer)" -ForegroundColor Yellow

Step "Audit trail + integrity check"
$audit = Invoke-RestMethod -Uri "$base/v1/deals/$id/audit"
Write-Host "  events: $($audit.count)  chain intact: $($audit.chainIntact)" -ForegroundColor Green
$audit.events | ForEach-Object { Write-Host "    [$($_.actor)] $($_.eventType)" }

Write-Host "`nDemo complete. Open the explorer link above to verify the on-chain 2-of-3 release." -ForegroundColor Green
