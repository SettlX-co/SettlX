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

- Once the seller has accepted, the buyer's deal page shows "Fund on <chain>": a deposit address for this deal on `deals.chain`, and the exact amount, being the price + 10% guaranty fund (the deal fee is paid out of the fund at activation), grossed up for the 0.2% transfer fee so that the escrow receives exactly what it needs. This reuses the per-deal deposit (`/v1/deals/:id/securex/deposits`, `deposit_intents.dealId`, recipient the buyer's deal address) restricted to the deal's chain.
- On arrival the money lands in that chain's vaults, the bridge mints the net amount on SecureX to the buyer's deal address, and the escrow is funded. Buyer and seller sign activation with their key vaults, as on secure deals.
- Less than the full amount: the deal waits; the page shows what is still missing; further deposits to the same address add up.
- More than the full amount: the excess, minus the transfer fee, is paid back automatically to `buyerRefundWallet` on the deal's chain.
- Another chain: a deposit on any chain but the deal's is refused up front (`DEPOSIT_WRONG_CHAIN`), and the deposit view offers the deal's chain only. Money sent on another chain anyway (to an address of another deposit, or by mistake) is not detected by this deal and not credited to it.
- No account balance is involved: nothing is written to `account_entries` for a public deal or user.
- `refusePublicFunding` lets a public CRYPTO deal through on its funding paths (deal deposit, activation, finalise) and keeps refusing public FIAT deals (`PUBLIC_FUNDING_NOT_READY`) until part C.

## 3. Setting the money aside on its chain

- A public deal's money not yet paid out is reserved on its chain: `reservedOn(chain)` = sum over the public deals on that chain that are running, or over with a deal key still open, of (what its deposits brought, less the deal fee once the escrow is funded) − (every payout and refund row not FAILED, whatever its reason), never below zero per deal. So an over-payment still on the buyer's deal address, or a deposit that pays after the funding, stays reserved until its refund row exists.
- Withdrawal capacity for secure users on a chain (what `availableRails` / the Retrait split offers and what the payer accepts) is the chain's float and vault balance minus `reservedOn(chain)`. Payouts of public deals draw on the reserve first.
- The custody and reserves views show the reserved amount per chain.

## 4. Payouts and refunds

- Permits, given once with the party's key vault (decision 1, like today's one-time return permit): the seller signs a **payout permit** for their deal address when accepting; the buyer signs a **refund permit** for theirs when approving funding (or when cancelling before funding, whenever they have a deal key and have not given it yet). Each permit is applied on chain at once, before funding; the engine collects from the buyer's address only once the escrow is funded or the deal cancelled, since before that what is there is the funding on its way in. They let the engine move what the escrow has released to that address into the hot wallet and pay it out, and the code only ever pays it to the deal's stamped wallet. This is the same trust as today's return permit: money still in escrow stays under the 2-of-3, and only money already released to a party can be moved by SettlX alone.
- Each milestone release: buyer and seller sign with their key vaults; the escrow releases to the seller's deal address on SecureX (as today). For a public deal the engine then creates a payout: the released amount is burned on SecureX and paid to `sellerPayoutWallet` on `deals.chain`, minus the transfer fee, through the existing withdrawal payer (hot wallet of that chain, refilled from its vaults). Never credited to an account.
- Refunds to `buyerRefundWallet` on the deal's chain, minus the transfer fee: a dispute ruled for the buyer, the automatic refund at the end of the refund window, what the buyer deposited on a deal cancelled before funding (reason `REFUND`), what they sent beyond the funding (`OVERPAYMENT`), and the unused buffer at close (`BUFFER`).
- Each payout and refund is a row linked to the deal and the milestone (or the refund reason), with status `REQUESTED`, `BURNED`, `PAID` or `HELD` (shown as queued, sent, paid, held), and the transaction hash; the deal page lists them with explorer links.
- Short hot wallet: the payout stays `REQUESTED` (queued) until the float is refilled (up to the vault delay, 24 h off test networks); never sent on another chain or to an account.
- Wallet that cannot receive: on Stellar the payout wallet must exist and hold a USDC trustline; checked at acceptance (refusal `WALLET_CANNOT_RECEIVE`) and again before each payout. Missing at payout time: the money stays on the party's deal address, with no row, and is retried on each pass; the deal page shows it as "waiting for your wallet" so the party can fix the wallet. `HELD` is only for a row that already exists (its payment keeps failing, or the wallet stopped receiving after the row was made), retried every 5 minutes.
- Address checks: EVM addresses through `ethers.isAddress`, the zero address refused, stored in checksummed form; Stellar through `StrKey`. Re-validated before every payout (part A carried item).
- The deal page shows "Funded and paid on <chain>" for public crypto deals, in place of "Settles on SecureX", and lists the deal fee and the transfer fee so both parties see what each payout will be.

