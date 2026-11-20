# SecureX company accounts and the bridge — plan

**Goal:** money comes in from another chain once, into the company's SecureX account,
and deals draw on that balance. Payouts return to the account. The company withdraws
from the account to any chain. The platform keeps one map of where every unit is.

**The model (from the user, 2026-10-27):**

- Bridge in: the company pays on an origin chain to a **deposit address** there
  (a per-deposit Stellar account, or the Ethereum deposit contract with a random
  reference). The collateral stays on that chain (deposit account → hot → vaults).
  The SecureX equivalent is minted to the **platform's SecureX hot wallet**. The
  company's balance is a **row in the database** (`account_entries`), not an on-chain
  address.
- Deal set (finalise): the platform transfers `total + fund` from its hot wallet to
  the buyer's fresh deal address and debits the buyer's balance. The escrow pulls
  from there as before.
- Deal money back (each tranche released to the seller, a refund, the unused fund):
  it lands on the party's deal address; the platform sweeps it to the hot wallet
  and credits that party's balance. When the deal is closed and its addresses are
  empty, the deal wallets are closed.
- Bridge out: debit the balance, burn from the hot wallet, pay out on the chosen
  chain (up to 10 destinations), through the existing burn-then-pay pipeline.
- Never from another chain straight to a SecureX deal address.
- Cash: same structure, once the bank API exists.

## Design decisions

- **Ledger:** `account_entries(user_id, kind, amount, ref, deal_id, network, tx)`,
  `unique(kind, ref)` makes every movement exactly-once. Balance = sum. Amounts in
  money (6 decimals). Kinds: `DEPOSIT` (ref = deposit ref), `DEAL_FUND` (ref = deal id),
  `DEAL_RETURN` (ref = sweep tx:log index), `WITHDRAW` (ref = withdrawal id),
  `WITHDRAW_REVERSED` (ref = withdrawal id), `DEVNET_TOPUP`.
- **Hot wallet:** its own key, `SECUREX_HOT_WALLET_KEY`, never the registrar's. Zero
  gas on SecureX, so it sends its own transfers. Approves the Issuer once, so
  account withdrawals burn without a permit.
- **Return permit:** when a party first registers a deal key, the browser also signs an
  EIP-2612 permit from the deal address to the hot wallet (max value, long deadline).
  The platform applies it at once, so it does not collide with the buyer's later
  funding permit (next nonce).
- **Sweep and credit:** each pass first credits, from `Transfer(dealAddress → hot)`
  events not yet in the ledger, the address's owner; then moves any balance that is
  the party's to keep. Crash-safe: the credit is always derived from the chain.
  Buyer address: only once the escrow has pulled (state after Created), or the deal
  was cancelled before funding. Seller address: any time.
- **Funding:** in `settlement.fund`, a shortfall is funded from the buyer's account;
  not enough there → `ACCOUNT_SHORT` with the missing amount. No more test money
  minted straight into a deal.
- **Global map:** operators see, per origin chain: deposit accounts not yet swept,
  hot, vaults, Issuer backing; on SecureX: hot wallet, escrowed, on deal addresses,
  minted supply; and the checks: supply = Σ backing, hot wallet = Σ company balances.
- **Erasure:** an erased deal's ledger entries keep their amounts (balances must add
  up) but lose the deal link.

## Tasks

1. Migration + schema: `account_entries`; `user_wallets.closed_at`; withdrawals with
   no deal.
2. Hot wallet service: signer, Issuer approval, transfer, sweep (`permit` relay,
   `transferFrom`), return-permit typed data.
3. Account deposits: open (rail, amount) minting to the hot wallet; credit the ledger
   when the mint is recorded; devnet pay and devnet top-up.
4. Account withdrawals: availability, legs (≤10), passkey step-up, debit then burn and
   pay; reverse on failure.
5. Deal funding from the account in `settlement.fund`; `ACCOUNT_SHORT`.
6. Return permit route + browser signing at key registration; sweep pass in the rails
   loop; close deal wallets.
7. Global map: `GET /v1/rails/map` (operators) + Treasury panel.
8. Web: Wallet → SecureX account (balance, Bring in, Take out, history); deal Money
   panel shows funding from the account and payouts returning; remove per-deal
   deposits/withdrawals and the unsignable-address QR.
9. e2e on the server (Stellar + Sepolia): bring in → deal funded from the account →
   released → seller's balance credited → withdraw out; the map reconciles.
10. Docs, locales (en/fr/ru/uk/zh), commit, deploy (`SETTLX_BASE=app` for the web).

## Migration order

`0031_securex_accounts`, `0032_withdrawal_attempts` and `0033_kyb` are applied on the
devnet and pushed. Any later SettlX migration (e.g. the payer and source transaction on
`rail_deposit_credits`, from the compliance-record task) is `0034` or later, rebased on
`origin/vault-foundations`. Account deposits (`deposit_intents.deal_id IS NULL`,
recipient = the platform hot wallet) need the same payer and source transaction.
