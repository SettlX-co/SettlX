# Bitcoin rail Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Bring BTC into and out of SecureX through a new `bitcoin` rail, after first putting every rail behind one adapter interface, with no change to what the Stellar and EVM rails do.

**Architecture:** An adapter interface owns everything that today is an `if stellar else evm` branch. Stellar and EVM move behind it unchanged (Task 1). The Bitcoin rail is a third adapter: a watcher for deposits at fresh Taproot addresses, a mint of a 6-decimal BTC mirror under a Bitcoin origin, and a payment path with its own idempotency record (Tasks 2 to 6). The design and its decisions D1 to D8 are in `docs/superpowers/specs/2026-11-27-bitcoin-rail-design.md`.

**Tech Stack:** TypeScript (deal-engine, Fastify, Drizzle/Postgres, jest), the chain repo (`D:/Sermium/private blockchain`, hardhat, the Issuer and mirror contracts), React (apps/web), `@scure/btc-signer` with `@scure/bip32` and `@scure/bip39`, an Esplora HTTP API, bitcoind on regtest for tests.

## Global Constraints

- Testnet only. Nothing in this plan runs with real money; Phase B (two-of-three vaults) and the audit come first.
- BTC stays BTC: no price, no conversion, no hedging in the platform (D1).
- The BTC mirror has 6 decimals; one unit is 100 sat; amounts round down (D4).
- The platform fee is 0.2% on every transfer in and out, taken as on the other rails; the miner fee is quoted and separate (D7).
- Burn first, pay second; a payment is never rebuilt while a signed one may be in the mempool (D8).
- Zero-confirmation deposits are never credited; confirmations are a per-network setting (D6).
- The test network is a setting, first regtest, then whichever one Bitcredit's sandbox uses (D3).
- Task 1 changes no behaviour: the existing rail tests pass unchanged before and after.
- Never print secrets or key files; devnet data is disposable; stage exact paths only; no Claude attribution in commits; never edit, commit or run in `D:\Frontend\RWA-Experts`.
- Web typecheck is `npx tsc -b` in apps/web; build with `SETTLX_BASE=app`.

## File map

- `services/deal-engine/src/rails/rail.ts` (new): the `RailAdapter` interface and registry.
- `services/deal-engine/src/rails/rail-of.ts`: becomes a thin facade over the registry.
- `services/deal-engine/src/rails/{stellar,evm}-adapter.ts` (new): the two existing rails behind the interface.
- `services/deal-engine/src/rails/bitcoin/` (new): `config.ts`, `derive.ts`, `esplora.ts`, `address.ts`, `deposits.ts`, `payments.ts`, `fees.ts`, `adapter.ts`.
- `services/deal-engine/drizzle/0044_bitcoin_rail.sql` and `db/schema.ts`: cursors, UTXO view, `bitcoin_payments`.
- `services/deal-engine/src/rails/runtime.ts`, `availability.ts`, `withdrawals.ts`, `server.ts`, `modes.ts`, `public-payouts.ts`, `accounts/returns.ts`: the branch sites.
- `packages/shared/src/` (chain registry): a Bitcoin chain entry and the BTC currency.
- Chain repo: a BTC mirror token deploy script following `fiat/deploy-token.ts`.
- `apps/web/src/`: rail names, deposit screen, locales (en, fr, zh, uk, ru).
- `services/deal-engine/src/rails/e2e-bitcoin.ts` (new) and a regtest compose file.
- Docs: Mainnet-Readiness, api-specification, Technical Architecture, `.env.example`.

---

### Task 1: The rail adapter, with no behaviour change

**Files:**
- Create: `services/deal-engine/src/rails/rail.ts`, `stellar-adapter.ts`, `evm-adapter.ts`
- Modify: `rail-of.ts`, `runtime.ts`, `availability.ts`, `returns.ts`, `modes.ts`, `public-payouts.ts`, `server.ts` (the nine `stellar-testnet` sites the survey found: lines near 5175, 5414, 5582, 5631, 6202, 6289, 6528, 6820, 7035), `describeRail`
- Test: the existing rail tests, plus `rail-adapter.test.ts`

