# SettlX API (deal-engine)

Base URL (local): `http://localhost:3000` · on the devnet: `https://secure.qwilon.com/api`
(nginx proxies `/api/` to deal-engine on the same origin)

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
| POST | `/v1/deals/:id/release` | Two of buyer, seller and SettlX sign *(escrows before 18 Sep 2026: SettlX + Delubac)* | `RELEASED` |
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

## SecureX settlement

Deals settled on SecureX use a separate set of routes. The platform holds the
registrar role and relays every transaction; counterparties sign EIP-712 typed data
and never send anything except the buyer's own `fund`. All require a session.

| Method | Path | Purpose |
|---|---|---|
| GET | `/v1/securex/config` | Chain id, escrow and token addresses — enough to build typed data, no keys |
| POST | `/v1/securex/deals` | Record the deal, then create it on chain |
| POST | `/v1/securex/deals/:dealId/activate` | Relay buyer's and seller's activation signatures; **the platform fee is paid here** |
| POST | `/v1/securex/deals/:dealId/release` | Relay a two-signature release |
| GET | `/v1/securex/deals/:dealId` | Read the deal back from the chain |

### Create a SecureX deal

`POST /v1/securex/deals` — unlike the routes above, this one takes a body.

```json
{
  "buyer": "0x…", "seller": "0x…", "platform": "0x…",
  "total": "8500000000",
  "deadline": "1793000000",
  "contentHash": "0x…",
  "commitments": ["0x…", "0x…", "0x…"],
  "content": "<base64 ciphertext>",
  "displayAmount": "8500",
  "feeBps": 200
}
```

`total` is the goods price in **token base units**, as a string. `dealId` is never
accepted from the client: the server derives it as `keccak256` of the database row it
creates, so a caller cannot choose, collide with or squat one. `feeBps` is optional
and defaults to 200 (2%); it must be between 0 and 1000, because the fee is paid out
of the 10% guaranty fund and cannot exceed it.

Returns `201`:

```json
{
  "txHash": "0x…", "dealId": "0x…", "dealRowId": "<uuid>",
  "total": "8500000000", "buffer": "850000000", "fee": "170000000",
  "toFund": "9350000000"
}
```

**The buyer must approve `toFund`, not `total`.** `fund` pulls the price and the
guaranty fund in one transfer, so an approval for the price alone makes it revert.
`buffer` and `fee` are worked out by the server from `total` with integer arithmetic,
and the client should use them as returned rather than recompute ten per cent itself.

## SecureX deals

A deal whose `settlementChain` is `securex` is approved with the parties' own signatures.

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/deals/:id/securex/sign/:step` | buyer or seller | The exact EIP-712 message to sign for a step: `activate`, `permit`, `release-<seq>`, `charge-<seq>` or `refund`. `409 DEAL_KEY_REQUIRED` until the caller has registered a key for the deal (`POST /v1/signing-keys`). |
| POST | `/v1/deals/:id/securex/charges/:seq` | buyer | Approve the inspection fee on milestone `seq` being paid from the guaranty fund; pays it at once if the inspector has already reported. Body `{ signature }`. |

On a SecureX deal these approval bodies carry signatures: `accept` (seller) `{ signature }`
over `activate`; `finalise/propose|cosign` (buyer) `{ activateSignature, permitSignature,
permitDeadline }`; milestone `release/propose|cosign` and `refund/propose|cosign` (buyer or
seller) `{ signature }`. Each is checked against the party's registered deal key before the
approval is recorded: `400 SIGNATURE_REQUIRED`, `400 SIGNATURE_INVALID`, `409 DEAL_KEY_REQUIRED`.
Banque Delubac's approvals are refused (`409 NO_SECUREX_SEAT`), as are the deal-level
`release/propose|cosign` (`409 RELEASE_BY_MILESTONE`) and the buyer's timelock refund
(`409 NO_UNILATERAL_REFUND`).

### Money in and out of a SecureX deal

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/deals/:id/securex/deposits` | anyone on the deal | What funding takes, what the buyer's deal address holds, and the deposits opened. |
| POST | `/v1/deals/:id/securex/deposits` | buyer | `{ network }` (`stellar-testnet` or `ethereum-sepolia`). Open a deposit for the shortfall and the amount to send (0.2% added): on Stellar a fresh account to pay; on Sepolia a reference to pass to the deposit contract, with the contract, token and chain. `409 DEAL_KEY_REQUIRED`, `409 RAIL_UNAVAILABLE`. |
| POST | `/v1/deals/:id/securex/deposits/:depositId/devnet-pay` | buyer | Devnet only: SettlX makes the deposit itself, a real payment on the test network. |
| POST | `/v1/rails/sepolia/test-usdc` | any customer | Devnet only: `{ address }` receives 5,000 test USDC on Sepolia. |
| GET | `/v1/deals/:id/securex/withdrawals` | buyer or seller | My deal address's balance and my withdrawals. |
| GET | `/v1/deals/:id/securex/withdrawals/sign?network=&amount=&destination=` | buyer or seller | The permit and the destination message to sign, and the fee. |
| POST | `/v1/deals/:id/securex/withdrawals` | buyer or seller | `{ network, amount, destination, permitDeadline, permitSignature, intentSignature }`. The destination is a Stellar account or an Ethereum address. Both signatures are checked against the caller's deal key (`400 SIGNATURE_INVALID`); a Stellar destination must accept the asset. Paid in the background: REQUESTED, BURNED, PAID (or FAILED, with nothing taken). |
| POST | `/v1/rails/stellar/test-account` | any customer | Devnet only: a fresh Stellar testnet account that accepts the asset, to withdraw to. |

