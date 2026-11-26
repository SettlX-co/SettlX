# Deal loans

Date: 2026-11-24. Status: approved. The user asked that "the platform can finance deals with an interest rate" and left every design decision to me. Those decisions are marked *(decided)*, with the reason for each.

## Why

A buyer who has a deal but not all the money can ask SettlX to finance part of it. SettlX lends its own money, at an interest rate it sets for each loan. The loan funds the escrow next to the buyer's own money, and it is repaid with interest by a due date. Money that comes back to the buyer from that deal repays the loan first.

## Decisions *(decided)*

1. **Borrower: the buyer of a deal.** A purchase deal (back-to-back) has no funding, so it can't be financed. The end buyer of a back-to-back sale can borrow. *Why: the buyer is the party who funds an escrow, so the loan replaces part of their funding.*
2. **Lender: SettlX only**, from a dedicated **lender wallet** on SecureX, `SECUREX_LENDER_KEY`. The wallet holds SettlX's own capital. Client money in the hot wallet is never lent. *Why: the hot wallet must equal the sum of client balances, and lending it would be using client money.*
3. **Crypto deals only (USDC) in this version.** Lending on a fiat deal would need SettlX's own money at the bank, issued as mirror tokens. That is deferred. *Why: crypto loans need no new money path, only transfers on SecureX.*
4. **The loan pays for part of the price, never the guaranty fund.** The buyer funds at least the guaranty fund and `100% − loanMaxPct` of the price. `loanMaxPct` is a setting, default 80%. *Why: the buyer keeps an exposure in every financed deal, and the fees come out of the buffer, which is the buyer's own money.*
5. **Simple interest, actual/365.** It accrues on the principal still unpaid, from disbursement until repayment. A repayment pays accrued interest first, then principal. Past the due date the loan is `OVERDUE` and interest keeps accruing at the same rate. There is no penalty rate in this version. *Why: one rate the buyer can check by hand.*
6. **Each loan is decided by an operator.** The buyer requests an amount and a term. A SettlX operator offers a rate and term, or declines. The buyer accepts the offer, with step-up. No automatic scoring. *Why: lending is a credit decision SettlX takes per client.*
7. **Disbursement happens only at funding, inside the finalise sequence.** The lender wallet transfers the principal to the buyer's deal address just before the escrow pulls the funding. *Why: the buyer's deal address is a key the buyer holds. Money sent there earlier could be moved before the escrow takes it.*
8. **Money returning from the financed deal repays the loan first.** This covers a refund, the unused guaranty fund, and an overpayment returned. It is automatic. *Why: this is the collateral: the loan is secured on the money it put in.*
9. **The loan survives the deal's erasure.** It is SettlX's receivable. At erasure the deal's link to the loan is kept, since `deals` rows are blanked, not deleted. The compliance record carries the loan. *Why: a debt can't be erased with the deal content.*

## 1. Data

- **`platform_settings`:**
  - `loanMaxPct`: bps of the price, default 8000, range 0–10000.
  - `loanMaxTermDays`: default 365.
  - Both are editable in the admin fees panel, renamed "Fees and lending".
- **New table `deal_loans`:**
  - `id`, `dealId`, `borrowerId`
  - `requestedAmount`, `principal` (base units, text)
  - `aprBps` (int)
  - `termDays`
  - `status`: `REQUESTED`, `OFFERED`, `DECLINED`, `ACCEPTED`, `DISBURSED`, `REPAID`, `OVERDUE`, `WRITTEN_OFF` or `CANCELLED`
  - `requestedAt`, `offeredAt`, `offeredBy`, `acceptedAt`, `disbursedAt`, `dueAt`, `closedAt`
  - `disburseTx`
  - `note`: the operator's, encrypted
  - unique on `dealId` where status is not in (`DECLINED`, `CANCELLED`): one live loan per deal.
- **New table `loan_repayments`:**
  - `id`, `loanId`, `amount` (base units)
  - `interestPart`, `principalPart`
  - `source`: `ACCOUNT`, `DEAL_RETURN`, `DEPOSIT` or `PUBLIC_RETURN`
  - `ref` (unique), `tx`, `createdAt`
- **Ledger:** new kind `LOAN_REPAY`, a debit from the secure buyer's account.
- **Interest calculation:** `accruedInterest(loan, repayments, now)` is a pure function over base units, rounding down. The amount owed is principal unpaid plus interest accrued.

## 2. Flow

1. **Request.** `POST /v1/deals/:id/loan {amount, termDays}`. Open to the deal's buyer while the deal is DRAFT, PROPOSED or ACCEPTED, the deal is crypto on SecureX, and the buyer's KYC is approved. The route refuses:
   - a fiat deal: `LOAN_FIAT_UNSUPPORTED`
   - an amount above `loanMaxPct` of the price: `LOAN_TOO_LARGE`
   - a term outside 1 to `loanMaxTermDays`: `LOAN_TERM_INVALID`
   - a live loan on the deal: `LOAN_EXISTS`
   - a buyer with an overdue loan: `LOAN_OVERDUE_BLOCKS`
   - a purchase deal: `LOAN_NOT_FOR_PURCHASE`
