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

`POST /v1/deals` — a verified buyer only (`403 KYC_REQUIRED` otherwise); the buyer is
the session's user.

```json
{
  "sellerId": "<seller user id>",
  "totalAmount": "100.00",
  "buyerCountry": "FR",
  "hsCode": "080131",
  "originCountry": "CI",
  "destinationCountry": "FR",
  "fundingCurrency": "USDC",
  "payoutCurrency": "USDC",
  "feeBps": 200
}
```

Required: `sellerId`, `totalAmount` (`^\d+(\.\d{1,2})?$`, above zero), `buyerCountry`,
and — because anti-money-laundering rules need them in the deal's compliance record —
`hsCode` (the goods' Harmonized System code, `^\d{6}(\d{2}){0,2}$`: six digits, or the 8
or 10 of a national tariff), `originCountry` and `destinationCountry` (ISO 3166 alpha-2,
`^[A-Z]{2}$`: the countries the goods leave and reach). A body without them is a `400`.
Optional: `reference`, `fundingCurrency` and `payoutCurrency` (`USDC`/`EURC`), `feeBps`,
`lcMode`, `assetDescription`, `productType`, `destinationPort` (UN/LOCODE),
`governingLawCountry`, `incoterm`, and the deal's one rail with what it needs:
`rail` (`CRYPTO`/`FIAT`: money comes in and goes out on the same rail), `currency`
(ISO 4217, fiat only), `buyerBankAccountId` (the buyer's verified refund account in that
currency, fiat only), `chain` (one of the deployment's rails, e.g. `ethereum-sepolia`,
public crypto only) and `buyerRefundWallet` (an address on that chain, public crypto only).
Buyer and seller must be in the same mode (public or secure) and share the rail; a secure
deal is always `CRYPTO` and needs none of the others. A refusal is a `409` with a `code`:
`MODE_MISMATCH`, `RAIL_NOT_SHARED`, `RAIL_NOT_ALLOWED_SECURE`, `CURRENCY_NOT_OFFERED`,
`BANK_ACCOUNT_REQUIRED`, `BANK_ACCOUNT_UNVERIFIED`, `WALLET_INVALID_FOR_CHAIN` or
`SECURE_PENDING_FOR_SELLER` (see
`docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md`).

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
| POST | `/v1/securex/deals/:dealId/activate` | Relay buyer's and seller's activation signatures; **the platform fee is paid here**. On a back-to-back sale the escrow's rider is set first if missing, and a rider that cannot be set or differs refuses the activation (409 with its message, or 502), so no linked sale is activated without it |
| POST | `/v1/securex/deals/:dealId/release` | Relay a two-signature release |
| GET | `/v1/securex/deals/:dealId` | Read the deal back from the chain. Only the deal's buyer, seller and SettlX; `404` for an escrow id no deal of this platform has |
| GET | `/v1/securex/my-balance` | The caller's own SecureX wallet balance: `[{ code, balance }]`, or `[]` without one. The only view of the ledger a customer gets |
| POST | `/v1/securex/rpc` | **SettlX operators only.** JSON-RPC to the SecureX node, for the settlement walkthrough: one call or a batch of up to 50, chain methods only (`eth_*`, `net_version`, `web3_clientVersion`); anything else is `400 RPC_METHOD_REFUSED`. The node's own status and body are passed back |