**Interfaces:**
- Produces, in `rail.ts`:
  - `type RailKind = 'stellar' | 'evm' | 'bitcoin'`
  - `interface RailAdapter { readonly kind: RailKind; readonly network: string; label(): string; testnet(): boolean; explorerTx(): string; blockSeconds(): number; assetCode(): string; originId(): string; units(): Promise<TokenUnits>; hotBalance(decimals: number): Promise<bigint>; maxPerWithdrawal(): Promise<bigint | null>; validateDestination(dest: string): string | null; permanentPayoutError(msg: string): boolean; }`
  - `registerRail(a: RailAdapter)`, `railFor(network: string): RailAdapter`, `availableRailAdapters(): RailAdapter[]`
- Consumes: the current functions in `rail-of.ts` (`railOf`, `originOf`, `hotBalanceOf`, `maxPerWithdrawalOf`, `railUnitsOf`, `blockSecondsOf`, `railDescription`), which keep their names and signatures and delegate to the registry.

- [ ] **Step 1: Characterise.** Run the full rail test set and record the result: `pnpm --filter @settlx/deal-engine test -- rails`. Add `rail-adapter.test.ts` asserting, for `stellar-testnet` and one EVM network on the current code, the values every `rail-of.ts` function returns (label, explorer, block seconds, origin, units), so a mismatch after the move is caught.
- [ ] **Step 2: Write the interface and the two adapters.** Each adapter wraps the existing Stellar or EVM implementation and moves nothing: `stellar-adapter.ts` calls `stellarRail()`, `evm-adapter.ts` calls `evmRail(network)`. `assetCode()` replaces the hard-coded `USDC` in `describeRail` (it still returns `USDC` for both). `validateDestination` carries today's check (`^G…` for Stellar, `ethers.isAddress` for EVM, from `server.ts` near line 6820). `permanentPayoutError` carries the regex in `withdrawals.ts:327`, split per kind.
- [ ] **Step 3: Move the branch sites one file at a time.** Replace each `network === 'stellar-testnet'` branch with a call on the adapter; leave the per-kind work (Stellar sponsored accounts, EVM deposit refs) inside the adapter files. After each file: `npx tsc -p services/deal-engine --noEmit` and the rail tests.
- [ ] **Step 4: Make `Network` one type.** Delete the duplicate in `availability.ts`; `Network` is `string` constrained by the registry at runtime, with the existing literal union kept for the known networks.
- [ ] **Step 5: Run the whole deal-engine suite.** `pnpm --filter @settlx/deal-engine test`. Expected: the same count passes as before Task 1, and the characterisation test passes.
- [ ] **Step 6: Commit.** One commit; message says it changes no behaviour.

### Task 2: The BTC currency and mirror

**Files:**
- Modify: `packages/shared/src/` (currency list, a Bitcoin chain entry), `db/schema.ts` and a migration only if currencies are an enum there
- Create: a mirror deploy script in the chain repo following `fiat/deploy-token.ts` and `fiat/backing.ts`
- Test: shared unit tests, the existing fiat mirror tests as the model

**Interfaces:**
- Produces: currency code `BTC`, mirror name (open question: `mBTC`), `bitcoinOriginId(network, genesisHash): string` (a `bytes32`), a registry entry for `bitcoin`, `bitcoin-testnet`, `bitcoin-regtest`.
- Consumes: the Issuer's any-`bytes32` origin.

- [ ] **Step 1: Test the units.** A test that a BTC amount converts to mirror units at 100 sat, rounds down, and that `tokenUnits` is unchanged for the other currencies.
- [ ] **Step 2: Add the currency and the chain entries.** Follow how EUR is declared; confirm by reading `fiat/deploy-token.ts` which files list a currency.
- [ ] **Step 3: The origin.** `bitcoinOriginId` hashes the network name and its genesis block hash, so a regtest chain and the testnet never share a backing bucket. Test that three networks give three origins.
- [ ] **Step 4: The mirror token.** Deploy script for a 6-decimal BTC mirror on the devnet SecureX, registering it as the fiat mirrors are registered. Run it on a local hardhat node first.
- [ ] **Step 5: Commit** in each repo separately.

### Task 3: Bitcoin chain access, derivation and addresses

**Files:**
- Create: `rails/bitcoin/config.ts`, `derive.ts`, `esplora.ts`, `address.ts` and their `.test.ts`
- Modify: `package.json` (the three `@scure` packages), `.env.example`