## 5. Unchanged

Secure deals and secure users behave exactly as today (accounts, deposits, on-demand partial withdrawals across chains, shredding), except that their deal fee and the transfer fee now come from the settings (same values as before: 2% and 0.2%).

## 6. Testing

- Unit tests: fee settings (bounds, audit, deal takes the fee of its privacy at creation), the funding amount gross-up, under/over payment, reservation arithmetic, payout and refund amounts, address checks, the Stellar trustline check.
- End to end on the devnet (extending `e2e-modes.ts` or a new `e2e-public-crypto.ts`), on Sepolia and on Stellar testnet: a public crypto deal funded on its chain, activated, two milestones released with payouts arriving at the seller's wallet less 0.2%, an over-payment refunded, a refund to the buyer's wallet, the buffer returned at close, a secure withdrawal on the same chain unable to dip into the reserve, a public fiat deal still refused, and a deal cancelled before funding with the deposit refunded to the buyer's wallet less 0.2%.
- Browser check of the funding panel, the payouts list and the fees panel.

## Decisions taken during execution

1. Permits are applied on chain at once, when given (the payout permit at accept, the refund permit with the buyer's approval of funding or with a cancel), not stored for later.
2. A `HELD` payout or refund row is retried every 5 minutes (`HELD_RETRY_MS`), not on every pass.
3. Withdrawing from a deal address to a destination of the party's choosing is refused for public deals (`ACCOUNT_SECURE_ONLY`): their money leaves only as payouts and refunds to the stamped wallets.
4. A deal signing key is registrable only by the deal's buyer or seller, and its address is unique across deals and parties. A party's key cannot be replaced by another address (the same key may be registered again) on a public deal from `ACCEPTED` on, and on any deal once it has an escrow or once the current address has a credited deposit or a permit to collect from it.
5. The transfer fee (0.2%) is not a setting: it is immutable in the Ethereum deposit and payout contracts.
6. A deal can be cancelled before funding (`POST /v1/deals/:id/cancel`): by its buyer, or by a SettlX operator with a step-up, from `DRAFT`, `PROPOSED` or `ACCEPTED` while the escrow holds nothing, no finalisation has met its quorum and nobody has claimed its funding (`DEAL_NOT_CANCELLABLE` otherwise). Whoever provisions or funds the escrow (the finalisation that met its quorum, an operator confirming the fiat wire) first claims the funding under the deal row lock (`context.fundingClaimed`), given back if it stops before any money moved; a finalisation approval also locks the deal row and needs it `ACCEPTED`. `CANCELLED` is terminal; an open finalisation is cancelled with the deal and never reopened; an escrow created on chain and never funded is cancelled there too, best effort. What the buyer deposited goes back: on a public crypto deal to the refund wallet (reason `REFUND`, the buyer gives the refund permit when cancelling whenever they have a deal key and have not given it yet), on a secure deal to the buyer's SecureX account through the account sweep, which relies on the buyer's return permit (signed by the app before the buyer's first SecureX step; without it the money waits on the deal address).
7. The legacy operator routes `POST /v1/deals/:id/escrow` and `/inspection` refuse every public deal (`PUBLIC_FUNDING_NOT_READY`), crypto included: a public deal is funded only through its own deposit.
8. `POST /v1/securex/deals` takes the secure deal fee setting; a `feeBps` in the request is honoured only for a SettlX operator, or on the devnet.

## Out of scope

Public fiat (part C), new chains, and any change to secure-mode flows beyond reading fees from the settings.
