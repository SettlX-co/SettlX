# Bitcoin rail: design

Date: 2026-11-27. Status on 2026-11-27: Tasks 1 to 6 and 8a are built and reviewed on the branch `bitcoin-rail`, and deployed nowhere: the rail interface, chain access and derivation, deposits and sweeps, withdrawals and the payment record, the adapter with the reserve report, the rails map and the operator routes, and the rail's SQL run against a real Postgres. Not built: Task 7 (the web app), the rest of Task 8 (the regtest end to end and a devnet run), Phase B (the vaults), and 6b (BTC as a deal and account currency: `docs/superpowers/plans/2026-11-27-bitcoin-rail-btc-currency-followup.md`, proposed, not scheduled). Open items: `docs/Mainnet-Readiness.md`, section H. Decisions D1 to D3 were taken by the user on 2026-11-27 (option A, a rail interface first, match Bitcredit's test network).

## Goal

Let a customer bring BTC into SecureX and take BTC out, the way Stellar and the EVM chains already work: a deposit to a fresh address, the 0.2% fee, a one-for-one mint on SecureX, and a withdrawal that burns and pays out on Bitcoin. SecureX stays the private ledger; Bitcoin is used only at the edges. Private mode, the escrow and the deal rules do not change.

Why: Bitcoin-native clients, and the link to Bitcredit (its bills settle in Bitcoin on-chain, so a bill's proceeds can fund a deal and a deal's payout can pay a bill). See the Bitcredit notes in this session's analysis; nothing here depends on Bitcredit being live.

## Non-goals

- Bitcoin as a settlement chain for the escrow itself (a native Taproot escrow). SecureX does that better.
- Price conversion, hedging or a USD value for BTC inside the platform (D1).
- Vaults with two of three keys for Bitcoin. Phase B, a separate plan (see Custody).
- Lightning, Liquid, Taproot Assets, RGB.
- Anything on a Bitcoin mainnet. The rail is testnet-only until the audit and legal items in Mainnet-Readiness are done.

## Decisions

**D1. BTC stays BTC.** A BTC deposit mints a BTC mirror on SecureX, and a BTC withdrawal burns it. Deals and accounts in BTC are a separate currency, as EUR is. The platform never converts, never holds a price, and never hedges: SettlX takes no market risk. A client who needs USD converts outside, or through a partner added later behind a quoted rate. Hedging by a party that wants USD stability is its own business and happens off the platform.

**D2. A rail interface first.** Today there is no common interface: Stellar and EVM are two implementations joined by a union, with about eight `stellar-testnet` versus EVM branches in `server.ts` and more in `rail-of.ts`, `runtime.ts`, `availability.ts`, `returns.ts`, `modes.ts` and `public-payouts.ts`. Adding a third kind by copying the branches is the risky way. Task 1 introduces the adapter with no behaviour change; the Bitcoin rail then plugs into it.

**D3. The test network follows Bitcredit's sandbox, and is configurable.** Their dev instance (Bitcredit-Core `example/lib/dev_config.dart`, `docker-external/compose/esplora/testnet.yaml`) runs on Bitcoin `testnet` with its own Esplora at `esplora.minibill.tech` and Nostr relays under `clowder-dev.minibill.tech`. Their node is started with `-testnet=1`, which is the classic testnet, though the library also knows Testnet4. So the network is a setting (`RAILS_BITCOIN_NETWORK`: `regtest`, `testnet`, `testnet4`, `signet`) and the first end-to-end runs are on regtest, then on whichever test network Bitcredit's sandbox uses once confirmed with them.

**D4. The mirror has 6 decimals, like every other mirror.** One mirror unit is 100 satoshis. Amounts round down to 100 sat. This keeps the Issuer, the shared token units and every balance path unchanged; 8 decimals would touch the token-units check that refuses tokens under 6 decimals and every place that assumes 6. 100 sat is about a cent at current prices and below any trade amount that matters here.