**The SecureX ledger is read by the platform alone.** The node listens on the server
only and nginx serves no RPC (`/rpc` answers `404`); every node is run by SettlX. Browsers
reach the ledger only through the two routes above.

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
| GET | `/v1/deals/:id/securex/sign/:step` | buyer or seller | The exact EIP-712 message to sign for a step: `activate`, `permit`, `release-<seq>`, `charge-<seq>`, `refund`, or `rider` (a back-to-back sale's seller only: see *Back-to-back deals*). `409 DEAL_KEY_REQUIRED` until the caller has registered a key for the deal (`POST /v1/signing-keys`). |
| POST | `/v1/deals/:id/securex/charges/:seq` | buyer | Approve the inspection fee on milestone `seq` being paid from the guaranty fund; pays it at once if the inspector has already reported. Body `{ signature }`. |

On a SecureX deal these approval bodies carry signatures: `accept` (seller) `{ signature }`
over `activate`, plus `riderSignature` on a linked back-to-back sale; `finalise/propose|cosign` (buyer) `{ activateSignature, permitSignature,
permitDeadline }`; milestone `release/propose|cosign` and `refund/propose|cosign` (buyer or
seller) `{ signature }`. Each is checked against the party's registered deal key before the
approval is recorded: `400 SIGNATURE_REQUIRED`, `400 SIGNATURE_INVALID`, `409 DEAL_KEY_REQUIRED`.
Banque Delubac's approvals are refused (`409 NO_SECUREX_SEAT`), as are the deal-level
`release/propose|cosign` (`409 RELEASE_BY_MILESTONE`) and the buyer's timelock refund
(`409 NO_UNILATERAL_REFUND`).

### Money in and out of a SecureX deal

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/deals/:id/securex/deposits` | anyone on the deal | What funding takes, what the buyer's deal address holds, and the deposits opened. `eraseEnabled` says whether closed deals may be erased on this deployment. |
| POST | `/v1/deals/:id/securex/deposits` | buyer | `{ network }` (`stellar-testnet` or `ethereum-sepolia`). `409 DEAL_CLOSED` once the deal's escrow is closed or the buyer's deal address was. Open a deposit for the shortfall and the amount to send (0.2% added): on Stellar a fresh account to pay; on Sepolia a reference to pass to the deposit contract, with the contract, token and chain. `409 DEAL_KEY_REQUIRED`, `409 RAIL_UNAVAILABLE`, and the screening refusals below. |
| POST | `/v1/deals/:id/securex/deposits/:depositId/devnet-pay` | buyer | Devnet only: SettlX makes the deposit itself, a real payment on the test network. |
| POST | `/v1/rails/sepolia/test-usdc` | any customer | Devnet only: `{ address }` receives 5,000 test USDC on Sepolia. |
| GET | `/v1/deals/:id/securex/withdrawals` | buyer or seller | My deal address's balance and my withdrawals. |
| GET | `/v1/deals/:id/securex/withdrawals/sign?network=&amount=&destination=` | buyer or seller | The permit and the destination message to sign, and the fee. |
| POST | `/v1/deals/:id/securex/withdrawals` | buyer or seller | `{ network, amount, destination, permitDeadline, permitSignature, intentSignature }`. The destination is a Stellar account or an Ethereum address. Both signatures are checked against the caller's deal key (`400 SIGNATURE_INVALID`); a Stellar destination must accept the asset. Paid in the background: REQUESTED, BURNED, PAID (or FAILED, with nothing taken). |
| POST | `/v1/rails/stellar/test-account` | any customer | Devnet only: a fresh Stellar testnet account that accepts the asset, to withdraw to. |

| GET | `/v1/deals/:id/securex/erase` | buyer or seller | Once the escrow has closed the deal: the "share destroyed" message to sign. |
| POST | `/v1/deals/:id/securex/erase` | buyer or seller | `{ signature }`. Records the caller's attestation; the deal is erased once nothing is left on it. A withdrawal made after the deal closed carries the same attestation as `destroySignature`. |

Erasing runs only where `SECUREX_ERASE=on` **and** compliance records are kept
(`COMPLIANCE_ROOT_KEY` set). Otherwise `POST /securex/erase` is `409 RAIL_UNAVAILABLE`,
`eraseEnabled` is `false`, and withdrawal terms carry no `destroy` message to sign.
Before a deal is erased its compliance record is brought up to date; a deal whose record
cannot be kept is not erased.

An erased deal answers `GET /v1/deals/:id` with `{ id, state, erasedAt }` only, and no
longer appears in anyone's deal list. Its compliance record remains (below).

While a deposit the buyer opened has not fully arrived, the buyer's finalisation
approval is refused with `409 DEPOSIT_PENDING`.

**Screening before funding.** Opening a deposit (`POST /securex/deposits`) and proposing
or co-signing finalisation (`/finalise/propose|cosign`) first screen both parties again
against the sanctions lists:

- `409 KYC_REQUIRED` — a party's identity is not verified;
- `409 SCREENING_REVIEW` — a party is a potential match; funding waits until compliance
  discounts the hit;
- `503 SCREENING_UNAVAILABLE` — the lists cannot be read; funding waits until both
  parties are screened.

## Company SecureX account

The company's balance on SecureX is a ledger kept by SettlX; the money is in the
platform's SecureX hot wallet. Money enters from another chain once, into the
account; deals are funded from it at finalise; what a deal pays out returns to it;
it is taken out to any chain. Nothing from another chain goes to a deal address.
Customers only. `RAIL_UNAVAILABLE` (409) where the deployment has no accounts.

| Method | Route | What it does |
|---|---|---|
| GET | `/v1/account` | Balance, every movement (`entries`: `DEPOSIT`, `DEAL_FUND`, `DEAL_RETURN`, `WITHDRAW`, `WITHDRAW_REVERSED`, `DEVNET_TOPUP`, and with the trade-finance features `B2B_SUPPLIER` and `LOAN_REPAY`), open and credited deposits, withdrawals, the rails and fees. |
| POST | `/v1/account/deposits` | `{ network, amount }`: open a deposit address on that chain for the amount the company will send (Stellar: a fresh account; Ethereum: a reference for `DepositEscrow`). Credited less 0.2% once the payment is final. Re-screens the company first (`KYC_REQUIRED`, `SCREENING_REVIEW`, `SCREENING_UNAVAILABLE`). |
| POST | `/v1/account/deposits/:depositId/devnet-pay` | Devnet only: make the deposit from SettlX's test USDC. |
| POST | `/v1/account/devnet-topup` | Devnet only: 10,000 of test money into the account, with no deposit behind it. |
| GET | `/v1/account/withdrawals` | What each rail can pay out of the balance (`available`, and `now` from the hot wallet), and a proposed split. |
| POST | `/v1/account/withdrawals` | `{ legs: [{ network, destination, amount }] }`, 1 to 10 legs, any chains, the same chain several times allowed. Passkey step-up `account-withdraw` bound to every leg. Debits the account, then burns from the hot wallet and pays each leg on its chain, net of 0.2%; a leg whose burn is refused is credited back (`WITHDRAW_REVERSED`). `RAIL_SHORT` when a chain cannot pay its legs; `ACCOUNT_SHORT` when the balance cannot. When a leg's rail fixes a fee at the request (Bitcoin's miner fee), the answer adds `quotes: [{ network, destination, amount, fee, net, minerFee }]`; otherwise it is unchanged. The deal withdrawal (`POST /v1/deals/:id/securex/withdrawals`) answers the same way. No customer route offers a Bitcoin rail today (its money is mBTC, every customer amount is in the USD mirror). |
| GET | `/v1/deals/:id/securex/return-permit` | The one-time permit (EIP-2612, deal address → platform hot wallet) that lets what the deal pays this party return to their account; `{ needed: false }` once given. |
| POST | `/v1/deals/:id/securex/return-permit` | `{ signature, deadline }`, signed with the party's deal key; applied at once. |
| GET | `/v1/rails/withdrawals/stuck` | SettlX operators. Payouts burned and failing (`STUCK`): still owed, no longer retried. A row on a Bitcoin network has `currency: 'BTC'` and its amounts in mBTC, its `redemptionRef`, and its `payment` (below, *Bitcoin payment view*; `null` when none was prepared yet). |
| GET | `/v1/rails/bitcoin/unconfirmed` | SettlX operators. Payouts taken as sent (`PAID`, `BURNED`) whose Bitcoin payment has not confirmed, so in no stuck or held list: `[{ id, status, network, destination, amount, net, currency: 'BTC', dealId, purpose, party, milestoneSeq, redemptionRef, payment }]`. Empty without a Bitcoin rail. |
| GET | `/v1/rails/bitcoin/uncredited` | SettlX operators. Bitcoin that came for a deal and is not credited: `{ total, rows: [{ txid, vout, network, amount, kind, seenAt, deal: { id, reference } }] }`, `kind` `'late'` (after its address's 30 days: `EXPIRED_INTENT`) or `'too_small'` (`DUST`), `amount` in BTC, `deal` `null` when the deposit's intent is gone. The late ones first, newest first, 100 at most per network; `total` counts them all, whether or not the rail runs now. Nothing sends them back by itself. |
| POST | `/v1/rails/withdrawals/:id/retry` | SettlX operators. Back into the payout queue. |
| POST | `/v1/rails/withdrawals/:id/return` | SettlX operators, passkey step-up `withdrawal-return`. Proven unpaid on its chain first (`ALREADY_PAID`, 409, when it was: marked paid, nothing returned); then closed (`RETURNED`), minted again on SecureX against that chain's collateral, and credited to the account (`WITHDRAW_REVERSED`). A payout on a rail whose money is not the USD mirror (Bitcoin, in mBTC) is never returned: `RETURN_REFUSED` (409), nothing read, minted or credited (there is no BTC ledger); retry it instead. The refusal adds that an operator can first abandon its Bitcoin payment where the chain allows. |
| POST | `/v1/rails/bitcoin/sweeps/:id/abandon` | SettlX operators. Gives up the open Bitcoin sweep the chain shows nowhere and none of whose inputs it shows spent; its deposits go to the next sweep. Runs under the Bitcoin pass lock: `BITCOIN_PASS_RUNNING` (409) while a pass runs. `200 { ok, abandoned: true, reason, sweepId }`, or `409 { error, code: 'NOT_ABANDONED', abandoned: false }` with the reason. Audited as `BITCOIN_SWEEP_ABANDONED`. `404` without a Bitcoin rail. |
| POST | `/v1/rails/bitcoin/payments/:redemptionRef/abandon-unsigned` | SettlX operators. For a `STUCK` Bitcoin withdrawal (`WRONG_WITHDRAWAL_STATUS`, 409, otherwise; `404` when no withdrawal on the rail carries the reference) whose payment is only `PLANNED` (nothing signed was stored): the payment is abandoned and its treasury outputs released, so the withdrawal can be retried or, once there is a BTC ledger, returned. Same lock, answers and refusals as above. Audited as `BITCOIN_PAYMENT_ABANDONED` (`signed: false`). |
| POST | `/v1/rails/bitcoin/payments/:redemptionRef/abandon-conflicted` | SettlX operators. For a `PAID`, `BURNED`, `HELD` (a public deal's payout) or `STUCK` Bitcoin withdrawal whose signed payment the chain proves can never confirm (every version unknown to every explorer, and an input spent N blocks deep in the best chain by another transaction): the payment is `ABANDONED_CONFLICTED`, its outputs released, and the withdrawal moves to `STUCK` for a retry. `200` with the `conflict` and the `withdrawal` move; same lock and refusals. Audited as `BITCOIN_PAYMENT_ABANDONED` (`signed: true`). |
| GET | `/v1/rails/map` | Operators. Per chain: deposit addresses, hot wallet, vaults, owed, minted against it; on SecureX: minted, platform hot wallet, company accounts, escrow, deal addresses, and what passes through the hot wallet for no account (public payouts, back-to-back carve-outs not yet paid to a supplier `b2bSupplierDueInHotWallet`, loan repayments and returns waiting on a loan); and the checks `everythingMintedIsBacked`, `hotWalletEqualsAccounts`. With a Bitcoin rail: its chain entry carries `currency: 'BTC'`, `protected: false`, a `note`, its treasury as `hot` and `held`, all of it `atRisk` (Phase A: no vault), `mintedOnSecurex` read in mBTC, and `free` (what it can pay out now); `securex.btc` gives the mBTC mirror's `token`, `minted`, `backed` and `earlierOrigins`, and where that mBTC is (`inEscrow`, `hotWallet`, `publicPayoutsInHotWallet`, `onDealAddresses`, all in mBTC, never added to the USD figures; `securex.btcDealAddressesUnread` counts the BTC deals' addresses that could not be read), `reserved` is what public BTC deals still hold on the rail, `checks.btcHotWalletEqualsPayouts` (with `btcHotWalletMinusPayouts`) compares the hot wallet's mBTC with the BTC payouts not burned yet, and `checks.btcMintedIsBacked` compares mBTC's supply with the Bitcoin origins' backing (the USD check is unchanged); when the mBTC mirror cannot be read, `checks.btcUnread` is true, `securex.btc` and the BTC checks are absent, and the USD figures are as ever. `GET /v1/rails/reserves` lists the Bitcoin rail too (`kind: 'bitcoin'`, `currency`, `protected: false`, `note`, `treasurySats`, `maxTreasury`, `platformFeeSats` (miner fee the platform paid above its payouts' quotes); `unavailable: true` when its explorer cannot be read). |

Finalising a SecureX deal (buyer) is refused with `ACCOUNT_SHORT` (409) when the
buyer's account cannot fund the price and the guaranty fund.

### Bitcoin rail

Bitcoin (Phase A, test networks only; `docs/Mainnet-Readiness.md`, section H) is a rail
whose money is the BTC mirror, mBTC: 6 decimals, 100 satoshis a unit. It is on when the
network, the explorer URLs and the two secrets of `RAILS_BITCOIN_*` are set, and
`SECUREX_BTC_TOKEN` is then required: the engine stops without it
(`services/deal-engine/.env.example`).
A public crypto deal can be in BTC (`currency: 'BTC'`, on a Bitcoin network): it is funded and
paid out here. Accounts, secure deals, loans and back-to-back deals stay in the USD mirror and
list USD rails only (`docs/superpowers/plans/2026-11-27-bitcoin-rail-btc-currency-followup.md`).

**Operator routes.** SettlX operators (`requireSettlx`, as `/v1/rails/withdrawals/:id/retry`).
Each takes a passkey step-up, bound to what it gives up: `bitcoin-sweep-abandon` (`sweepId`),
`bitcoin-payment-abandon-unsigned` and `bitcoin-payment-abandon-conflicted` (`redemptionRef`),
asked after the parameter is checked (`400`) and before anything is read. None mints, burns
or credits anything. Each runs under the rail's pass lock and changes records only.

| Method | Path | Takes | Succeeds with |
|---|---|---|---|
| POST | `/v1/rails/bitcoin/sweeps/:id/abandon` | `:id` a sweep id (a uuid) | `200 { ok: true, abandoned: true, reason, sweepId }`. The open sweep is given up only when its transaction is known to no backend and each input is off the best chain or still unspent at its deposit address; its deposits are free for the next sweep. |
| POST | `/v1/rails/bitcoin/payments/:redemptionRef/abandon-unsigned` | `:redemptionRef` the withdrawal's redemption reference, `0x` and 64 hex digits | `200 { ok: true, abandoned: true, reason, withdrawalId }`. For a `STUCK` withdrawal whose payment record is only `PLANNED` (nothing signed was stored): the record becomes `ABANDONED` and its treasury outputs are released. The withdrawal can then be retried, or returned once a BTC ledger exists. |
| POST | `/v1/rails/bitcoin/payments/:redemptionRef/abandon-conflicted` | `:redemptionRef` as above | `200 { ok: true, abandoned: true, reason, withdrawalId, conflict: { input, txid, height }, withdrawal: { id, patch } }`. For a `PAID`, `BURNED`, `HELD` or `STUCK` withdrawal whose signed payment can never confirm: every version of the transaction is unknown to every backend, and one of its inputs is spent, at least N blocks deep on the best chain, by another transaction. The record becomes `ABANDONED_CONFLICTED`, its outputs are released and the withdrawal moves to `STUCK` (`patch` is `{ status: 'STUCK', error }`), so a retry pays it afresh. A repeat (the first run's row update failed, or a second press) answers `200 { abandoned: true, already: true, reason, withdrawalId }` and moves a row still `PAID` or `BURNED` to `STUCK`. |

Refusals, in the order they are made:

| Status | Body | When |
|---|---|---|
| `404` | `{ error: 'this deployment has no Bitcoin rail' }` | No Bitcoin rail is configured. |
| `400` | `{ error: 'the sweep id must be a uuid' }` or `{ error: 'the redemption reference must be 0x and 64 hex digits' }` | A malformed parameter, answered before the lock is asked or anything is read. |
| `409` | `{ error, code: 'BITCOIN_PASS_RUNNING' }` | A Bitcoin pass holds the rail's lock. Nothing was changed; try again once it ends. |
| `404` | `{ error }` | No withdrawal on the rail carries the redemption reference. |
| `409` | `{ error, code: 'WRONG_WITHDRAWAL_STATUS', withdrawalId }` | The withdrawal is not `STUCK` (abandon-unsigned) or not `PAID`, `BURNED`, `HELD` or `STUCK` (abandon-conflicted; it leaves the withdrawal `STUCK`). |
| `409` | `{ error, code: 'NOT_ABANDONED', abandoned: false }` | The chain does not prove it: the reason says which check failed (a version still known to a backend, a backend that cannot answer, no conflicting spend yet, one under N deep, one on a stale fork, a payment already confirmed or replaced meanwhile, or a payment record that names another withdrawal). |

Each success is audited: `BITCOIN_SWEEP_ABANDONED`, or `BITCOIN_PAYMENT_ABANDONED` with
`signed: false` (abandon-unsigned) or `signed: true` and the `conflict`
(abandon-conflicted; `already: true` on a repeat).

**Bitcoin payment view** (`payment` on the stuck, held and unconfirmed rows):
`{ state, txid, createdAt, abandon, unchecked? }`. `state` is `PLANNED`, `SIGNED`, `BROADCAST`,
`CONFIRMED`, `REORGED_AFTER_PAY`, `ABANDONED` or `ABANDONED_CONFLICTED`; `txid` the version that
confirmed, else the current one, `null` while nothing is signed; `createdAt` when it was first
planned. `abandon` is the abandon route that would be accepted on the row now: `'unsigned'`,
`'conflicted'` or `null`. The chain is asked with the same checks as the route, at most once a
minute per record; `unchecked: true` says the explorer did not answer. The route proves it again
under the lock.

**Reports.** Operators only.

| Method | Path | Bitcoin in it |
|---|---|---|
| GET | `/v1/rails/reserves` | One entry per Bitcoin rail after the USD rails, with the same keys as a USD entry (`hot`, `inflow`, `vaultCap`, `vaults`, `moves`, `backing`, `owed`, `held`, `atRisk`, `covered`, `shortfall`, `reserved`) read in mBTC's decimals, plus `kind: 'bitcoin'`, `currency: 'BTC'`, `protected: false`, a `note` (Phase A: one hot key, no vault, nothing protected), `treasurySats` (what the treasury address holds, satoshis, confirmed or not), and `maxTreasury` (the configured ceiling in mBTC, `null` for none). `hot.balance` and `held` are the treasury in mBTC rounded down; `atRisk` equals `held`: the whole treasury. `covered` is whether `held` covers what is minted on the rail plus what is owed to burned withdrawals; it reads false between a mint and the sweep that moves it to the treasury. A rail whose explorer cannot be read is listed with the same keys, every figure zero, `covered: false` and `unavailable: true`; it never fails the other entries. |
| GET | `/v1/rails/map` | `chains` lists every running rail, Bitcoin included. A Bitcoin entry has `currency: 'BTC'`, `protected: false`, a `note`, its treasury as `hot` and `held`, all of it as `atRisk`, `mintedOnSecurex` read in mBTC, `covered`, `free` (what it can pay out now: the smaller of its backing and its capacity, less what is queued), and the stuck and held counts as other entries; `sweeps`, the open sweep of its deposits (none or one), `{ id, state: 'PLANNED' \| 'BROADCAST', txid, amount, createdAt, abandon, unchecked? }`, `amount` in BTC and `abandon` whether the sweep abandon route would accept it now (given while the explorer cannot be read too); unreadable, it is `{ network, unavailable: true, currency: 'BTC', protected: false, ... }` zeroed. `securex.btc` is `{ token, minted, backed, earlierOrigins }` for the mBTC mirror, and `checks.btcMintedIsBacked` compares its supply with the backing of the Bitcoin origins (the USD `everythingMintedIsBacked` is computed as before and never counts a Bitcoin origin). |

**Refusals on existing routes.**

| Route | Answer |
|---|---|
| `POST /v1/rails/withdrawals/:id/return` | `409 { error, code: 'RETURN_REFUSED' }` for a payout on a rail whose money is not the USD mirror (Bitcoin): it is never returned, because a return re-mints in the USD mirror and credits the USDC ledger, and there is no BTC ledger. Nothing is read, minted or credited. Retry it instead; the refusal adds that an operator can first abandon its Bitcoin payment where the chain allows (the abandon routes above). It comes after the STUCK check and the passkey step-up. Behind it, the Bitcoin adapter's payment lookup throws, never answering "unpaid", while a payment is planned, signed or not yet N deep. |
| `POST /v1/admin/fiat-currencies`, `PUT /v1/admin/fiat-currencies/:code/bank`, `DELETE /v1/admin/fiat-currencies/:code` | `409 { error, code: 'CURRENCY_RESERVED' }` for `BTC`, before any lookup: BTC is Bitcoin's, its mirror is recorded apart (`SECUREX_BTC_TOKEN`), and it is never a fiat currency. A fiat mirror cannot be given to it by `npm run fiat:token` either (`npm run btc:token` deploys mBTC). |

A refused, never-burned Bitcoin account withdrawal is not credited back to the USDC ledger by the accounts pass: it stays `FAILED` and an alarm is raised, since there is no BTC ledger.

**Response shapes on a deal in BTC.** All
additive: a Stellar or EVM answer is byte-identical.

| Where | Addition |
|---|---|
| `GET /v1/deals/:id/payouts` | On a BTC deal: `currency: 'BTC'`, and `heldAmounts`, a list of `{ party, amount, reason }`: money owed that waits on the miner fee, on the deal address or already collected. `reason` is `MINER_FEE` (too small for the fee of now and the dust limit) or `NO_FEE_QUOTE` (the explorer does not answer, or the rate is above the cap); both are tried again every pass. `waitingForWallet` then lists only what the wallet itself stops. To the buyer and operators, in every state of the deal: `uncredited: { late, tooSmall }`, lists of `{ txid, amount }` (BTC), the bitcoin that came for it and is neither credited nor refunded by itself. |
| Deposit views (deal, account and loan deposits: `GET /v1/deals/:id/securex/deposits`, the account deposits) | On a Bitcoin row: `sats` (a string: the amount asked for, in satoshis, mirror units x 100) and `paymentRequest` (a BIP-21 URI, `bitcoin:<address>?amount=<BTC>`); `address` is the deposit's own Taproot address. No `escrow`, `token` or `chainId`. |
| `GET /v1/deals/:id/securex/deposits`, to the deal's parties and operators | `bitcoin`: what the buyer is to do now, all the deal's deposits together. `step` is `funded`, `open` (no address to pay: open one), `pay`, `wait` (what is on its way covers the deal: nothing more to send) or `new_address` (the address lapsed: it must not be paid any more, open another). `pay` (`pay` only) is `{ depositId, address, sats, amount, paymentRequest, rest, payBy, creditUntil }`: exactly what to send now, `rest` once a part has come. `following` is the deposit whose payment is on its way, `onItsWay` that amount in BTC, `late` and `tooSmall` the payments (`{ txid, amount }`) that are not credited: come after the deadline (an operator decides), or under what can be. |
| `POST /v1/deals/:id/securex/deposits` | A payment is credited when first seen within 30 days of its deposit's opening (`creditUntil`). A day before (`payBy`) the deposit lapses: from then only what was seen on it in time counts as on its way, so another can be opened. Each payment is credited once, whichever address it went to. |
| `GET /v1/deals/:id/securex/deposits/:depositId/progress` | For the deal's two parties and operators on a BTC deal (its buyer alone on any other). `paid` and `confirmations` are filled from what the deposit pass recorded (no explorer is asked), a payment in the mempool included, and `bitcoin` is added: `{ seen, state, seenSats, countedSats, need, payments, at, payBy, creditUntil }`. `state` is `waiting`, `seen` (mempool), `confirming`, `minting`, `credited`, `held` (the treasury is at its ceiling), `too_small`, `expired` or `reorganised` (left the chain after it was credited); with several payments, that of the one furthest from done, `payments[at]`. Each payment is `{ txid, vout, sats, state, confirmations, blockHeight, seenAt }`. `need` is `null` while the rail is off. |
| `409 BTC_AMOUNT_TOO_SMALL` (creating or accepting a deal, opening a part deposit) | Beside `error`: `payment` (`PRICE`, `TRANCHE`, `REFUND`, `DEPOSIT`, or `FUND`: what is left of the guaranty fund), `given`, `minimum`, `minerFee` (exact decimals of BTC, as strings) and `dustSats`; for `FUND` also `fund`, `platformFee` and `enoughPrice`. |
| `POST /v1/account/withdrawals` and `POST /v1/deals/:id/securex/withdrawals` (`201`) | `quotes: [{ network, destination, amount, fee, net, minerFee }]`, one per leg, only when a leg's rail fixed a fee at the request (Bitcoin's miner fee, in mBTC, rounded up to a mirror unit). `fee` is the 0.2% plus `minerFee`; `net` is what the destination receives. Absent otherwise. |
| `RailView.kind` (the rail views operators read) | Can be `'bitcoin'`; its `asset` is `{ code: 'BTC', token }` and `devnet` is `false`: a Bitcoin test network cannot mint on demand, so there is no devnet-pay for it. |

## Compliance records

Each deal has a compliance record: who, when, how much, and nothing commercial — the
parties with their verified identities and screening results, the dates, the amounts and
each tranche paid, every deposit and withdrawal on every chain (addresses, amounts,
transaction hashes), and the goods as category, HS code and countries of origin and
destination. It is encrypted under its own root (`COMPLIANCE_ROOT_KEY`) and a per-record
secret, refreshed every minute and just before a deal is erased, and kept until the
deal's close plus `COMPLIANCE_RETENTION_YEARS` (default 10). Then its secret and payload
are deleted and the platform log records it.

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/v1/compliance/deals/:id` | SettlX operator (not Delubac) | Open a deal's record. Body `{ reason }`, at least 10 characters (`400 REASON_REQUIRED`), and a passkey step-up: the first call answers `401 STEP_UP_REQUIRED` with `operation: { op: "compliance-read", dealId }`, and the call is repeated with `stepUp: { challenge, response }`. The opening is written to the access log **before** the record is decrypted. Returns `{ state: "none" }`, `{ state: "destroyed", destroyedAt }`, or `{ state: "kept", version, updatedAt, retainUntil, record }` with `record` = `{ deal, parties, settlementAccounts, amounts, goods, transactions, takenAt }`; `deal` carries `privacy`, `rail`, `currency` and `chain`, and `settlementAccounts` the buyer's and seller's bank account (id and details) and the buyer's refund and seller's payout wallets. |
| GET | `/v1/compliance/access` | SettlX operator | Who opened which record and why: `[{ id, recordId, dealId, actor, reason, at }]`, newest first, up to 200. `?dealId=` for one deal. |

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

## Platform modes

Each customer has a `mode`, `PUBLIC` (new registrations) or `SECURE`, which only a SettlX
operator changes, and the `rails` they deal on, `FIAT`, `CRYPTO` or `BOTH`, which they
choose themselves; a secure customer deals in `CRYPTO` only. A deal is stamped with its
`privacy` (`PUBLIC`/`SECURE`) and its one `rail` when created. See
`docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md`.

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/me/profile` | customer | `{ mode, rails, bankAccounts, availableChains, pendingSecure }`: `availableChains` are the chains a public crypto deal can settle on here; `pendingSecure` is true while a secure buyer's invitation waits for SettlX to make this account secure. `403` for an operator. |
| PUT | `/v1/me/rails` | customer | `{ rails }`, `FIAT`, `CRYPTO` or `BOTH` (any case; `400` otherwise). `409 RAIL_NOT_ALLOWED_SECURE` for fiat or both on a secure account. Returns the profile. |
| POST | `/v1/me/bank-accounts` | customer | `{ holderName, accountNumber, currency, bic?, bankName?, label? }` adds an account (`201`); with `id`, changes one of mine (`200`), which clears its verification. `400 CURRENCY_NOT_OFFERED` for a currency the bank does not hold; `404` for an account that is not mine; `409 BANK_ACCOUNT_IN_USE` when a deal that is not over names it. Holder, number, BIC, bank and label are encrypted at rest. |
| DELETE | `/v1/me/bank-accounts/:id` | customer | `204`; `409 BANK_ACCOUNT_IN_USE` while a deal that is not over names it. |
| GET | `/v1/fiat-currencies` | anyone signed in | The ISO 4217 codes Banque Delubac holds, e.g. `["EUR","USD"]`. |
| GET | `/v1/contacts` | anyone signed in | The contact book, each with `mode`, `rails`, `pendingSecure` and, for an invited seller not registered yet, `registered: false`. A customer sees only the contacts in their own mode, plus the sellers they invited for secure dealing that SettlX has not made secure yet (a counterparty of their own deal in the other mode is listed without mode or rails). Operators see everyone. |
| GET | `/v1/admin/people/:userId` | SettlX operator | One person's page: `{ person, mode, rails, bankAccounts, kycStatus, kycCompanyName, kycLegalName }`; `mode` is null for a directory entry with no customer account. |
| PUT | `/v1/admin/people/:userId/mode` | SettlX operator | `{ mode }`. Going secure sets the rails to `CRYPTO`. Going public is refused, `409 MODE_CHANGE_BLOCKED` with a sentence naming each reason, while the user's SecureX account holds a balance, a secure deal of theirs is not over, a deposit of theirs can still be credited (the watcher reads a deposit for 30 days from its opening, whatever its status; the sentence names when the last one stops), or a withdrawal of theirs is not paid out. Audited as `CUSTOMER_MODE_CHANGED`. Returns the person's page. |
| POST | `/v1/admin/bank-accounts/:id/verify` | SettlX operator | `{ updatedAt }`: the account's `updatedAt` as the operator's page showed it (`400` without it). `409 KYC_NOT_APPROVED` unless the owner's KYC is approved; `409 BANK_ACCOUNT_CHANGED` when the account changed since (reload and check again). Audited as `BANK_ACCOUNT_VERIFIED`, with the holder. |
| POST | `/v1/admin/fiat-currencies` | SettlX operator | `{ code }`, three letters: adds it to the bank's list (`201`, the list). Audited as `FIAT_CURRENCY_ADDED`. `BTC` is refused (`CURRENCY_RESERVED`, 409): it is Bitcoin's (the mBTC mirror), never a fiat currency; moving or removing it is refused the same way. |
| DELETE | `/v1/admin/fiat-currencies/:code` | SettlX operator | Removes it (`404` when not listed). Audited as `FIAT_CURRENCY_REMOVED`. |

Refusal codes of this part, besides the per-route ones above:

- On create (`POST /v1/deals`) and accept (`POST /v1/deals/:id/accept`), a `409` with one
  of the rules' codes: `MODE_MISMATCH` (buyer and seller, or a party whose mode changed
  since the deal was created, are not in the same mode), `RAIL_NOT_SHARED`,
  `RAIL_NOT_ALLOWED_SECURE`, `CURRENCY_NOT_OFFERED`, `BANK_ACCOUNT_REQUIRED` (none given,
  or not the party's own), `BANK_ACCOUNT_UNVERIFIED`, `WALLET_INVALID_FOR_CHAIN` (no
  wallet, a wallet of another chain, or a chain this deployment does not run), and on
  create `SECURE_PENDING_FOR_SELLER` (the seller was invited for secure dealing and
  SettlX has not made them secure yet). A public deal's seller accepts with
  `sellerBankAccountId` (fiat) or `sellerPayoutWallet` (crypto).
- `ACCOUNT_SECURE_ONLY` (`403`): a public customer has no SecureX account, so every
  `/v1/account` money route, the legacy wallet's withdraw and demo-mint, and a bank
  transfer with no deal are refused. `GET /v1/account` answers an empty account.
- `PUBLIC_FUNDING_NOT_READY` (`409`): a public deal is not funded yet (finalise,
  deposits, bank transfers for it, the legacy escrow and inspection steps).

## Back-to-back deals

A trader sells to an end buyer (the **sale**) and buys from a supplier (the
**purchase**), with one escrow: the sale's. See
`docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md`,
`docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md` (the escrow's
rider, which pays the supplier's share of each release to SettlX) and
`Technical Architecture.md`, *Trade finance*. Every refusal is `{ error, code? }`.

| Method | Path | Who | Purpose |
|---|---|---|---|
| PUT | `/v1/admin/people/:userId/trader` | SettlX operator | `{ trader }`, true or false. Grants or removes the trader status; step-up `admin-trader` bound to the person and the direction, asked only when it changes. `409 TRADER_KYC_REQUIRED` to grant without approved KYC; `409 TRADER_HAS_OPEN_PAIRS` to remove while a pair is not closed; `404` without a customer account. Audited as `CUSTOMER_TRADER_CHANGED`. Returns the person's page. |
| POST | `/v1/deals/:id/purchase` | the sale's seller | `{ supplierId, assetDescription?, amounts: [{ seq, amount }] }`, one amount per sale milestone, money with at most two decimals. Creates the purchase deal (DRAFT, private, no fee, the sale's rail and currency), links it, and sets the sale's back-to-back fee. `201` with the purchase. Refusals, in this order: `409 B2B_SALE_NOT_LINKABLE` (the sale is not a PROPOSED SecureX deal without a live link, or is itself a purchase), `403 TRADER_REQUIRED`, `409 B2B_SUPPLIER_INVALID` (the supplier is the end buyer, the trader, or nobody), `400 B2B_MILESTONES_MISMATCH`, `400` for an amount that is not money, `409 B2B_MARGIN_NEGATIVE` (an amount is 0 or above the sale's tranche for that milestone), `409 CURRENCY_NOT_OFFERED` (a fiat sale's supplier holds no bank account in the currency). `404` to anyone but the sale's seller. Audited on the platform log as `B2B_LINKED`. The trader then submits the purchase with `POST /v1/deals/:id/submit`. |
| PUT | `/v1/deals/:id/purchase` | the sale's seller | `{ amounts }`: new amounts for a purchase the supplier sent back to DRAFT, checked as at creation. `409` once the supplier has it again. |
| POST | `/v1/deals/:id/documents/:docId/forward` | the purchase's buyer (the trader) | Copies a purchase document to the sale: a new supporting-document row on the sale with the same filename and SHA-256, sealed under the sale's key; audited `B2B_DOCUMENT_FORWARDED` in the purchase's history. `201` with the copy; `404` to anyone else, and once the link is cancelled. The web app first warns that the document may name the supplier. |
| POST | `/v1/deals/:id/milestones/:seq/resolve` | SettlX operator | Closes the dispute on a purchase milestone, which goes back to its earlier state; step-up `b2b-resolve`. No money moves. `409` when the milestone is not disputed; `404` on a deal that is not a purchase. |
| GET | `/v1/deals/:id/securex/sign/rider` | the sale's seller (the trader) | The `ApproveRider` message to sign over the supplier's carve-out, with the table it hashes: `{ payload, address, party, rider: { payee, nonces, amounts, decimals } }`, amounts in base units as strings. The payee is SettlX's collection address (the SecureX hot wallet); the nonces are the sale milestones' release nonces (`100 + seq`); the amounts are the purchase amounts. `403` to anyone else, on every deal, before anything is read; `404` without a live link; `409` with its reason when there is no hot wallet or the escrow would refuse the table; `409 DEAL_KEY_REQUIRED`; `502` when it cannot be built just now. |
| POST | `/v1/deals/:id/rider` | the sale's seller (the trader) | `{ riderSignature }`: signs the supplier's carve-out again on a sale ACCEPTED and not funded, when the table as it stands no longer matches the signature given at acceptance (the funding then refuses the sale and says so). Checked exactly as at acceptance, against the table rebuilt now; replaces the stored signature. `403` to anyone else; `409` when the sale is not ACCEPTED or is funded; `404` without a LINKED link; `409 B2B_RIDER_SIGNATURE_REQUIRED` without a signature; `400 SIGNATURE_INVALID` for a wrong or stale one. Audited `B2B_RIDER_RESIGNED` on the platform log (the sale only). `{ ok: true }`. |
| POST | `/v1/admin/deals/:id/milestones/:seq/record-release` | SettlX operator | `{ txHash }`. Records a sale release the escrow made whose bookkeeping failed (alarm `B2B_RELEASE_UNRECORDED`): the milestone RELEASED, the supplier's payout `DUE`, then paid. Only when the chain, read failing closed, shows the milestone's release nonce spent (`409 B2B_RELEASE_NOT_ON_CHAIN` otherwise), and `txHash` is that milestone's release of this sale, mined by the escrow with its `Released` log (`409 B2B_RELEASE_TX_MISMATCH`). Works whatever the sale's state, a refunded one included. Step-up `b2b-record-release`. `409` when already recorded; `502` when the chain cannot be read or the bookkeeping fails. Audited `B2B_RELEASE_RECORDED_BY_OPERATOR` on the platform log, `{ saleDealId, seq, txHash }`. `{ seq, state: 'RELEASED' }`. |

**Existing routes on a pair.**

- `GET /v1/deals/:id` carries `feeAmount` (the base fee) and `b2bFeeAmount` (the
  back-to-back fee, zero on an ordinary deal) on every deal, and `backToBack: true` on
  a sale. The trader and SettlX also get `b2b`: on the sale, the purchase's id and
  state, the link's state, the supplier's channel, the margin per milestone and the
  supplier payouts; on the purchase, the same with the sale's id and state. The
  supplier gets `b2b` on the purchase only: `covered` (the sale is active or
  completed), the chain their wallet must be on, their channel, the payouts, and per
  milestone `saleStatus` (`WAITING`, `RELEASED`, `PAID`, `REFUNDED`) and
  `inspectionOutcome`; never a sale amount, name or id. The end buyer gets no `b2b`,
  and on a sale neither `sellerPayoutWallet` nor `sellerBankAccountId` (where the
  trader is paid), here and in `GET /v1/deals`.
- `POST /v1/deals/:id/accept` on a purchase (the supplier): no escrow signature and no
  mode match, the payout channel instead: `sellerBankAccountId` on a fiat sale
  (`BANK_ACCOUNT_REQUIRED`, `BANK_ACCOUNT_UNVERIFIED`); nothing for a private supplier
  on a crypto sale (their SecureX account); `sellerPayoutWallet` and `chain` for a
  public supplier (`WALLET_INVALID_FOR_CHAIN`; on a public sale, the sale's chain).
- `POST /v1/deals/:id/accept` on a linked sale (the trader): `409
  B2B_PURCHASE_NOT_ACCEPTED` until the supplier has accepted; after the activate
  signature, `riderSignature`, the trader's `ApproveRider` signature over the table
  from `GET /v1/deals/:id/securex/sign/rider`, checked against the table rebuilt now
  and the trader's key for the deal: `409 B2B_RIDER_SIGNATURE_REQUIRED` without it,
  `400 SIGNATURE_INVALID` for a wrong one, `409` with a message when the table cannot
  be built (no hot wallet, a table the escrow would refuse); then, on a private sale,
  `409 B2B_RETURN_PERMIT_REQUIRED` without the return permit (a public sale asks for
  the payout permit, `PAYOUT_PERMIT_REQUIRED`).
- Finalising a linked sale (`finalise/propose|cosign`), the legacy inspection route,
  and the relay's activate route set the escrow's rider before any money moves. A
  rider that cannot be had for a reason someone must act on (the trader to sign
  again, a hot wallet missing) or that differs from the one on the escrow answers
  `409` with its message and funds nothing; a chain that cannot be read answers
  `502`.
- `POST /v1/deals/:id/cancel` on a purchase (the trader): allowed while the sale is
  DRAFT or PROPOSED, undoing the link and the fee (`B2B_UNLINKED` on the platform
  log); `409 B2B_PAIR_LOCKED` once the trader has accepted the sale; `409
  DEAL_NOT_CANCELLABLE` once the pair is active.
- Release `propose|cosign` on a sale milestone whose purchase milestone is disputed:
  SettlX's approval is refused `409 B2B_PURCHASE_DISPUTED`, and so is the trader's
  once SettlX has approved; the end buyer is told only `409 B2B_RELEASE_HELD`.
- On a purchase, the routes that need an escrow or a deal address answer `409
  B2B_PURCHASE_MANAGED`: the milestones edit, terms, finalise and refund
  `propose|cosign`, milestone release `propose|cosign`, deal-key registration,
  deposits, the return permit and withdrawals.
- The trader's withdrawal from a sale's deal address is refused `403
  B2B_SALE_WITHDRAWAL_REFUSED`: the escrow pays the supplier's share elsewhere, and
  SettlX collects the rest and pays it to the trader, so the trader's amounts never
  enter the sale's history, which the end buyer reads.
- `GET|POST /v1/deals/:id/documents` (supporting documents) answer `404` to anyone
  who may not see the deal; only its buyer or seller adds one (`403` to anyone else,
  operators included; `409` on an erased deal).
- `GET|PUT /v1/admin/fees` carry `b2bFeeBps` (0–1000, default 100), set by key like
  the deal fees. The fee a sale takes is capped so its whole fee stays within 10%.
- `GET /v1/account` entries include `B2B_SUPPLIER` (a supplier's share of a sale
  tranche, carrying no transaction hash).
- `GET /v1/rails/map` reports `securex.b2bSupplierDueInHotWallet` (it was
  `b2bHeldInHotWallet`): carve-outs the escrow paid into the hot wallet that no
  supplier was paid from yet, which the `hotWalletEqualsAccounts` check counts.
- Platform-log events of a pair, none carrying an amount: `B2B_RIDER_SET`,
  `B2B_RIDER_RESIGNED`, `B2B_CARVE_OUT_PAID`, and the alarms
  `B2B_RELEASE_UNRECORDED`, `B2B_CARVEOUT_MISMATCH` and `B2B_SUPPLIER_UNPAID`.

## Deal loans

SettlX finances part of a crypto deal's price from its own lender wallet
(`SECUREX_LENDER_KEY`), never client money. See
`docs/superpowers/specs/2026-11-24-deal-loans-design.md` and `Technical
Architecture.md`, *Trade finance*. Amounts are display strings in the token's units.
Without a lender wallet, or with one whose key is the hot wallet's, the routes marked
† answer `503 LENDING_DISABLED`.

| Method | Path | Who | Purpose |
|---|---|---|---|
| GET | `/v1/deals/:id/loan` | the deal's buyer, SettlX operator | `{ enabled, canRequest, maxAmount, maxPct, maxTermDays, networks, devnet, loan, deposits }`: the live loan, or else the last one declined with SettlX's reason, and the repayment deposits opened. `403` to anyone else on the deal. |
| POST | `/v1/deals/:id/loan` † | the deal's buyer | `{ amount, termDays }`. `201` with the loan, REQUESTED. Refusals, in this order: `409 LOAN_NOT_FOR_PURCHASE`, `409 LOAN_FIAT_UNSUPPORTED`, `409` (no code) for a deal not settling on SecureX or no longer DRAFT, PROPOSED or ACCEPTED, `409 LOAN_FUNDING_STARTED`, `403 KYC_REQUIRED`, `400` for an amount not above zero, `409 LOAN_TOO_LARGE` (above `loanMaxPct` of the price), `400 LOAN_TERM_INVALID` (outside 1 to `loanMaxTermDays` days), `409 LOAN_EXISTS`, `409 LOAN_OVERDUE_BLOCKS` (the buyer has an overdue loan). Audited `LOAN_REQUESTED`. |
| POST | `/v1/deals/:id/loan/accept` † | the deal's buyer | `{ principal, aprBps, termDays }`, the offer as read. Step-up `loan-accept` bound to those terms; the acceptance is written under the deal row's lock. `409 LOAN_OFFER_CHANGED` when the offer differs, `409 LOAN_FUNDING_STARTED`, `409` with no offer or a deal past ACCEPTED. |
| POST | `/v1/deals/:id/loan/cancel` | the deal's buyer | Withdraws a REQUESTED, OFFERED or ACCEPTED loan; an ACCEPTED one only before funding begins (`409 LOAN_FUNDING_STARTED`). |
| POST | `/v1/loans/:id/repay` † | the borrower, private | `{ amount }`. Debits the account (`LOAN_REPAY`) and queues the transfer to the lender; step-up `loan-repay` bound to the amount. `403 ACCOUNT_SECURE_ONLY` for a public customer, `409 LOAN_NOT_DELIVERED` while the loan is not seen on the deal address, `400 LOAN_AMOUNT_INVALID`, `409 LOAN_OVERPAY` above what is owed, `409 ACCOUNT_SHORT`. `404` to anyone else. |
| POST | `/v1/loans/:id/repay/deposit` † | the borrower | `{ network, amount? }`. Opens a deposit whose money is minted to the lender wallet; the amount defaults to what is owed a day from now and may not exceed it (`409 LOAN_OVERPAY`). Screens the borrower against the sanctions lists first (`KYC_REQUIRED`, `SCREENING_REVIEW`, `SCREENING_UNAVAILABLE`). `409 LOAN_NOT_DELIVERED`, `400 LOAN_AMOUNT_INVALID`. |
| POST | `/v1/loans/:id/repay/deposit/:depositId/devnet-pay` | the borrower | Devnet only: SettlX makes the deposit itself. |
| GET | `/v1/admin/loans?status=` | SettlX operator | The loan queue, every status or those listed (comma-separated), each with its deal's reference and the borrower's name. Loans past their due date are marked OVERDUE first. |
| POST | `/v1/admin/loans/:id/offer` † | SettlX operator | `{ principal, aprBps, termDays, note? }`: a principal above zero and at most what was asked, a rate of 0–10000 bps a year, a term within the setting. Step-up `loan-offer` bound to the terms. Also revises an offer. `409 LOAN_FUNDING_STARTED`, `400 LOAN_TERM_INVALID`, `400` otherwise. |
| POST | `/v1/admin/loans/:id/decline` | SettlX operator | `{ note }`, required, at most 1000 characters: the buyer reads it. Step-up `loan-decline`. |
| POST | `/v1/admin/loans/:id/write-off` | SettlX operator | `{ note }`, required. A DISBURSED or OVERDUE loan becomes WRITTEN_OFF; step-up `loan-write-off`. |
| GET | `/v1/admin/lending` | SettlX operator | `{ enabled, devnet, lenderAddress, lenderBalance, outstandingPrincipal, interestEarned, acceptedPrincipal, depositExcess }`. |
| GET | `/v1/admin/lending/settings` | SettlX operator | `{ loanMaxPct, loanMaxTermDays, bounds }`. |
| PUT | `/v1/admin/lending/settings` | SettlX operator | `{ key, value }`: `loanMaxPct` 0–10000 bps, `loanMaxTermDays` 1–3650. Audited `LENDING_SETTING_CHANGED`. |
| POST | `/v1/admin/lending/devnet-fund` † | SettlX operator | `{ amount? }` (default 100,000): test money issued to the lender wallet, chain ID 90210 only (`409 RAIL_UNAVAILABLE` elsewhere). |

A loan, as these routes return it: `id`, `dealId`, `status`, `requestedAmount`,
`principal`, `aprBps`, `termDays`, `interestAtTerm`, the dates, `disburseTx`,
`principalUnpaid`, `interestUnpaid`, `owed`, `interestPaid`, `repayments` (each with
its interest and principal parts, `excess`, `source` and transfer state), and `note`
(to SettlX always, to the buyer only on a declined loan). Every loan event is written
to the platform log, not the deal's.

**Existing routes with a loan.**

- `GET /v1/deals/:id`, to the buyer and SettlX only, once a loan is ACCEPTED or later:
  `dealTotalDue` (what `buyerTotalDue` is without a loan), `loanFinanced`
  (the principal) and `buyerTotalDue`, which then means what the buyer brings
  (`dealTotalDue` less `loanFinanced`, never below zero). The seller sees the deal as
  before.
- The buyer's approval at `finalise/propose|cosign`: the funding permit must have at
  least 15 minutes left (`400 SIGNATURE_INVALID`), then `409 LOAN_LENDER_SHORT` when the
  lender wallet cannot pay the accepted loan in (audited and logged) and `503
  LENDING_DISABLED`. At the funding (`finalise/cosign` meeting the quorum): `409
  LOAN_LENDER_SHORT`; `409 SIGNATURE_INVALID` when the buyer's permit has under 10
  minutes left or no longer matches their deal address (an operator is told the buyer
  must approve again); `409 DEAL_FUND_MISMATCH` when the account was debited for this
  deal at another amount; `502` when a transfer is not confirmed yet.
- The deal's deposit amount, `DEPOSIT_PENDING` and `ACCOUNT_SHORT` count only what the
  buyer brings.
- `GET /v1/account` entries include `LOAN_REPAY`.

## Inviting a counterparty

A buyer or a trader invites someone with no SettlX account by email; the invitee
registers from the emailed link and is signed in. See
`docs/superpowers/specs/2026-11-26-invite-by-email-design.md` and `Technical
Architecture.md`, *Inviting a counterparty by email*. Every refusal is
`{ error, code? }`; an address is always sent in a POST body, never in a URL.

| Method | Path | Who | Purpose |
|---|---|---|---|
| POST | `/v1/counterparties/lookup` | customer | `{ email, role }`, role `SELLER` or `BUYER` (checked, does not change the answer). `{ kind: 'contact', contact }` for a contact the caller already sees (their own invitee too, with `registered: false`); `{ kind: 'invitable' }` for an address no account or invitation holds. `409 COUNTERPARTY_NOT_INVITABLE` ("this address cannot be invited") for an operator, a customer the caller cannot see, the caller themself, or another inviter's invitation: one identical reply. `400` for a malformed address or role; `403` for an operator. 30 per 15 minutes per user. |
| POST | `/v1/counterparties/invite` | whoever acts as a buyer (`SELLER`); a trader (`BUYER`) | `{ email, name, role, productTypes? }`. Provisions the invitee's wallet, creates their contact and a 7-day single-use invitation. `{ userId, name, email, emailQueued }`: `emailQueued` is true when the email went out now (a `BUYER`, a secure inviter's seller, a re-invite), false when it goes out with the first deal naming the invitee. Refusals, in this order: `400` for a role other than `SELLER` or `BUYER`, `403 ONLY_TRADERS_INVITE_BUYERS` (a `BUYER` by a non-trader), `403` "only buyers can invite sellers", `400` (missing name or email, malformed address), `429 INVITE_RATE_LIMITED` (20 invitations created in the last 24 hours, checked before anything about the address), `409 COUNTERPARTY_NOT_INVITABLE`. The caller's own earlier invitation of the address is a resend (same limits and codes as the resend route). Audited `COUNTERPARTY_INVITED` (re-invite: `COUNTERPARTY_INVITE_RESENT`). One budget with the alias: 20 per 15 minutes per user. |
| POST | `/v1/sellers/invite` | whoever acts as a buyer | Alias for role `SELLER`: `{ email, name, productTypes? }`, the same reply (no `link`), the same refusals. |
| POST | `/v1/counterparties/invite/:userId/resend` | the inviter | A new token (the old link void), the expiry 7 days from now, emailed at once naming the stored deal reference, else the latest live deal between the two, else none. `{ userId, emailQueued, expiresAt, resendsLeft }`. `429 INVITE_RESEND_TOO_SOON` (less than 24 hours since the last send), `409 INVITE_RESEND_LIMIT` (3 resends made), `404 INVITE_NOT_FOUND` (not the caller's invitation, or accepted). Works on an EXPIRED invitation. Audited `COUNTERPARTY_INVITE_RESENT`. 20 per 15 minutes per user. |
| POST | `/v1/counterparties/invite/view` | public, the token's holder | `{ token }`. `{ email, name, inviterName, role, cryptoOnly, dealRef? }`: the invitee's own address and name, the inviter's display name, the role, whether the invitation is for crypto only (a secure inviter's), and the deal reference when a deal names them. No amount. An unknown, used, revoked or expired token, or none: `404 { error: 'invalid or expired invite', code: 'INVITE_INVALID' }`. 30 per 15 minutes per IP. |
| POST | `/v1/counterparties/accept` | public, the token's holder | `{ token, password, rails? }`, password at least 8 characters, rails `FIAT`, `CRYPTO` (default) or `BOTH`; a secure inviter's invitation takes `CRYPTO` only (`400`). Opens the account, public, with the invited role as its party, and answers the session exactly as `POST /v1/auth/register` does (the `settlx_session` cookie and the claims), plus `dealId`, the latest deal naming the invitee, when there is one. A dead token: `400 INVITE_INVALID`, the same sentence, checked before the password is hashed. Audited `COUNTERPARTY_REGISTERED`. 5 an hour per IP. |
| POST | `/v1/sellers/register` | public | Alias of accept for the old register page: `{ token, password }`, rails `CRYPTO`; `400` "password too short"; the same session, plus `ok: true`. |

**Removed.** `GET /v1/counterparties/invite/:token` and `GET /v1/sellers/invite/:token`:
the token is never in a request URL. The view is the POST above.

**No link in any reply.** The link is the invitee's credential and goes to them by
email only. Under `MAIL_TRANSPORT=capture` (the devnet, where nothing is posted and
the outbox row is the capture), the invite, alias and resend replies add `devLink`,
`APP_ORIGIN/register#token=…`, so the devnet can be driven without a mailbox. The
token is in the fragment, so no server receives it; the engine's request log writes
any path segment after `/invite/` and any `token` query parameter as `[redacted]`.

**Existing routes with an invitation.**

- `GET /v1/deals/:id`, to the inviter only, while their invitation of the other party is
  PENDING or EXPIRED: `counterpartyInvite: { status, resendsLeft, resendAvailableAt? }`
  (`resendAvailableAt` while a resend is left and not yet allowed). No address, mode or
  token.
- `GET /v1/contacts`: each of the caller's own invitees not registered yet carries the
  same `invite` object.
- `POST /v1/deals`: a pending invitee can be named as the seller (they deal as the
  public crypto account the invitation will open); the first such deal of their
  inviter queues the invitation email with its reference. The reply is unchanged.

## Known gaps / TODO

- `/release` currently defaults the amount; should derive from `totalAmount` minus fee.
  *(Not re-verified since the buffer moved into the escrow.)*
- ~~No `GET /v1/deals` list endpoint yet.~~ Exists — `GET /v1/deals`, paginated, with
  search and state filters.
- ~~No JSON-schema validation on `POST /v1/deals`.~~ Exists — `createDealSchema`
  validates the body and returns a clean `400`.
- The PowerShell demo above predates sessions and the compliance fields: `POST /v1/deals`
  now needs a buyer's session, and the body in "Create a deal".
