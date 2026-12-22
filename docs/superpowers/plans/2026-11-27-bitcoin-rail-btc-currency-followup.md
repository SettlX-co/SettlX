# Bitcoin rail follow-up: BTC as a deal and account currency (outline)

Date: 2026-11-27. **Status: proposed, not scheduled. This is an outline, not a plan:
nothing here is built, and no task below is approved or assigned.** Source: the
"BTC as a deal and account currency: what is missing" analysis written at Task 6 of
`2026-11-27-bitcoin-rail.md`, checked against the code on the branch `bitcoin-rail`
on 2026-11-27. The rail is described in `docs/Technical Architecture.md` (*The Bitcoin
rail*) and its open items are `docs/Mainnet-Readiness.md`, section H (rows H17 to H25
mirror the tasks below).

## Why this exists

The plan made Bitcoin a rail but never made BTC a currency a deal or an account can be
in. Today every customer amount is in the USD mirror: the deal token resolves to it
(`dealTokenOf` only resolves a fiat deal's currency through `fiat_currencies`), the
company-account ledger is one USDC balance, and the public payout path collects and
burns in the hot wallet's USD token. So the Bitcoin rail is kept out of every customer
route on purpose (`availableRails()` lists USD-currency rails only): a USD deal's buyer
could otherwise have opened a Bitcoin deposit whose sats would be minted as mBTC to an
address where the escrow never counts them. What exists is the plumbing for when BTC is a
currency: the deposit and withdrawal routes already take the rail's own quote, the
adapter gives it, and tests prove both at the adapter level. This follow-up makes BTC a
currency, so that plumbing becomes reachable.

D1 still holds: BTC stays BTC. No price, no conversion, no hedging inside the platform.

## Where the guards are today (each is replaced by a real path in the tasks below)

- `uncreditedAccountDeposits` skips every deposit reference the Bitcoin rail recorded, so
  no Bitcoin credit reaches the USDC ledger (replaced in 6b-7).
- `accounts/returns.ts` refuses a payout whose rail is not the USD mirror
  (`PayoutNotReturnableError`, the route answers `409 RETURN_REFUSED`; replaced in 6b-7).
- `accounts/sweep.ts accountsTick` leaves a refused, never-burned Bitcoin account
  withdrawal `FAILED` and alarmed instead of crediting it to the USDC ledger (6b-7).
- `fiat/banks.ts reservedCurrencyRefusal`: BTC cannot be a `fiat_currencies` row
  (stays: BTC is not a fiat currency).

## The nine tasks

Sizes are the Task 6 report's. Dependencies are inferred from the item list: the report
gave the sizes and the minimum set, not a dependency graph.

| Task | What | Size | Main files | Depends on |
|---|---|---|---|---|
| 6b-1 | A deal can be created in BTC and resolves its token. Accept `currency: 'BTC'` for a public crypto deal; make `availableChains` come by currency (`railAdaptersOf('BTC')` for BTC, `'USD'` otherwise), refusing BTC on a USD chain and the reverse; write `deals.currency = 'BTC'` (nullable text, no migration); `dealTokenOf` gives `recordedBtcMirror(env)` for a CRYPTO BTC deal while a Bitcoin rail runs and refuses otherwise (`CurrencyTokenMissingError`); `railNetwork`, `depositNetworksFor` and `describeRail` list by the deal's currency | M | `server.ts` (deal creation, the rail lists), `modes.ts checkCreate`, `modes-guards.ts`, `fiat/banks.ts`, `securex/runtime.ts` | none |
| 6b-2 | Stamped-wallet validation for Bitcoin: `walletValidForChain`, `walletReceives`, `publicWalletReceives` and `refuseWalletCannotReceive` treat any non-`stellar-` chain as EVM, so they need a Bitcoin branch (`validateBitcoinAddress`, dust and own-address checks) | S | `modes.ts`, `public-payouts.ts` | none |
| 6b-3 | Token-aware public payouts, hot-wallet sums, the eraser and the overviews. `collect`, `canCollect`, `collectedFrom` and `sx.tokenBalance` work in the hot wallet's USD token: make them per deal token. `repo.publicPayoutsInHotWallet`, `b2bSupplierDueInHotWallet` and `publicReserveRows` sum across networks in USD units and must filter by currency; `currentRailLimits` reserves apply to USD only; `eraseTick`, `securexTreasuryOverview` and the map's `onDealAddresses` read the USD token | L | `rails/public-payouts.ts`, `rails/runtime.ts publicPayoutDeps`, `deal.repository.ts`, `release.orchestrator.ts`, `server.ts` (the map), `rails/availability.ts` | 6b-1 |
| 6b-4 | A BTC deal is refused in loans (the lender wallet is in USD), back-to-back, the inspections fee charge and guaranty-fund top-ups | S to M | `loans/`, `b2b/`, inspections, guaranty-fund code | 6b-1 |
| 6b-5 | Web for public BTC deals: currency lists in `CreateDealModal`, `PublicDealPanel`, `BringIn`, `RailsPanel`, `Wallet`, `AccountPanel` and `api.ts`; locales en, fr, zh, uk, ru; the BIP-21 display (`paymentRequest` and `sats` are already in the deposit view); amounts formatted by currency, not as dollars | M | `apps/web`, Task 7 territory | 6b-1 to 6b-4 |
| 6b-6 | The per-currency ledger and migration 0045. `account_entries.currency` exists (default `'USDC'`) and nothing writes or reads it; `balanceOf`, `totalBalances`, `debitWithin`'s balance check and `entriesOf` sum every row of a user. Add `currency` to `Entry` and write it; `balanceOf(user, currency)`, `totalBalances(currency)`; an index on `(user_id, currency)`, optionally a CHECK of `('USDC', 'BTC')` (existing rows are already `'USDC'`) | M | `accounts/ledger.ts`, schema, `drizzle/0045` | none |
| 6b-7 | Account BTC deposits, withdrawals, finalise and returns. `accountsTick` credits Bitcoin credits to the BTC ledger (replacing the exclusion); the account deposit and withdrawal routes work per currency with `currentRailLimits(currency)`; `ensureIssuerApproval` on mBTC for account burns (it is on the USD token today); funding a deal from the account per deal currency (`accounts/deal-fund.ts`); `returns.ts` does the real return, `sx.withToken(mBTC).issueDeposit` in mBTC units plus a BTC `WITHDRAW_REVERSED`, instead of refusing; a refused never-burned account withdrawal is credited to the BTC ledger instead of staying FAILED | L | `accounts/` (`sweep.ts`, `returns.ts`, `deal-fund.ts`), `server.ts` routes, `deal.repository.ts` | 6b-6 (and 6b-1 for funding a BTC deal) |
| 6b-8 | Per-currency hot-wallet and map checks: `hotWalletAgainstAccounts` compares the mBTC hot balance with BTC entries; `/v1/account` answers `balances` per currency (today `currency: 'USDC'` and one `balance`) | S | `accounts/`, `server.ts` | 6b-6 |
| 6b-9 | Web for BTC accounts: the per-currency balances and movements | M | `apps/web` | 6b-6, 6b-7, 6b-8 |

## The minimum for a public BTC deal

6b-1 to 6b-4, not "`dealTokenOf` plus a whitelist": the public payout path moves the USD
token today, so a deal that settled in BTC would pay out in the wrong token without 6b-3.
That is enough for an API-driven deal. One a customer can open from the web also needs
6b-5. A private BTC account (6b-6 to 6b-9) is independent of the public deal and can come
after, or never. Task 8's end-to-end step "a deal in BTC funded and settled on SecureX"
cannot run before 6b-1 to 6b-4; until then that script covers deposit to mint, the
sweep, a withdrawal through a row an operator or a test inserts, the reorgs and the kill
between signing and broadcast.

## Risks

- **6b-3 is the risky one (size L).** Public payouts, the hot-wallet sums and the
  eraser read the USD token in many places; a miss pays or erases a BTC deal in the wrong
  token, or counts mBTC as dollars (1 BTC shown as about 1 USDC). It needs route-level and
  end-to-end tests, which the plumbing so far does not have: no route reaches Bitcoin
  today, so the route changes for Bitcoin deposits and withdrawals are proven only
  against the adapter.
- **Two ledgers on one table.** Until 6b-6 and 6b-7, any code path that credits an
  account must stay out of Bitcoin. The three guards above are all that stand between a
  BTC credit and the USDC ledger; removing one before its replacement exists loses money.
- **Decimals.** Every mirror has 6 decimals today, so a USD-decimals read of an mBTC
  amount is correct by coincidence. The deposit routes still write a Bitcoin deposit's
  declared amount with the deal or environment decimals; routes and views need
  per-currency decimals.
- **The platform fee and the fee wallet are in mBTC for a BTC deal**, so the platform
  holds BTC value between a fee and its use (inferred: D1 forbids converting it inside
  the platform, so any price exposure is the platform's to decide).
- **Treasury concentration.** Every BTC deal's collateral is the Phase A treasury hot
  key, wholly at risk (`Mainnet-Readiness.md`, H1, H2). Making BTC a currency does not
  change that; it raises what rides on it.
- **Return paths.** A BTC return re-mints in mBTC and must credit the BTC ledger; the
  second credit-back path (`failedUnburnedAccountWithdrawals`) must become per currency
  with it, or a refused withdrawal strands.
- **Interactions with older code.** `deposit_intents.status = EXPIRED` contradicts the
  contract at `expireStaleDepositIntents` (a later payment is still credited); no caller
  today, but if it is wired, Bitcoin payments after day 7 would be flagged.
  `loans/store.ts unrecordedLoanDeposits` and `publicReserveRows` sum
  `rail_deposit_credits.net` in USD units.

## To decide first

- Whether BTC deals are public only at first (6b-1 to 6b-5), with BTC accounts later or
  never.
- Whether the platform fee and the guaranty fund of a BTC deal are charged in mBTC (the
  design's D1 says nothing is converted) or a BTC deal is refused where they apply. The
  Task 6 analysis assumes the fee and fee wallet in mBTC and the guaranty-fund top-ups
  refused (6b-4).
- The currency code and the mirror's name: the code is `BTC` and the mirror `mBTC`
  (Task 2), but the design lists them as an open question to confirm.
- The treasury ceiling and the confirmation counts for the first real use
  (`Mainnet-Readiness.md`, H4, H5), the miner-fee cap, and which of H2 (vaults), H8
  (audit), H9 (legal) must be closed before any customer can open a BTC deal. A public
  BTC deal on a test network is a different decision from one on mainnet.
- Counsel (H9): custody of Bitcoin and the Travel Rule apply the moment a customer can
  hold or move BTC.
- Whether Bitcredit's sandbox network is `testnet` or another (H16), since the first
  external use of a BTC deal is likely theirs.

## Not part of this follow-up

Phase B vaults, mainnet, the web app of the rail itself (Task 7), and the regtest and
devnet run (Task 8) are separate. A BTC deal's financing by assignment through the
escrow's rider (the plan's *After this plan*) comes after this.