**D5. Taproot addresses, one per deposit.** Each deposit gets a fresh BIP86 address derived from a seed, as Stellar and the EVM rails already derive a per-deposit address. Attribution is by address. Libraries: the audited, dependency-light `@scure/btc-signer`, `@scure/bip32`, `@scure/bip39`. Chain data comes from an Esplora API (several base URLs with fallback, as Bitcredit does), with a node RPC an option later.

**D6. Finality is explicit.** A deposit is credited at N confirmations (regtest 1, testnet 2, mainnet 6, a setting). Zero-confirmation payments are never credited. A reorg that removes a deposit before it is credited un-pends it; after it is credited the loss is the platform's, which is why N is not small on mainnet. Credited deposits keep their txid and block hash, and the watcher re-checks the last N blocks every pass.

**D7. The miner fee is quoted and charged separately from the platform fee.** The 0.2% platform fee is taken as on the other rails. The withdrawal's miner fee is estimated when the request is made, shown to the customer, capped, and paid from the hot wallet; any difference stays with the fee account. Sweeps of deposit addresses into the treasury are batched and paid by the platform.

**D8. Payments are idempotent by a record we keep.** Bitcoin has neither a Stellar memo nor an EVM `paid(ref)`. A `bitcoin_payments` row keyed by the redemption reference moves PLANNED, SIGNED, BROADCAST, CONFIRMED; the txid is written before the broadcast, and a retry first looks for that txid on the chain, and for an unconfirmed one past a limit bumps the fee by replacement. A payment is never rebuilt from scratch while a signed one may be in the mempool.

## Custody

Phase A (this plan): a treasury wallet held by the engine and a deposit-seed, with a configurable cap on what the treasury holds, testnet only. This is the same posture the Stellar rail has in code today, but it is weaker than the two-of-three vaults the production rails are meant to have, and it must not be run with real money.

Phase B (a later plan): a Taproot two-of-three vault (the server, the co-signer, a cold key) with a timelocked spend path, the co-signer's chain-generic policy extended with a Bitcoin signer, listed destinations kept in the registry or off-chain, the reserve driver's propose, wait, execute and cancel cycle, and the monitor's paging for Bitcoin. This is the largest part of the work and is on the path to any mainnet use.

## Surprises found in the code

- `Network` is declared twice (`availability.ts:104`, `rail-of.ts:11`), and `railDescription` and `describeRail` hard-code the asset code `USDC` (`server.ts:5419`).
- `PERMANENT_PAYOUT_ERROR` (`withdrawals.ts:327`) is a regex of Stellar and EVM error text; Bitcoin needs its own permanent errors (a bad address, an output under dust).
- The Stellar rail is testnet-only in code, with `stellar-testnet` ids stored in the database. `settlementChain: 'stellar'` is the legacy escrow, not the rail; do not conflate them.
- Two non-EVM watcher prototypes (Solana, Tron) exist in the chain repo and are not wired. They show the pattern only.
- The Issuer already takes any `bytes32` origin, so a Bitcoin origin needs no contract change. A BTC mirror needs a token deployed, following the fiat mirror pattern (`fiat/deploy-token.ts`, `fiat/backing.ts`).

## Verification

- Unit tests for derivation, address validation per network, the confirmation and reorg logic, the payment state machine and the fee quote.
- A regtest end-to-end script (`bitcoind` plus an Esplora, as Bitcredit's compose does) covering deposit, mint, a deal, a withdrawal, a reorg and a crash between signing and broadcast.
- A testnet run once the network is confirmed.
- The existing rail tests, run unchanged after Task 1, are the proof that the refactor changed no behaviour.

## Open questions

- Which test network Bitcredit's sandbox uses today, and whether a public sandbox mint exists (ask them).
- How a Bitcredit bill's `currency` converts at payment (fiat-denominated bills would put exchange risk on the drawee); decides how much of the hedging question reaches us.
- The BTC mirror's name and the currency code in deals and the account.
- The miner-fee cap and the confirmation counts per network.
- Counsel: custody of Bitcoin, the Travel Rule, and whether a state fund may hold it.
