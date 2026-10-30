# Platform modes, part B: public crypto deals

Date: 2026-10-30. Status: design approved in conversation, awaiting review of this written spec.

Builds on part A (`docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md`), merged in `vault-foundations`: users are public or secure, deals are stamped with `privacy`, `rail`, `chain`, `buyerRefundWallet` and `sellerPayoutWallet`, and a public deal's funding is refused today with `PUBLIC_FUNDING_NOT_READY`. Part B lifts that refusal for public **crypto** deals. Public fiat deals stay refused until part C.

## Decisions taken (2026-10-30)

1. Public users sign with their own key vault, like secure users: activation, releases and refunds need their signature. SettlX never holds two of three signatures on any deal.
2. Fees are settings in the admin interface: deal fee **2% for secure deals, 1% for public deals**; transfer fee **0.2% on every deposit and every payout, for everyone**. A deal records its deal fee at creation; a later change affects new deals only.
3. A public crypto deal's money sits in the same per-chain vaults as secure money (part A decision 3), is set aside on its chain, and is paid out only on that chain.

## 1. Fees

- New table `platform_settings` (key, value, updatedAt, updatedBy) holding `dealFeeSecureBps` (200) and `dealFeePublicBps` (100). Defaults are seeded by the migration.
- Admin gets a "Fees" panel (SettlX operators only) to change them, each change audited (`FEE_SETTING_CHANGED { key, from, to }`). Bounds: 0–1000 bps.
- `POST /v1/deals` takes the deal fee for the deal's privacy from the settings (replacing the `DEAL_FEE_BPS` constant); the buyer may no longer pass `feeBps`. The existing `deals.feeBps` keeps the value for the deal's life.
- The transfer fee stays 0.2% for everyone and is **not** a setting: on Ethereum it is built into the deposit and payout contracts (`feeBps` is immutable in `DepositEscrow` and `RedemptionPayout`), so changing it means redeploying them. The Fees panel shows it read-only with that explanation; the engine keeps `DEPOSIT_FEE_BPS` / `WITHDRAW_FEE_BPS` (rails/fees.ts).

## 2. Funding a public crypto deal

- Once the seller has accepted, the buyer's deal page shows "Fund on <chain>": a deposit address for this deal on `deals.chain`, and the exact amount, being deal amount + 10% buffer + deal fee, grossed up so that after the 0.2% transfer fee the escrow receives exactly what it needs. This reuses the per-deal deposit (`/v1/deals/:id/securex/deposits`, `deposit_intents.dealId`, recipient the buyer's deal address) restricted to the deal's chain.
- On arrival the money lands in that chain's vaults, the bridge mints the net amount on SecureX to the buyer's deal address, and the escrow is funded. Buyer and seller sign activation with their key vaults, as on secure deals.
- Less than the full amount: the deal waits; the page shows what is still missing; further deposits to the same address add up.
- More than the full amount: the excess, minus the transfer fee, is paid back automatically to `buyerRefundWallet` on the deal's chain.
- Sent on another supported chain: not credited to the deal; paid back to the buyer's refund wallet only if the chain matches the refund wallet's chain, otherwise held for SettlX to resolve with the buyer (logged, visible to operators).
- No account balance is involved: nothing is written to `account_entries` for a public deal or user.
- `refusePublicFunding` lets a public CRYPTO deal through on its funding paths (deal deposit, activation, finalise) and keeps refusing public FIAT deals (`PUBLIC_FUNDING_NOT_READY`) until part C.

## 3. Setting the money aside on its chain

- A public deal's funded amount not yet paid out is reserved on its chain: `reservedOn(chain)` = sum over funded, not closed public deals on that chain of (funded net amount − amounts already paid out or refunded).
- Withdrawal capacity for secure users on a chain (what `availableRails` / the Retrait split offers and what the payer accepts) is the chain's float and vault balance minus `reservedOn(chain)`. Payouts of public deals draw on the reserve first.
- The custody and reserves views show the reserved amount per chain.

## 4. Payouts and refunds

- Permits, given once with the party's key vault (decision 1, like today's one-time return permit): the seller signs a **payout permit** for their deal address when accepting; the buyer signs a **refund permit** for theirs when approving funding. They let the engine move what the escrow has released to that address into the hot wallet and pay it out, and the code only ever pays it to the deal's stamped wallet. This is the same trust as today's return permit: money still in escrow stays under the 2-of-3, and only money already released to a party can be moved by SettlX alone.
- Each milestone release: buyer and seller sign with their key vaults; the escrow releases to the seller's deal address on SecureX (as today). For a public deal the engine then creates a payout: the released amount is burned on SecureX and paid to `sellerPayoutWallet` on `deals.chain`, minus the transfer fee, through the existing withdrawal payer (hot wallet of that chain, refilled from its vaults). Never credited to an account.
- Refunds to `buyerRefundWallet` on the deal's chain, minus the transfer fee: a dispute ruled for the buyer, the automatic refund at the end of the refund window, a deal cancelled after funding, and the unused buffer at close.
- Each payout and refund is a row linked to the deal and the milestone (or the refund reason), with status `QUEUED`, `SENT`, `PAID`, `HELD`, and the transaction hash; the deal page lists them with explorer links.
- Short hot wallet: the payout stays `QUEUED` until the float is refilled (up to the vault delay, 24 h off test networks); never sent on another chain or to an account.
- Wallet that cannot receive: on Stellar the payout wallet must exist and hold a USDC trustline; checked at acceptance (refusal `WALLET_CANNOT_RECEIVE`) and again before each payout. Missing at payout time: the payout is `HELD`, the seller is told on the deal page to fix the wallet, and it is retried on each pass.
- Address checks: EVM addresses through `ethers.isAddress`, the zero address refused, stored in checksummed form; Stellar through `StrKey`. Re-validated before every payout (part A carried item).
- The deal page shows "Funded and paid on <chain>" for public crypto deals, in place of "Settles on SecureX", and lists the deal fee and the transfer fee so both parties see what each payout will be.

## 5. Unchanged

Secure deals and secure users behave exactly as today (accounts, deposits, on-demand partial withdrawals across chains, shredding), except that their deal fee and the transfer fee now come from the settings (same values as before: 2% and 0.2%).

## 6. Testing

- Unit tests: fee settings (bounds, audit, deal takes the fee of its privacy at creation), the funding amount gross-up, under/over payment, reservation arithmetic, payout and refund amounts, address checks, the Stellar trustline check.
- End to end on the devnet (extending `e2e-modes.ts` or a new `e2e-public-crypto.ts`), on Sepolia and on Stellar testnet: a public crypto deal funded on its chain, activated, two milestones released with payouts arriving at the seller's wallet less 0.2%, an over-payment refunded, a refund to the buyer's wallet, the buffer returned at close, a secure withdrawal on the same chain unable to dip into the reserve, a public fiat deal still refused.
- Browser check of the funding panel, the payouts list and the fees panel.

## Out of scope

Public fiat (part C), new chains, and any change to secure-mode flows beyond reading fees from the settings.
