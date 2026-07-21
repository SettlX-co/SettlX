# SettlX API (deal-engine)

Base URL (local): `http://localhost:3000`

All POST endpoints accept an empty body. The server registers a catch-all
content-type parser, so a `Content-Type` header is **not** required for bodyless
lifecycle calls.

## Endpoints

| Method | Path | Purpose | Resulting state |
|---|---|---|---|
| GET | `/health` | Liveness check | — |
| POST | `/v1/deals` | Create a draft deal | `DRAFT` |
| GET | `/v1/deals/:id` | Fetch a deal | — |
| POST | `/v1/deals/:id/compliance` | KYC + sanctions cleared | `AGREED` |
| POST | `/v1/deals/:id/escrow` | Provision on-chain 2-of-3 escrow | `ESCROW_READY` |
| POST | `/v1/deals/:id/inspection` | Inspection passed + funded | `FULLY_FUNDED` |
| POST | `/v1/deals/:id/conditions` | Confirm docs/conditions | `RELEASE_PENDING` |
| POST | `/v1/deals/:id/release` | SettlX signs + Delubac co-signs | `RELEASED` |
| GET | `/v1/deals/:id/audit` | Full audit trail + integrity check | — |

## Create a deal

`POST /v1/deals`

```json
{
  "buyerId": "00000000-0000-0000-0000-000000000001",
  "sellerId": "00000000-0000-0000-0000-000000000002",
  "fundingCurrency": "USDC",
  "payoutCurrency": "USDC",
  "totalAmount": "100.00",
  "feeBps": 200
}
```

Returns `201` with the created deal (state `DRAFT`).

## Release

`POST /v1/deals/:id/release` returns the final state, the on-chain transaction hash,
and a Stellar Explorer link:

```json
{
  "state": "RELEASED",
  "txHash": "c7b964b53a18b2aa242b60aa4f57d908d4c705422bb77a8349d80560f710ac6e",
  "explorer": "https://stellar.expert/explorer/testnet/tx/c7b9..."
}
```

## Audit

`GET /v1/deals/:id/audit` returns `{ chainIntact, count, events[] }`. A healthy deal
produces 11 events ending in `SETTLED_ONCHAIN`, with `chainIntact: true`.

## Reproducible demo (PowerShell)

```powershell
$deal = Invoke-RestMethod -Method Post -Uri http://localhost:3000/v1/deals `
  -ContentType "application/json" `
  -Body '{"buyerId":"00000000-0000-0000-0000-000000000001","sellerId":"00000000-0000-0000-0000-000000000002","fundingCurrency":"USDC","payoutCurrency":"USDC","totalAmount":"100.00","feeBps":200}'
$id = $deal.id

Invoke-RestMethod -Method Post -Uri "http://localhost:3000/v1/deals/$id/compliance"
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/v1/deals/$id/escrow"
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/v1/deals/$id/inspection"
Invoke-RestMethod -Method Post -Uri "http://localhost:3000/v1/deals/$id/conditions"

$release = Invoke-RestMethod -Method Post -Uri "http://localhost:3000/v1/deals/$id/release"
Write-Host "State: $($release.state)  Tx: $($release.txHash)"
Write-Host "Explorer: $($release.explorer)"

$audit = Invoke-RestMethod -Uri "http://localhost:3000/v1/deals/$id/audit"
Write-Host "Chain intact: $($audit.chainIntact)  Events: $($audit.count)"
```

## Known gaps / TODO

- `/release` currently defaults the amount; should derive from `totalAmount` minus fee.
- No `GET /v1/deals` list endpoint yet.
- No JSON-schema validation on `POST /v1/deals` (malformed input fails downstream
  rather than returning a clean 400).
