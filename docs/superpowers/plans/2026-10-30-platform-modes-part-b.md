# Platform Modes, Part B: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A public crypto deal is funded on its chain into that chain's vaults, and each milestone release, refund, over-payment and unused buffer is paid automatically to the parties' stamped wallets on that chain, with deal fees as admin settings (2% secure, 1% public) and the deal's money set aside on its chain.

**Architecture:** Public crypto deals reuse the SecureX machinery end to end: the per-deal deposit funds the buyer's deal address, the buyer's finalise funds the escrow, releases go to the seller's deal address. What changes is the last hop: instead of `accountsTick` collecting a deal address into the account ledger (`DEAL_RETURN`), a new `rails/public-payouts.ts` collects it into the hot wallet with the party's one-time permit and creates a `securex_withdrawals` row (holder = hot wallet, destination = the stamped wallet, network = the deal's chain) that the existing `runWithdrawals` pays. A per-chain reserve keeps secure withdrawals from using public deals' money.

**Tech Stack:** Fastify + drizzle + Postgres (services/deal-engine), SecureX token/escrow via `@settlx/securex`, Sepolia and Stellar rails, jest; React + Vite (apps/web), five locales.

**Spec:** `docs/superpowers/specs/2026-10-30-platform-modes-part-b-design.md` (read it first). Part A spec for context: `docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md`.

## Global Constraints

- Repo `D:/Sermium/SettlX`, branch `platform-modes-b`. Never push. Stage exact paths (never `git add -A` / `git add .`). No `Co-Authored-By` or AI attribution trailer. Commit messages: one plain sentence describing the behaviour.
- `corepack pnpm` (pnpm is not on PATH). Deal-engine: `npx jest <file>`, `npx tsc -b` from `services/deal-engine`. Web: `npx tsc -b` and `SETTLX_BASE=app npm run build` from `apps/web`.
- Do not touch `docs/exports/`, the untracked `contracts/` leftovers, or `D:/Frontend/RWA-Experts`. Nothing runs against Sepolia, Stellar or the server except in Task 6, which the controller runs.
- Fees: settings `dealFeeSecureBps` = 200 and `dealFeePublicBps` = 100 in a new `platform_settings` table, bounds 0–1000, changed only by SettlX operators, audited as `FEE_SETTING_CHANGED { key, from, to }`. Transfer fee stays 0.2% (`DEPOSIT_FEE_BPS` / `WITHDRAW_FEE_BPS` in `rails/fees.ts`) and is not a setting (immutable in the Ethereum contracts).
- Public FIAT deals stay refused with `PUBLIC_FUNDING_NOT_READY` (part C). Only `privacy = 'PUBLIC' AND rail = 'CRYPTO'` deals are unlocked.
- A public deal never writes `account_entries` and never becomes a `DEAL_RETURN`. Public payouts go only to `deals.sellerPayoutWallet` / `deals.buyerRefundWallet` on `deals.chain`.
- Secure deals and users behave exactly as before; their deal fee comes from the setting (2%).
- New refusal codes: `WALLET_CANNOT_RECEIVE`, `DEPOSIT_WRONG_CHAIN`, `PAYOUT_PERMIT_REQUIRED`, `REFUND_PERMIT_REQUIRED`. Each handled in `apps/web/src` (error-code-coverage test).
- Migration is `0035_platform_modes_b` (0034 is part A). Update `docs/Mainnet-Readiness.md` F2 to say the payer migration must be 0036 or later.

## File Structure

| File | Responsibility |
|---|---|
| `drizzle/0035_platform_modes_b.sql`, `drizzle/meta/_journal.json`, `src/db/schema.ts` | `platform_settings`; `securex_withdrawals.purpose` and `milestoneSeq`; `deals.payoutPermit`, `deals.refundPermit` (or a small `deal_permits` table) |
| `src/settings.ts` (new) + test | Read/write fee settings with bounds and defaults |
| `src/rails/public-payouts.ts` (new) + test | Collect a public deal's released / refunded / leftover money into the hot wallet and queue payouts to the stamped wallets |
| `src/rails/reserve.ts` (new) + test | `reservedForPublic(network)` and its use in capacity |
| `src/modes.ts`, `src/modes-guards.ts` | Strict wallet checks (EVM checksum, zero address; Stellar trustline as an injected check); funding blocked only for public fiat |
| `src/server.ts` | Fee settings routes; deal fee from settings; deposit chain lock; permits on accept/finalise; payout list on the deal; capacity minus reserve |
| `src/accounts/sweep.ts`, `src/accounts/returns.ts`, `src/rails/withdrawals.ts` | Skip public deals in `accountsTick`; public stuck payouts go `HELD` and retry, never to an account |
| `apps/web/src/...` | Fees panel; "Fund on <chain>"; payout/refund permit signing; payouts list; "Funded and paid on <chain>"; fees shown on the deal |

---

### Task 1: Fee settings

**Files:** Create `services/deal-engine/drizzle/0035_platform_modes_b.sql` (this task adds only `platform_settings`; later tasks append to the same file before it is applied anywhere), `src/settings.ts`, `src/settings.test.ts`; modify `drizzle/meta/_journal.json`, `src/db/schema.ts`, `src/server.ts`, `docs/Mainnet-Readiness.md`.

**Interfaces — produces:**
```ts
export type FeeKey = 'dealFeeSecureBps' | 'dealFeePublicBps';
export const FEE_DEFAULTS: Record<FeeKey, number> = { dealFeeSecureBps: 200, dealFeePublicBps: 100 };
export function validFeeBps(n: unknown): n is number;            // integer 0..1000
export function dealFeeFor(privacy: 'PUBLIC' | 'SECURE', s: Record<FeeKey, number>): number;
// repository:
getFeeSettings(): Promise<Record<FeeKey, number>>;               // defaults when a row is missing
setFeeSetting(key: FeeKey, bps: number, operatorId: string): Promise<{ from: number; to: number }>;
```
HTTP: `GET /v1/admin/fees` (SettlX) → `{ dealFeeSecureBps, dealFeePublicBps, transferFeeBps: 20, transferFeeFixed: true }`; `PUT /v1/admin/fees` (SettlX) `{ key, bps }` → same shape, audit `FEE_SETTING_CHANGED`.

- [ ] **Step 1: Tests first** (`settings.test.ts`):
```ts
import { dealFeeFor, FEE_DEFAULTS, validFeeBps } from './settings';
it('bounds', () => {
  for (const ok of [0, 1, 100, 1000]) expect(validFeeBps(ok)).toBe(true);
  for (const bad of [-1, 1001, 1.5, '100', NaN, null]) expect(validFeeBps(bad)).toBe(false);
});
it('a deal takes the fee of its privacy', () => {
  expect(dealFeeFor('SECURE', FEE_DEFAULTS)).toBe(200);
  expect(dealFeeFor('PUBLIC', FEE_DEFAULTS)).toBe(100);
  expect(dealFeeFor('PUBLIC', { dealFeeSecureBps: 250, dealFeePublicBps: 75 })).toBe(75);
});
```
Run `npx jest src/settings.test.ts`: FAIL (module missing).
- [ ] **Step 2: Implement** `settings.ts`:
```ts
/** Platform fee settings: set by SettlX operators, read when a deal is created. */
export type FeeKey = 'dealFeeSecureBps' | 'dealFeePublicBps';
export const FEE_DEFAULTS: Record<FeeKey, number> = { dealFeeSecureBps: 200, dealFeePublicBps: 100 };
export const FEE_KEYS = Object.keys(FEE_DEFAULTS) as FeeKey[];
export function validFeeBps(n: unknown): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= 1000;
}
export function dealFeeFor(privacy: 'PUBLIC' | 'SECURE', s: Record<FeeKey, number>): number {
  return privacy === 'PUBLIC' ? s.dealFeePublicBps : s.dealFeeSecureBps;
}
```
Migration:
```sql
CREATE TABLE platform_settings (
  key text PRIMARY KEY,
  value integer NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
--> statement-breakpoint
INSERT INTO platform_settings (key, value) VALUES ('dealFeeSecureBps', 200), ('dealFeePublicBps', 100);
```
Journal idx 35, tag `0035_platform_modes_b`, `when` = 0034's + 86400000. Drizzle table `platformSettings` in schema.ts. Repository methods above in `deal.repository.ts` (defaults for missing rows; `setFeeSetting` upserts and returns from/to).
- [ ] **Step 3: Server.** Add the two admin routes (`requireSettlx`, validate key ∈ FEE_KEYS and `validFeeBps`, audit with `{ key, from, to }`). In `POST /v1/deals`: drop `feeBps` from `createDealSchema` and from the request; compute `feeBps = dealFeeFor(checked.stamp.privacy, await repo.getFeeSettings())` instead of `b.feeBps ?? DEAL_FEE_BPS`; remove `DEAL_FEE_BPS` if nothing else uses it (the SecureX demo route `/v1/securex/deals` keeps its own capped feeBps input). Update `docs/Mainnet-Readiness.md` F2 to "0036 or later (0033 KYB, 0034 and 0035 platform modes)".
- [ ] **Step 4:** `npx tsc -b`, full `npx jest`. Extend `src/e2e-modes.ts` (or the new e2e of Task 6; note in the report) with: admin reads defaults; a customer and Delubac are refused; setting the public fee to 75 makes a new public deal carry 75 while an existing deal keeps its fee; set it back to 100; audit present.
- [ ] **Step 5: Commit** — "Deal fees are settings SettlX keeps in the admin interface, 2% for secure deals and 1% for public ones, and each deal keeps the fee it was created with".

---

### Task 2: Funding a public crypto deal

**Files:** modify `src/modes-guards.ts` (+ test), `src/modes.ts` (+ test), `src/server.ts`, `src/release.orchestrator.ts`, `src/securex/settlement.ts` / `securex/runtime.ts` (only to keep `fundFromAccount` away from public deals), `src/rails/stellar.ts` (export the trustline check if needed).

**Interfaces — produces:**
```ts
// modes-guards.ts
export function fundingBlocked(deal: { privacy: string; rail: string }): boolean; // true only for PUBLIC + FIAT
// modes.ts
export function walletValidForChain(chain: string, address: string): boolean;     // EVM: ethers.isAddress and not ZeroAddress; Stellar: StrKey
export function normaliseWallet(chain: string, address: string): string;         // EVM: ethers.getAddress (checksummed); Stellar: unchanged
```
- [ ] **Step 1: Strict wallets (tests first).** In `modes.test.ts` add: a mixed-case EVM address with a wrong checksum is refused; `0x0000000000000000000000000000000000000000` refused; all-lower-case accepted and `normaliseWallet` returns the checksummed form. Implement with `ethers` (already a dependency: see `rails/sepolia.ts`). Store the normalised form in `checkCreate`/`checkAccept` stamps.
- [ ] **Step 2: Stellar trustline at acceptance.** In `POST /v1/deals/:id/accept`, for a public crypto deal on a `stellar-*` chain, call the existing `trustsAsset` (rails/stellar.ts:97) for `sellerPayoutWallet`; if the account does not exist or lacks the USDC trustline, refuse 409 `WALLET_CANNOT_RECEIVE` ("this Stellar account cannot receive USDC yet: create it and add the USDC trustline"). Do the same for `buyerRefundWallet` at creation. Make the check injectable so it is unit-testable without Horizon (follow how the route already gets rail helpers).
- [ ] **Step 3: Unlock funding.** `fundingBlocked(deal)` = `deal.privacy === 'PUBLIC' && deal.rail === 'FIAT'` (tests: public crypto false, public fiat true, secure false). `refusePublicFunding` and the orchestrator throws (release.orchestrator.ts ~128, ~349) use it. 
- [ ] **Step 4: Chain lock.** In `POST /v1/deals/:id/securex/deposits` and its devnet-pay: for a public deal, the deposit `network` must equal `deal.chain`; anything else → 409 `DEPOSIT_WRONG_CHAIN`. The GET deposits view for a public deal lists only `deal.chain`.
- [ ] **Step 5: No account top-up.** `SecurexSettlement.fund` must never call `fundFromAccount` for a public deal: if the buyer's deal address is short, finalise is refused as today (`DEPOSIT_PENDING` / shortfall), never topped up from an account. Test with a fake.
- [ ] **Step 6: Refund permit at finalise.** When the buyer approves funding (`finalise/cosign` for the buyer, ~2236) on a public deal, require a `refundPermit` signature in the body: the same payload/shape as today's return permit (`returnPermitPayload` / `applyReturnPermit`, accounts/hot-wallet.ts:79/96) for the buyer's deal address; missing → 409 `REFUND_PERMIT_REQUIRED`. Store it (Task 1's migration: add `deals.refund_permit text` and `deals.payout_permit text` to 0035, or apply it immediately with `applyReturnPermit` if that is how the return permit works today — follow the existing pattern and say which).
- [ ] **Step 7: Payout permit at accept.** Same for the seller at `POST /v1/deals/:id/accept` on a public deal: `payoutPermit` required (409 `PAYOUT_PERMIT_REQUIRED`), for the seller's deal address. Expose the payloads to sign on `GET /v1/deals/:id/securex/return-permit` (or a sibling route) so the web can sign them with the vault.
- [ ] **Step 8:** `npx tsc -b`, full jest. Commit — "A public crypto deal is funded on its own chain from its deposit, never from an account; wallets are checked strictly, Stellar ones for a USDC trustline; the seller gives a payout permit when accepting and the buyer a refund permit when approving funding".

---

### Task 3: Payouts and refunds

**Files:** create `src/rails/public-payouts.ts` + `public-payouts.test.ts`; modify migration 0035 + schema (`securex_withdrawals.purpose text NOT NULL DEFAULT 'ACCOUNT'`, `securex_withdrawals.milestone_seq integer`), `src/accounts/sweep.ts`, `src/accounts/returns.ts`, `src/rails/withdrawals.ts`, `src/rails/runtime.ts`, `src/server.ts`, `src/deal.repository.ts`.

**Interfaces — produces:**
```ts
export type PayoutPurpose = 'PUBLIC_PAYOUT' | 'PUBLIC_REFUND';
export interface PublicMove { dealId: string; party: 'SELLER' | 'BUYER'; network: string; destination: string; gross: bigint; purpose: PayoutPurpose; milestoneSeq?: number }
/** What to pay out of a public deal's deal addresses this pass: pure, from balances and deal state. */
export function planPublicMoves(input: {
  deal: { id: string; privacy: string; rail: string; chain: string; sellerPayoutWallet: string | null; buyerRefundWallet: string | null; state: string };
  sellerBalance: bigint; buyerBalance: bigint; buyerStillFunding: boolean;
}): PublicMove[];
export async function publicPayoutsTick(deps: { repo; sx; hotWallet; log }): Promise<{ queued: number }>;
// repository: listPublicPayouts(dealId) → rows of securex_withdrawals with purpose PUBLIC_*
```
Rules for `planPublicMoves` (tests first, one test each):
- Anything on the seller's deal address of a public crypto deal → one `PUBLIC_PAYOUT` to `sellerPayoutWallet` on `chain` for the whole balance (the latest released milestone's seq if known).
- Anything on the buyer's deal address once the deal is past funding (escrow funded, i.e. not `buyerStillFunding`) → `PUBLIC_REFUND` to `buyerRefundWallet`: covers over-payment left after funding, refunds, and the buffer returned at the last release.
- Nothing while the buyer is still funding (the deposit is building up the amount).
- Nothing for a secure deal or a public fiat deal; nothing when the stamped wallet is missing (log once).
- [ ] **Step 1: Tests for `planPublicMoves`** as above; FAIL; implement; PASS.
- [ ] **Step 2: `publicPayoutsTick`.** For each open public crypto deal key (reuse `repo.openSecurexDealKeys()` filtered by the deal's privacy/rail), read the deal addresses' SecureX balances, run `planPublicMoves`, and for each move: collect from the deal address into the hot wallet using the stored permit (same calls as `accountsTick`'s `collect`, accounts/sweep.ts), then create a `securex_withdrawals` row: `holder` = hot wallet, `permitSignature` '0x' (as the account route does, server.ts ~5214), `network` = deal chain, `destination` = the stamped wallet (re-validated with `walletValidForChain` and, on Stellar, `trustsAsset`; if invalid or not trusting, do not create — log and mark the deal for attention), `gross` = the balance, `fee`/`net` via `withdrawNet`, `dealId`, `purpose`, `milestoneSeq`. Idempotent per pass: never create a second row for the same collected amount (create the row in the same DB transaction that records the collection, keyed by the collect tx hash as `redemptionRef` or a unique key you add). Run it from `railsTick` right after `accountsTick`.
- [ ] **Step 3: `accountsTick` skips public deals** (accounts/sweep.ts ~44): a public deal's addresses are never collected into the ledger. Test.
- [ ] **Step 4: Stuck public payouts** (`rails/withdrawals.ts` / `accounts/returns.ts`): a `PUBLIC_*` row that becomes STUCK is not returned to an account. It goes `HELD` (new status value; add to whatever status union the code has) and is retried each pass after the wallet is fixed (re-check trustline / address); operators see HELD rows in the stuck-payouts list with the deal reference. `returnStuckPayout` refuses PUBLIC_* rows. Tests.
- [ ] **Step 5: Deal view.** `GET /v1/deals/:id` (or a sibling `/payouts` route) returns the public payouts and refunds for the parties of the deal: purpose, milestoneSeq, gross, fee, net, status, payTx, network. Operators see them too.
- [ ] **Step 6:** `npx tsc -b`, full jest. Commit — "Money a public deal releases or returns is paid to the stamped wallets on the deal's chain, less 0.2%, through the payout queue, never into an account; a payout to a wallet that cannot receive is held and retried".

---

### Task 4: Setting the money aside on its chain

**Files:** create `src/rails/reserve.ts` + test; modify `src/server.ts` (`currentRailLimits` ~5450), `src/deal.repository.ts`, the reserves view if one exists (`/v1/rails/*` operator routes).

**Interfaces — produces:**
```ts
/** Per chain: what public deals hold there and have not been paid out yet. Pure. */
export function reservedByChain(rows: Array<{ chain: string; funded: bigint; paidOut: bigint }>): Map<string, bigint>;
// repository: publicReserveRows(): Promise<Array<{ chain: string; funded: bigint; paidOut: bigint }>>
//   funded = escrow-funded net amount of each funded, not finished public crypto deal; paidOut = sum of its PUBLIC_* withdrawal rows not FAILED.
```
- [ ] **Step 1: Tests** for `reservedByChain` (sums per chain, never negative, ignores finished deals as supplied). Implement.
- [ ] **Step 2:** `currentRailLimits` subtracts `reservedByChain` from `capacity` and `now` for secure withdrawals (both the account route ~5223 and the deal-address route ~5540 go through `checkLegs`). Public payouts (purpose PUBLIC_*) are not limited by the reserve: they are the reserve. Test with fakes: a secure withdrawal asking more than capacity − reserve is refused with the existing over-capacity code; a public payout of the same size is queued.
- [ ] **Step 3:** the operator reserves/rails view shows `reserved` per chain.
- [ ] **Step 4:** tsc, full jest. Commit — "What public deals hold on a chain is set aside there: secure withdrawals on that chain see only the rest".

---

### Task 5: Web

**Files:** `apps/web/src/api.ts`, `Admin.tsx` (Fees panel), `DealDetail.tsx` (funding panel, permits, payouts list, "Funded and paid on <chain>", fees), `components/CreateDealModal.tsx` (no fee input; show the fee that will apply), locales ×5, `services/deal-engine/src/error-code-coverage.test.ts` only for codes deliberately left to their sentence.

- [ ] **Step 1: api.ts** — `adminFees()`, `setAdminFee(key, bps)`, permit payload getters and the extra `payoutPermit` / `refundPermit` body fields on accept/finalise, `dealPayouts(dealId)` (or from the deal), types.
- [ ] **Step 2: Fees panel** in Admin (SettlX only): secure and public deal fees as percentages (bps / 100), editable, with the server's bounds; transfer fee 0.2% read-only with "fixed by the Ethereum deposit and payout contracts".
- [ ] **Step 3: Deal page, public crypto:**
  - Seller accept modal: after the payout wallet, sign the payout permit with the key vault (reuse how the app already signs the return permit / activation with `vault-unlock` and `signing.ts`), then accept.
  - Buyer: "Fund on <chain>" panel: the existing deposit panel restricted to the deal's chain, showing the exact amount (deal + buffer + deal fee, grossed up for 0.2%) and what is still missing; when the deposit has arrived, "Approve funding" signs activation + permit (as today) plus the refund permit.
  - Payouts and refunds list: purpose, milestone, amount sent (net), fee, status (Queued / Sent / Paid / Held), explorer link from `rails.railName` / an explorer map per network (reuse the explorer links BringIn/RailsPanel already use).
  - "Funded and paid on <chain>" in place of "Settles on SecureX"; deal fee % and transfer fee 0.2% shown on the deal.
  - Held payout: the seller sees "your wallet cannot receive yet: <reason>"; the buyer sees the same on a held refund.
- [ ] **Step 4:** Remove the "funding for public deals is coming" notice for public crypto deals (keep it for public fiat).
- [ ] **Step 5:** every new code handled; `npx jest src/error-code-coverage.test.ts` green; web `npx tsc -b`; `SETTLX_BASE=app npm run build`; locales resolve in all five.
- [ ] **Step 6: Commit** — "Public crypto deals in the app: the seller signs a payout permit when accepting, the buyer funds on the deal's chain and signs a refund permit, both see every payout and refund with its transaction; SettlX sets the deal fees".

---

### Task 6: Devnet end to end (controller)

- [ ] **Step 1:** write `services/deal-engine/src/e2e-public-crypto.ts` (following `src/e2e-modes.ts` and `src/rails/e2e-rails.ts`, which already drive deposits and payouts on Sepolia and Stellar testnet): for each of `ethereum-sepolia` and `stellar-testnet`: two public users with vaults; a public crypto deal on that chain; a deposit paid with the devnet helpers (an over-payment by a small amount); finalise with the refund permit; activation; two milestone releases; the seller's wallet receives each tranche less 0.2%; the over-payment and the unused buffer reach the buyer's refund wallet less 0.2%; a secure withdrawal on the same chain is limited by the reserve while the deal is open; a deposit on the other chain is refused `DEPOSIT_WRONG_CHAIN`; a public fiat deal is still refused `PUBLIC_FUNDING_NOT_READY`; a Stellar payout wallet without trustline is refused at accept. Commit it (implementer of Task 5 or a small dedicated dispatch).
- [ ] **Step 2:** deploy engine (migration 0035) and web; run the e2e on the server; browser check in the user's Chrome session (fees panel as operator if available; funding panel, payouts list, "Funded and paid on").
