# Bitcoin rail completion: public BTC deals, the web, the regtest end to end, the devnet

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task.

**Goal:** a customer can open a public deal in BTC on the devnet, fund it from a Bitcoin testnet deposit, settle it on SecureX and be paid out in BTC, with the operator screens for the rail, proven by a regtest end to end.

**Architecture:** the Bitcoin rail (branch `bitcoin-rail`, Tasks 1 to 6, 8a and 9 of `2026-11-27-bitcoin-rail.md`) already deposits, mints mBTC, sweeps, burns and pays. What is missing is BTC as a deal currency (the outline `2026-11-27-bitcoin-rail-btc-currency-followup.md`, tasks 6b-1 to 6b-5), the web (plan Task 7) and the end to end (plan Task 8). BTC accounts (6b-6 to 6b-9) are NOT in this plan.

**Tech stack:** TypeScript, Fastify (`services/deal-engine/src/server.ts`), drizzle on Postgres, `@scure/btc-signer`, React + Vite (`apps/web`), jest, Docker for regtest.

## Decisions (taken 2026-12-22 by the user's go; do not reopen)

- **Public BTC deals first.** BTC accounts (the per-currency ledger, 6b-6 to 6b-9) are later. Until then the three guards that keep Bitcoin credits out of the USDC ledger STAY exactly as they are (`uncreditedAccountDeposits` skipping Bitcoin references, `returns.ts` `PayoutNotReturnableError` / `409 RETURN_REFUSED`, `accountsTick` leaving a refused never-burned Bitcoin withdrawal FAILED and alarmed). An account cannot deposit, hold, withdraw or fund a deal in BTC.
- **The code is `BTC`, the mirror `mBTC`** (6 decimals, 100 sat a unit). D1 holds: no price, no conversion.
- **A BTC deal's platform fee is charged in mBTC** to the same fee wallet logic, in the deal's token. **Loans, back-to-back (b2b), the inspections fee charge and guaranty-fund top-ups refuse a BTC deal** with a named code (6b-4).
- **Test networks only.** `MAINNET_ENABLED=false` in `rails/bitcoin/config.ts` stays. The devnet runs `bitcoin-testnet` (testnet3, matching Bitcredit's sandbox `-testnet=1`) against public Esplora (mempool.space and blockstream.info testnet APIs).
- **Every amount shown to a person is formatted by its currency**, never as dollars: mBTC/BTC amounts show as BTC with 8 decimals max (and sats where the rail quotes sats), USD-mirror amounts as today.

## Global constraints

- No customer route may reach Bitcoin for a USD deal, and no USD rail for a BTC deal. A deal's rails come from its currency.
- Never credit, debit, sum or display mBTC in the USD token or the USDC ledger, or the reverse. Any query that sums across networks must filter by currency/token.
- Errors are refusals with a machine `code` and a sentence; every new `code` must be handled by the web or listed in `MESSAGE_IS_ENOUGH` with a reason (`services/deal-engine/src/error-code-coverage.test.ts`).
- Locales: en, fr, zh, uk, ru; the key-parity test must pass.
- Web typecheck is `npx tsc -b` in `apps/web` (NOT `tsc -p .`); the devnet build is `SETTLX_BASE=app npm run build`.
- Engine typecheck `npx tsc --noEmit -p .` in `services/deal-engine`; tests `npx jest` there and in `packages/shared`.
- Commits: no Co-Authored-By or Claude attribution; stage named files only (never `git add -A`).
- Migrations: the Bitcoin tables are `0045_bitcoin_rail.sql`; any new migration is `0046_*` or later.

---

### Task 1 (6b-1): a public deal can be created in BTC and resolves its token

**Files:** `services/deal-engine/src/server.ts` (deal creation, the rail lists, `railNetwork`, `depositNetworksFor`, `describeRail`, `availableRails`/`availableChains`), `modes.ts` (`checkCreate`), `modes-guards.ts`, `fiat/banks.ts`, `securex/runtime.ts` (`dealTokenOf`), `rails/availability.ts`, tests beside each.

- Accept `currency: 'BTC'` for a PUBLIC CRYPTO deal only (refuse it for private/SECURE-account funding paths and FIAT rails with a named code).
- Rails by currency: `railAdaptersOf('BTC')` for a BTC deal, the USD-currency rails otherwise. Refuse a BTC deal on a USD chain and a USD deal on a Bitcoin network (named code). `availableRails()` for a USD context stays USD-only.
- Write `deals.currency = 'BTC'` (existing nullable text column, no migration).
- `dealTokenOf` gives `recordedBtcMirror(env)` (the `SECUREX_BTC_TOKEN`) for a CRYPTO BTC deal while a Bitcoin rail runs; refuses otherwise (`CurrencyTokenMissingError`).
- A BTC deal's deposit opens on the Bitcoin rail with the rail's own quote (`openBitcoinDeposit` / `btcDepositSats` / `btcDepositSplit`), never `depositGrossOn`.
- Tests: creation accepted/refused per currency, mode and network; token resolution; deposit network lists per currency.

### Task 2 (6b-2): stamped-wallet validation for Bitcoin

**Files:** `services/deal-engine/src/modes.ts`, `rails/public-payouts.ts`, tests.

- `walletValidForChain`, `walletReceives`, `publicWalletReceives`, `refuseWalletCannotReceive` treat any non-`stellar-` chain as EVM today; add a Bitcoin branch: `validateBitcoinAddress` for the deal's network (compare by script, so upper-case bech32 is handled), refuse SettlX's own deposit and treasury addresses, and refuse a payout whose net is under the dust limit for that address type.
- Tests for each branch, including a testnet address on a regtest deal (refused) and the reverse.

### Task 3 (6b-3): token-aware public payouts, hot-wallet sums, the eraser and the overviews (size L, the risky one)

**Files:** `rails/public-payouts.ts`, `rails/runtime.ts` (`publicPayoutDeps`), `deal.repository.ts`, `release.orchestrator.ts`, `server.ts` (the rails map), `rails/availability.ts`, `loans/store.ts`, tests.

- `collect`, `canCollect`, `collectedFrom` and `sx.tokenBalance` work in the hot wallet's USD token: make them work in the DEAL's token (resolved by `dealTokenOf`), so a BTC deal's payout collects and burns mBTC and pays BTC through the Bitcoin rail's withdrawal path (`bitcoinWithdrawalSplit` for fee and net; the Issuer approval on the mBTC token via `beforePublicBurn`).
- `repo.publicPayoutsInHotWallet`, `b2bSupplierDueInHotWallet`, `publicReserveRows`, `loans/store.ts unrecordedLoanDeposits` sum across networks in USD units: filter them by currency (USD queries exclude Bitcoin networks; add the BTC view where a BTC figure is needed).
- `currentRailLimits` reserves apply to USD only (a BTC limit comes from the Bitcoin treasury and its ceiling).
- `eraseTick`, `securexTreasuryOverview` and the map's `onDealAddresses` read per token (USD and mBTC shown apart, never summed).
- The platform fee of a BTC deal is taken in mBTC.
- Tests: a BTC deal released end to end at the unit level pays the right token and the right amounts, USD sums are unchanged by Bitcoin rows, the overview shows mBTC apart; a route-level test that a USD deal can never select the Bitcoin rail and vice versa.

### Task 4 (6b-4): refuse a BTC deal where the USD-only products apply, and operator step-up

**Files:** `loans/`, `b2b/`, the inspections fee charge, the guaranty-fund top-up code, the three Bitcoin operator abandon routes in `server.ts`, tests, `error-code-coverage.test.ts`.

- Loans, back-to-back, the inspections fee charge and guaranty-fund top-ups refuse a BTC deal with one named code each (or one shared code, e.g. `CURRENCY_NOT_SUPPORTED`, with the product named in the sentence).
- The three Bitcoin operator abandon routes (sweep, unsigned payment, conflicted payment) require the passkey step-up like the other money-moving operator routes.
- Tests for each refusal and the step-up.

### Task 5 (6b-5 + plan Task 7): the web

**Files:** `apps/web/src/rail-names.ts`, `api.ts` (`RailNetwork`, currency types), `CreateDealModal`, `PublicDealPanel`, `BringIn`, `DepositProgress`, `RailsPanel`, `ReservesPanel`, `BridgeMap`, `Wallet`, the operator Bitcoin controls, the five locale files.

- Types and names: the Bitcoin networks; replace Stellar-versus-else branches with the rail description's `kind`.
- Create a public deal in BTC (the currency list offers BTC only when the engine's rails include a Bitcoin rail; BTC deals offer Bitcoin networks only).
- The deposit screen for Bitcoin: address, copy button, BIP-21 link (`paymentRequest`), the amount to send in BTC and sats with the 0.2% added, confirmations as progress, the network's name loudly when it is a test network.
- The payout: destination validation by network (client-side hint; the server decides), the miner-fee quote and the net.
- Operator: `ReservesPanel` reads `unavailable` and shows mBTC apart (never as dollars); `BridgeMap` formats mBTC by currency; buttons for the three abandon routes with the step-up ceremony and the stuck-row payment state.
- Locales en, fr, zh, uk, ru; key parity; `npx tsc -b`; web tests; a `SETTLX_BASE=app` build.

### Task 6 (plan Task 8): the regtest end to end

**Files:** `services/deal-engine/e2e/bitcoin-regtest.compose.yml` (bitcoind on regtest plus an Esplora-compatible API, e.g. `bitcoin/bitcoin` + `mempool/electrs` with `--http-addr`; capped memory/CPU, local ports only, named `settlx-btc-regtest-*`), `services/deal-engine/src/rails/e2e-bitcoin.ts`, a README section.

- The script runs against a live local engine on regtest: fund an address; a deposit credits at the regtest confirmation count and mints mBTC; a public BTC deal funded and settled on SecureX (local SecureX devnet stand-in as the other e2e scripts use, or the existing e2e harness); a withdrawal/payout paid and confirmed; a reorg with `invalidateblock` before and after crediting; a kill of the engine between signing and broadcast; it ends with `everythingMintedIsBacked`.
- Run it locally; fix what it finds (each fix with a unit test).
- Remove the containers after the run.

### Task 7: final review, merge and the devnet (controller)

- Whole-branch review against main; fix wave; merge.
- Devnet: secrets `RAILS_BITCOIN_DEPOSIT_SEED` and `RAILS_BITCOIN_TREASURY_KEY` generated inside OpenBao (`ops/openbao/remote new-seed`, 32-byte hex form both accept), `npm run btc:token` for `SECUREX_BTC_TOKEN`, `RAILS_BITCOIN_NETWORK=bitcoin-testnet`, Esplora URLs, `RAILS_BITCOIN_MAX_TREASURY` (devnet ceiling 5,000,000 sat), migrate 0045, deploy engine and web, then a smoke run on testnet.