| GET | `/v1/deals/:id/securex/erase` | buyer or seller | Once the escrow has closed the deal: the "share destroyed" message to sign. |
| POST | `/v1/deals/:id/securex/erase` | buyer or seller | `{ signature }`. Records the caller's attestation; the deal is erased once nothing is left on it. A withdrawal made after the deal closed carries the same attestation as `destroySignature`. |

An erased deal answers `GET /v1/deals/:id` with `{ id, state, erasedAt }` only, and no
longer appears in anyone's deal list.

While a deposit the buyer opened has not fully arrived, the buyer's finalisation
approval is refused with `409 DEPOSIT_PENDING`.

## Identity verification (KYC)

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/kyc/me` | customer | Own status and details. The document number is never returned. |
| POST | `/v1/kyc` | customer | Submit or resubmit details. `409 ALREADY_VERIFIED` once approved. |
| POST | `/v1/kyc/document` | customer | Upload the ID scan (multipart). PDF, JPEG, PNG or WebP, judged by the file's first bytes; anything else is `415 UNSUPPORTED_DOCUMENT_TYPE`. `?side=back` stores the back of an ID card, where its MRZ is. A replaced scan is deleted. Starts the document check. |
| GET | `/v1/kyc` | operator (SettlX, Delubac read-only) | The review queue, decrypted. |
| POST | `/v1/kyc/:id/decision` | operator | `APPROVE` or `REJECT`; a rejection needs a reason. |
| POST | `/v1/kyc/:id/check` | SettlX operator | Run the document check again (`202`); the result appears on the queue row as `documentCheck`. |
| POST | `/v1/kyc/:id/screen` | SettlX operator | Screen the application against the sanctions lists again, now; returns the result. |
| GET | `/v1/kyc/sanctions/lists` | operator | The four lists in use, their entry counts and when each was last downloaded. |
| GET | `/v1/kyc/:id/document` | SettlX operator | The ID scan, for review. Served inline with `Cache-Control: no-store`, after its SHA-256 is checked against the upload (`502 DOCUMENT_INTEGRITY` if not). Every viewing is audited as `KYC_DOCUMENT_VIEWED`. `404 NO_DOCUMENT` when none is on file. |
| POST | `/v1/kyc/:id/erase` | SettlX operator | Body `{ "reason": "…" }`, required. Deletes the stored scan, then nulls every encrypted field and sets status `ERASED` (which the deal gate treats as not verified). Audited as `KYC_ERASED`. If the scan cannot be deleted, nothing is erased: `502`, or `409 DOCUMENT_NOT_DELETABLE` for a pre-migration IPFS reference. |

ID scans uploaded from now on are sealed under the customer's own key rather than the
shared document key; earlier scans still open under the shared key.

**Approving** (`/decision` with `APPROVE`) needs a `note` when the sanctions screen is not
`clear` (a possible match, or not screened yet): `409 SANCTIONS_UNRESOLVED` otherwise.

**Document check.** After every upload or change of details the server reads the MRZ off
the stored scan (OCR, then ICAO 9303 check digits) and compares it with the typed name,
birth date, document number, country and document type, and checks expiry. The queue row
carries the result as `documentCheck`: `verdict` is `consistent`, `needs_attention` or
`unreadable`. It informs the reviewer and approves nothing.

**Sanctions screen.** The official OFAC, UN, EU and UK lists are downloaded by the service
twice a day, and every application is screened again when one changes. The queue row
carries `sanctionsCheck`: `status` is `clear`, `review` (a name match not discounted by
birth year) or `unavailable` (a list has not loaded), with each match's list reference.

Neither result is ever returned to the applicant: `/v1/kyc/me` omits both.

## Known gaps / TODO

- `/release` currently defaults the amount; should derive from `totalAmount` minus fee.
  *(Not re-verified since the buffer moved into the escrow.)*
- ~~No `GET /v1/deals` list endpoint yet.~~ Exists — `GET /v1/deals`, paginated, with
  search and state filters.
- ~~No JSON-schema validation on `POST /v1/deals`.~~ Exists — `createDealSchema`
  validates the body and returns a clean `400`.