2. **Offer or decline.** `POST /v1/admin/loans/:id/offer {principal ≤ requested, aprBps 0–10000, termDays}` or `/decline {note}`, SETTLX with step-up `loan-offer`. A loan queue lists `REQUESTED` loans (`GET /v1/admin/loans?status=`).
3. **Accept or withdraw.** `POST /v1/deals/:id/loan/accept`, the buyer with step-up `loan-accept`, moves the loan to `ACCEPTED`. The buyer can cancel a `REQUESTED`, `OFFERED` or `ACCEPTED` loan before funding, and an `OFFERED` one can be declined the same way.
4. **What the buyer still has to fund.** Once a loan is ACCEPTED, everything that computes what the buyer must bring subtracts the undisbursed principal:
   - `accountStillShort`
   - `fundFromAccount`'s `missing`
   - `depositStillComing`
   - the public deposit amount `depositGrossOn(missing)`
   - `buyerTotalDue` in `GET /v1/deals/:id`
5. **Disburse.** In `SecurexSettlement.fund`, before the balance check, an `ACCEPTED` loan is disbursed: `transferFromLender(dealBuyerAddress, principal)`. The loan becomes `DISBURSED` with `disburseTx`, `disbursedAt` = now and `dueAt` = now + `termDays`.
   - The transfer is idempotent: the loan is claimed with a compare-and-set from `ACCEPTED` to `DISBURSED` before sending. A failure sets it back to `ACCEPTED` only when the transaction is proven not sent, as with the inspection charge's `not-sent` classification. An unknown outcome is checked against the lender's transfers to the buyer's address on the next attempt.
   - If the lender wallet is short, funding fails with `LOAN_LENDER_SHORT` (409) and the operator is told.
6. **Repay.**
   - **Secure buyer, by hand:** `POST /v1/loans/:id/repay {amount}`, step-up `loan-repay`. This debits `LOAN_REPAY` (ref = repayment id) and transfers from the hot wallet to the lender wallet, recorded with `transferFromHotRecorded`.
   - **Public buyer:** `POST /v1/loans/:id/repay/deposit {network}` opens a deposit intent whose recipient is the **lender wallet**, with `deposit_intents.loanId` set. When the rail issues the deposit to the lender, a repayment with source `DEPOSIT` is recorded.
   - **Automatic, secure:** when `accountsTick` credits `DEAL_RETURN` to a buyer for a deal with a `DISBURSED` or `OVERDUE` loan, it debits `LOAN_REPAY` for the smaller of the credit and the amount owed, with ref `loan:<collectRef>`, in the same transaction. It then queues the hot-wallet-to-lender transfer. Only the borrower's credits from the financed deal count; the seller's never do.
   - **Automatic, public:** when `publicPayoutsTick` plans a `PUBLIC_REFUND` for a deal with a live loan, the amount owed goes to the lender wallet instead: a transfer from the hot wallet, `loan_repayments` source `PUBLIC_RETURN`. Only the rest becomes the buyer's refund row.
   - **Closing:** the loan is `REPAID` once the amount owed reaches 0. A repayment above the amount owed is refused (`LOAN_OVERPAY`). The automatic paths cap at what is owed.
7. **Overdue and write-off.** A pass (`loansTick`, hourly, from `railsTick`) marks `DISBURSED` loans past `dueAt` as `OVERDUE` and writes audit `LOAN_OVERDUE`. An operator can mark a loan `WRITTEN_OFF` (step-up, `note` required).

## 3. Screens

- **Deal page, buyer:** a "Financing" panel. It offers a request form while the deal can still be financed. It then shows the status, the offer (amount, rate, term, interest at term), an accept button, and the amount owed today with a repay form or deposit instructions. `buyerTotalDue` shows "of which financed by SettlX".
- **Seller:** nothing. A loan is between the buyer and SettlX.
- **Admin, Lending:**
  - the queue (requested, offered, active, overdue)
  - an offer and decline form
  - the lender wallet balance
  - total outstanding and interest earned, from the repayments' interest parts
  - write-off
- **Account panel:** `LOAN_REPAY` entries labelled in every locale.
- **Locales and error codes:** as for back-to-back deals.

## 4. Erasure and compliance

- `eraseDeal` keeps `deal_loans` and `loan_repayments`. Their `dealId` still points at the blanked `deals` row.
- The compliance snapshot carries the loan and its repayments.
- The eraser waits while a loan on the deal is `ACCEPTED`, so a disbursement can't be lost mid-way. `DISBURSED` and `OVERDUE` loans don't block erasure.

## 5. Mainnet readiness

`docs/Mainnet-Readiness.md` gains:
- **A10:** counsel's position on SettlX lending to client companies from its own funds.
- **D9:** the lender wallet key, held like the other platform keys.
- **E7:** lender wallet funding and limits.

## 6. Out of scope

- Fiat loans.
- Loans to sellers: invoice or pre-shipment finance, and the back-to-back trader's shortfall.
- Third-party lenders.
- Automatic credit scoring.
- Penalty interest.
- Collecting on a write-off.

## 7. Testing

- **Unit tests:** `accruedInterest`, including repayments that cross the due date; repayment allocation; the request and offer refusals; the funding amount with a loan; disbursement claim and recovery, with a fake lender; the automatic repayment in the secure credit path and the public refund path; the overdue pass; and the routes in `registerLoanRoutes(app, deps)` with `app.inject`.
- **End to end on the devnet** (`src/e2e-loans.ts`). The lender wallet is funded with devnet test money.
  - A secure deal financed at 50%: offer, accept, finalise. Check that the buyer's account was debited only for the rest, then the disbursement on chain.
  - A refund after one release: the unused money comes back and repays the loan first.
  - A manual repayment to `REPAID`.
  - A public crypto deal financed, with repayment by deposit.
  - The refusals.
  - An overdue loan, simulated by moving `dueAt` back in the database.