**Interfaces:**
- Produces:
  - `bitcoinRailConfig(): BitcoinRailConfig | null` (null unless complete): `{ network, esploraUrls, depositSeed, treasuryKey, confirmations, maxTreasury }`, from `RAILS_BITCOIN_NETWORK`, `_ESPLORA_URLS`, `_DEPOSIT_SEED`, `_TREASURY_KEY`, `_CONFIRMATIONS`, `_MAX_TREASURY`.
  - `depositAddress(cfg, depositId): { address: string; index: number }` (BIP86, deterministic from the seed and the deposit id).
  - `class Esplora { tip(): Promise<number>; addressTxs(addr): Promise<Tx[]>; utxos(addr): Promise<Utxo[]>; broadcast(hex): Promise<string>; tx(txid): Promise<Tx | null>; feeEstimates(): Promise<Record<string, number>> }` with several base URLs and fallback on 5xx.
  - `validateBitcoinAddress(network, s): string | null` (bech32 and bech32m by the network's prefix; base58 where accepted; a clear message otherwise).

- [ ] **Step 1: Failing tests** for derivation against published BIP86 test vectors, for address validation per network (a mainnet address refused on testnet and the reverse), and for the Esplora client against a stubbed server including a 5xx then a fallback.
- [ ] **Step 2: Implement** config, derivation, the client and the validator.
- [ ] **Step 3: Run** `pnpm --filter @settlx/deal-engine test -- rails/bitcoin`. Expected: pass.
- [ ] **Step 4: Commit.**

### Task 4: Deposits, confirmations, reorgs, mint and sweep

**Files:**
- Create: `rails/bitcoin/deposits.ts`, `fees.ts`, `rails/bitcoin/deposits.test.ts`
- Modify: `db/schema.ts` and `drizzle/0044_bitcoin_rail.sql` (a cursor row per rail in `rail_cursors`, a deposit-credit record with txid, vout and block hash), `rails/runtime.ts` (register the pass)

**Interfaces:**
- Consumes: `Esplora`, `depositAddress`, the Issuer call `sx.issueDeposit(to, net, origin, depositRef)` used by `deposits.ts` (Stellar) and `evm-deposits.ts`, `DEPOSIT_FEE_BPS` and `depositGrossOn` from `fees.ts`.
- Produces: `creditBitcoinDeposits(deps): Promise<{ credited: number; pending: number; reorged: number }>`; the open-deposit function used by both deposit routes, returning `{ address, bip21 }`.

- [ ] **Step 1: Failing tests** with a fake Esplora: a payment with too few confirmations is pending and not minted; at N it is minted once; a second pass mints nothing; a payment that disappears from a reorg before N is un-pended; a payment after crediting that reappears does not mint twice (keyed by deposit ref); a payment to an expired intent is flagged, not lost.
- [ ] **Step 2: Implement the credit pass** modelled on `creditEvmDeposits` (cursor, confirmations, rewind) with the 0.2% fee taken in the engine as the Stellar path does, rounding down to 100 sat.
- [ ] **Step 3: The sweep.** Batch the credited deposit UTXOs into the treasury address at the current fee rate, paid by the platform, skipping dust; idempotent by a recorded sweep txid.
- [ ] **Step 4: Open-deposit** for the deal and company-account routes (the two sites in `server.ts` near 5526 and 6247): returns the address, a BIP21 URI with the amount, and the confirmation count.
- [ ] **Step 5: Tests and commit.** Run the rails tests; commit.

### Task 5: Withdrawals and the payment record

**Files:**
- Create: `rails/bitcoin/payments.ts`, `payments.test.ts`
- Modify: `rails/withdrawals.ts` (the permanent-error check goes through the adapter), `db/schema.ts` and the migration (`bitcoin_payments`)

**Interfaces:**
- Consumes: `WithdrawalDeps` (`pending`, `burn`, `pay`, `treasuryBalance`, `canReceive`, `update`) and `runWithdrawals`, which stay rail-agnostic.
- Produces: `bitcoinWithdrawalDeps(cfg): WithdrawalDeps`, with `pay(w)` implementing the D8 state machine PLANNED, SIGNED, BROADCAST, CONFIRMED keyed by `redemptionRef`; `quoteMinerFee(cfg, destination, amount): Promise<bigint>`.

- [ ] **Step 1: Failing tests.** A crash after signing and before broadcast: the retry finds the stored txid and rebroadcasts the same transaction, never a new one. A broadcast that succeeded but whose reply was lost: the retry finds the txid on the chain and marks it BROADCAST. An unconfirmed payment past the limit is replaced with a higher fee, and only one of the two can confirm. A destination under dust or with a wrong-network address is a permanent error (STUCK at once, nothing burned for a public payout).
- [ ] **Step 2: Implement** coin selection from the treasury UTXOs, the fee quote with a cap, signing, the record writes before each external step, and the replacement path.
- [ ] **Step 3: Wire the quote into the withdrawal request** (`server.ts` near 6512 and 7007): shown with the fee, with the same shortfall and `ACCOUNT_SHORT` rules.
- [ ] **Step 4: Run the withdrawal tests** (`withdrawals.test.ts` and the new ones); commit.

### Task 6: Reserves, availability and the adapter

**Files:**
- Create: `rails/bitcoin/adapter.ts`
- Modify: `rails/availability.ts`, `rails/reserves/` (a minimal Bitcoin driver reporting the treasury only), `server.ts` (`/v1/rails/reserves`, `/v1/rails/map`), `runtime.ts`

**Interfaces:**
- Produces: the Bitcoin `RailAdapter` registered when `bitcoinRailConfig()` is complete; a reserve entry per network with `held` equal to the treasury and `atRisk` equal to the whole of it (no vault), so the report says plainly that Phase A is not protected.

- [ ] **Step 1: Test** that with the rail configured the reserve report lists it, `freeOn` is `min(backing, capacity) - queued`, a request above the cap is refused with the existing error, and that `everythingMintedIsBacked` still holds with a Bitcoin origin.
- [ ] **Step 2: Implement** the adapter and the minimal driver; enforce `RAILS_BITCOIN_MAX_TREASURY` (deposits above it are held, not minted).
- [ ] **Step 3: Run the whole suite**; commit.

### Task 7: Web

**Files:**
- Modify: `apps/web/src/rail-names.ts`, `api.ts` (`RailNetwork`), the components that branch on `'stellar-testnet'` versus the rest (BringIn, DepositProgress, AccountPanel, PublicDealPanel), the five locale files
- Test: component tests where they exist, `npx tsc -b`

- [ ] **Step 1: Types and names.** Add the Bitcoin networks; replace the Stellar-versus-else branches with the rail description's `kind`.
- [ ] **Step 2: The deposit screen.** Address, copy button, BIP21 link, the amount to send with the 0.2% added, confirmations shown as progress, the network's name loudly when it is a test network.
- [ ] **Step 3: The withdrawal form.** Destination validation by network, the miner-fee quote and the net amount.
- [ ] **Step 4: Locales** in en, fr, zh, uk, ru; the key-parity test must pass.
- [ ] **Step 5: Verify** `npx tsc -b`, the web tests, and a `SETTLX_BASE=app` build; commit.

### Task 8: The regtest end-to-end and the testnet run

**Files:**
- Create: `rails/e2e-bitcoin.ts`, a `docker-compose` for `bitcoind` and an Esplora on regtest under `services/deal-engine/e2e/`

- [ ] **Step 1: The script** runs against a live engine: fund an address, a deposit that credits at the regtest confirmation count, a deal in BTC funded and settled on SecureX, a withdrawal paid and confirmed, a reorg with `invalidateblock` before and after crediting, and a kill of the engine between signing and broadcast. It ends with `everythingMintedIsBacked`.
- [ ] **Step 2: Run on regtest** locally; fix what it finds.
- [ ] **Step 3: Deploy to the devnet** following the usual release steps (backup, `git archive`, migrate, build web with `SETTLX_BASE=app`), with the rail pointed at the test network confirmed with Bitcredit, and run the script there with the engine retrying the first call once as the other e2e scripts do.
- [ ] **Step 4: Commit.**

### Task 9: Documents

**Files:**
- Modify: `docs/Mainnet-Readiness.md` (a Bitcoin section: vaults, custody licence, Travel Rule, confirmations, the audit), `docs/api-specification.md`, `docs/Technical Architecture.md`, `.env.example`

- [ ] **Step 1: Write the rows** and the API changes; list Phase B and the open questions as open items with owners.
- [ ] **Step 2: Commit.**

---

## After this plan

- **Phase B plan:** two-of-three Taproot vaults, the co-signer's Bitcoin signer, listed destinations, the reserve driver's full cycle, the monitor.
- **A Bitcredit spike:** run their eBills library on their testnet, issue and accept a bill, request a quote, and attach an inspection report's hash to a bill. Ask them for the mint specs and a public sandbox mint.
- **Financing by assignment:** a release that pays a financier through the escrow's rider, once this rail exists.
