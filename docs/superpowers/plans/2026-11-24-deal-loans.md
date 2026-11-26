# Deal Loans Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** SettlX finances part of a crypto deal's price from its own lender wallet on SecureX, at a rate an operator sets per loan, disbursed at funding and repaid first from whatever the financed deal returns to the buyer (spec: `docs/superpowers/specs/2026-11-24-deal-loans-design.md`, which governs).

**Architecture:** A new `services/deal-engine/src/loans/` module: pure arithmetic and refusals (`interest.ts`, `refusals.ts`), a database store (`store.ts`), the lender wallet (`lender-wallet.ts`, built like the hot wallet from `SECUREX_LENDER_KEY`), disbursement inside `SecurexSettlement.fund` (`disburse.ts`), repayments (`repay.ts`, `transfers.ts`), an hourly-gated pass run from `railsTick` (`tick.ts`), and Fastify routes in `registerLoanRoutes(app, deps)` (`routes.ts`). Automatic repayment hooks sit in `accountsTick` (secure, buyer's DEAL_RETURN) and `publicPayoutsTick` (public, buyer's PUBLIC_REFUND), beside the back-to-back split, which only touches the seller side of a linked sale. The web app gets a Financing panel on the deal page and an admin Lending page.

**Tech Stack:** TypeScript, Fastify, drizzle-orm + Postgres (hand-written SQL migrations), ethers v6 on SecureX (zero gas), jest + ts-jest, React 19 + Vite + i18next.

## Global Constraints

- The spec `docs/superpowers/specs/2026-11-24-deal-loans-design.md` governs. The back-to-back deals plan (`docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md`) is implemented BEFORE this one on branch `trade-finance`: it adds `customers.trader`, `deal_links`, `b2b_supplier_payouts`, migration `0039`, ledger kind `B2B_SUPPLIER`, renames the eraser guard `owedOnInspectionsOrTopUps` to `owedBeforeErase`, and changes `accountsTick` / `publicPayoutsTick` / `fiatPayoutsTick` to split linked sales. Where this plan says "after back-to-back", find the code by the names given, not by line numbers.
- Stay on branch `trade-finance`. Never `git add -A` or `git add .`: stage exact paths only. Never stage `contracts/escrow/test_snapshots/*`.
- Commit messages: plain descriptive sentences. NO `Co-Authored-By`, no Claude attribution.
- deal-engine tests: `cd services/deal-engine && npx jest <path>`; typecheck: `cd services/deal-engine && npx tsc --noEmit -p .`. `packages/shared` and `services/securex` are consumed as built dist (`npx tsc -b` there after a change; this plan changes neither).
- Web: `cd apps/web && npx tsc -b` (NOT `tsc -p .`, which checks nothing); build: `cd apps/web && SETTLX_BASE=app npm run build`.
- Migration `0040_deal_loans.sql`: hand-written SQL in `services/deal-engine/drizzle/`, statements separated by `--> statement-breakpoint`, header comment; append to `drizzle/meta/_journal.json` by hand with `idx: 40`, `version: "7"`, `when` = the `0039` entry's `when` + 86400000, `tag: "0040_deal_loans"`, `breakpoints: true`. Edit `src/db/schema.ts` by hand in the same commit. Never run `drizzle-kit generate`. Encrypted columns are registered in `src/crypto/schema-map.ts`.
- Money: bigint base units of the SecureX token everywhere in code; ledger rows (`account_entries.amount`) are display strings made with `ethers.formatUnits`. Never floats. Interest: simple, actual/365, computed on milliseconds, rounded down.
- No contract changes.
- Lender wallet: env `SECUREX_LENDER_KEY` (secp256k1, zero-gas SecureX). Absent, or equal to the hot wallet's key: lending disabled; mutating loan routes answer `503 { code: 'LENDING_DISABLED' }`. Client money (hot wallet) is never lent.
- Every new string in all five locales `apps/web/src/locales/{en,fr,zh,uk,ru}.json`. Locale files are CRLF and hand-formatted: never re-serialise a whole file.
- Every new `code: '...'` sent by the engine is handled in the web app (`apps/web/src/loan-ui.ts`) — `error-code-coverage.test.ts` checks it. Every route calling `requireStepUp` is called through `withStepUp` in `apps/web/src/api.ts` — `step-up-client-coverage.test.ts` checks it.
- Loan audit events are written platform-level (`recordAudit(null, actor, type, { loanId, dealId, ... })`): the loan outlives the deal's erasure, and a deal-scoped audit row is deleted and unreadable after it.

### Interpretations of the spec (decided while the user is away)

1. **`buyerTotalDue`** (spec §2.4 vs §3): `GET /v1/deals/:id` keeps `buyerTotalDue` = what the buyer brings (financed principal subtracted, for a loan ACCEPTED or later), and adds `dealTotalDue` (unchanged sum) and `loanFinanced`. Only the buyer and SettlX see these fields; the seller sees the deal as before. The Financing panel shows "deal total X, of which financed by SettlX Y: you bring Z".
2. **Step-up ops:** offer binds `{loanId, principal, aprBps, termDays}` (`loan-offer`); decline is its own op `loan-decline` `{loanId}` (the spec names `loan-offer` for both, but a binding must name what is approved); accept binds the terms read (`loan-accept`), so an offer revised in between is refused `LOAN_OFFER_CHANGED` (new code); repay binds the amount (`loan-repay`); write-off is `loan-write-off`.
3. **Loan requests with no money:** state refusals (deal no longer DRAFT/PROPOSED/ACCEPTED, deal not on SecureX) answer 409 with a message and no code.
4. **`loanMaxTermDays` bounds:** 1–3650.
5. **Repayment transfers** (hot wallet → lender) are queued on the `loan_repayments` row (`transfer` QUEUED → SENDING → DONE; `NONE` for a deposit minted straight to the lender) and sent by the loans pass every 15 s, written down before broadcast with `transferFromHotRecorded` and a claim token, as top-ups do. The bridge map's "hot wallet equals accounts" check adds the repayments in flight.
6. **Overdue pass:** hourly from `railsTick`, and also run (idempotent) at the top of `GET /v1/admin/loans`, so the operator's queue is current and the e2e can check an overdue loan without waiting an hour.
7. **Repayment by deposit:** open to any borrower (secure or public); the amount defaults to what is owed one day from now, and may not exceed it (`LOAN_OVERPAY`). What a deposit brings beyond what is owed when it lands is recorded as `excess` on its repayment row, audited `LOAN_DEPOSIT_EXCESS`, shown on the Lending page for an operator to return by hand.
8. **`loan_repayments.excess`:** what of the money that came in did not go to the loan: a deposit's surplus, the part of a secure DEAL_RETURN credit left in the account, or the part of a public return refunded to the buyer. A PUBLIC_RETURN row with `excess = 0` means the whole collection went to the loan (it has no refund row).
9. **Stale loans:** the loans pass cancels a REQUESTED/OFFERED/ACCEPTED loan whose deal was CANCELLED, and a REQUESTED/OFFERED one whose deal moved past ACCEPTED (it was funded without the loan).
10. **Lender short:** checked when the buyer approves finalisation (409 `LOAN_LENDER_SHORT`, audit `LOAN_LENDER_SHORT`, warning log) and again inside the funding; the Lending page shows the principal accepted and waiting.
11. **Public reserve:** a public financed deal's reserve on its chain counts the disbursed principal as funding and its PUBLIC_RETURN repayments as paid out (`publicReserveRows`), so the chain keeps what the deal will pay out there.
12. **Purchase-deal check** reads `deal_links.purchase_deal_id` directly (table added by back-to-back).
13. **Note visibility:** the operator's note is shown to the operator always, and to the borrower only on a DECLINED loan (the reason).
14. **Docx regeneration:** no generator is in the repo and pandoc is not installed; Task 10 rebuilds `How-SettlX-Is-Secured.docx` with python-docx using the conventions recorded in commit 809d0a8 (Heading 1-3, Intense Quote, List Bullet, Table Grid, Consolas for inline code). If python-docx is unavailable: `pandoc docs/How-SettlX-Is-Secured.md -o docs/How-SettlX-Is-Secured.docx`.

---

## File structure

**Create (deal-engine, `services/deal-engine/src/loans/`):**
- `types.ts` — statuses, sets of statuses, `DealLoan`, `LoanRepayment`.
- `refusals.ts` — `LoanRefused`, `requestRefusal`, `offerRefusal`, `termValid`, `LendingSettings`.
- `interest.ts` — `interestOn`, `interestAtTerm`, `loanPosition`, `accruedInterest`, `allocateRepayment`, `autoRepayment`, `maxPrincipal`, `shortfallWithLoan`.
- `store.ts` — `loanStore` (implements `LoanStore`), transaction helpers, transfer/deposit queries.
- `lender-wallet.ts` — `lenderWallet()`, `lendingEnabled()`, `lenderTransfersTo()`.
- `disburse.ts` — `disburseLoan`, `lenderShortfall`, the three errors.
- `repay.ts` — `repayFromAccount`, `creditReturnRepayingLoan`, `repayFromPublicReturn`, `recordDepositRepayment`.
- `transfers.ts` — `settleRepaymentTransfers`.
- `tick.ts` — `loansTick`, `markOverdueLoans`.
- `view.ts` — `loanView`.
- `live.ts` — live wiring of the deps above.
- `routes.ts` — `registerLoanRoutes(app, deps)`.
- Tests: `interest.test.ts`, `refusals.test.ts`, `store.test.ts`, `disburse.test.ts`, `transfers.test.ts`, `tick.test.ts`, `routes.test.ts`.
- `services/deal-engine/drizzle/0040_deal_loans.sql`.
- `services/deal-engine/src/e2e-loans.ts`.

**Modify (deal-engine):** `settings.ts` (+test), `db/schema.ts`, `drizzle/meta/_journal.json`, `crypto/schema-map.ts`, `accounts/ledger.ts`, `accounts/hot-wallet.ts`, `accounts/sweep.ts` (+test), `rails/public-payouts.ts` (+test), `rails/runtime.ts`, `rails/eraser.ts` (+test), `deal.repository.ts`, `compliance/record.ts`, `securex/settlement.ts` (+test), `securex/runtime.ts`, `step-up.ts` (+test), `server.ts`, `error-code-coverage.test.ts`, `step-up-client-coverage.test.ts`.

**Create (web, `apps/web/src/`):** `loan-ui.ts`, `components/FinancingPanel.tsx`, `Lending.tsx`.
**Modify (web):** `api.ts`, `DealDetail.tsx`, `App.tsx`, `Admin.tsx`, `locales/{en,fr,zh,uk,ru}.json`.

**Docs (Task 10):** `docs/Technical Architecture.md`, `Escrow-Transactions-Reference.md`, `deal-state-machine.md`, `domain-model.md`, `api-specification.md`, `Confidentiality-Spec.md`, `How-SettlX-Is-Secured.md` + `.docx`, `Mainnet-Readiness.md`.

---

### Task 1: Loan arithmetic, refusals and the lending settings

**Files:**
- Create: `services/deal-engine/src/loans/types.ts`
- Create: `services/deal-engine/src/loans/refusals.ts`
- Create: `services/deal-engine/src/loans/interest.ts`
- Modify: `services/deal-engine/src/settings.ts`
- Test: `services/deal-engine/src/loans/interest.test.ts`, `services/deal-engine/src/loans/refusals.test.ts`, `services/deal-engine/src/settings.test.ts`

**Interfaces:**
- Consumes: nothing.
- Produces:
  - `types.ts`: `LoanStatus`, `LOAN_STATUSES`, `HOLDS_DEAL`, `OUTSTANDING`, `CANCELLABLE`, `FINANCED`, `FINANCEABLE_DEAL_STATES`, `RepaymentSource`, `TransferState`, `DealLoan`, `LoanRepayment`, `isStatus(s, set)`.
  - `refusals.ts`: `class LoanRefused(status: number, body: { error: string; code?: string })`, `interface LendingSettings { loanMaxPct: number; loanMaxTermDays: number }`, `maxPrincipal(priceBase, loanMaxPct): bigint`, `termValid(n: unknown, s: LendingSettings): n is number`, `requestRefusal(f: RequestFacts): LoanRefused | null`, `offerRefusal(f: OfferFacts): LoanRefused | null`.
  - `interest.ts` (imports `refusals.ts`, never the reverse): `interestOn(principal: bigint, aprBps: number, ms: number | bigint): bigint`, `interestAtTerm(principal, aprBps, termDays): bigint`, `interface LoanPosition { principalUnpaid; interestUnpaid; owed; interestPaid; principalPaid }` (all bigint), `loanPosition(loan, repayments, now): LoanPosition`, `accruedInterest(loan, repayments, now): bigint`, `allocateRepayment(pos, amount): { interestPart; principalPart; closes: boolean }` (throws `LoanRefused` `LOAN_OVERPAY`), `autoRepayment(pos, returning): { amount; interestPart; principalPart; closes } | null`, `maxPrincipal` (re-exported), `shortfallWithLoan(toFund, balance, undisbursed): bigint`.
  - `settings.ts`: `LendingKey`, `LENDING_DEFAULTS`, `LENDING_KEYS`, `LENDING_BOUNDS`, `validLendingSetting(key, n)`.

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/loans/interest.test.ts`:

```ts
import {
  accruedInterest, allocateRepayment, autoRepayment, interestAtTerm, interestOn, loanPosition, maxPrincipal, shortfallWithLoan,
} from './interest';
import { LoanRefused } from './refusals';

const DAY = 86_400_000;
const T0 = new Date('2026-12-01T00:00:00Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const loan = (over: Partial<{ principal: bigint | null; aprBps: number | null; disbursedAt: Date | null }> = {}) => ({
  principal: 1_000_000_000n, aprBps: 1200, disbursedAt: T0, ...over,
});
const rep = (days: number, interestPart: bigint, principalPart: bigint) => ({ createdAt: at(days), interestPart, principalPart });

describe('simple interest, actual/365, rounded down', () => {
  it('is the rate over a whole year', () => {
    expect(interestOn(1_000_000_000n, 1000, 365 * DAY)).toBe(100_000_000n);
  });
  it('rounds a part of a year down', () => {
    expect(interestOn(1_000_000_000n, 1000, 30 * DAY)).toBe(8_219_178n);
  });
  it('is nothing at a zero rate, on nothing, or over no time', () => {
    expect(interestOn(1_000_000_000n, 0, DAY)).toBe(0n);
    expect(interestOn(0n, 1200, DAY)).toBe(0n);
    expect(interestOn(1_000_000_000n, 1200, 0)).toBe(0n);
  });
  it('at term, for the offer', () => {
    expect(interestAtTerm(500_000_000n, 1200, 30)).toBe(4_931_506n);
  });
});

describe('what a loan owes', () => {
  it('owes nothing before it is disbursed', () => {
    expect(loanPosition(loan({ disbursedAt: null }), [], at(10)).owed).toBe(0n);
  });
  it('accrues on the principal from the disbursement', () => {
    const p = loanPosition(loan(), [], at(10));
    expect(p.interestUnpaid).toBe(3_287_671n);
    expect(p.owed).toBe(1_003_287_671n);
    expect(accruedInterest(loan(), [], at(10))).toBe(3_287_671n);
  });
  it('a repayment pays interest first, then principal, and interest runs on past the due date', () => {
    // Day 10: 500 repaid = 3.287671 of interest + 496.712329 of principal. Due at day 30; read at day 45.
    const p = loanPosition(loan(), [rep(10, 3_287_671n, 496_712_329n)], at(45));
    expect(p.principalUnpaid).toBe(503_287_671n);
    expect(p.interestUnpaid).toBe(5_791_255n);
    expect(p.owed).toBe(509_078_926n);
    expect(p.interestPaid).toBe(3_287_671n);
    expect(p.principalPaid).toBe(496_712_329n);
  });
  it('ignores a repayment recorded after the moment read', () => {
    expect(loanPosition(loan(), [rep(20, 1n, 1n)], at(10)).owed).toBe(1_003_287_671n);
  });
});

describe('allocating a repayment', () => {
  const pos = loanPosition(loan(), [], at(10));
  it('takes interest first', () => {
    expect(allocateRepayment(pos, 1_000_000n)).toEqual({ interestPart: 1_000_000n, principalPart: 0n, closes: false });
    expect(allocateRepayment(pos, 500_000_000n)).toEqual({ interestPart: 3_287_671n, principalPart: 496_712_329n, closes: false });
  });
  it('closes the loan when it pays exactly what is owed', () => {
    expect(allocateRepayment(pos, pos.owed).closes).toBe(true);
  });
  it('refuses more than is owed, and nothing at all', () => {
    expect(() => allocateRepayment(pos, pos.owed + 1n)).toThrow(LoanRefused);
    try { allocateRepayment(pos, pos.owed + 1n); } catch (e) { expect((e as LoanRefused).body.code).toBe('LOAN_OVERPAY'); }
    expect(() => allocateRepayment(pos, 0n)).toThrow(LoanRefused);
  });
  it('an automatic repayment takes the smaller of what returns and what is owed', () => {
    expect(autoRepayment(pos, 480_000_000n)).toEqual({ amount: 480_000_000n, interestPart: 3_287_671n, principalPart: 476_712_329n, closes: false });
    expect(autoRepayment(pos, 2_000_000_000n)?.amount).toBe(pos.owed);
    expect(autoRepayment(pos, 2_000_000_000n)?.closes).toBe(true);
    expect(autoRepayment(loanPosition(loan({ disbursedAt: null }), [], at(1)), 5n)).toBeNull();
    expect(autoRepayment(pos, 0n)).toBeNull();
  });
});

describe('what the buyer brings', () => {
  it('SettlX finances at most loanMaxPct of the price', () => {
    expect(maxPrincipal(1_000_000_000n, 8000)).toBe(800_000_000n);
    expect(maxPrincipal(1_000_000_001n, 8000)).toBe(800_000_000n);
  });
  it('an accepted principal is counted as coming', () => {
    expect(shortfallWithLoan(1_100_000_000n, 0n, 500_000_000n)).toBe(600_000_000n);
    expect(shortfallWithLoan(1_100_000_000n, 700_000_000n, 500_000_000n)).toBe(0n);
    expect(shortfallWithLoan(1_100_000_000n, 100_000_000n, 0n)).toBe(1_000_000_000n);
  });
});
```

`services/deal-engine/src/loans/refusals.test.ts`:

```ts
import { offerRefusal, requestRefusal, termValid, type RequestFacts } from './refusals';

const settings = { loanMaxPct: 8000, loanMaxTermDays: 365 };
const ok: RequestFacts = {
  deal: { state: 'PROPOSED', rail: 'CRYPTO', settlementChain: 'securex' },
  isPurchase: false, kycApproved: true, priceBase: 1_000_000_000n, amount: 500_000_000n, termDays: 30,
  hasLiveLoan: false, hasOverdueLoan: false, settings,
};
const code = (f: Partial<RequestFacts>) => requestRefusal({ ...ok, ...f })?.body.code ?? null;

describe('asking SettlX to finance a deal', () => {
  it('passes a crypto SecureX deal, before funding, within the limits', () => {
    for (const state of ['DRAFT', 'PROPOSED', 'ACCEPTED']) expect(requestRefusal({ ...ok, deal: { ...ok.deal, state } })).toBeNull();
    expect(requestRefusal({ ...ok, amount: 800_000_000n, termDays: 365 })).toBeNull();
  });
  it('refuses with the spec codes', () => {
    expect(code({ isPurchase: true })).toBe('LOAN_NOT_FOR_PURCHASE');
    expect(code({ deal: { ...ok.deal, rail: 'FIAT' } })).toBe('LOAN_FIAT_UNSUPPORTED');
    expect(code({ amount: 800_000_001n })).toBe('LOAN_TOO_LARGE');
    expect(code({ termDays: 0 })).toBe('LOAN_TERM_INVALID');
    expect(code({ termDays: 366 })).toBe('LOAN_TERM_INVALID');
    expect(code({ termDays: 1.5 })).toBe('LOAN_TERM_INVALID');
    expect(code({ hasLiveLoan: true })).toBe('LOAN_EXISTS');
    expect(code({ hasOverdueLoan: true })).toBe('LOAN_OVERDUE_BLOCKS');
    expect(code({ kycApproved: false })).toBe('KYC_REQUIRED');
  });
  it('says no, without a code, to a deal that is funded or not on SecureX, and to nothing', () => {
    const funded = requestRefusal({ ...ok, deal: { ...ok.deal, state: 'ACTIVE' } });
    expect(funded?.status).toBe(409);
    expect(funded?.body.code).toBeUndefined();
    expect(requestRefusal({ ...ok, deal: { ...ok.deal, settlementChain: 'stellar' } })?.status).toBe(409);
    expect(requestRefusal({ ...ok, amount: 0n })?.status).toBe(400);
  });
  it('checks a purchase deal before its rail', () => {
    expect(code({ isPurchase: true, deal: { ...ok.deal, rail: 'FIAT' } })).toBe('LOAN_NOT_FOR_PURCHASE');
  });
});

describe('an operator offering', () => {
  const offer = { status: 'REQUESTED' as const, requested: 500_000_000n, principal: 400_000_000n, aprBps: 1200, termDays: 30, settings };
  it('passes an amount up to the request, a rate of 0 to 10000 bps, a term in range', () => {
    expect(offerRefusal(offer)).toBeNull();
    expect(offerRefusal({ ...offer, status: 'OFFERED', principal: 500_000_000n, aprBps: 0 })).toBeNull();
    expect(offerRefusal({ ...offer, aprBps: 10_000 })).toBeNull();
  });
  it('refuses the rest', () => {
    expect(offerRefusal({ ...offer, status: 'ACCEPTED' })?.status).toBe(409);
    expect(offerRefusal({ ...offer, principal: 500_000_001n })?.status).toBe(400);
    expect(offerRefusal({ ...offer, principal: 0n })?.status).toBe(400);
    expect(offerRefusal({ ...offer, aprBps: 10_001 })?.status).toBe(400);
    expect(offerRefusal({ ...offer, aprBps: 12.5 })?.status).toBe(400);
    expect(offerRefusal({ ...offer, termDays: 400 })?.body.code).toBe('LOAN_TERM_INVALID');
  });
  it('term bounds', () => {
    expect(termValid(1, settings)).toBe(true);
    expect(termValid(365, settings)).toBe(true);
    for (const bad of [0, 366, 2.5, '30', null]) expect(termValid(bad, settings)).toBe(false);
  });
});
```

Append to `services/deal-engine/src/settings.test.ts`:

```ts
import { LENDING_BOUNDS, LENDING_DEFAULTS, validLendingSetting } from './settings';

describe('lending settings', () => {
  it('defaults to 80% of the price for up to 365 days', () => {
    expect(LENDING_DEFAULTS).toEqual({ loanMaxPct: 8000, loanMaxTermDays: 365 });
  });
  it('bounds each one', () => {
    expect(LENDING_BOUNDS.loanMaxPct).toEqual({ min: 0, max: 10_000 });
    for (const ok of [0, 8000, 10_000]) expect(validLendingSetting('loanMaxPct', ok)).toBe(true);
    for (const bad of [-1, 10_001, 1.5, '8000']) expect(validLendingSetting('loanMaxPct', bad)).toBe(false);
    for (const ok of [1, 365, 3650]) expect(validLendingSetting('loanMaxTermDays', ok)).toBe(true);
    for (const bad of [0, 3651, 30.5]) expect(validLendingSetting('loanMaxTermDays', bad)).toBe(false);
  });
});
```

(Put the new `import` line next to the file's existing import at the top.)

- [ ] **Step 2: Run them to see them fail**

Run: `cd services/deal-engine && npx jest src/loans src/settings.test.ts`
Expected: FAIL — `Cannot find module './interest'` / `'./refusals'`, and `LENDING_DEFAULTS` undefined.

- [ ] **Step 3: Write `types.ts`**

```ts
/**
 * Deal loans (docs/superpowers/specs/2026-11-24-deal-loans-design.md): SettlX
 * lends part of a crypto deal's price from its own lender wallet, never client
 * money. Amounts are the SecureX token's base units.
 */
export type LoanStatus =
  | 'REQUESTED' | 'OFFERED' | 'DECLINED' | 'ACCEPTED' | 'DISBURSED' | 'REPAID' | 'OVERDUE' | 'WRITTEN_OFF' | 'CANCELLED';

export const LOAN_STATUSES: readonly LoanStatus[] = [
  'REQUESTED', 'OFFERED', 'DECLINED', 'ACCEPTED', 'DISBURSED', 'REPAID', 'OVERDUE', 'WRITTEN_OFF', 'CANCELLED',
];
/** The loan a deal has: one at most (the partial unique index of migration 0040). */
export const HOLDS_DEAL: readonly LoanStatus[] = ['REQUESTED', 'OFFERED', 'ACCEPTED', 'DISBURSED', 'REPAID', 'OVERDUE', 'WRITTEN_OFF'];
/** Money is out and owed. */
export const OUTSTANDING: readonly LoanStatus[] = ['DISBURSED', 'OVERDUE'];
/** Nothing paid in yet: the buyer may still withdraw. */
export const CANCELLABLE: readonly LoanStatus[] = ['REQUESTED', 'OFFERED', 'ACCEPTED'];
/** Accepted or later: the buyer does not bring the principal. */
export const FINANCED: readonly LoanStatus[] = ['ACCEPTED', 'DISBURSED', 'OVERDUE', 'REPAID', 'WRITTEN_OFF'];
/** Deal states in which a loan can be asked for, accepted, or withdrawn: before the escrow is funded. */
export const FINANCEABLE_DEAL_STATES: readonly string[] = ['DRAFT', 'PROPOSED', 'ACCEPTED'];

export type RepaymentSource = 'ACCOUNT' | 'DEAL_RETURN' | 'DEPOSIT' | 'PUBLIC_RETURN';
/** The hot wallet's transfer to the lender wallet for a repayment; NONE when the money reached the lender directly. */
export type TransferState = 'QUEUED' | 'SENDING' | 'DONE' | 'NONE';

export interface DealLoan {
  id: string;
  dealId: string;
  borrowerId: string;
  requestedAmount: bigint;
  principal: bigint | null;
  aprBps: number | null;
  termDays: number;
  status: LoanStatus;
  requestedAt: Date;
  offeredAt: Date | null;
  offeredBy: string | null;
  acceptedAt: Date | null;
  disbursedAt: Date | null;
  dueAt: Date | null;
  closedAt: Date | null;
  disburseTx: string | null;
  disburseNonce: number | null;
  note: string | null;
}

export interface LoanRepayment {
  id: string;
  loanId: string;
  amount: bigint;
  interestPart: bigint;
  principalPart: bigint;
  /** What of the money that came in did not go to the loan (interpretation 8 of the plan). */
  excess: bigint;
  source: RepaymentSource;
  ref: string;
  transfer: TransferState;
  tx: string | null;
  txNonce: number | null;
  claim: string | null;
  claimedAt: Date | null;
  createdAt: Date;
}

export const isStatus = (s: string, set: readonly LoanStatus[]): boolean => (set as readonly string[]).includes(s);
```

- [ ] **Step 4: Write `refusals.ts`**

```ts
import { FINANCEABLE_DEAL_STATES, type LoanStatus } from './types';

/**
 * The most SettlX finances of a price: loanMaxPct basis points of it, rounded
 * down. Here rather than in interest.ts so the two modules do not import each
 * other; interest.ts re-exports it.
 */
export function maxPrincipal(priceBase: bigint, loanMaxPct: number): bigint {
  return (priceBase * BigInt(loanMaxPct)) / 10_000n;
}

/** A refusal the routes send as is: `body` is the reply. Codes are written `code: '...'` for error-code-coverage.test.ts. */
export class LoanRefused extends Error {
  constructor(readonly status: number, readonly body: { error: string; code?: string }) {
    super(body.error);
    this.name = 'LoanRefused';
  }
}

export interface LendingSettings { loanMaxPct: number; loanMaxTermDays: number }

export function termValid(n: unknown, s: LendingSettings): n is number {
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= s.loanMaxTermDays;
}

const termRefused = (s: LendingSettings) =>
  new LoanRefused(400, { error: `the term is a whole number of days from 1 to ${s.loanMaxTermDays}`, code: 'LOAN_TERM_INVALID' });

export interface RequestFacts {
  deal: { state: string; rail: string | null; settlementChain: string | null };
  isPurchase: boolean;
  kycApproved: boolean;
  /** The deal's price in base units (amountsOf(deal).total). */
  priceBase: bigint;
  amount: bigint;
  termDays: unknown;
  hasLiveLoan: boolean;
  hasOverdueLoan: boolean;
  settings: LendingSettings;
}

/** Why the buyer may not ask SettlX to finance this deal now, or null. Order: what the deal is, then the buyer, then the ask. */
export function requestRefusal(f: RequestFacts): LoanRefused | null {
  if (f.isPurchase) return new LoanRefused(409, { error: 'a purchase deal holds no money: it cannot be financed', code: 'LOAN_NOT_FOR_PURCHASE' });
  if (f.deal.rail === 'FIAT') return new LoanRefused(409, { error: 'SettlX finances crypto deals only for now', code: 'LOAN_FIAT_UNSUPPORTED' });
  if (f.deal.settlementChain !== 'securex') return new LoanRefused(409, { error: 'only a deal that settles on SecureX can be financed' });
  if (!FINANCEABLE_DEAL_STATES.includes(f.deal.state)) return new LoanRefused(409, { error: 'a deal can be financed until it is funded' });
  if (!f.kycApproved) return new LoanRefused(403, { error: 'verify your identity before asking for financing', code: 'KYC_REQUIRED' });
  if (f.amount <= 0n) return new LoanRefused(400, { error: 'the amount must be more than zero' });
  if (f.amount > maxPrincipal(f.priceBase, f.settings.loanMaxPct)) {
    return new LoanRefused(409, { error: `SettlX finances up to ${f.settings.loanMaxPct / 100}% of the price`, code: 'LOAN_TOO_LARGE' });
  }
  if (!termValid(f.termDays, f.settings)) return termRefused(f.settings);
  if (f.hasLiveLoan) return new LoanRefused(409, { error: 'this deal already has a loan', code: 'LOAN_EXISTS' });
  if (f.hasOverdueLoan) return new LoanRefused(409, { error: 'repay your overdue loan before asking for another', code: 'LOAN_OVERDUE_BLOCKS' });
  return null;
}

export interface OfferFacts {
  status: LoanStatus;
  requested: bigint;
  principal: bigint;
  aprBps: unknown;
  termDays: unknown;
  settings: LendingSettings;
}

/** Why an operator may not make (or revise) this offer, or null. */
export function offerRefusal(f: OfferFacts): LoanRefused | null {
  if (f.status !== 'REQUESTED' && f.status !== 'OFFERED') return new LoanRefused(409, { error: `a loan that is ${f.status} cannot be offered` });
  if (f.principal <= 0n || f.principal > f.requested) {
    return new LoanRefused(400, { error: 'the amount offered is more than zero and at most what the buyer asked' });
  }
  if (typeof f.aprBps !== 'number' || !Number.isInteger(f.aprBps) || f.aprBps < 0 || f.aprBps > 10_000) {
    return new LoanRefused(400, { error: 'the rate is a whole number of basis points from 0 to 10000' });
  }
  if (!termValid(f.termDays, f.settings)) return termRefused(f.settings);
  return null;
}
```

- [ ] **Step 5: Write `interest.ts`**

```ts
import { LoanRefused } from './refusals';
import type { DealLoan, LoanRepayment } from './types';

export { maxPrincipal } from './refusals';

/** Actual/365 on milliseconds. */
const YEAR_MS = 365n * 86_400_000n;

/** Simple interest on `principal` at `aprBps` for `ms`, rounded down. */
export function interestOn(principal: bigint, aprBps: number, ms: number | bigint): bigint {
  const t = BigInt(ms);
  if (principal <= 0n || aprBps <= 0 || t <= 0n) return 0n;
  return (principal * BigInt(aprBps) * t) / (10_000n * YEAR_MS);
}

/** The interest an offer costs if the whole principal runs to term: shown with the offer. */
export function interestAtTerm(principal: bigint, aprBps: number, termDays: number): bigint {
  return interestOn(principal, aprBps, BigInt(termDays) * 86_400_000n);
}

export interface LoanPosition {
  principalUnpaid: bigint;
  interestUnpaid: bigint;
  /** principalUnpaid + interestUnpaid: what the buyer owes at `now`. */
  owed: bigint;
  interestPaid: bigint;
  principalPaid: bigint;
}

type Terms = Pick<DealLoan, 'principal' | 'aprBps' | 'disbursedAt'>;
type Paid = Pick<LoanRepayment, 'createdAt' | 'interestPart' | 'principalPart'>;

/**
 * Where a loan stands at `now`: interest accrues on the principal still unpaid
 * from the disbursement, segment by segment between repayments; each
 * repayment's recorded parts are taken off. Nothing is owed before the
 * disbursement. Past the due date interest runs on at the same rate.
 */
export function loanPosition(loan: Terms, repayments: Paid[], now: Date): LoanPosition {
  const zero = { principalUnpaid: 0n, interestUnpaid: 0n, owed: 0n, interestPaid: 0n, principalPaid: 0n };
  if (!loan.disbursedAt || !loan.principal) return zero;
  const rate = loan.aprBps ?? 0;
  let p = loan.principal;
  let i = 0n;
  let ip = 0n;
  let pp = 0n;
  let t = loan.disbursedAt.getTime();
  const end = now.getTime();
  for (const r of [...repayments].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const when = Math.max(r.createdAt.getTime(), t);
    if (when > end) break;
    i += interestOn(p, rate, when - t);
    t = when;
    i -= r.interestPart;
    if (i < 0n) i = 0n;
    p -= r.principalPart;
    if (p < 0n) p = 0n;
    ip += r.interestPart;
    pp += r.principalPart;
  }
  if (end > t) i += interestOn(p, rate, end - t);
  return { principalUnpaid: p, interestUnpaid: i, owed: p + i, interestPaid: ip, principalPaid: pp };
}

export function accruedInterest(loan: Terms, repayments: Paid[], now: Date): bigint {
  return loanPosition(loan, repayments, now).interestUnpaid;
}

/** A repayment of `amount`, interest first. Refused above what is owed (LOAN_OVERPAY), and at zero. */
export function allocateRepayment(pos: LoanPosition, amount: bigint): { interestPart: bigint; principalPart: bigint; closes: boolean } {
  if (amount <= 0n) throw new LoanRefused(400, { error: 'a repayment is more than zero' });
  if (amount > pos.owed) throw new LoanRefused(409, { error: `that is more than the loan owes (${pos.owed} base units)`, code: 'LOAN_OVERPAY' });
  const interestPart = amount < pos.interestUnpaid ? amount : pos.interestUnpaid;
  return { interestPart, principalPart: amount - interestPart, closes: amount === pos.owed };
}

/** What money returning to the borrower repays: the smaller of it and what is owed; null when nothing. */
export function autoRepayment(pos: LoanPosition, returning: bigint): { amount: bigint; interestPart: bigint; principalPart: bigint; closes: boolean } | null {
  const amount = returning < pos.owed ? returning : pos.owed;
  if (amount <= 0n) return null;
  return { amount, ...allocateRepayment(pos, amount) };
}

/** What the buyer's deal address still needs when an accepted loan's principal is on its way. */
export function shortfallWithLoan(toFund: bigint, balance: bigint, undisbursed: bigint): bigint {
  const covered = balance + undisbursed;
  return toFund > covered ? toFund - covered : 0n;
}
```

- [ ] **Step 6: Add the lending settings to `settings.ts`**

Append to `services/deal-engine/src/settings.ts`:

```ts
/**
 * Lending settings (deal loans): kept in platform_settings beside the fees,
 * edited in the admin "Fees and lending" panel. loanMaxPct is basis points of
 * the price SettlX finances at most; loanMaxTermDays the longest term.
 */
export type LendingKey = 'loanMaxPct' | 'loanMaxTermDays';
export const LENDING_DEFAULTS: Record<LendingKey, number> = { loanMaxPct: 8000, loanMaxTermDays: 365 };
export const LENDING_KEYS = Object.keys(LENDING_DEFAULTS) as LendingKey[];
export const LENDING_BOUNDS: Record<LendingKey, { min: number; max: number }> = {
  loanMaxPct: { min: 0, max: 10_000 },
  loanMaxTermDays: { min: 1, max: 3650 },
};
export function validLendingSetting(key: LendingKey, n: unknown): n is number {
  const b = LENDING_BOUNDS[key];
  return typeof n === 'number' && Number.isInteger(n) && n >= b.min && n <= b.max;
}
```

- [ ] **Step 7: Run the tests**

Run: `cd services/deal-engine && npx jest src/loans src/settings.test.ts`
Expected: PASS.

- [ ] **Step 8: Typecheck and commit**

```bash
cd services/deal-engine && npx tsc --noEmit -p . && cd ../..
git add services/deal-engine/src/loans/types.ts services/deal-engine/src/loans/refusals.ts services/deal-engine/src/loans/interest.ts services/deal-engine/src/loans/interest.test.ts services/deal-engine/src/loans/refusals.test.ts services/deal-engine/src/settings.ts services/deal-engine/src/settings.test.ts
git commit -m "Deal loans: simple actual/365 interest rounded down, repayments that pay interest first and never more than is owed, the request and offer refusals with their codes, and the lending settings (80% of the price, 365 days by default)"
```

---

### Task 2: The data — migration 0040, schema, store, ledger kind

**Files:**
- Create: `services/deal-engine/drizzle/0040_deal_loans.sql`
- Modify: `services/deal-engine/drizzle/meta/_journal.json`
- Modify: `services/deal-engine/src/db/schema.ts` (new tables after `accountEntries`; `depositIntents` gets `loanId`; the `accountEntries.kind` comment)
- Modify: `services/deal-engine/src/crypto/schema-map.ts`
- Modify: `services/deal-engine/src/accounts/ledger.ts`
- Modify: `services/deal-engine/src/deal.repository.ts` (`getLendingSettings`, `setLendingSetting`, `createDealDeposit` loanId, `loanDeposits`, account-deposit queries exclude loan deposits)
- Create: `services/deal-engine/src/loans/store.ts`
- Test: `services/deal-engine/src/loans/store.test.ts`, existing `src/crypto/schema-map.test.ts`

**Interfaces:**
- Consumes: Task 1 types.
- Produces:
  - `ledger.ts`: `EntryKind` gains `'LOAN_REPAY'`; `creditWithin(q: typeof db | LedgerTx, e: Entry): Promise<boolean>`; `debitWithin(tx: LedgerTx, e: Entry): Promise<boolean>`.
  - `store.ts`: `loanFromRow`, `repaymentFromRow`, `interface LoanStore`, `const loanStore: LoanStore`, `loanForUpdate(tx, by: { id } | { dealId }, statuses)`, `repaymentsIn(q, loanId)`, `repaymentByRef(q, ref)`, `interface NewRepayment`, `insertRepayment(tx, r)`, `closeLoanIn(tx, id, now)`, `repaymentsToTransfer()`, `claimRepaymentTransfer(id): Promise<string | null>`, `recordRepaymentTransfer(id, claim, s)`, `finishRepaymentTransfer(id)`, `requeueRepaymentTransfer(id)`, `loanTransfersInFlight(): Promise<bigint>`, `unrecordedLoanDeposits()`, `collectRefsRepaid(dealId): Promise<string[]>`.
  - `DealRepository`: `getLendingSettings(): Promise<Record<LendingKey, number>>`, `setLendingSetting(key, value, operatorId): Promise<{ from: number; to: number }>`, `createDealDeposit({..., loanId?: string | null})`, `loanDeposits(loanId)`.

- [ ] **Step 1: Write the failing store test**

`services/deal-engine/src/loans/store.test.ts`:

```ts
import { loanFromRow, repaymentFromRow } from './store';

describe('loan rows', () => {
  it('reads base units as bigint and keeps the dates', () => {
    const at = new Date('2026-12-01T00:00:00Z');
    const l = loanFromRow({
      id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: '500000000', principal: '400000000', aprBps: 1200, termDays: 30,
      status: 'OFFERED', requestedAt: at, offeredAt: at, offeredBy: 'op1', acceptedAt: null, disbursedAt: null, dueAt: null,
      closedAt: null, disburseTx: null, disburseNonce: null, note: null, updatedAt: at,
    });
    expect(l).toMatchObject({ requestedAmount: 500_000_000n, principal: 400_000_000n, aprBps: 1200, status: 'OFFERED', offeredAt: at });
    expect(loanFromRow({ ...({} as any), id: 'l2', requestedAmount: '1', principal: null, termDays: 5, status: 'REQUESTED' }).principal).toBeNull();
  });
  it('reads a repayment', () => {
    const at = new Date('2026-12-02T00:00:00Z');
    const r = repaymentFromRow({
      id: 'r1', loanId: 'l1', amount: '480000000', interestPart: '3287671', principalPart: '476712329', excess: '0',
      source: 'DEAL_RETURN', ref: 'loan:0xabc:1', transfer: 'QUEUED', tx: null, txNonce: null, claim: null, claimedAt: null, createdAt: at,
    });
    expect(r).toMatchObject({ amount: 480_000_000n, interestPart: 3_287_671n, principalPart: 476_712_329n, excess: 0n, transfer: 'QUEUED' });
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd services/deal-engine && npx jest src/loans/store.test.ts`
Expected: FAIL — `Cannot find module './store'`.

- [ ] **Step 3: Write the migration `drizzle/0040_deal_loans.sql`**

```sql
-- Deal loans (docs/superpowers/specs/2026-11-24-deal-loans-design.md): SettlX lends part of a crypto deal's price
-- from its own lender wallet (SECUREX_LENDER_KEY), never client money. One loan per deal at most, except declined or
-- cancelled ones. Amounts are the SecureX token's base units, as text. principal, apr_bps are set by the operator's
-- offer; term_days is the buyer's ask, then the offer's. DISBURSED is claimed before the lender's transfer is sent
-- (disburse_tx and disburse_nonce written before it is broadcast); due_at = disbursed_at + term_days. note is the
-- operator's (a decline's reason, a write-off's), sealed under the borrower's key: the loan outlives the deal's
-- erasure, so nothing here is under the deal's key, and eraseDeal leaves both tables alone.
CREATE TABLE deal_loans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  borrower_id uuid NOT NULL,
  requested_amount text NOT NULL,
  principal text,
  apr_bps integer,
  term_days integer NOT NULL,
  status text NOT NULL DEFAULT 'REQUESTED',
  requested_at timestamptz NOT NULL DEFAULT now(),
  offered_at timestamptz,
  offered_by uuid,
  accepted_at timestamptz,
  disbursed_at timestamptz,
  due_at timestamptz,
  closed_at timestamptz,
  disburse_tx text,
  disburse_nonce integer,
  note text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE UNIQUE INDEX deal_loans_live_uniq ON deal_loans (deal_id) WHERE status NOT IN ('DECLINED', 'CANCELLED');
--> statement-breakpoint
CREATE INDEX deal_loans_borrower_idx ON deal_loans (borrower_id);
--> statement-breakpoint
CREATE INDEX deal_loans_status_idx ON deal_loans (status);
--> statement-breakpoint
-- Each repayment: interest first, then principal. source ACCOUNT (the buyer by hand), DEAL_RETURN (money the deal
-- returned to a secure buyer's account), DEPOSIT (a deposit minted straight to the lender wallet), PUBLIC_RETURN
-- (money returned to a public buyer, taken before their refund). excess: what of the money that came in did not go to
-- the loan. ref is unique: account:<id>, loan:<collect ref>, deposit:<deposit ref>. transfer is the hot wallet's
-- transfer to the lender for it: QUEUED -> SENDING (claim taken; tx and tx_nonce written before broadcast) -> DONE;
-- NONE for a deposit.
CREATE TABLE loan_repayments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  loan_id uuid NOT NULL REFERENCES deal_loans (id),
  amount text NOT NULL,
  interest_part text NOT NULL,
  principal_part text NOT NULL,
  excess text NOT NULL DEFAULT '0',
  source text NOT NULL,
  ref text NOT NULL,
  transfer text NOT NULL DEFAULT 'QUEUED',
  tx text,
  tx_nonce integer,
  claim uuid,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT loan_repayments_ref_unique UNIQUE (ref)
);
--> statement-breakpoint
CREATE INDEX loan_repayments_loan_idx ON loan_repayments (loan_id);
--> statement-breakpoint
CREATE INDEX loan_repayments_transfer_idx ON loan_repayments (transfer) WHERE transfer IN ('QUEUED', 'SENDING');
--> statement-breakpoint
-- A deposit that repays a loan: minted to the lender wallet, never credited to an account.
ALTER TABLE deposit_intents ADD COLUMN loan_id uuid;
--> statement-breakpoint
CREATE INDEX deposit_intents_loan_idx ON deposit_intents (loan_id);
```

Append to `drizzle/meta/_journal.json` `entries` (after the `0039_...` entry back-to-back added; `when` is that entry's `when` + 86400000):

```json
    {
      "idx": 40,
      "version": "7",
      "when": 1793782800000,
      "tag": "0040_deal_loans",
      "breakpoints": true
    }
```

(1793782800000 assumes 0039's `when` is 1793696400000 = 0038's + 86400000; check and adjust.)

- [ ] **Step 4: Mirror it in `src/db/schema.ts`**

In `depositIntents`, after `cursor: text('cursor'),` add:

```ts
  /** The loan this deposit repays: minted to the lender wallet, never credited to an account (deal loans). */
  loanId: uuid('loan_id'),
```

and in its index block add `byLoan: index('deposit_intents_loan_idx').on(t.loanId),`.

In `accountEntries`, change the `kind` comment to `/** DEPOSIT, DEAL_FUND, DEAL_TOPUP, DEAL_TOPUP_REVERSED, DEAL_RETURN, WITHDRAW, WITHDRAW_REVERSED, DEVNET_TOPUP, LOAN_REPAY (and B2B_SUPPLIER, back-to-back). */`.

After `accountEntries`, add:

```ts
/** Deal loans: SettlX lends part of a crypto deal's price from its lender wallet (see drizzle/0040_deal_loans.sql). */
export const dealLoans = pgTable('deal_loans', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  borrowerId: uuid('borrower_id').notNull(),
  requestedAmount: text('requested_amount').notNull(),
  principal: text('principal'),
  aprBps: integer('apr_bps'),
  termDays: integer('term_days').notNull(),
  status: text('status').notNull().default('REQUESTED'),
  requestedAt: timestamp('requested_at', { withTimezone: true }).notNull().defaultNow(),
  offeredAt: timestamp('offered_at', { withTimezone: true }),
  offeredBy: uuid('offered_by'),
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  disbursedAt: timestamp('disbursed_at', { withTimezone: true }),
  dueAt: timestamp('due_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  disburseTx: text('disburse_tx'),
  disburseNonce: integer('disburse_nonce'),
  note: text('note'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  oneLive: uniqueIndex('deal_loans_live_uniq').on(t.dealId).where(sql`status NOT IN ('DECLINED', 'CANCELLED')`),
  byBorrower: index('deal_loans_borrower_idx').on(t.borrowerId),
  byStatus: index('deal_loans_status_idx').on(t.status),
}));

/** Each repayment of a deal loan, interest first. */
export const loanRepayments = pgTable('loan_repayments', {
  id: uuid('id').primaryKey().defaultRandom(),
  loanId: uuid('loan_id').notNull(),
  amount: text('amount').notNull(),
  interestPart: text('interest_part').notNull(),
  principalPart: text('principal_part').notNull(),
  excess: text('excess').notNull().default('0'),
  source: text('source').notNull(),          // ACCOUNT | DEAL_RETURN | DEPOSIT | PUBLIC_RETURN
  ref: text('ref').notNull(),
  transfer: text('transfer').notNull().default('QUEUED'), // QUEUED | SENDING | DONE | NONE
  tx: text('tx'),
  txNonce: integer('tx_nonce'),
  claim: uuid('claim'),
  claimedAt: timestamp('claimed_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  refUniq: unique('loan_repayments_ref_unique').on(t.ref),
  byLoan: index('loan_repayments_loan_idx').on(t.loanId),
}));
```

- [ ] **Step 5: Register the sealed note in `crypto/schema-map.ts`**

In `ENCRYPTED_COLUMNS`, in the user-scoped section (next to `bank_transfer_requests`), add:

```ts
  // A loan is SettlX's receivable and outlives its deal's erasure: the operator's note (a decline's reason, a
  // write-off's) is under the borrower's key, never the deal's. Amounts, rate, term, status, dates are structural.
  deal_loans: {
    idColumn: 'id',
    scope: { kind: 'user', column: 'borrowerId' },
    text: ['note'],
  },
```

- [ ] **Step 6: Split the ledger's writes so a caller can run them in its own transaction**

In `services/deal-engine/src/accounts/ledger.ts`:
- `EntryKind`: add `| 'LOAN_REPAY'` (after back-to-back it also lists `'B2B_SUPPLIER'`; keep it).
- Replace the bodies of `credit` and `debit` with:

```ts
/** A credit written with `q` (the database or a transaction): false when (kind, ref) is already recorded. */
export async function creditWithin(q: typeof db | LedgerTx, e: Entry): Promise<boolean> {
  const rows = await q.insert(schema.accountEntries).values({
    userId: e.userId, kind: e.kind, amount: e.amount, ref: e.ref, dealId: e.dealId ?? null, network: e.network ?? null, tx: e.tx ?? null,
  }).onConflictDoNothing({ target: [schema.accountEntries.kind, schema.accountEntries.ref] }).returning({ id: schema.accountEntries.id });
  return rows.length > 0;
}

/** Record a credit. False when it was already recorded. */
export async function credit(e: Entry, guard?: LedgerGuard): Promise<boolean> {
  if (!guard) return creditWithin(db, e);
  return db.transaction(async (tx) => {
    await guard(tx);
    return creditWithin(tx, e);
  });
}

/**
 * A debit written in `tx`, under the company's lock, if the balance covers it
 * (AccountShortError otherwise). False when it was already recorded.
 */
export async function debitWithin(tx: LedgerTx, e: Entry): Promise<boolean> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${'account:' + e.userId}))`);
  const [done] = await tx.select({ id: schema.accountEntries.id }).from(schema.accountEntries)
    .where(and(eq(schema.accountEntries.kind, e.kind), eq(schema.accountEntries.ref, e.ref))).limit(1);
  if (done) return false;
  const [{ total }] = await tx.select({ total: sql<string>`coalesce(sum(${schema.accountEntries.amount}), 0)` })
    .from(schema.accountEntries).where(eq(schema.accountEntries.userId, e.userId));
  if (Number(total) < Number(e.amount)) throw new AccountShortError(String(total), e.amount);
  await tx.insert(schema.accountEntries).values({
    userId: e.userId, kind: e.kind, amount: `-${e.amount}`, ref: e.ref, dealId: e.dealId ?? null, network: e.network ?? null, tx: e.tx ?? null,
  });
  return true;
}

/** Record a debit if the balance covers it. False when it was already recorded. */
export async function debit(e: Entry, guard?: LedgerGuard): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (guard) await guard(tx);
    return debitWithin(tx, e);
  });
}
```

(`LedgerTx` and `LedgerGuard` are declared above `credit` already; keep `creditWithin` after them.)

- [ ] **Step 7: Repository: lending settings and loan deposits**

In `services/deal-engine/src/deal.repository.ts`:
- Import: `import { LENDING_DEFAULTS, LENDING_KEYS, type LendingKey } from './settings';` (extend the existing `./settings` import).
- After `setFeeSetting`, add:

```ts
  /** The lending settings SettlX has set; the default for any that has no row. */
  async getLendingSettings(): Promise<Record<LendingKey, number>> {
    const rows = await db.select().from(schema.platformSettings).where(inArray(schema.platformSettings.key, LENDING_KEYS));
    const out = { ...LENDING_DEFAULTS };
    for (const r of rows) out[r.key as LendingKey] = r.value;
    return out;
  }

  /** Set one lending setting, reading the one it replaces in the same transaction. */
  async setLendingSetting(key: LendingKey, value: number, operatorId: string): Promise<{ from: number; to: number }> {
    return db.transaction(async (tx) => {
      const [before] = await tx.select().from(schema.platformSettings)
        .where(eq(schema.platformSettings.key, key)).for('update');
      await tx.insert(schema.platformSettings)
        .values({ key, value, updatedBy: operatorId })
        .onConflictDoUpdate({ target: schema.platformSettings.key, set: { value, updatedAt: new Date(), updatedBy: operatorId } });
      return { from: before?.value ?? LENDING_DEFAULTS[key], to: value };
    });
  }
```

- `createDealDeposit`: add `loanId?: string | null;` to the input type and `loanId: input.loanId ?? null,` to `.values({...})`.
- `accountDeposits`: add `sql\`${schema.depositIntents.loanId} IS NULL\`` to its `and(...)`.
- `uncreditedAccountDeposits`: change `WHERE i.deal_id IS NULL AND i.recipient IS NOT NULL` to `WHERE i.deal_id IS NULL AND i.loan_id IS NULL AND i.recipient IS NOT NULL`. (Without this a loan deposit, which has no deal, would be credited to the borrower's account as a DEPOSIT.)
- After `dealDeposits`, add:

```ts
  /** Deposits opened to repay a loan (minted to the lender wallet). */
  async loanDeposits(loanId: string) {
    return db.select().from(schema.depositIntents)
      .where(eq(schema.depositIntents.loanId, loanId))
      .orderBy(desc(schema.depositIntents.createdAt));
  }
```

- [ ] **Step 8: Write `loans/store.ts`**

```ts
import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, inArray, isNull, lt, sql } from 'drizzle-orm';
import { db, schema } from '../db/client';
import { keys, openRow, sealRow } from '../crypto';
import type { LedgerTx } from '../accounts/ledger';
import { LoanRefused } from './refusals';
import {
  FINANCED, HOLDS_DEAL, OUTSTANDING,
  type DealLoan, type LoanRepayment, type LoanStatus, type RepaymentSource, type TransferState,
} from './types';

/**
 * Deal loans in the database. The operator's note is sealed under the
 * borrower's key (crypto/schema-map.ts): every read goes through openRow.
 */

type Q = typeof db | LedgerTx;
type LoanRow = typeof schema.dealLoans.$inferSelect;
type RepaymentRow = typeof schema.loanRepayments.$inferSelect;

export function loanFromRow(r: LoanRow): DealLoan {
  return {
    id: r.id, dealId: r.dealId, borrowerId: r.borrowerId,
    requestedAmount: BigInt(r.requestedAmount), principal: r.principal == null ? null : BigInt(r.principal),
    aprBps: r.aprBps ?? null, termDays: r.termDays, status: r.status as LoanStatus,
    requestedAt: r.requestedAt, offeredAt: r.offeredAt ?? null, offeredBy: r.offeredBy ?? null, acceptedAt: r.acceptedAt ?? null,
    disbursedAt: r.disbursedAt ?? null, dueAt: r.dueAt ?? null, closedAt: r.closedAt ?? null,
    disburseTx: r.disburseTx ?? null, disburseNonce: r.disburseNonce ?? null, note: r.note ?? null,
  };
}

export function repaymentFromRow(r: RepaymentRow): LoanRepayment {
  return {
    id: r.id, loanId: r.loanId, amount: BigInt(r.amount), interestPart: BigInt(r.interestPart), principalPart: BigInt(r.principalPart),
    excess: BigInt(r.excess), source: r.source as RepaymentSource, ref: r.ref, transfer: r.transfer as TransferState,
    tx: r.tx ?? null, txNonce: r.txNonce ?? null, claim: r.claim ?? null, claimedAt: r.claimedAt ?? null, createdAt: r.createdAt,
  };
}

async function opened(r: LoanRow | undefined): Promise<DealLoan | null> {
  if (!r) return null;
  return loanFromRow((await openRow(keys(), 'deal_loans', r)) as LoanRow);
}

const whole = (v: unknown) => BigInt(String(v ?? '0').split('.')[0] || '0');

/** The Postgres error code wherever drizzle put it (as deal.repository.ts pgErrorCode; not imported, to keep this module free of the repository). */
function pgCode(e: unknown): string | undefined {
  const err = e as { code?: unknown; cause?: { code?: unknown } } | undefined;
  return (err?.code as string | undefined) ?? (err?.cause?.code as string | undefined);
}

export interface LoanPatch {
  status?: LoanStatus;
  principal?: bigint;
  aprBps?: number;
  termDays?: number;
  offeredAt?: Date;
  offeredBy?: string;
  acceptedAt?: Date;
  closedAt?: Date;
  note?: string | null;
}

export interface LoanStore {
  byId(id: string): Promise<DealLoan | null>;
  /** The deal's loan (any status but DECLINED or CANCELLED), or null. */
  ofDeal(dealId: string): Promise<DealLoan | null>;
  /** Every loan the deal ever had, oldest first (the compliance record). */
  allOfDeal(dealId: string): Promise<DealLoan[]>;
  list(statuses?: readonly LoanStatus[]): Promise<DealLoan[]>;
  hasOverdue(borrowerId: string): Promise<boolean>;
  /** A back-to-back purchase deal (deal_links.purchase_deal_id): it holds no money. */
  isPurchaseDeal(dealId: string): Promise<boolean>;
  /** A new REQUESTED loan; LoanRefused LOAN_EXISTS when the deal has one already. */
  request(i: { dealId: string; borrowerId: string; requestedAmount: bigint; termDays: number }): Promise<DealLoan>;
  /** Compare-and-set from one of `from`; `sameTerms` also requires the offer's terms unchanged. Null when it did not apply. */
  transition(id: string, from: readonly LoanStatus[], patch: LoanPatch,
    sameTerms?: { principal: bigint; aprBps: number; termDays: number }): Promise<DealLoan | null>;
  /** ACCEPTED -> DISBURSED, disbursed now, due now + term; null when it was not ACCEPTED. */
  claimDisbursement(id: string, now: Date): Promise<DealLoan | null>;
  /** DISBURSED -> ACCEPTED, only while no transfer was written down for it. */
  unclaimDisbursement(id: string): Promise<void>;
  /** The lender's transfer, written before it is broadcast; throws when the loan is no longer being disbursed. */
  recordDisburseTx(id: string, s: { tx: string; nonce: number }): Promise<void>;
  repayments(loanId: string): Promise<LoanRepayment[]>;
  /** The principal of the deal's ACCEPTED loan, not paid in yet; 0n when none. */
  undisbursedPrincipal(dealId: string): Promise<bigint>;
  /** The principal of the deal's loan accepted or later; 0n when none. */
  financedPrincipal(dealId: string): Promise<bigint>;
  /** DISBURSED loans past their due date become OVERDUE; the ones that did. */
  markOverdue(now: Date): Promise<DealLoan[]>;
  /** Loans their deal left behind (interpretation 9); the ones cancelled. */
  cancelStale(): Promise<DealLoan[]>;
  totals(): Promise<{ outstandingPrincipal: bigint; interestEarned: bigint; acceptedPrincipal: bigint; depositExcess: bigint }>;
}

export const loanStore: LoanStore = {
  async byId(id) {
    const [r] = await db.select().from(schema.dealLoans).where(eq(schema.dealLoans.id, id)).limit(1);
    return opened(r);
  },

  async ofDeal(dealId) {
    const [r] = await db.select().from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.dealId, dealId), inArray(schema.dealLoans.status, [...HOLDS_DEAL]))).limit(1);
    return opened(r);
  },

  async allOfDeal(dealId) {
    const rows = await db.select().from(schema.dealLoans).where(eq(schema.dealLoans.dealId, dealId)).orderBy(asc(schema.dealLoans.requestedAt));
    return (await Promise.all(rows.map(opened))) as DealLoan[];
  },

  async list(statuses) {
    const rows = await db.select().from(schema.dealLoans)
      .where(statuses?.length ? inArray(schema.dealLoans.status, [...statuses]) : undefined)
      .orderBy(desc(schema.dealLoans.requestedAt)).limit(500);
    return (await Promise.all(rows.map(opened))) as DealLoan[];
  },

  async hasOverdue(borrowerId) {
    const [r] = await db.select({ id: schema.dealLoans.id }).from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.borrowerId, borrowerId), eq(schema.dealLoans.status, 'OVERDUE'))).limit(1);
    return !!r;
  },

  async isPurchaseDeal(dealId) {
    const rows = await db.execute(sql`SELECT 1 FROM deal_links WHERE purchase_deal_id = ${dealId} LIMIT 1`);
    return (rows as unknown as unknown[]).length > 0;
  },

  async request(i) {
    try {
      const [r] = await db.insert(schema.dealLoans).values({
        dealId: i.dealId, borrowerId: i.borrowerId, requestedAmount: i.requestedAmount.toString(), termDays: i.termDays,
      }).returning();
      return (await opened(r))!;
    } catch (e) {
      if (pgCode(e) === '23505') throw new LoanRefused(409, { error: 'this deal already has a loan', code: 'LOAN_EXISTS' });
      throw e;
    }
  },

  async transition(id, from, patch, sameTerms) {
    const set: Partial<typeof schema.dealLoans.$inferInsert> = { updatedAt: new Date() };
    if (patch.status) set.status = patch.status;
    if (patch.principal !== undefined) set.principal = patch.principal.toString();
    if (patch.aprBps !== undefined) set.aprBps = patch.aprBps;
    if (patch.termDays !== undefined) set.termDays = patch.termDays;
    if (patch.offeredAt) set.offeredAt = patch.offeredAt;
    if (patch.offeredBy) set.offeredBy = patch.offeredBy;
    if (patch.acceptedAt) set.acceptedAt = patch.acceptedAt;
    if (patch.closedAt) set.closedAt = patch.closedAt;
    if (patch.note !== undefined) {
      const current = await loanStore.byId(id);
      if (!current) return null;
      const sealed = await sealRow(keys(), 'deal_loans', { id, borrowerId: current.borrowerId, note: patch.note });
      set.note = (sealed as unknown as { note: string | null }).note;
    }
    const conds = [eq(schema.dealLoans.id, id), inArray(schema.dealLoans.status, [...from])];
    if (sameTerms) {
      conds.push(
        eq(schema.dealLoans.principal, sameTerms.principal.toString()),
        eq(schema.dealLoans.aprBps, sameTerms.aprBps),
        eq(schema.dealLoans.termDays, sameTerms.termDays),
      );
    }
    const [r] = await db.update(schema.dealLoans).set(set).where(and(...conds)).returning();
    return opened(r);
  },

  async claimDisbursement(id, now) {
    const [r] = await db.update(schema.dealLoans).set({
      status: 'DISBURSED', disbursedAt: now, updatedAt: now, disburseTx: null, disburseNonce: null,
      dueAt: sql`${now.toISOString()}::timestamptz + make_interval(days => ${schema.dealLoans.termDays})`,
    }).where(and(eq(schema.dealLoans.id, id), eq(schema.dealLoans.status, 'ACCEPTED'))).returning();
    return opened(r);
  },

  async unclaimDisbursement(id) {
    await db.update(schema.dealLoans).set({ status: 'ACCEPTED', disbursedAt: null, dueAt: null, updatedAt: new Date() })
      .where(and(eq(schema.dealLoans.id, id), eq(schema.dealLoans.status, 'DISBURSED'), isNull(schema.dealLoans.disburseTx)));
  },

  async recordDisburseTx(id, s) {
    const rows = await db.update(schema.dealLoans).set({ disburseTx: s.tx, disburseNonce: s.nonce, updatedAt: new Date() })
      .where(and(eq(schema.dealLoans.id, id), inArray(schema.dealLoans.status, [...OUTSTANDING])))
      .returning({ id: schema.dealLoans.id });
    if (!rows.length) throw new Error('the loan is no longer being disbursed: nothing sent');
  },

  async repayments(loanId) {
    return repaymentsIn(db, loanId);
  },

  async undisbursedPrincipal(dealId) {
    const [r] = await db.select({ principal: schema.dealLoans.principal }).from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.dealId, dealId), eq(schema.dealLoans.status, 'ACCEPTED'))).limit(1);
    return r?.principal ? BigInt(r.principal) : 0n;
  },

  async financedPrincipal(dealId) {
    const [r] = await db.select({ principal: schema.dealLoans.principal }).from(schema.dealLoans)
      .where(and(eq(schema.dealLoans.dealId, dealId), inArray(schema.dealLoans.status, [...FINANCED]))).limit(1);
    return r?.principal ? BigInt(r.principal) : 0n;
  },

  async markOverdue(now) {
    const rows = await db.update(schema.dealLoans).set({ status: 'OVERDUE', updatedAt: now })
      .where(and(eq(schema.dealLoans.status, 'DISBURSED'), lt(schema.dealLoans.dueAt, now))).returning();
    return (await Promise.all(rows.map(opened))) as DealLoan[];
  },

  async cancelStale() {
    const rows = await db.execute(sql`
      UPDATE deal_loans l SET status = 'CANCELLED', closed_at = now(), updated_at = now()
      FROM deals d
      WHERE d.id = l.deal_id AND (
        (l.status IN ('REQUESTED', 'OFFERED', 'ACCEPTED') AND d.state = 'CANCELLED')
        OR (l.status IN ('REQUESTED', 'OFFERED') AND d.state NOT IN ('DRAFT', 'PROPOSED', 'ACCEPTED')))
      RETURNING l.id`);
    const ids = (rows as unknown as Array<{ id: string }>).map((r) => r.id);
    return (await Promise.all(ids.map((id) => loanStore.byId(id)))).filter((l): l is DealLoan => !!l);
  },

  async totals() {
    const rows = await db.execute(sql`
      SELECT
        COALESCE((SELECT SUM(principal::numeric) FROM deal_loans WHERE status IN ('DISBURSED', 'OVERDUE')), 0)
          - COALESCE((SELECT SUM(r.principal_part::numeric) FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
                      WHERE l.status IN ('DISBURSED', 'OVERDUE')), 0) AS outstanding,
        COALESCE((SELECT SUM(interest_part::numeric) FROM loan_repayments), 0) AS interest,
        COALESCE((SELECT SUM(principal::numeric) FROM deal_loans WHERE status = 'ACCEPTED'), 0) AS accepted,
        COALESCE((SELECT SUM(excess::numeric) FROM loan_repayments WHERE source = 'DEPOSIT'), 0) AS excess`);
    const [t] = rows as unknown as Array<Record<string, unknown>>;
    return {
      outstandingPrincipal: whole(t?.outstanding), interestEarned: whole(t?.interest),
      acceptedPrincipal: whole(t?.accepted), depositExcess: whole(t?.excess),
    };
  },
};

// ---- inside a caller's transaction (loans/repay.ts) ---------------------------

/** The loan, row-locked for the rest of `tx`, when its status is one of `statuses`. */
export async function loanForUpdate(tx: LedgerTx, by: { id: string } | { dealId: string }, statuses: readonly LoanStatus[]): Promise<DealLoan | null> {
  const where = 'id' in by ? eq(schema.dealLoans.id, by.id) : eq(schema.dealLoans.dealId, by.dealId);
  const [r] = await tx.select().from(schema.dealLoans)
    .where(and(where, inArray(schema.dealLoans.status, [...statuses]))).limit(1).for('update');
  return opened(r);
}

export async function repaymentsIn(q: Q, loanId: string): Promise<LoanRepayment[]> {
  const rows = await q.select().from(schema.loanRepayments)
    .where(eq(schema.loanRepayments.loanId, loanId)).orderBy(asc(schema.loanRepayments.createdAt));
  return rows.map(repaymentFromRow);
}

export async function repaymentByRef(q: Q, ref: string): Promise<LoanRepayment | null> {
  const [r] = await q.select().from(schema.loanRepayments).where(eq(schema.loanRepayments.ref, ref)).limit(1);
  return r ? repaymentFromRow(r) : null;
}

export interface NewRepayment {
  id?: string;
  loanId: string;
  amount: bigint;
  interestPart: bigint;
  principalPart: bigint;
  excess: bigint;
  source: RepaymentSource;
  ref: string;
  transfer: TransferState;
  tx: string | null;
  /** The moment the position was computed at: the next computation replays from it. */
  at: Date;
}

export async function insertRepayment(tx: LedgerTx, r: NewRepayment): Promise<LoanRepayment> {
  const [row] = await tx.insert(schema.loanRepayments).values({
    ...(r.id ? { id: r.id } : {}), loanId: r.loanId, amount: r.amount.toString(), interestPart: r.interestPart.toString(),
    principalPart: r.principalPart.toString(), excess: r.excess.toString(), source: r.source, ref: r.ref,
    transfer: r.transfer, tx: r.tx, createdAt: r.at,
  }).returning();
  return repaymentFromRow(row);
}

/** The loan is paid: REPAID, closed now. */
export async function closeLoanIn(tx: LedgerTx, id: string, now: Date): Promise<void> {
  await tx.update(schema.dealLoans).set({ status: 'REPAID', closedAt: now, updatedAt: now })
    .where(and(eq(schema.dealLoans.id, id), inArray(schema.dealLoans.status, [...OUTSTANDING])));
}

// ---- the hot wallet's transfers to the lender (loans/transfers.ts) ------------

export async function repaymentsToTransfer(): Promise<LoanRepayment[]> {
  const rows = await db.select().from(schema.loanRepayments)
    .where(inArray(schema.loanRepayments.transfer, ['QUEUED', 'SENDING'])).orderBy(asc(schema.loanRepayments.createdAt)).limit(50);
  return rows.map(repaymentFromRow);
}

/** QUEUED -> SENDING under a fresh claim token; null when someone else has it. */
export async function claimRepaymentTransfer(id: string): Promise<string | null> {
  const claim = randomUUID();
  const rows = await db.update(schema.loanRepayments)
    .set({ transfer: 'SENDING', claim, claimedAt: new Date(), tx: null, txNonce: null })
    .where(and(eq(schema.loanRepayments.id, id), eq(schema.loanRepayments.transfer, 'QUEUED')))
    .returning({ id: schema.loanRepayments.id });
  return rows.length ? claim : null;
}

/** Written before the transfer is broadcast; throws (so it is never sent) when the claim was taken over. */
export async function recordRepaymentTransfer(id: string, claim: string, s: { tx: string; nonce: number }): Promise<void> {
  const rows = await db.update(schema.loanRepayments).set({ tx: s.tx, txNonce: s.nonce })
    .where(and(eq(schema.loanRepayments.id, id), eq(schema.loanRepayments.claim, claim),
      eq(schema.loanRepayments.transfer, 'SENDING'), isNull(schema.loanRepayments.tx)))
    .returning({ id: schema.loanRepayments.id });
  if (!rows.length) throw new Error('this repayment transfer was taken over: not sent');
}

export async function finishRepaymentTransfer(id: string): Promise<void> {
  await db.update(schema.loanRepayments).set({ transfer: 'DONE' })
    .where(and(eq(schema.loanRepayments.id, id), eq(schema.loanRepayments.transfer, 'SENDING')));
}

export async function requeueRepaymentTransfer(id: string): Promise<void> {
  await db.update(schema.loanRepayments).set({ transfer: 'QUEUED', claim: null, claimedAt: null, tx: null, txNonce: null })
    .where(and(eq(schema.loanRepayments.id, id), eq(schema.loanRepayments.transfer, 'SENDING')));
}

/** Repaid out of accounts or collections, still in the hot wallet: the bridge map's check counts it. */
export async function loanTransfersInFlight(): Promise<bigint> {
  const [r] = await db.select({ total: sql<string>`coalesce(sum(${schema.loanRepayments.amount}::numeric), 0)` })
    .from(schema.loanRepayments).where(inArray(schema.loanRepayments.transfer, ['QUEUED', 'SENDING']));
  return whole(r?.total);
}

// ---- deposits and public returns --------------------------------------------

/** Loan deposits minted to the lender wallet and not recorded as a repayment yet. */
export async function unrecordedLoanDeposits(): Promise<Array<{ loanId: string; depositRef: string; net: bigint; mintTx: string | null }>> {
  const rows = await db.execute(sql`
    SELECT i.loan_id, c.deposit_ref, c.net, c.mint_tx
    FROM rail_deposit_credits c JOIN deposit_intents i ON i.id = c.intent_id
    WHERE i.loan_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM loan_repayments r WHERE r.ref = 'deposit:' || c.deposit_ref)`);
  return (rows as unknown as Array<{ loan_id: string; deposit_ref: string; net: string; mint_tx: string | null }>)
    .map((r) => ({ loanId: r.loan_id, depositRef: r.deposit_ref, net: BigInt(r.net), mintTx: r.mint_tx }));
}

/** The deal's public collections that went to its loan in full: they have no refund row (rails/public-payouts.ts). */
export async function collectRefsRepaid(dealId: string): Promise<string[]> {
  const rows = await db.execute(sql`
    SELECT substring(r.ref from 6) AS collect_ref
    FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
    WHERE l.deal_id = ${dealId} AND r.source = 'PUBLIC_RETURN' AND r.excess = '0'`);
  return (rows as unknown as Array<{ collect_ref: string }>).map((r) => r.collect_ref);
}
```

- [ ] **Step 9: Run the tests**

Run: `cd services/deal-engine && npx jest src/loans src/crypto/schema-map.test.ts src/accounts`
Expected: PASS (schema-map: `deal_loans exists in the schema`, `has every column ... borrowerId, note`).

- [ ] **Step 10: Typecheck and commit**

```bash
cd services/deal-engine && npx tsc --noEmit -p . && cd ../..
git add services/deal-engine/drizzle/0040_deal_loans.sql services/deal-engine/drizzle/meta/_journal.json services/deal-engine/src/db/schema.ts services/deal-engine/src/crypto/schema-map.ts services/deal-engine/src/accounts/ledger.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/loans/store.ts services/deal-engine/src/loans/store.test.ts
git commit -m "Deal loans are stored: deal_loans, one per deal unless declined or cancelled, with the operator's note sealed under the borrower's key, and loan_repayments with their interest and principal parts and the hot wallet's transfer to the lender; a deposit can name the loan it repays and is then never credited to an account; the ledger gains LOAN_REPAY and lets a caller credit and debit in its own transaction"
```

---

### Task 3: The lender wallet and disbursement at funding

**Files:**
- Modify: `services/deal-engine/src/accounts/hot-wallet.ts`
- Create: `services/deal-engine/src/loans/lender-wallet.ts`
- Create: `services/deal-engine/src/loans/disburse.ts`
- Create: `services/deal-engine/src/loans/live.ts`
- Modify: `services/deal-engine/src/securex/settlement.ts`, `services/deal-engine/src/securex/runtime.ts`
- Modify: `services/deal-engine/src/server.ts` (`fundingPosition`, finalise cosign)
- Test: `services/deal-engine/src/loans/disburse.test.ts`, `services/deal-engine/src/securex/settlement.test.ts`

**Interfaces:**
- Consumes: `loanStore` (Task 2), `shortfallWithLoan` (Task 1).
- Produces:
  - `hot-wallet.ts`: `securexWalletFromKey(key: string | undefined): HotWallet | null`.
  - `lender-wallet.ts`: `lenderWallet(): HotWallet | null`, `lendingEnabled(): boolean`, `lenderTransfersTo(lw: HotWallet, to: string): Promise<bigint>`.
  - `disburse.ts`: `class LoanLenderShortError` (`code = 'LOAN_LENDER_SHORT'`), `class LendingDisabledError` (`code = 'LENDING_DISABLED'`), `class LoanDisburseUnconfirmedError`, `interface DisburseDeps`, `disburseLoan(d, dealId, buyer): Promise<'none' | 'sent' | 'already'>`, `lenderShortfall(d, dealId): Promise<{ loanId; needed; balance } | 'disabled' | null>`.
  - `live.ts`: `liveDisburseDeps(repo: { recordAudit: DealRepository['recordAudit'] }): DisburseDeps`.
  - `SettlementDeps.disburseLoan?: (deal: SettlementDeal, buyerAddress: string) => Promise<void>`.

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/loans/disburse.test.ts`:

```ts
import { disburseLoan, lenderShortfall, LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError, type DisburseDeps } from './disburse';
import type { DealLoan } from './types';

const NOW = new Date('2026-12-01T00:00:00Z');
const BUYER = '0xBuyer';
function base(over: Partial<DealLoan> = {}): DealLoan {
  return {
    id: 'l1', dealId: 'd1', borrowerId: 'u1', requestedAmount: 500n, principal: 500n, aprBps: 1200, termDays: 30, status: 'ACCEPTED',
    requestedAt: NOW, offeredAt: NOW, offeredBy: 'op', acceptedAt: NOW, disbursedAt: null, dueAt: null, closedAt: null,
    disburseTx: null, disburseNonce: null, note: null, ...over,
  };
}

function world(loan: DealLoan | null, opts: { balance?: bigint; delivered?: bigint; standing?: 'MINED' | 'PENDING' | 'FAILED'; sendFails?: 'before' | 'after' } = {}) {
  const state = { loan, sent: [] as Array<[string, bigint]>, audits: [] as string[], unclaimed: 0 };
  const d: DisburseDeps = {
    loan: async () => state.loan,
    claim: async (_id, now) => (state.loan?.status === 'ACCEPTED' ? (state.loan = { ...state.loan, status: 'DISBURSED', disbursedAt: now }) : null),
    unclaim: async () => { state.unclaimed++; if (state.loan && !state.loan.disburseTx) state.loan = { ...state.loan, status: 'ACCEPTED' }; },
    record: async (_id, s) => { state.loan = { ...state.loan!, disburseTx: s.tx, disburseNonce: s.nonce }; },
    lender: {
      balance: async () => opts.balance ?? 10_000n,
      delivered: async () => opts.delivered ?? 0n,
      standing: async () => opts.standing ?? 'MINED',
      send: async (to, amount, record) => {
        if (opts.sendFails === 'before') throw new Error('rpc refused the estimate');
        await record({ tx: '0xdis', nonce: 7 });
        if (opts.sendFails === 'after') throw new Error('no receipt');
        state.sent.push([to, amount]);
        return '0xdis';
      },
    },
    audit: async (type) => { state.audits.push(type); },
    now: () => NOW,
  };
  return { d, state };
}

describe('paying an accepted loan in at funding', () => {
  it('does nothing without a loan, or for one not accepted', async () => {
    expect(await disburseLoan(world(null).d, 'd1', BUYER)).toBe('none');
    expect(await disburseLoan(world(base({ status: 'OFFERED' })).d, 'd1', BUYER)).toBe('none');
  });

  it('claims the loan, then sends the principal to the buyer deal address', async () => {
    const w = world(base());
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('sent');
    expect(w.state.sent).toEqual([[BUYER, 500n]]);
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 });
    expect(w.state.audits).toEqual(['LOAN_DISBURSED']);
  });

  it('refuses when the lender wallet is short, before claiming', async () => {
    const w = world(base(), { balance: 499n });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanLenderShortError);
    expect(w.state.loan?.status).toBe('ACCEPTED');
    expect(w.state.audits).toEqual(['LOAN_LENDER_SHORT']);
  });

  it('refuses an accepted loan when lending is off', async () => {
    const w = world(base());
    w.d.lender = null;
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LendingDisabledError);
  });

  it('gives the claim back when nothing was sent', async () => {
    const w = world(base(), { sendFails: 'before' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toThrow('rpc refused');
    expect(w.state.unclaimed).toBe(1);
    expect(w.state.loan?.status).toBe('ACCEPTED');
  });

  it('keeps the claim when the transfer was written down and its outcome is unknown', async () => {
    const w = world(base(), { sendFails: 'after' });
    await expect(disburseLoan(w.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    expect(w.state.unclaimed).toBe(0);
    expect(w.state.loan).toMatchObject({ status: 'DISBURSED', disburseTx: '0xdis' });
  });

  it('on the next attempt, finds the money delivered and sends nothing more', async () => {
    const w = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }), { delivered: 500n });
    expect(await disburseLoan(w.d, 'd1', BUYER)).toBe('already');
    expect(w.state.sent).toEqual([]);
  });

  it('waits on a transfer that may still land, and sends again one that never will', async () => {
    const pending = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }), { standing: 'PENDING' });
    await expect(disburseLoan(pending.d, 'd1', BUYER)).rejects.toBeInstanceOf(LoanDisburseUnconfirmedError);
    const failed = world(base({ status: 'DISBURSED', disburseTx: '0xdis', disburseNonce: 7 }), { standing: 'FAILED' });
    expect(await disburseLoan(failed.d, 'd1', BUYER)).toBe('sent');
    expect(failed.state.sent).toEqual([[BUYER, 500n]]);
  });

  it('tells finalisation when the lender cannot pay an accepted loan', async () => {
    expect(await lenderShortfall(world(base(), { balance: 100n }).d, 'd1')).toEqual({ loanId: 'l1', needed: 500n, balance: 100n });
    expect(await lenderShortfall(world(base()).d, 'd1')).toBeNull();
    expect(await lenderShortfall(world(base({ status: 'REQUESTED' })).d, 'd1')).toBeNull();
    const off = world(base()); off.d.lender = null;
    expect(await lenderShortfall(off.d, 'd1')).toBe('disabled');
  });
});
```

In `services/deal-engine/src/securex/settlement.test.ts`, change the `harness` signature so the balance can move:

```ts
function harness(over: Partial<SettlementDeps> = {}, chainState = 'Active', buyerBalance: bigint | (() => bigint) = 0n) {
```

and its `tokenBalance` line to:

```ts
    tokenBalance: async () => (typeof buyerBalance === 'function' ? buyerBalance() : buyerBalance),
```

then add inside `describe('funding and activating', ...)`:

```ts
  it('pays an accepted loan in before it reads the balance, so the account brings only the rest', async () => {
    let balance = 0n;
    const order: string[] = [];
    const fromAccount: Array<[string, bigint]> = [];
    const { s, stored } = harness({
      disburseLoan: async (_d, addr) => { order.push(`disburse ${addr === buyerKey.address}`); balance += 500_000_000n; },
      fundFromAccount: async (_d, addr, missing) => { order.push('account'); fromAccount.push([addr, missing]); balance += missing; },
    }, 'Active', () => balance);
    await signedFunding(stored);
    await s.fund({ ...deal, privacy: 'SECURE', escrowContractId: chainDealId(deal.id) });
    expect(order).toEqual(['disburse true', 'account']);
    expect(fromAccount).toEqual([[buyerKey.address, 600_000_000n]]);
  });
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd services/deal-engine && npx jest src/loans/disburse.test.ts src/securex/settlement.test.ts`
Expected: FAIL — `Cannot find module './disburse'`; the settlement test fails on `disburseLoan` not being called (`order` is `['account']`, missing 1_100_000_000n).

- [ ] **Step 3: Factor the wallet builder out of `hot-wallet.ts`**

Replace `hotWallet()` in `services/deal-engine/src/accounts/hot-wallet.ts` with:

```ts
/**
 * A SecureX wallet in the deployment's USDC mirror from a key: its own
 * NonceManager, zero gas. The hot wallet (SECUREX_HOT_WALLET_KEY) and the
 * lender wallet (SECUREX_LENDER_KEY, loans/lender-wallet.ts) are each one.
 */
export function securexWalletFromKey(key: string | undefined): HotWallet | null {
  const cfg = securex();
  if (!key || !cfg || !process.env.SECUREX_RPC) return null;
  const provider = makeProvider(process.env.SECUREX_RPC, cfg.chainId);
  const wallet = new ethers.Wallet(key, provider);
  const signer = new ethers.NonceManager(wallet);
  return { address: wallet.address, token: new ethers.Contract(cfg.token, TOKEN_ABI, signer), provider, chainId: cfg.chainId };
}

export function hotWallet(): HotWallet | null {
  if (cached !== undefined) return cached;
  return (cached = securexWalletFromKey(secretOrUndefined('SECUREX_HOT_WALLET_KEY')));
}
```

- [ ] **Step 4: Write `loans/lender-wallet.ts`**

```ts
import { ethers } from 'ethers';
import { secretOrUndefined } from '../secrets';
import { hotWallet, securexWalletFromKey, type HotWallet } from '../accounts/hot-wallet';

/**
 * SettlX's lender wallet: its own capital, which deal loans are paid from and
 * repaid to. Its own key (SECUREX_LENDER_KEY), never the hot wallet's: the hot
 * wallet holds client balances and must equal them, so it is never lent. A key
 * equal to the hot wallet's turns lending off, loudly. Sends go through the
 * hot wallet module's one-at-a-time queue (transferFromHotRecorded), each
 * wallet with its own nonce counter.
 */
let cached: HotWallet | null | undefined;

export function lenderWallet(): HotWallet | null {
  if (cached !== undefined) return cached;
  const lw = securexWalletFromKey(secretOrUndefined('SECUREX_LENDER_KEY'));
  const hw = hotWallet();
  if (lw && hw && lw.address.toLowerCase() === hw.address.toLowerCase()) {
    console.error('SECUREX_LENDER_KEY is the hot wallet key: lending is off, client money is never lent');
    return (cached = null);
  }
  return (cached = lw);
}

export const lendingEnabled = (): boolean => lenderWallet() !== null;

/** Everything the lender wallet ever sent to `to`: what a disbursement to a buyer deal address delivered. */
export async function lenderTransfersTo(lw: HotWallet, to: string): Promise<bigint> {
  const logs = await lw.token.queryFilter(lw.token.filters.Transfer(lw.address, to), 0, 'latest');
  return logs.reduce((s, l) => s + ((l as ethers.EventLog).args[2] as bigint), 0n);
}
```

- [ ] **Step 5: Write `loans/disburse.ts`**

```ts
import type { DealLoan } from './types';

/** The lender wallet holds less than the principal to pay in (spec §2.5). */
export class LoanLenderShortError extends Error {
  readonly code = 'LOAN_LENDER_SHORT';
  constructor(readonly balance: bigint, readonly needed: bigint) {
    super('SettlX cannot pay the loan in right now: its lender wallet is short. SettlX has been told.');
    this.name = 'LoanLenderShortError';
  }
}

/** An accepted loan on a deployment with no lender wallet. */
export class LendingDisabledError extends Error {
  readonly code = 'LENDING_DISABLED';
  constructor() {
    super('lending is not available on this deployment: the accepted loan cannot be paid in');
    this.name = 'LendingDisabledError';
  }
}

/** The lender's transfer was written down and may still land: funding waits and is retried. */
export class LoanDisburseUnconfirmedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LoanDisburseUnconfirmedError';
  }
}

type Sent = { tx: string; nonce: number };

export interface DisburseDeps {
  /** The deal's loan (loanStore.ofDeal). */
  loan(dealId: string): Promise<DealLoan | null>;
  claim(loanId: string, now: Date): Promise<DealLoan | null>;
  unclaim(loanId: string): Promise<void>;
  record(loanId: string, s: Sent): Promise<void>;
  /** Null when lending is off. */
  lender: null | {
    balance(): Promise<bigint>;
    /** What the lender ever sent to `to` (lenderTransfersTo). */
    delivered(to: string): Promise<bigint>;
    standing(s: Sent): Promise<'MINED' | 'PENDING' | 'FAILED'>;
    /** transferFromHotRecorded on the lender wallet: `record` runs before the broadcast. */
    send(to: string, amount: bigint, record: (s: Sent) => Promise<void>): Promise<string>;
  };
  audit(type: string, payload: Record<string, unknown>): Promise<void>;
  now(): Date;
}

/**
 * Pay the deal's accepted loan into the buyer's deal address, inside the
 * funding, just before the balance is read (SecurexSettlement.fund).
 *
 * The loan is claimed ACCEPTED -> DISBURSED first, so it is paid in once
 * however many times funding runs. The transfer is written down before it is
 * broadcast: if sending fails before that, nothing left and the claim is
 * given back; after it, the outcome is unknown and the next attempt checks
 * the lender's transfers to the address, then the recorded transaction.
 */
export async function disburseLoan(d: DisburseDeps, dealId: string, buyer: string): Promise<'none' | 'sent' | 'already'> {
  const loan = await d.loan(dealId);
  if (!loan || !loan.principal || !['ACCEPTED', 'DISBURSED', 'OVERDUE'].includes(loan.status)) return 'none';
  if (!d.lender) {
    if (loan.status === 'ACCEPTED') throw new LendingDisabledError();
    return 'already';
  }
  const lender = d.lender;
  const principal = loan.principal;

  const send = async (l: DealLoan): Promise<'sent'> => {
    let recorded = false;
    try {
      const tx = await lender.send(buyer, principal, async (s) => { await d.record(l.id, s); recorded = true; });
      await d.audit('LOAN_DISBURSED', { loanId: l.id, dealId, principal: principal.toString(), tx });
      return 'sent';
    } catch (e) {
      if (!recorded) {
        await d.unclaim(l.id);
        throw e;
      }
      throw new LoanDisburseUnconfirmedError(`the loan was sent and is not confirmed yet: funding is retried once it is (${String(e)})`);
    }
  };

  if (loan.status !== 'ACCEPTED') {
    // Claimed by an earlier attempt: did its money reach the buyer's deal address?
    if ((await lender.delivered(buyer)) >= principal) return 'already';
    if (loan.disburseTx && loan.disburseNonce != null) {
      const standing = await lender.standing({ tx: loan.disburseTx, nonce: loan.disburseNonce });
      if (standing === 'MINED') return 'already';
      if (standing === 'PENDING') throw new LoanDisburseUnconfirmedError('the loan is on its way to the deal address: funding is retried once it lands');
    }
    return send(loan);
  }

  const balance = await lender.balance();
  if (balance < principal) {
    await d.audit('LOAN_LENDER_SHORT', { loanId: loan.id, dealId, needed: principal.toString(), balance: balance.toString() });
    throw new LoanLenderShortError(balance, principal);
  }
  const claimed = await d.claim(loan.id, d.now());
  if (!claimed) throw new Error('the loan changed while it was being paid in: try again');
  return send(claimed);
}

/** At the buyer's approval of finalisation: is an accepted loan payable now? */
export async function lenderShortfall(
  d: Pick<DisburseDeps, 'loan' | 'lender'>, dealId: string,
): Promise<{ loanId: string; needed: bigint; balance: bigint } | 'disabled' | null> {
  const loan = await d.loan(dealId);
  if (!loan || loan.status !== 'ACCEPTED' || !loan.principal) return null;
  if (!d.lender) return 'disabled';
  const balance = await d.lender.balance();
  return balance < loan.principal ? { loanId: loan.id, needed: loan.principal, balance } : null;
}
```

- [ ] **Step 6: Write `loans/live.ts` (disbursement wiring; Tasks 4–5 add to it)**

```ts
import { hotBalance, transferFromHotRecorded, transferStanding } from '../accounts/hot-wallet';
import type { DealRepository } from '../deal.repository';
import type { DisburseDeps } from './disburse';
import { lenderTransfersTo, lenderWallet } from './lender-wallet';
import { loanStore } from './store';

type Audit = Pick<DealRepository, 'recordAudit'>;

/** Loan audit events are platform-level (dealId null): the loan outlives the deal's erasure. */
export const loanAudit = (repo: Audit) => async (type: string, payload: Record<string, unknown>) => {
  await repo.recordAudit(null, 'system', type, payload);
};

export function liveDisburseDeps(repo: Audit): DisburseDeps {
  const lw = lenderWallet();
  return {
    loan: (dealId) => loanStore.ofDeal(dealId),
    claim: (id, now) => loanStore.claimDisbursement(id, now),
    unclaim: (id) => loanStore.unclaimDisbursement(id),
    record: (id, s) => loanStore.recordDisburseTx(id, s),
    lender: lw && {
      balance: () => hotBalance(lw),
      delivered: (to) => lenderTransfersTo(lw, to),
      standing: (s) => transferStanding(lw, s),
      send: (to, amount, record) => transferFromHotRecorded(lw, to, amount, record),
    },
    audit: loanAudit(repo),
    now: () => new Date(),
  };
}
```

- [ ] **Step 7: Disburse inside `SecurexSettlement.fund`**

In `services/deal-engine/src/securex/settlement.ts`, add to `SettlementDeps` (after `fundFromAccount`):

```ts
  /**
   * Pay the deal's accepted SettlX loan into the buyer's deal address
   * (loans/disburse.ts), before the balance is read: the account or the
   * deposit then brings only the rest. Throws when the lender cannot pay.
   */
  disburseLoan?: (deal: SettlementDeal, buyerAddress: string) => Promise<void>;
```

In `fund`, right after `if (!buyer) throw new Error('the buyer has not registered a key for this deal');` add:

```ts
    // A loan SettlX finances this deal with is paid in first (deal loans, spec §2.5).
    await this.d.disburseLoan?.(deal, buyer);
```

In `services/deal-engine/src/securex/runtime.ts`, import `import { disburseLoan } from '../loans/disburse';` and `import { liveDisburseDeps } from '../loans/live';`, and in `securexSettlement(...)`'s object, before `...overrides`, add:

```ts
    // A crypto deal's accepted loan is paid in from the lender wallet (loans/); a fiat deal is never financed.
    disburseLoan: !token ? async (deal, buyer) => { await disburseLoan(liveDisburseDeps(repo), deal.id, buyer); } : undefined,
```

- [ ] **Step 8: The buyer brings only the rest; finalisation tells a short lender**

In `services/deal-engine/src/server.ts`:
- Imports: `import { shortfallWithLoan } from './loans/interest';`, `import { loanStore } from './loans/store';`, `import { lenderShortfall, LendingDisabledError, LoanDisburseUnconfirmedError, LoanLenderShortError } from './loans/disburse';`, `import { liveDisburseDeps } from './loans/live';`.
- Replace `fundingPosition`:

```ts
async function fundingPosition(deal: any) {
  const { env, sx } = await dealChain(deal);
  const { toFund } = amountsOf(deal, env.decimals);
  const buyer = deal.buyerId ? await dealKeyAddress(deal.buyerId, deal.id) : null;
  const balance = buyer ? await sx.tokenBalance(buyer) : 0n;
  // An accepted SettlX loan pays in its principal at funding (loans/disburse.ts): the buyer brings the rest.
  const undisbursed = await loanStore.undisbursedPrincipal(deal.id);
  return { env, buyer, toFund, balance, undisbursed, shortfall: shortfallWithLoan(toFund, balance, undisbursed) };
}
```

- After `accountStillShort`, add:

```ts
/**
 * The buyer approving finalisation of a deal whose accepted loan the lender
 * wallet cannot pay in now: refused, audited and logged, so SettlX refills it.
 */
async function loanFundingRefused(reply: any, deal: any): Promise<boolean> {
  const short = await lenderShortfall(liveDisburseDeps(repo), deal.id);
  if (!short) return false;
  if (short === 'disabled') {
    reply.code(503).send({ error: 'lending is not available on this deployment: the accepted loan cannot be paid in', code: 'LENDING_DISABLED' });
    return true;
  }
  await repo.recordAudit(null, 'system', 'LOAN_LENDER_SHORT', {
    loanId: short.loanId, dealId: deal.id, needed: short.needed.toString(), balance: short.balance.toString(),
  });
  app.log.warn({ loanId: short.loanId, dealId: deal.id }, 'the lender wallet cannot pay an accepted loan in');
  reply.code(409).send({ error: 'SettlX cannot pay the loan in right now: its lender wallet is short. SettlX has been told.', code: 'LOAN_LENDER_SHORT' });
  return true;
}
```

- In `POST /v1/deals/:id/finalise/cosign`, after `if (await accountStillShort(reply, dealForApproval)) return;` add `if (await loanFundingRefused(reply, dealForApproval)) return;`, and replace `const { state, inspectionOrders, fundTxHash } = await activateDeal(id);` with:

```ts
  let activated: Awaited<ReturnType<typeof activateDeal>>;
  try { activated = await activateDeal(id); }
  catch (e) {
    // activateDeal gave the funding claim back: the deal can be funded again once this is resolved.
    if (e instanceof LoanLenderShortError) return reply.code(409).send({ error: e.message, code: 'LOAN_LENDER_SHORT' });
    if (e instanceof LendingDisabledError) return reply.code(503).send({ error: e.message, code: 'LENDING_DISABLED' });
    if (e instanceof LoanDisburseUnconfirmedError) return reply.code(502).send({ error: e.message });
    throw e;
  }
  const { state, inspectionOrders, fundTxHash } = activated;
```

- [ ] **Step 9: Run the tests**

Run: `cd services/deal-engine && npx jest src/loans src/securex/settlement.test.ts src/accounts`
Expected: PASS.

- [ ] **Step 10: Typecheck and commit**

```bash
cd services/deal-engine && npx tsc --noEmit -p . && cd ../..
git add services/deal-engine/src/accounts/hot-wallet.ts services/deal-engine/src/loans/lender-wallet.ts services/deal-engine/src/loans/disburse.ts services/deal-engine/src/loans/disburse.test.ts services/deal-engine/src/loans/live.ts services/deal-engine/src/securex/settlement.ts services/deal-engine/src/securex/settlement.test.ts services/deal-engine/src/securex/runtime.ts services/deal-engine/src/server.ts
git commit -m "An accepted loan is paid in from SettlX's lender wallet (SECUREX_LENDER_KEY, never the hot wallet's key) to the buyer's deal address inside the funding, just before the balance is read, claimed once and written down before it is broadcast; everything that says what the buyer must bring counts the principal as coming, and a lender wallet too short to pay is refused at the buyer's approval with LOAN_LENDER_SHORT, audited and logged"
```

---

### Task 4: Repayments — by hand, from what the deal returns, by deposit, and the transfer to the lender

**Files:**
- Create: `services/deal-engine/src/loans/repay.ts`
- Create: `services/deal-engine/src/loans/transfers.ts`
- Modify: `services/deal-engine/src/loans/live.ts`
- Modify: `services/deal-engine/src/accounts/sweep.ts`, `services/deal-engine/src/accounts/sweep.test.ts`
- Modify: `services/deal-engine/src/rails/public-payouts.ts`, `services/deal-engine/src/rails/public-payouts.test.ts`
- Modify: `services/deal-engine/src/rails/runtime.ts` (`publicPayoutDeps`)
- Modify: `services/deal-engine/src/deal.repository.ts` (`publicReserveRows`)
- Modify: `services/deal-engine/src/server.ts` (bridge map check)
- Test: `services/deal-engine/src/loans/transfers.test.ts`

**Interfaces:**
- Consumes: Task 1 `autoRepayment`, `allocateRepayment`, `loanPosition`; Task 2 store helpers, `creditWithin`, `debitWithin`.
- Produces:
  - `repay.ts`: `repayFromAccount(i: { loanId; userId; amount: bigint; decimals: number; now?: Date }): Promise<LoanRepayment>`; `creditReturnRepayingLoan(e: Entry, decimals: number, now?: Date): Promise<boolean>`; `repayFromPublicReturn(dealId, collectRef, collected: bigint, now?): Promise<{ amount: bigint; loanId: string | null; fresh: boolean }>`; `recordDepositRepayment(c: { loanId; depositRef; net: bigint; mintTx: string | null }, now?): Promise<{ amount: bigint; excess: bigint }>`.
  - `transfers.ts`: `interface RepayTransferDeps`, `STALE_CLAIM_MS`, `settleRepaymentTransfers(d): Promise<number>`.
  - `live.ts`: `liveTransferDeps(log): RepayTransferDeps | null`.
  - `PublicPayoutDeps.loans?: { repayFromReturn(dealId, collectRef, amount): Promise<bigint>; collectRefsRepaid(dealId): Promise<string[]> }`.

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/loans/transfers.test.ts`:

```ts
import { settleRepaymentTransfers, STALE_CLAIM_MS, type RepayTransferDeps } from './transfers';
import type { LoanRepayment } from './types';

const T = 1_800_000_000_000;
function row(over: Partial<LoanRepayment> = {}): LoanRepayment {
  return {
    id: 'r1', loanId: 'l1', amount: 480n, interestPart: 3n, principalPart: 477n, excess: 0n, source: 'DEAL_RETURN', ref: 'loan:x',
    transfer: 'QUEUED', tx: null, txNonce: null, claim: null, claimedAt: null, createdAt: new Date(T), ...over,
  };
}
function world(rows: LoanRepayment[], opts: { send?: 'ok' | 'before' | 'after'; standing?: 'MINED' | 'PENDING' | 'FAILED' } = {}) {
  const log: string[] = [];
  const d: RepayTransferDeps = {
    pending: async () => rows,
    claim: async (id) => { log.push(`claim ${id}`); return 'c1'; },
    record: async (id, claim, s) => { log.push(`record ${id} ${claim} ${s.tx}`); },
    done: async (id) => { log.push(`done ${id}`); },
    requeue: async (id) => { log.push(`requeue ${id}`); },
    standing: async () => opts.standing ?? 'MINED',
    send: async (amount, record) => {
      if (opts.send === 'before') throw new Error('refused');
      await record({ tx: '0xt', nonce: 3 });
      if (opts.send === 'after') throw new Error('no receipt');
      log.push(`sent ${amount}`);
      return '0xt';
    },
    now: () => T + STALE_CLAIM_MS + 1,
    log: () => {},
  };
  return { d, log };
}

describe("the hot wallet's transfers to the lender wallet", () => {
  it('claims a queued repayment, writes its transfer down, sends it, and marks it done', async () => {
    const w = world([row()]);
    expect(await settleRepaymentTransfers(w.d)).toBe(1);
    expect(w.log).toEqual(['claim r1', 'record r1 c1 0xt', 'sent 480', 'done r1']);
  });
  it('queues it again when nothing was broadcast', async () => {
    const w = world([row()], { send: 'before' });
    expect(await settleRepaymentTransfers(w.d)).toBe(0);
    expect(w.log).toEqual(['claim r1', 'requeue r1']);
  });
  it('leaves it SENDING when it was written down and its outcome is unknown', async () => {
    const w = world([row()], { send: 'after' });
    await settleRepaymentTransfers(w.d);
    expect(w.log).toEqual(['claim r1', 'record r1 c1 0xt']);
  });
  it('settles a SENDING one from the chain: mined is done, failed is queued again, pending waits', async () => {
    const sending = row({ transfer: 'SENDING', tx: '0xt', txNonce: 3, claim: 'c1', claimedAt: new Date(T) });
    expect((await (async () => { const w = world([sending], { standing: 'MINED' }); await settleRepaymentTransfers(w.d); return w.log; })())).toEqual(['done r1']);
    expect((await (async () => { const w = world([sending], { standing: 'FAILED' }); await settleRepaymentTransfers(w.d); return w.log; })())).toEqual(['requeue r1']);
    expect((await (async () => { const w = world([sending], { standing: 'PENDING' }); await settleRepaymentTransfers(w.d); return w.log; })())).toEqual([]);
  });
  it('frees a claim that never wrote a transfer down once it is stale', async () => {
    const w = world([row({ transfer: 'SENDING', claim: 'c0', claimedAt: new Date(T) })]);
    await settleRepaymentTransfers(w.d);
    expect(w.log).toEqual(['requeue r1']);
  });
});
```

In `services/deal-engine/src/accounts/sweep.test.ts`, add next to the other `jest.mock` calls (before `import { accountsTick }`):

```ts
const viaLoan: Array<{ userId: string; kind: string; ref: string }> = [];
jest.mock('../loans/repay', () => ({
  creditReturnRepayingLoan: async (e: { userId: string; kind: string; ref: string }) => { viaLoan.push(e); credits.push(e); return true; },
}));
```

add `viaLoan.length = 0;` to the `beforeEach`, and the test:

```ts
  it("credits the buyer's returns through the loan path, so a financed deal repays SettlX first; the seller's never", async () => {
    balances.set('0xSecureBuyer', 300n);
    balances.set('0xSecureSeller', 700n);
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer'), key('sec', 'SECURE', '0xSecureSeller')]), 6, () => {});
    expect(viaLoan.map((c) => c.userId)).toEqual(['u-buyer']);
    expect(credits.map((c) => c.userId).sort()).toEqual(['u-buyer', 'u-seller']);
  });
```

In `services/deal-engine/src/rails/public-payouts.test.ts`, inside `describe('publicPayoutsTick', ...)` add:

```ts
  it("takes what a financed deal's buyer gets back for the loan first, and refunds only the rest", async () => {
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900n }, 'Funded');
    const repaid: Array<[string, string, bigint]> = [];
    w.deps.loans = {
      repayFromReturn: async (dealId, ref, amount) => { repaid.push([dealId, ref, amount]); return 600n; },
      collectRefsRepaid: async () => [],
    };
    await publicPayoutsTick(w.deps);
    expect(repaid).toHaveLength(1);
    expect(repaid[0][2]).toBe(900n);
    expect(w.rows.map((r) => [r.purpose, r.gross, r.collectRef])).toEqual([['PUBLIC_REFUND', '300', repaid[0][1]]]);
  });

  it('writes no refund row when the whole return went to the loan, and does not try again', async () => {
    // 'Funded' keeps the deal's keys open, so the second pass reads the collection again.
    const w = world([key(), buyerKey()], { '0xBuyerAddr': 900n }, 'Funded');
    const fully = new Set<string>();
    let calls = 0;
    w.deps.loans = {
      repayFromReturn: async (_d, ref) => { calls++; fully.add(ref); return 900n; },
      collectRefsRepaid: async () => [...fully],
    };
    await publicPayoutsTick(w.deps);
    await publicPayoutsTick(w.deps);
    expect(w.rows).toEqual([]);
    expect(calls).toBe(1);
  });

  it("never sends a seller's payout to the loan", async () => {
    const w = world([key(), buyerKey()], { '0xSellerAddr': 1_000n });
    const repaid: string[] = [];
    w.deps.loans = { repayFromReturn: async (_d, ref) => { repaid.push(ref); return 0n; }, collectRefsRepaid: async () => [] };
    await publicPayoutsTick(w.deps);
    expect(repaid).toEqual([]);
    expect(w.rows.map((r) => r.purpose)).toEqual(['PUBLIC_PAYOUT']);
  });
```

(The `world(keys, balances, escrowState)` harness in that file already exists; `'Funded'` makes the buyer address collectable and keeps the keys open.)

- [ ] **Step 2: Run them to see them fail**

Run: `cd services/deal-engine && npx jest src/loans/transfers.test.ts src/accounts/sweep.test.ts src/rails/public-payouts.test.ts`
Expected: FAIL — `Cannot find module './transfers'`; sweep: `viaLoan` empty; public payouts: refund gross `'900'`.

- [ ] **Step 3: Write `loans/repay.ts`**

```ts
import { randomUUID } from 'node:crypto';
import { ethers } from 'ethers';
import { db } from '../db/client';
import { creditWithin, debitWithin, type Entry } from '../accounts/ledger';
import { displayToBase } from '../securex/actions';
import { allocateRepayment, autoRepayment, loanPosition } from './interest';
import { LoanRefused } from './refusals';
import { closeLoanIn, insertRepayment, loanForUpdate, repaymentByRef, repaymentsIn } from './store';
import { LOAN_STATUSES, OUTSTANDING, isStatus, type LoanRepayment } from './types';

/**
 * Repaying a deal loan (spec §2.6). Each runs in one database transaction with
 * the loan's row locked, so two repayments of one loan are taken one after the
 * other against what is owed at that moment. The money reaches the lender
 * wallet afterwards (loans/transfers.ts), except a deposit, minted to it.
 */

/** The secure buyer repays from their account: LOAN_REPAY (ref = the repayment's id), then the transfer is queued. */
export async function repayFromAccount(i: { loanId: string; userId: string; amount: bigint; decimals: number; now?: Date }): Promise<LoanRepayment> {
  const now = i.now ?? new Date();
  return db.transaction(async (tx) => {
    const loan = await loanForUpdate(tx, { id: i.loanId }, OUTSTANDING);
    if (!loan || loan.borrowerId !== i.userId) throw new LoanRefused(409, { error: 'this loan has nothing to repay' });
    const parts = allocateRepayment(loanPosition(loan, await repaymentsIn(tx, loan.id), now), i.amount);
    const id = randomUUID();
    await debitWithin(tx, { userId: i.userId, kind: 'LOAN_REPAY', amount: ethers.formatUnits(i.amount, i.decimals), ref: id, dealId: loan.dealId });
    const row = await insertRepayment(tx, {
      id, loanId: loan.id, amount: i.amount, interestPart: parts.interestPart, principalPart: parts.principalPart, excess: 0n,
      source: 'ACCOUNT', ref: `account:${id}`, transfer: 'QUEUED', tx: null, at: now,
    });
    if (parts.closes) await closeLoanIn(tx, loan.id, now);
    return row;
  });
}

/**
 * A DEAL_RETURN credit to a secure party (accounts/sweep.ts), with the loan
 * repaid first when it is the borrower's money coming back from the financed
 * deal: the credit, LOAN_REPAY for the smaller of it and what is owed (ref
 * loan:<collect ref>), and the repayment row, in one transaction. False when
 * the credit was already recorded (nothing else is done then either).
 */
export async function creditReturnRepayingLoan(e: Entry, decimals: number, now = new Date()): Promise<boolean> {
  return db.transaction(async (tx) => {
    if (!(await creditWithin(tx, e))) return false;
    if (!e.dealId) return true;
    const loan = await loanForUpdate(tx, { dealId: e.dealId }, OUTSTANDING);
    if (!loan || loan.borrowerId !== e.userId) return true;
    const credited = displayToBase(e.amount, decimals);
    const plan = autoRepayment(loanPosition(loan, await repaymentsIn(tx, loan.id), now), credited);
    if (!plan) return true;
    const ref = `loan:${e.ref}`;
    await debitWithin(tx, {
      userId: e.userId, kind: 'LOAN_REPAY', amount: ethers.formatUnits(plan.amount, decimals), ref, dealId: e.dealId, tx: e.tx ?? null,
    });
    await insertRepayment(tx, {
      loanId: loan.id, amount: plan.amount, interestPart: plan.interestPart, principalPart: plan.principalPart,
      excess: credited - plan.amount, source: 'DEAL_RETURN', ref, transfer: 'QUEUED', tx: e.tx ?? null, at: now,
    });
    if (plan.closes) await closeLoanIn(tx, loan.id, now);
    return true;
  });
}

/**
 * A public buyer's money collected from their deal address (rails/public-payouts.ts):
 * what is owed goes to the lender, once per collection (ref loan:<collect ref>);
 * the caller refunds the rest. A collection already recorded answers what it took then.
 */
export async function repayFromPublicReturn(
  dealId: string, collectRef: string, collected: bigint, now = new Date(),
): Promise<{ amount: bigint; loanId: string | null; fresh: boolean }> {
  return db.transaction(async (tx) => {
    const ref = `loan:${collectRef}`;
    const done = await repaymentByRef(tx, ref);
    if (done) return { amount: done.amount, loanId: done.loanId, fresh: false };
    const loan = await loanForUpdate(tx, { dealId }, OUTSTANDING);
    if (!loan) return { amount: 0n, loanId: null, fresh: false };
    const plan = autoRepayment(loanPosition(loan, await repaymentsIn(tx, loan.id), now), collected);
    if (!plan) return { amount: 0n, loanId: loan.id, fresh: false };
    await insertRepayment(tx, {
      loanId: loan.id, amount: plan.amount, interestPart: plan.interestPart, principalPart: plan.principalPart,
      excess: collected - plan.amount, source: 'PUBLIC_RETURN', ref, transfer: 'QUEUED', tx: null, at: now,
    });
    if (plan.closes) await closeLoanIn(tx, loan.id, now);
    return { amount: plan.amount, loanId: loan.id, fresh: true };
  });
}

/**
 * A deposit minted to the lender wallet for a loan: recorded once (ref
 * deposit:<deposit ref>), capped at what is owed when it lands; the rest is
 * its excess, for an operator to return. Nothing to transfer: it is there.
 */
export async function recordDepositRepayment(
  c: { loanId: string; depositRef: string; net: bigint; mintTx: string | null }, now = new Date(),
): Promise<{ amount: bigint; excess: bigint }> {
  return db.transaction(async (tx) => {
    const ref = `deposit:${c.depositRef}`;
    const loan = await loanForUpdate(tx, { id: c.loanId }, LOAN_STATUSES);
    if (!loan) throw new Error(`deposit ${c.depositRef} repays loan ${c.loanId}, which does not exist`);
    const done = await repaymentByRef(tx, ref);
    if (done) return { amount: done.amount, excess: done.excess };
    const plan = isStatus(loan.status, OUTSTANDING) ? autoRepayment(loanPosition(loan, await repaymentsIn(tx, loan.id), now), c.net) : null;
    const amount = plan?.amount ?? 0n;
    await insertRepayment(tx, {
      loanId: loan.id, amount, interestPart: plan?.interestPart ?? 0n, principalPart: plan?.principalPart ?? 0n,
      excess: c.net - amount, source: 'DEPOSIT', ref, transfer: 'NONE', tx: c.mintTx, at: now,
    });
    if (plan?.closes) await closeLoanIn(tx, loan.id, now);
    return { amount, excess: c.net - amount };
  });
}
```

- [ ] **Step 4: Write `loans/transfers.ts`**

```ts
import type { LoanRepayment } from './types';

/** A claim that never wrote its transfer down is free again after this: nothing was broadcast. */
export const STALE_CLAIM_MS = 5 * 60_000;

type Sent = { tx: string; nonce: number };

export interface RepayTransferDeps {
  /** Repayments whose transfer is QUEUED or SENDING, oldest first. */
  pending(): Promise<LoanRepayment[]>;
  /** QUEUED -> SENDING; the claim token, or null when someone else has it. */
  claim(id: string): Promise<string | null>;
  record(id: string, claim: string, s: Sent): Promise<void>;
  done(id: string): Promise<void>;
  requeue(id: string): Promise<void>;
  /** transferStanding on the hot wallet. */
  standing(s: Sent): Promise<'MINED' | 'PENDING' | 'FAILED'>;
  /** transferFromHotRecorded from the hot wallet to the lender wallet: `record` runs before the broadcast. */
  send(amount: bigint, record: (s: Sent) => Promise<void>): Promise<string>;
  now(): number;
  log(msg: string, detail?: unknown): void;
}

/**
 * Move each repayment taken out of an account or a collection from the hot
 * wallet to the lender wallet, once: claimed, written down before it is
 * broadcast, then settled from the chain on later passes if its outcome was
 * not seen. Every pass of the rails loop.
 */
export async function settleRepaymentTransfers(d: RepayTransferDeps): Promise<number> {
  let done = 0;
  for (const r of await d.pending()) {
    try {
      if (r.transfer === 'SENDING') {
        if (!r.tx || r.txNonce == null) {
          if (!r.claimedAt || d.now() - r.claimedAt.getTime() >= STALE_CLAIM_MS) await d.requeue(r.id);
          continue;
        }
        const standing = await d.standing({ tx: r.tx, nonce: r.txNonce });
        if (standing === 'MINED') { await d.done(r.id); done++; } else if (standing === 'FAILED') await d.requeue(r.id);
        continue;
      }
      const claim = await d.claim(r.id);
      if (!claim) continue;
      let recorded = false;
      try {
        await d.send(r.amount, async (s) => { await d.record(r.id, claim, s); recorded = true; });
      } catch (e) {
        if (!recorded) await d.requeue(r.id);
        d.log('a loan repayment could not reach the lender wallet yet; retried next pass', { repaymentId: r.id, error: String(e) });
        continue;
      }
      await d.done(r.id);
      done++;
    } catch (e) {
      d.log('loan repayment transfer failed', { repaymentId: r.id, error: String(e) });
    }
  }
  return done;
}
```

- [ ] **Step 5: Wire the transfers in `loans/live.ts`**

Add to `services/deal-engine/src/loans/live.ts`:

```ts
import { hotWallet } from '../accounts/hot-wallet';
import type { RepayTransferDeps } from './transfers';
import {
  claimRepaymentTransfer, finishRepaymentTransfer, recordRepaymentTransfer, repaymentsToTransfer, requeueRepaymentTransfer,
} from './store';

export function liveTransferDeps(log: (m: string, d?: unknown) => void): RepayTransferDeps | null {
  const hw = hotWallet();
  const lw = lenderWallet();
  if (!hw || !lw) return null;
  return {
    pending: () => repaymentsToTransfer(),
    claim: (id) => claimRepaymentTransfer(id),
    record: (id, claim, s) => recordRepaymentTransfer(id, claim, s),
    done: (id) => finishRepaymentTransfer(id),
    requeue: (id) => requeueRepaymentTransfer(id),
    standing: (s) => transferStanding(hw, s),
    send: (amount, record) => transferFromHotRecorded(hw, lw.address, amount, record),
    now: () => Date.now(),
    log,
  };
}
```

(merge the `hot-wallet` and `store` imports with the existing ones at the top of the file).

- [ ] **Step 6: The secure hook in `accountsTick`**

In `services/deal-engine/src/accounts/sweep.ts`:
- `import { creditReturnRepayingLoan } from '../loans/repay';`
- In `creditReturns`, the plain DEAL_RETURN credit for a deal address (after back-to-back, the branch that is NOT a linked sale's seller split; the buyer's key is never split) becomes:

```ts
          const entry = { userId: k.subject_id, kind: 'DEAL_RETURN' as const, amount: money(t.amount), ref: t.ref, dealId: k.deal_id, tx: t.tx };
          // The buyer's money coming back from a deal SettlX financed repays the loan first, in the same
          // transaction (loans/repay.ts). Only the borrower's credits from that deal count; the seller's never do.
          const credit$ = k.subject_id === k.buyer_id ? creditReturnRepayingLoan(entry, decimals) : credit(entry);
          if (await credit$) credited++;
```

- Add to the header comment, point 3: "A buyer's credit from a deal SettlX financed repays the loan first (LOAN_REPAY), in the same transaction (loans/repay.ts)."

- [ ] **Step 7: The public hook in `publicPayoutsTick`**

In `services/deal-engine/src/rails/public-payouts.ts`:
- Add to `PublicPayoutDeps`:

```ts
  /**
   * Deal loans (loans/repay.ts): money returning to a financed deal's buyer
   * repays SettlX first, the rest is refunded. Absent: no loans here.
   */
  loans?: {
    /** Repay from one collection, once (loan:<collectRef>); what it took, 0n when nothing. */
    repayFromReturn(dealId: string, collectRef: string, amount: bigint): Promise<bigint>;
    /** This deal's collections that went to the loan in full: they have no refund row. */
    collectRefsRepaid(dealId: string): Promise<string[]>;
  };
```

- In `recordCollected`, replace `const known = new Set(await repo.publicCollectRefs(dealId));` with:

```ts
        const known = new Set([...await repo.publicCollectRefs(dealId), ...(deps.loans ? await deps.loans.collectRefsRepaid(dealId) : [])]);
```

- In its `for (const t of fresh)` loop, after the `credited.has(t.ref)` block and before `const destination = destinationOf(p.party);`, add:

```ts
          // A financed deal's buyer repays SettlX first from what comes back (spec §2.6); only the rest is refunded.
          const toLoan = p.party === 'BUYER' && deps.loans ? await deps.loans.repayFromReturn(dealId, t.ref, t.amount) : 0n;
          const gross = t.amount - toLoan;
          if (gross <= 0n) { known.add(t.ref); continue; }
```

  and in the rest of that loop body use `gross` instead of `t.amount` for `deps.redemption(chain, destination, gross, t.ref)`, the row's `gross`, `fee` (`gross - withdrawNet(gross)`), `net` (`withdrawNet(gross)`), and the audit's `gross`. `collectRef` stays `t.ref`.

- In `services/deal-engine/src/rails/runtime.ts` `publicPayoutDeps`, add (imports: `repayFromPublicReturn` from `../loans/repay`, `collectRefsRepaid` from `../loans/store`):

```ts
    loans: {
      repayFromReturn: async (dealId, collectRef, amount) => {
        const r = await repayFromPublicReturn(dealId, collectRef, amount);
        if (r.fresh) {
          await repo.recordAudit(null, 'system', 'LOAN_REPAID', { loanId: r.loanId, dealId, source: 'PUBLIC_RETURN', amount: r.amount.toString() });
        }
        return r.amount;
      },
      collectRefsRepaid: (dealId) => collectRefsRepaid(dealId),
    },
```

- [ ] **Step 8: The public reserve counts the loan; the bridge map counts what is on its way to the lender**

In `services/deal-engine/src/deal.repository.ts` `publicReserveRows`, change the `credited` and `public_rows` sub-selects to:

```sql
        (COALESCE((SELECT SUM(c.net::numeric) FROM rail_deposit_credits c JOIN deposit_intents i ON i.id = c.intent_id
          WHERE i.deal_id = d.id AND i.network = d.chain), 0)
          + COALESCE((SELECT SUM(l.principal::numeric) FROM deal_loans l
              WHERE l.deal_id = d.id AND l.disburse_tx IS NOT NULL AND l.status IN ('DISBURSED', 'OVERDUE', 'REPAID', 'WRITTEN_OFF')), 0))::text AS credited,
        (COALESCE((SELECT SUM(w.gross::numeric) FROM securex_withdrawals w
          WHERE w.deal_id = d.id AND w.purpose IN ('PUBLIC_PAYOUT', 'PUBLIC_REFUND')
            AND w.status <> 'FAILED'), 0)
          + COALESCE((SELECT SUM(r.amount::numeric) FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
              WHERE l.deal_id = d.id AND r.source = 'PUBLIC_RETURN'), 0))::text AS public_rows
```

and add to its doc comment: "A SettlX loan paid into the deal counts as funding, and what its buyer's returns repaid to the lender as paid out (deal loans): the chain keeps what the deal will pay out there."

In `services/deal-engine/src/server.ts`, in the bridge map route (`hotWalletEqualsAccounts`): import `loanTransfersInFlight` from `./loans/store` and `lenderWallet` from `./loans/lender-wallet`; after `const publicInFlight = await repo.publicPayoutsInHotWallet();` add:

```ts
  // Loan repayments taken from accounts or collections, not yet moved to the lender wallet (loans/transfers.ts).
  const loansInFlight = await loanTransfersInFlight();
  const lw = lenderWallet();
```

then add `loanRepaymentsInHotWallet: f(loansInFlight),` and `...(lw ? { lenderWallet: { address: lw.address, balance: f(await hotBalance(lw)) } } : {}),` to the `securex` object, and change the checks to:

```ts
      hotWalletEqualsAccounts: inHot === accounts + publicInFlight + loansInFlight,
      hotWalletMinusAccounts: f(inHot - accounts - publicInFlight - loansInFlight),
```

- [ ] **Step 9: Run the tests**

Run: `cd services/deal-engine && npx jest src/loans src/accounts src/rails`
Expected: PASS.

- [ ] **Step 10: Typecheck and commit**

```bash
cd services/deal-engine && npx tsc --noEmit -p . && cd ../..
git add services/deal-engine/src/loans/repay.ts services/deal-engine/src/loans/transfers.ts services/deal-engine/src/loans/transfers.test.ts services/deal-engine/src/loans/live.ts services/deal-engine/src/accounts/sweep.ts services/deal-engine/src/accounts/sweep.test.ts services/deal-engine/src/rails/public-payouts.ts services/deal-engine/src/rails/public-payouts.test.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/server.ts
git commit -m "Loans are repaid: by the secure buyer from their account, automatically from what the financed deal returns to its buyer (a secure credit is debited LOAN_REPAY in the same transaction, a public refund goes to the lender first and only the rest to the buyer's wallet), and by deposit minted to the lender wallet; each repayment pays interest first, never more than is owed, and is moved from the hot wallet to the lender wallet once, written down before it is broadcast; the bridge map and the public reserve count it"
```

---

### Task 5: The loans pass, erasure and the compliance record

**Files:**
- Create: `services/deal-engine/src/loans/tick.ts`
- Modify: `services/deal-engine/src/loans/live.ts`
- Modify: `services/deal-engine/src/rails/runtime.ts` (`railsTick`)
- Modify: `services/deal-engine/src/rails/eraser.ts`, `services/deal-engine/src/rails/eraser.test.ts`
- Modify: `services/deal-engine/src/deal.repository.ts` (`inspectionsAndTopUpsOf` as renamed by back-to-back, `eraseDeal`)
- Modify: `services/deal-engine/src/compliance/record.ts`
- Test: `services/deal-engine/src/loans/tick.test.ts`

**Interfaces:**
- Consumes: Task 2 store, Task 4 `recordDepositRepayment`, `settleRepaymentTransfers`, `liveTransferDeps`.
- Produces:
  - `tick.ts`: `OVERDUE_EVERY_MS`, `overdueClock`, `interface LoansTickDeps`, `markOverdueLoans(d): Promise<number>`, `loansTick(d, clock?): Promise<{ overdue; cancelled; deposits; transferred }>`.
  - `live.ts`: `liveLoansTickDeps(repo, log): LoansTickDeps`.
  - Eraser input gains `loans?: Array<{ status: string }>`.

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/loans/tick.test.ts`:

```ts
import { loansTick, markOverdueLoans, OVERDUE_EVERY_MS, type LoansTickDeps } from './tick';
import type { DealLoan } from './types';

const NOW = new Date('2026-12-31T00:00:00Z');
const l = (id: string, over: Partial<DealLoan> = {}) => ({ id, dealId: `d-${id}`, dueAt: new Date('2026-12-30T00:00:00Z'), ...over }) as DealLoan;

function world(over: Partial<LoansTickDeps> = {}) {
  const audits: Array<[string, Record<string, unknown>]> = [];
  let overdueRuns = 0;
  const d: LoansTickDeps = {
    markOverdue: async () => { overdueRuns++; return [l('a')]; },
    cancelStale: async () => [],
    unrecordedDeposits: async () => [],
    recordDeposit: async () => ({ amount: 0n, excess: 0n }),
    transfers: null,
    audit: async (type, payload) => { audits.push([type, payload]); },
    now: () => NOW,
    log: () => {},
    ...over,
  };
  return { d, audits, runs: () => overdueRuns };
}

describe('the loans pass', () => {
  it('marks loans past their due date overdue, at most once an hour, and audits each', async () => {
    const w = world();
    const clock = { last: 0 };
    await loansTick(w.d, clock);
    await loansTick(w.d, clock);
    expect(w.runs()).toBe(1);
    expect(w.audits).toEqual([['LOAN_OVERDUE', { loanId: 'a', dealId: 'd-a', dueAt: '2026-12-30T00:00:00.000Z' }]]);
    clock.last = NOW.getTime() - OVERDUE_EVERY_MS;
    await loansTick(w.d, clock);
    expect(w.runs()).toBe(2);
  });

  it('the operator queue can run the overdue mark at once', async () => {
    const w = world();
    expect(await markOverdueLoans(w.d)).toBe(1);
  });

  it('audits loans their deal left behind', async () => {
    const w = world({ markOverdue: async () => [], cancelStale: async () => [l('c')] });
    await loansTick(w.d, { last: 0 });
    expect(w.audits.map((a) => a[0])).toEqual(['LOAN_CANCELLED']);
  });

  it('records a deposit made to the lender and flags what it brought beyond the loan', async () => {
    const w = world({
      markOverdue: async () => [],
      unrecordedDeposits: async () => [{ loanId: 'l1', depositRef: 'dep1', net: 1_000n, mintTx: '0xm' }],
      recordDeposit: async () => ({ amount: 990n, excess: 10n }),
    });
    const r = await loansTick(w.d, { last: 0 });
    expect(r.deposits).toBe(1);
    expect(w.audits).toEqual([
      ['LOAN_REPAID', { loanId: 'l1', source: 'DEPOSIT', amount: '990' }],
      ['LOAN_DEPOSIT_EXCESS', { loanId: 'l1', depositRef: 'dep1', excess: '10' }],
    ]);
  });
});
```

In `services/deal-engine/src/rails/eraser.test.ts`, add (use the guard function's post-back-to-back name, `owedBeforeErase`, and the input shape it has then, adding `loans`):

```ts
describe('a deal with a loan', () => {
  const nothing = { orders: [], topUps: [] };
  it('waits while a loan is accepted and not paid in yet', () => {
    expect(owedBeforeErase({ ...nothing, loans: [{ status: 'ACCEPTED' }] } as any)).toBe('a loan on the deal is accepted and not paid in yet');
  });
  it('does not wait on a loan paid in, repaid, or never taken', () => {
    for (const status of ['DISBURSED', 'OVERDUE', 'REPAID', 'WRITTEN_OFF', 'DECLINED', 'CANCELLED']) {
      expect(owedBeforeErase({ ...nothing, loans: [{ status }] } as any)).toBeNull();
    }
  });
});
```

(if back-to-back added more required fields to the input, include them as empty arrays in `nothing`).

- [ ] **Step 2: Run them to see them fail**

Run: `cd services/deal-engine && npx jest src/loans/tick.test.ts src/rails/eraser.test.ts`
Expected: FAIL — `Cannot find module './tick'`; eraser returns null for ACCEPTED.

- [ ] **Step 3: Write `loans/tick.ts`**

```ts
import { settleRepaymentTransfers, type RepayTransferDeps } from './transfers';
import type { DealLoan } from './types';

export const OVERDUE_EVERY_MS = 3_600_000;
/** When the overdue mark last ran in this process (hourly, spec §2.7). */
export const overdueClock = { last: 0 };

type Deposit = { loanId: string; depositRef: string; net: bigint; mintTx: string | null };

export interface LoansTickDeps {
  markOverdue(now: Date): Promise<DealLoan[]>;
  cancelStale(now: Date): Promise<DealLoan[]>;
  unrecordedDeposits(): Promise<Deposit[]>;
  recordDeposit(c: Deposit, now: Date): Promise<{ amount: bigint; excess: bigint }>;
  /** Null when there is no hot wallet or no lender wallet. */
  transfers: RepayTransferDeps | null;
  audit(type: string, payload: Record<string, unknown>): Promise<void>;
  now(): Date;
  log(msg: string, detail?: unknown): void;
}

/** DISBURSED loans past their due date become OVERDUE, each audited. Also run by the operator's loan queue. */
export async function markOverdueLoans(d: Pick<LoansTickDeps, 'markOverdue' | 'audit' | 'now'>): Promise<number> {
  const loans = await d.markOverdue(d.now());
  for (const l of loans) await d.audit('LOAN_OVERDUE', { loanId: l.id, dealId: l.dealId, dueAt: l.dueAt?.toISOString() ?? null });
  return loans.length;
}

/**
 * One pass, from railsTick every 15 s: the overdue mark (hourly), loans their
 * deal left behind, deposits minted to the lender, and the hot wallet's
 * transfers to the lender.
 */
export async function loansTick(d: LoansTickDeps, clock = overdueClock) {
  const now = d.now();
  let overdue = 0;
  if (now.getTime() - clock.last >= OVERDUE_EVERY_MS) {
    overdue = await markOverdueLoans(d);
    clock.last = now.getTime();
  }
  const cancelled = await d.cancelStale(now);
  for (const l of cancelled) await d.audit('LOAN_CANCELLED', { loanId: l.id, dealId: l.dealId, reason: 'the deal moved on without it' });
  let deposits = 0;
  for (const c of await d.unrecordedDeposits()) {
    const r = await d.recordDeposit(c, now);
    deposits++;
    if (r.amount > 0n) await d.audit('LOAN_REPAID', { loanId: c.loanId, source: 'DEPOSIT', amount: r.amount.toString() });
    if (r.excess > 0n) await d.audit('LOAN_DEPOSIT_EXCESS', { loanId: c.loanId, depositRef: c.depositRef, excess: r.excess.toString() });
  }
  const transferred = d.transfers ? await settleRepaymentTransfers(d.transfers) : 0;
  if (overdue || cancelled.length || deposits || transferred) d.log('loans pass', { overdue, cancelled: cancelled.length, deposits, transferred });
  return { overdue, cancelled: cancelled.length, deposits, transferred };
}
```

- [ ] **Step 4: Live wiring and `railsTick`**

Add to `services/deal-engine/src/loans/live.ts`:

```ts
import type { LoansTickDeps } from './tick';
import { recordDepositRepayment } from './repay';
import { unrecordedLoanDeposits } from './store';

export function liveLoansTickDeps(repo: Audit, log: (m: string, d?: unknown) => void): LoansTickDeps {
  return {
    markOverdue: (now) => loanStore.markOverdue(now),
    cancelStale: () => loanStore.cancelStale(),
    unrecordedDeposits: () => unrecordedLoanDeposits(),
    recordDeposit: (c, now) => recordDepositRepayment(c, now),
    transfers: liveTransferDeps(log),
    audit: loanAudit(repo),
    now: () => new Date(),
    log,
  };
}
```

In `services/deal-engine/src/rails/runtime.ts` `railsTick`, after the public payouts line, add (import `loansTick` from `../loans/tick`, `liveLoansTickDeps` from `../loans/live`):

```ts
  // Deal loans: overdue loans (hourly), deposits minted to the lender wallet, repayments moved from the hot wallet to it.
  try { await loansTick(liveLoansTickDeps(repo, log)); } catch (e) { log('loans pass failed', String(e)); }
```

- [ ] **Step 5: The eraser waits on an accepted loan; erasure keeps the loans**

In `services/deal-engine/src/rails/eraser.ts`:
- Add `loans?: Array<{ status: string }>;` to the guard's input interface (back-to-back's renamed `InspectionsAndTopUps`).
- In `owedBeforeErase`, first line:

```ts
  // A disbursement claimed between the eraser's look and the erase would lose track of its deal address (deal loans §4).
  if ((x.loans ?? []).some((l) => l.status === 'ACCEPTED')) return 'a loan on the deal is accepted and not paid in yet';
```

- Add to the file's header comment: "A deal loan does not block erasure once paid in: the loan and its repayments are SettlX's receivable and stay, pointing at the blanked deal row."

In `services/deal-engine/src/deal.repository.ts`:
- In the repository method feeding the guard (`inspectionsAndTopUpsOf`, or back-to-back's rename of it), add `db.select({ status: schema.dealLoans.status }).from(schema.dealLoans).where(eq(schema.dealLoans.dealId, dealId))` to its `Promise.all` and return it as `loans`.
- In `eraseDeal`'s transaction, where it reads the orders and top-ups on the locked row, also read `const loans = await tx.select({ status: schema.dealLoans.status }).from(schema.dealLoans).where(eq(schema.dealLoans.dealId, dealId));` and pass `loans` to the guard call.
- Add to `eraseDeal`'s doc comment under "What stays": "its loan (deal_loans, loan_repayments): SettlX's receivable, kept pointing at the blanked row (deal loans §4)." Do NOT delete either table's rows.

- [ ] **Step 6: The compliance record carries the loan**

In `services/deal-engine/src/compliance/record.ts`:
- `import { loanStore } from '../loans/store';`
- In `complianceSnapshot`, before `return {`, add:

```ts
  // A SettlX loan on the deal and every repayment (deal loans §4): the loan outlives the deal's erasure.
  const loans = await Promise.all((await loanStore.allOfDeal(dealId)).map(async (l) => ({
    id: l.id, borrowerId: l.borrowerId, status: l.status,
    requestedAmount: money(l.requestedAmount.toString()), principal: l.principal == null ? null : money(l.principal.toString()),
    aprBps: l.aprBps, termDays: l.termDays, requestedAt: l.requestedAt, offeredAt: l.offeredAt, offeredBy: l.offeredBy,
    acceptedAt: l.acceptedAt, disbursedAt: l.disbursedAt, dueAt: l.dueAt, closedAt: l.closedAt, disburseTx: l.disburseTx,
    repayments: (await loanStore.repayments(l.id)).map((r) => ({
      amount: money(r.amount.toString()), interestPart: money(r.interestPart.toString()), principalPart: money(r.principalPart.toString()),
      excess: money(r.excess.toString()), source: r.source, ref: r.ref, tx: r.tx, at: r.createdAt,
    })),
  })));
```

  and add `loans,` to the returned object (after `transactions`).
- In `staleComplianceDeals`, add to the `OR` list:

```sql
        OR EXISTS (SELECT 1 FROM deal_loans l WHERE l.deal_id = d.id AND l.updated_at > c.updated_at)
        OR EXISTS (SELECT 1 FROM loan_repayments r JOIN deal_loans l ON l.id = r.loan_id
                   WHERE l.deal_id = d.id AND r.created_at > c.updated_at)
```

- [ ] **Step 7: Run the tests**

Run: `cd services/deal-engine && npx jest src/loans src/rails src/compliance src/inspections/order-machine.test.ts`
Expected: PASS.

- [ ] **Step 8: Typecheck and commit**

```bash
cd services/deal-engine && npx tsc --noEmit -p . && cd ../..
git add services/deal-engine/src/loans/tick.ts services/deal-engine/src/loans/tick.test.ts services/deal-engine/src/loans/live.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/rails/eraser.ts services/deal-engine/src/rails/eraser.test.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/compliance/record.ts
git commit -m "A loans pass runs with the rails: hourly it marks loans past their due date OVERDUE (audited), it cancels loans their deal left behind, records deposits minted to the lender wallet and flags what they brought beyond the loan, and moves repayments to the lender; the eraser waits while a deal's loan is accepted and not paid in, erasure keeps the loan and its repayments, and the compliance record carries them"
```

---

### Task 6: The loan routes, step-up operations and server wiring

**Files:**
- Create: `services/deal-engine/src/loans/view.ts`
- Create: `services/deal-engine/src/loans/routes.ts`
- Modify: `services/deal-engine/src/step-up.ts`, `services/deal-engine/src/step-up.test.ts`
- Modify: `services/deal-engine/src/server.ts` (register the routes; `GET /v1/deals/:id` loan fields)
- Modify: `services/deal-engine/src/error-code-coverage.test.ts`, `services/deal-engine/src/step-up-client-coverage.test.ts`
- Test: `services/deal-engine/src/loans/routes.test.ts`

**Interfaces:**
- Consumes: everything above.
- Produces:
  - `view.ts`: `loanView(loan: DealLoan, repayments: LoanRepayment[], now: Date, decimals: number, seesNote: boolean)` → JSON with display strings (fields listed in the code).
  - `routes.ts`: `interface LoanRouteDeps`, `registerLoanRoutes(app, deps)`. Routes:
    - `GET /v1/deals/:id/loan` → `{ enabled, canRequest, maxAmount, maxPct, maxTermDays, networks, devnet, loan, deposits }`
    - `POST /v1/deals/:id/loan {amount, termDays}` → 201 loan view
    - `POST /v1/deals/:id/loan/accept {principal, aprBps, termDays}` (step-up `loan-accept`)
    - `POST /v1/deals/:id/loan/cancel`
    - `POST /v1/loans/:id/repay {amount}` (step-up `loan-repay`)
    - `POST /v1/loans/:id/repay/deposit {network, amount?}`; `POST /v1/loans/:id/repay/deposit/:depositId/devnet-pay`
    - `GET /v1/admin/loans?status=A,B` → `{ loans: Array<view & { dealReference, borrowerName }> }`
    - `POST /v1/admin/loans/:id/offer {principal, aprBps, termDays, note?}` (step-up `loan-offer`), `/decline {note}` (`loan-decline`), `/write-off {note}` (`loan-write-off`)
    - `GET /v1/admin/lending`, `GET|PUT /v1/admin/lending/settings`, `POST /v1/admin/lending/devnet-fund {amount?}`
  - `StepUpOperation` gains the five loan ops.

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/loans/routes.test.ts`:

```ts
import Fastify from 'fastify';
import { AccountShortError } from '../accounts/ledger';
import { registerLoanRoutes, type LoanRouteDeps } from './routes';
import { LoanRefused } from './refusals';
import type { LoanStore } from './store';
import type { DealLoan, LoanStatus } from './types';

const DEAL = {
  id: '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90', state: 'PROPOSED', rail: 'CRYPTO', settlementChain: 'securex', privacy: 'SECURE',
  totalAmount: '1000.00', feeBps: 200, buyerId: 'buyer-1', sellerId: 'seller-1',
};
const BUYER = { role: 'CUSTOMER', userId: 'buyer-1', sub: 'c-1' };
const SELLER = { role: 'CUSTOMER', userId: 'seller-1', sub: 'c-2' };
const OPERATOR = { role: 'OPERATOR', institution: 'SETTLX', sub: '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91' };

function fakeStore() {
  const loans = new Map<string, DealLoan>();
  const store = {
    byId: async (id: string) => loans.get(id) ?? null,
    ofDeal: async (dealId: string) => [...loans.values()].find((l) => l.dealId === dealId && !['DECLINED', 'CANCELLED'].includes(l.status)) ?? null,
    hasOverdue: async () => false,
    isPurchaseDeal: async () => false,
    request: async (i: { dealId: string; borrowerId: string; requestedAmount: bigint; termDays: number }) => {
      if (await store.ofDeal(i.dealId)) throw new LoanRefused(409, { error: 'this deal already has a loan', code: 'LOAN_EXISTS' });
      const l: DealLoan = {
        id: `loan-${loans.size + 1}`, dealId: i.dealId, borrowerId: i.borrowerId, requestedAmount: i.requestedAmount, principal: null,
        aprBps: null, termDays: i.termDays, status: 'REQUESTED', requestedAt: new Date(), offeredAt: null, offeredBy: null, acceptedAt: null,
        disbursedAt: null, dueAt: null, closedAt: null, disburseTx: null, disburseNonce: null, note: null,
      };
      loans.set(l.id, l);
      return l;
    },
    transition: async (id: string, from: readonly LoanStatus[], patch: any, same?: { principal: bigint; aprBps: number; termDays: number }) => {
      const l = loans.get(id);
      if (!l || !from.includes(l.status)) return null;
      if (same && (l.principal !== same.principal || l.aprBps !== same.aprBps || l.termDays !== same.termDays)) return null;
      const next = { ...l, ...patch };
      loans.set(id, next);
      return next;
    },
    repayments: async () => [],
    list: async () => [...loans.values()],
    totals: async () => ({ outstandingPrincipal: 0n, interestEarned: 0n, acceptedPrincipal: 0n, depositExcess: 0n }),
  };
  return { store: store as unknown as LoanStore, loans };
}

function app(user: Record<string, unknown>, over: Partial<LoanRouteDeps> = {}) {
  const a = Fastify();
  const { store, loans } = fakeStore();
  const stepUps: unknown[] = [];
  const audits: string[] = [];
  registerLoanRoutes(a, {
    store,
    repo: {
      isKycApproved: async () => true,
      recordAudit: async (_d, _a, type) => { audits.push(type); },
      dealRefsFor: async () => ({}),
      partyNames: async () => ({}),
    },
    requireAuth: async (req: any) => { req.user = user; },
    requireSettlx: async (req: any, reply: any) => {
      req.user = user;
      if (user.role !== 'OPERATOR') reply.code(403).send({ error: 'forbidden' });
    },
    requireStepUp: async (_req, _reply, op) => { stepUps.push(op); return true; },
    loadDealForCaller: async () => DEAL,
    refusePublicAccount: async () => false,
    decimals: async () => 6,
    enabled: () => true,
    settings: { get: async () => ({ loanMaxPct: 8000, loanMaxTermDays: 365 }), set: async (_k, v) => ({ from: 8000, to: v }) },
    repayFromAccount: async () => { throw new Error('not in this test'); },
    markOverdue: async () => 0,
    lender: { address: () => '0xLender', balance: async () => 0n, devnetFund: async () => '0xfund' },
    isDevnet: async () => true,
    networks: () => ['ethereum-sepolia'],
    openRepayDeposit: async () => ({ status: 201, body: { id: 'dep-1' } }),
    devnetPayRepayDeposit: async () => ({ status: 200, body: { txHash: '0xpay' } }),
    loanDeposits: async () => [],
    ...over,
  });
  return { a, loans, stepUps, audits };
}

const post = (a: ReturnType<typeof Fastify>, url: string, payload: unknown = {}) => a.inject({ method: 'POST', url, payload: payload as any });

describe('asking for a loan', () => {
  it('is refused when lending is off', async () => {
    const { a } = app(BUYER, { enabled: () => false });
    const res = await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe('LENDING_DISABLED');
  });
  it('is for the buyer only', async () => {
    const { a } = app(SELLER);
    expect((await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 })).statusCode).toBe(403);
  });
  it('is refused above 80% of the price, and twice on one deal', async () => {
    const { a, audits } = app(BUYER);
    const big = await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '800.000001', termDays: 30 });
    expect(big.json().code).toBe('LOAN_TOO_LARGE');
    const ok = await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '500', termDays: 30 });
    expect(ok.statusCode).toBe(201);
    expect(ok.json()).toMatchObject({ status: 'REQUESTED', requestedAmount: '500.0', termDays: 30 });
    expect(audits).toEqual(['LOAN_REQUESTED']);
    expect((await post(a, `/v1/deals/${DEAL.id}/loan`, { amount: '100', termDays: 30 })).json().code).toBe('LOAN_EXISTS');
  });
  it('the seller cannot read it', async () => {
    const { a } = app(SELLER);
    expect((await a.inject({ method: 'GET', url: `/v1/deals/${DEAL.id}/loan` })).statusCode).toBe(403);
  });
});

/** A loan put straight into a test app's store. */
function seed(loans: Map<string, DealLoan>, over: Partial<DealLoan>): DealLoan {
  const l: DealLoan = {
    id: 'loan-1', dealId: DEAL.id, borrowerId: 'buyer-1', requestedAmount: 500_000_000n, principal: null, aprBps: null, termDays: 30,
    status: 'REQUESTED', requestedAt: new Date(), offeredAt: null, offeredBy: null, acceptedAt: null, disbursedAt: null, dueAt: null,
    closedAt: null, disburseTx: null, disburseNonce: null, note: null, ...over,
  };
  loans.set(l.id, l);
  return l;
}

describe('the offer and its acceptance', () => {
  it('an operator offers with step-up bound to the terms', async () => {
    const op = app(OPERATOR);
    seed(op.loans, {});
    const res = await post(op.a, '/v1/admin/loans/loan-1/offer', { principal: '400', aprBps: 1200, termDays: 30 });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'OFFERED', principal: '400.0', aprBps: 1200 });
    expect(op.stepUps).toEqual([{ op: 'loan-offer', loanId: 'loan-1', principal: '400.0', aprBps: 1200, termDays: 30 }]);
  });

  it('refuses an offer above what was asked', async () => {
    const op = app(OPERATOR);
    seed(op.loans, {});
    expect((await post(op.a, '/v1/admin/loans/loan-1/offer', { principal: '600', aprBps: 1200, termDays: 30 })).statusCode).toBe(400);
    expect(op.stepUps).toEqual([]);
  });

  it('the buyer accepts the terms they read, with step-up; changed terms are refused', async () => {
    const buyer = app(BUYER);
    seed(buyer.loans, { status: 'OFFERED', principal: 400_000_000n, aprBps: 1200 });
    const stale = await post(buyer.a, `/v1/deals/${DEAL.id}/loan/accept`, { principal: '500.0', aprBps: 1200, termDays: 30 });
    expect(stale.json().code).toBe('LOAN_OFFER_CHANGED');
    const ok = await post(buyer.a, `/v1/deals/${DEAL.id}/loan/accept`, { principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('ACCEPTED');
    expect(buyer.stepUps).toEqual([{ op: 'loan-accept', loanId: 'loan-1', principal: '400.0', aprBps: 1200, termDays: 30 }]);
  });

  it('a decline needs a note', async () => {
    const op = app(OPERATOR);
    seed(op.loans, {});
    expect((await post(op.a, '/v1/admin/loans/loan-1/decline', { note: '  ' })).statusCode).toBe(400);
    const res = await post(op.a, '/v1/admin/loans/loan-1/decline', { note: 'Not this corridor yet.' });
    expect(res.json().status).toBe('DECLINED');
    expect(op.stepUps).toEqual([{ op: 'loan-decline', loanId: 'loan-1' }]);
  });
});

describe('repaying by hand', () => {
  async function outstanding(repay: LoanRouteDeps['repayFromAccount']) {
    const b = app(BUYER, { repayFromAccount: repay });
    const loan = seed(b.loans, { status: 'DISBURSED', principal: 500_000_000n, aprBps: 1200, disbursedAt: new Date() });
    return { b, loan };
  }
  it('refuses more than is owed', async () => {
    const { b, loan } = await outstanding(async () => { throw new LoanRefused(409, { error: 'too much', code: 'LOAN_OVERPAY' }); });
    const res = await post(b.a, `/v1/loans/${loan.id}/repay`, { amount: '600' });
    expect(res.json().code).toBe('LOAN_OVERPAY');
    expect(b.stepUps).toEqual([{ op: 'loan-repay', loanId: loan.id, amount: '600.0' }]);
  });
  it('says when the account is short', async () => {
    const { b, loan } = await outstanding(async () => { throw new AccountShortError('1', '600'); });
    expect((await post(b.a, `/v1/loans/${loan.id}/repay`, { amount: '600' })).json().code).toBe('ACCOUNT_SHORT');
  });
});

describe('lending settings', () => {
  it('are bounded', async () => {
    const op = app(OPERATOR);
    expect((await op.a.inject({ method: 'PUT', url: '/v1/admin/lending/settings', payload: { key: 'loanMaxPct', value: 10_001 } })).statusCode).toBe(400);
    const ok = await op.a.inject({ method: 'PUT', url: '/v1/admin/lending/settings', payload: { key: 'loanMaxPct', value: 5000 } });
    expect(ok.statusCode).toBe(200);
    expect(op.audits).toEqual(['LENDING_SETTING_CHANGED']);
  });
});
```

In `services/deal-engine/src/step-up.test.ts`, add:

```ts
describe('the loan operations', () => {
  it('binds an offer and an acceptance to their terms, a repayment to its amount', () => {
    expect(parseStepUpOperation({ op: 'loan-offer', loanId: 'l1', principal: '400.0', aprBps: '1200', termDays: 30, extra: 1 }))
      .toEqual({ op: 'loan-offer', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(parseStepUpOperation({ op: 'loan-accept', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 }))
      .toEqual({ op: 'loan-accept', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 });
    expect(parseStepUpOperation({ op: 'loan-repay', loanId: 'l1', amount: '10.5' })).toEqual({ op: 'loan-repay', loanId: 'l1', amount: '10.5' });
    expect(parseStepUpOperation({ op: 'loan-decline', loanId: 'l1' })).toEqual({ op: 'loan-decline', loanId: 'l1' });
    expect(parseStepUpOperation({ op: 'loan-write-off', loanId: 'l1' })).toEqual({ op: 'loan-write-off', loanId: 'l1' });
    expect(stepUpAction({ op: 'loan-accept', loanId: 'l1', principal: '400.0', aprBps: 1200, termDays: 30 }))
      .not.toBe(stepUpAction({ op: 'loan-accept', loanId: 'l1', principal: '500.0', aprBps: 1200, termDays: 30 }));
  });
  it('refuses one missing its binding', () => {
    expect(parseStepUpOperation({ op: 'loan-repay', loanId: 'l1' })).toBeNull();
    expect(parseStepUpOperation({ op: 'loan-offer', loanId: 'l1', principal: '1' })).toBeNull();
  });
});
```

(`stepUpAction` and `parseStepUpOperation` are already imported in that file.)

- [ ] **Step 2: Run them to see them fail**

Run: `cd services/deal-engine && npx jest src/loans/routes.test.ts src/step-up.test.ts`
Expected: FAIL — `Cannot find module './routes'`; `parseStepUpOperation` returns null for `loan-*`.

- [ ] **Step 3: The step-up operations**

In `services/deal-engine/src/step-up.ts`, add to the `StepUpOperation` union (before the final `;`):

```ts
  /** SettlX offering a loan: bound to the terms it offers. */
  | { op: 'loan-offer'; loanId: string; principal: string; aprBps: number; termDays: number }
  | { op: 'loan-decline'; loanId: string }
  /** The buyer accepting an offer: bound to the terms they read, so an offer revised since cannot be accepted with it. */
  | { op: 'loan-accept'; loanId: string; principal: string; aprBps: number; termDays: number }
  /** Repaying from the account: the amount is the caller's. */
  | { op: 'loan-repay'; loanId: string; amount: string }
  | { op: 'loan-write-off'; loanId: string }
```

and to `parseStepUpOperation`'s switch (before `default`):

```ts
    case 'loan-offer':
    case 'loan-accept':
      return raw.loanId && raw.principal && Number.isInteger(Number(raw.aprBps)) && Number.isInteger(Number(raw.termDays))
        ? { op: raw.op, loanId: String(raw.loanId), principal: String(raw.principal), aprBps: Number(raw.aprBps), termDays: Number(raw.termDays) }
        : null;
    case 'loan-repay':
      return raw.loanId && raw.amount ? { op: 'loan-repay', loanId: String(raw.loanId), amount: String(raw.amount) } : null;
    case 'loan-decline':
    case 'loan-write-off':
      return raw.loanId ? { op: raw.op, loanId: String(raw.loanId) } : null;
```

(`Number.isInteger(Number(undefined))` is false, so a missing rate or term is refused.)

- [ ] **Step 4: Write `loans/view.ts`**

```ts
import { ethers } from 'ethers';
import { interestAtTerm, loanPosition } from './interest';
import type { DealLoan, LoanRepayment } from './types';

/** A loan as the buyer and SettlX see it: amounts in the token's display units, where it stands now. */
export function loanView(loan: DealLoan, repayments: LoanRepayment[], now: Date, decimals: number, seesNote: boolean) {
  const f = (v: bigint) => ethers.formatUnits(v, decimals);
  const pos = loanPosition(loan, repayments, now);
  return {
    id: loan.id, dealId: loan.dealId, borrowerId: loan.borrowerId, status: loan.status, currency: 'USDC',
    requestedAmount: f(loan.requestedAmount), principal: loan.principal == null ? null : f(loan.principal),
    aprBps: loan.aprBps, termDays: loan.termDays,
    interestAtTerm: loan.principal != null && loan.aprBps != null ? f(interestAtTerm(loan.principal, loan.aprBps, loan.termDays)) : null,
    requestedAt: loan.requestedAt, offeredAt: loan.offeredAt, acceptedAt: loan.acceptedAt, disbursedAt: loan.disbursedAt,
    dueAt: loan.dueAt, closedAt: loan.closedAt, disburseTx: loan.disburseTx,
    principalUnpaid: f(pos.principalUnpaid), interestUnpaid: f(pos.interestUnpaid), owed: f(pos.owed), interestPaid: f(pos.interestPaid),
    repayments: repayments.map((r) => ({
      id: r.id, amount: f(r.amount), interestPart: f(r.interestPart), principalPart: f(r.principalPart), excess: f(r.excess),
      source: r.source, transfer: r.transfer, tx: r.tx, createdAt: r.createdAt,
    })),
    note: seesNote ? loan.note : null,
  };
}
```

- [ ] **Step 5: Write `loans/routes.ts`**

```ts
import type { FastifyInstance } from 'fastify';
import { ethers } from 'ethers';
import { AccountShortError } from '../accounts/ledger';
import { amountsOf, displayToBase } from '../securex/actions';
import { LENDING_BOUNDS, LENDING_KEYS, validLendingSetting, type LendingKey } from '../settings';
import type { StepUpOperation } from '../step-up';
import { loanPosition, maxPrincipal } from './interest';
import { LoanRefused, offerRefusal, requestRefusal, type LendingSettings } from './refusals';
import type { LoanStore } from './store';
import { CANCELLABLE, FINANCEABLE_DEAL_STATES, LOAN_STATUSES, OUTSTANDING, isStatus, type DealLoan, type LoanRepayment, type LoanStatus } from './types';
import { loanView } from './view';

type Guard = (req: any, reply: any) => Promise<any>;
type Answer = { status: number; body: unknown };

/** What the loan routes take from server.ts and the loans module (spec §2, §3). */
export interface LoanRouteDeps {
  store: LoanStore;
  repo: {
    isKycApproved(userId: string): Promise<boolean>;
    recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<unknown>;
    dealRefsFor(ids: string[]): Promise<Record<string, string>>;
    partyNames(userIds: string[]): Promise<Record<string, string>>;
  };
  requireAuth: Guard;
  requireSettlx: Guard;
  requireStepUp: (req: any, reply: any, op: StepUpOperation) => Promise<boolean>;
  loadDealForCaller: (req: any, reply: any, dealId: string) => Promise<any | null>;
  /** Answers 403 ACCOUNT_SECURE_ONLY for a public customer and returns true. */
  refusePublicAccount: (req: any, reply: any) => Promise<boolean>;
  decimals: () => Promise<number>;
  /** A lender wallet is configured (loans/lender-wallet.ts). */
  enabled: () => boolean;
  settings: { get(): Promise<LendingSettings>; set(key: LendingKey, value: number, operatorId: string): Promise<{ from: number; to: number }> };
  repayFromAccount: (i: { loanId: string; userId: string; amount: bigint; decimals: number }) => Promise<LoanRepayment>;
  /** The overdue mark, run now (loans/tick.ts markOverdueLoans). */
  markOverdue: () => Promise<number>;
  lender: { address(): string | null; balance(): Promise<bigint>; devnetFund(amount: bigint): Promise<string> };
  isDevnet: () => Promise<boolean>;
  /** The rails a repayment deposit can be made on. */
  networks: () => string[];
  openRepayDeposit: (loan: DealLoan, userId: string, network: unknown, amount: bigint) => Promise<Answer>;
  devnetPayRepayDeposit: (loan: DealLoan, depositId: string) => Promise<Answer>;
  loanDeposits: (loanId: string) => Promise<unknown[]>;
  now?: () => Date;
}

const isSettlx = (u: any): boolean => u?.role === 'OPERATOR' && u?.institution === 'SETTLX';
const isBorrowerOf = (u: any, deal: { buyerId?: string | null }) => u?.role === 'CUSTOMER' && !!u.userId && u.userId === deal.buyerId;

function sendRefusal(reply: any, e: unknown) {
  if (e instanceof LoanRefused) return reply.code(e.status).send(e.body);
  if (e instanceof AccountShortError) return reply.code(409).send({ error: e.message, code: 'ACCOUNT_SHORT' });
  throw e;
}
const disabled = (reply: any) => reply.code(503).send({ error: 'lending is not available on this deployment', code: 'LENDING_DISABLED' });
const noteOf = (raw: unknown): string | null => {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s && s.length <= 1000 ? s : null;
};

export function registerLoanRoutes(app: FastifyInstance, d: LoanRouteDeps): void {
  const now = d.now ?? (() => new Date());
  const amountOf = (raw: unknown, decimals: number): bigint | null => {
    if (raw === undefined || raw === null || String(raw).trim() === '') return null;
    if (!/^\d{1,14}(\.\d{1,18})?$/.test(String(raw).trim())) return null;
    try { return displayToBase(String(raw), decimals); } catch { return null; }
  };
  const view = async (loan: DealLoan, decimals: number, operator: boolean) =>
    loanView(loan, await d.store.repayments(loan.id), now(), decimals, operator || loan.status === 'DECLINED');

  // ---- the buyer -------------------------------------------------------------

  app.get('/v1/deals/:id/loan', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    const operator = isSettlx(u);
    if (!operator && !isBorrowerOf(u, deal)) return reply.code(403).send({ error: 'a loan is between the buyer and SettlX' });
    const decimals = await d.decimals();
    const settings = await d.settings.get();
    const loan = await d.store.ofDeal(deal.id);
    const financeable = deal.rail !== 'FIAT' && deal.settlementChain === 'securex' && FINANCEABLE_DEAL_STATES.includes(deal.state);
    return reply.send({
      enabled: d.enabled(),
      canRequest: d.enabled() && !loan && financeable && !(await d.store.isPurchaseDeal(deal.id)),
      maxAmount: ethers.formatUnits(maxPrincipal(amountsOf(deal, decimals).total, settings.loanMaxPct), decimals),
      maxPct: settings.loanMaxPct, maxTermDays: settings.loanMaxTermDays,
      networks: d.networks(), devnet: await d.isDevnet(),
      loan: loan ? await view(loan, decimals, operator) : null,
      deposits: loan ? await d.loanDeposits(loan.id) : [],
    });
  });

  app.post('/v1/deals/:id/loan', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    if (!isBorrowerOf(u, deal)) return reply.code(403).send({ error: "only the deal's buyer can ask SettlX to finance it" });
    const b = (req.body as any) ?? {};
    const decimals = await d.decimals();
    const settings = await d.settings.get();
    const refusal = requestRefusal({
      deal, isPurchase: await d.store.isPurchaseDeal(deal.id), kycApproved: await d.repo.isKycApproved(u.userId),
      priceBase: amountsOf(deal, decimals).total, amount: amountOf(b.amount, decimals) ?? 0n, termDays: b.termDays,
      hasLiveLoan: !!(await d.store.ofDeal(deal.id)), hasOverdueLoan: await d.store.hasOverdue(u.userId), settings,
    });
    if (refusal) return sendRefusal(reply, refusal);
    try {
      const loan = await d.store.request({ dealId: deal.id, borrowerId: u.userId, requestedAmount: amountOf(b.amount, decimals)!, termDays: b.termDays });
      await d.repo.recordAudit(null, u.sub, 'LOAN_REQUESTED', { loanId: loan.id, dealId: deal.id, amount: loan.requestedAmount.toString(), termDays: loan.termDays });
      return reply.code(201).send(await view(loan, decimals, false));
    } catch (e) { return sendRefusal(reply, e); }
  });

  app.post('/v1/deals/:id/loan/accept', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    if (!isBorrowerOf(u, deal)) return reply.code(403).send({ error: "only the deal's buyer can accept SettlX's offer" });
    const loan = await d.store.ofDeal(deal.id);
    if (!loan || loan.status !== 'OFFERED' || loan.principal == null || loan.aprBps == null) {
      return reply.code(409).send({ error: 'there is no offer to accept on this deal' });
    }
    if (!FINANCEABLE_DEAL_STATES.includes(deal.state)) return reply.code(409).send({ error: 'the deal is funded already: the offer can no longer be accepted' });
    const decimals = await d.decimals();
    const terms = { principal: ethers.formatUnits(loan.principal, decimals), aprBps: loan.aprBps, termDays: loan.termDays };
    const b = (req.body as any) ?? {};
    const changed = { error: 'the offer changed since you read it: read it again', code: 'LOAN_OFFER_CHANGED' };
    if (String(b.principal) !== terms.principal || Number(b.aprBps) !== terms.aprBps || Number(b.termDays) !== terms.termDays) {
      return reply.code(409).send(changed);
    }
    if (!(await d.requireStepUp(req, reply, { op: 'loan-accept', loanId: loan.id, ...terms }))) return;
    const accepted = await d.store.transition(loan.id, ['OFFERED'], { status: 'ACCEPTED', acceptedAt: now() },
      { principal: loan.principal, aprBps: loan.aprBps, termDays: loan.termDays });
    if (!accepted) return reply.code(409).send(changed);
    await d.repo.recordAudit(null, u.sub, 'LOAN_ACCEPTED', { loanId: loan.id, dealId: deal.id, ...terms });
    return reply.send(await view(accepted, decimals, false));
  });

  app.post('/v1/deals/:id/loan/cancel', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const deal = await d.loadDealForCaller(req, reply, (req.params as any).id);
    if (!deal) return;
    if (!isBorrowerOf(u, deal)) return reply.code(403).send({ error: "only the deal's buyer can withdraw its loan" });
    const loan = await d.store.ofDeal(deal.id);
    if (!loan || !isStatus(loan.status, CANCELLABLE)) return reply.code(409).send({ error: 'this loan can no longer be withdrawn' });
    const cancelled = await d.store.transition(loan.id, CANCELLABLE, { status: 'CANCELLED', closedAt: now() });
    if (!cancelled) return reply.code(409).send({ error: 'this loan can no longer be withdrawn' });
    await d.repo.recordAudit(null, u.sub, 'LOAN_CANCELLED', { loanId: loan.id, dealId: deal.id, from: loan.status });
    return reply.send(await view(cancelled, await d.decimals(), false));
  });

  const borrowersLoan = async (req: any, reply: any): Promise<DealLoan | null> => {
    const u = req.user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan || u?.role !== 'CUSTOMER' || loan.borrowerId !== u.userId) { reply.code(404).send({ error: 'no such loan' }); return null; }
    if (!isStatus(loan.status, OUTSTANDING)) { reply.code(409).send({ error: 'this loan has nothing to repay' }); return null; }
    return loan;
  };

  app.post('/v1/loans/:id/repay', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    if (await d.refusePublicAccount(req, reply)) return;
    const loan = await borrowersLoan(req, reply);
    if (!loan) return;
    const decimals = await d.decimals();
    const amount = amountOf((req.body as any)?.amount, decimals);
    if (!amount || amount <= 0n) return reply.code(400).send({ error: 'the amount must be a number above zero' });
    const u = (req as any).user;
    if (!(await d.requireStepUp(req, reply, { op: 'loan-repay', loanId: loan.id, amount: ethers.formatUnits(amount, decimals) }))) return;
    try {
      const r = await d.repayFromAccount({ loanId: loan.id, userId: u.userId, amount, decimals });
      await d.repo.recordAudit(null, u.sub, 'LOAN_REPAID', { loanId: loan.id, dealId: loan.dealId, source: 'ACCOUNT', amount: r.amount.toString() });
      return reply.send(await view((await d.store.byId(loan.id))!, decimals, false));
    } catch (e) { return sendRefusal(reply, e); }
  });

  app.post('/v1/loans/:id/repay/deposit', { preHandler: d.requireAuth }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const loan = await borrowersLoan(req, reply);
    if (!loan) return;
    const decimals = await d.decimals();
    // What is owed a day from now: a deposit paid within the day closes the loan (interpretation 7).
    const cap = loanPosition(loan, await d.store.repayments(loan.id), new Date(now().getTime() + 86_400_000)).owed;
    const asked = amountOf((req.body as any)?.amount, decimals);
    const want = asked ?? cap;
    if (want <= 0n) return reply.code(400).send({ error: 'the amount must be more than zero' });
    if (want > cap) return reply.code(409).send({ error: `the loan owes at most ${ethers.formatUnits(cap, decimals)} by tomorrow`, code: 'LOAN_OVERPAY' });
    const r = await d.openRepayDeposit(loan, (req as any).user.userId, (req.body as any)?.network, want);
    return reply.code(r.status).send(r.body);
  });

  app.post('/v1/loans/:id/repay/deposit/:depositId/devnet-pay', { preHandler: d.requireAuth }, async (req, reply) => {
    const loan = await borrowersLoan(req, reply);
    if (!loan) return;
    const r = await d.devnetPayRepayDeposit(loan, String((req.params as any).depositId));
    return reply.code(r.status).send(r.body);
  });

  // ---- SettlX ----------------------------------------------------------------

  app.get('/v1/admin/loans', { preHandler: d.requireSettlx }, async (req, reply) => {
    // The queue is always current: loans past their due date are marked first (interpretation 6).
    await d.markOverdue();
    const asked = String((req.query as any)?.status ?? '').split(',').filter((s) => (LOAN_STATUSES as readonly string[]).includes(s)) as LoanStatus[];
    const loans = await d.store.list(asked.length ? asked : undefined);
    const decimals = await d.decimals();
    const refs = await d.repo.dealRefsFor(loans.map((l) => l.dealId));
    const names = await d.repo.partyNames(loans.map((l) => l.borrowerId));
    return reply.send({
      loans: await Promise.all(loans.map(async (l) => ({
        ...(await view(l, decimals, true)), dealReference: refs[l.dealId] ?? null, borrowerName: names[l.borrowerId] ?? null,
      }))),
    });
  });

  app.post('/v1/admin/loans/:id/offer', { preHandler: d.requireSettlx }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    const u = (req as any).user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan) return reply.code(404).send({ error: 'no such loan' });
    const b = (req.body as any) ?? {};
    const decimals = await d.decimals();
    const principal = amountOf(b.principal, decimals) ?? 0n;
    const refusal = offerRefusal({
      status: loan.status, requested: loan.requestedAmount, principal, aprBps: b.aprBps, termDays: b.termDays, settings: await d.settings.get(),
    });
    if (refusal) return sendRefusal(reply, refusal);
    const terms = { principal: ethers.formatUnits(principal, decimals), aprBps: b.aprBps as number, termDays: b.termDays as number };
    if (!(await d.requireStepUp(req, reply, { op: 'loan-offer', loanId: loan.id, ...terms }))) return;
    const offered = await d.store.transition(loan.id, ['REQUESTED', 'OFFERED'], {
      status: 'OFFERED', principal, aprBps: terms.aprBps, termDays: terms.termDays, offeredAt: now(), offeredBy: u.sub,
      ...(b.note !== undefined ? { note: noteOf(b.note) } : {}),
    });
    if (!offered) return reply.code(409).send({ error: 'the loan changed meanwhile: read it again' });
    await d.repo.recordAudit(null, u.sub, 'LOAN_OFFERED', { loanId: loan.id, dealId: loan.dealId, ...terms });
    return reply.send(await view(offered, decimals, true));
  });

  app.post('/v1/admin/loans/:id/decline', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan) return reply.code(404).send({ error: 'no such loan' });
    const note = noteOf((req.body as any)?.note);
    if (!note) return reply.code(400).send({ error: 'say why, in at most 1000 characters: the buyer reads it' });
    if (loan.status !== 'REQUESTED' && loan.status !== 'OFFERED') return reply.code(409).send({ error: `a loan that is ${loan.status} cannot be declined` });
    if (!(await d.requireStepUp(req, reply, { op: 'loan-decline', loanId: loan.id }))) return;
    const declined = await d.store.transition(loan.id, ['REQUESTED', 'OFFERED'], { status: 'DECLINED', closedAt: now(), note });
    if (!declined) return reply.code(409).send({ error: 'the loan changed meanwhile: read it again' });
    await d.repo.recordAudit(null, u.sub, 'LOAN_DECLINED', { loanId: loan.id, dealId: loan.dealId });
    return reply.send(await view(declined, await d.decimals(), true));
  });

  app.post('/v1/admin/loans/:id/write-off', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const loan = await d.store.byId(String((req.params as any).id));
    if (!loan) return reply.code(404).send({ error: 'no such loan' });
    const note = noteOf((req.body as any)?.note);
    if (!note) return reply.code(400).send({ error: 'a write-off needs a note, in at most 1000 characters' });
    if (!isStatus(loan.status, OUTSTANDING)) return reply.code(409).send({ error: 'only a loan paid in and not repaid can be written off' });
    if (!(await d.requireStepUp(req, reply, { op: 'loan-write-off', loanId: loan.id }))) return;
    const off = await d.store.transition(loan.id, OUTSTANDING, { status: 'WRITTEN_OFF', closedAt: now(), note });
    if (!off) return reply.code(409).send({ error: 'the loan changed meanwhile: read it again' });
    const decimals = await d.decimals();
    const pos = loanPosition(loan, await d.store.repayments(loan.id), now());
    await d.repo.recordAudit(null, u.sub, 'LOAN_WRITTEN_OFF', { loanId: loan.id, dealId: loan.dealId, owed: pos.owed.toString() });
    return reply.send(await view(off, decimals, true));
  });

  app.get('/v1/admin/lending', { preHandler: d.requireSettlx }, async (_req, reply) => {
    const decimals = await d.decimals();
    const f = (v: bigint) => ethers.formatUnits(v, decimals);
    const t = await d.store.totals();
    return reply.send({
      enabled: d.enabled(), devnet: await d.isDevnet(), lenderAddress: d.lender.address(),
      lenderBalance: f(d.enabled() ? await d.lender.balance() : 0n),
      outstandingPrincipal: f(t.outstandingPrincipal), interestEarned: f(t.interestEarned),
      acceptedPrincipal: f(t.acceptedPrincipal), depositExcess: f(t.depositExcess),
    });
  });

  const settingsView = async () => ({ ...(await d.settings.get()), bounds: LENDING_BOUNDS });

  app.get('/v1/admin/lending/settings', { preHandler: d.requireSettlx }, async (_req, reply) => reply.send(await settingsView()));

  app.put('/v1/admin/lending/settings', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const { key, value } = ((req.body as any) ?? {}) as { key?: unknown; value?: unknown };
    if (typeof key !== 'string' || !(LENDING_KEYS as string[]).includes(key)) {
      return reply.code(400).send({ error: `key must be one of ${LENDING_KEYS.join(', ')}` });
    }
    if (!validLendingSetting(key as LendingKey, value)) {
      const b = LENDING_BOUNDS[key as LendingKey];
      return reply.code(400).send({ error: `${key} is a whole number from ${b.min} to ${b.max}` });
    }
    const { from, to } = await d.settings.set(key as LendingKey, value, u.sub);
    if (from !== to) await d.repo.recordAudit(null, u.sub, 'LENDING_SETTING_CHANGED', { key, from, to });
    return reply.send(await settingsView());
  });

  app.post('/v1/admin/lending/devnet-fund', { preHandler: d.requireSettlx }, async (req, reply) => {
    if (!d.enabled()) return disabled(reply);
    if (!(await d.isDevnet())) return reply.code(409).send({ error: 'test money exists on the devnet only', code: 'RAIL_UNAVAILABLE' });
    const decimals = await d.decimals();
    const asked = amountOf((req.body as any)?.amount, decimals);
    const amount = asked && asked > 0n ? asked : 100_000n * 10n ** BigInt(decimals);
    const txHash = await d.lender.devnetFund(amount);
    await d.repo.recordAudit(null, (req as any).user.sub, 'LENDER_DEVNET_FUNDED', { amount: amount.toString(), txHash });
    return reply.send({ amount: ethers.formatUnits(amount, decimals), txHash });
  });
}
```

- [ ] **Step 6: Wire it in `server.ts`, and show the financed part on the deal**

In `services/deal-engine/src/server.ts`:
- Imports: `import { registerLoanRoutes } from './loans/routes';`, `import { lenderWallet } from './loans/lender-wallet';` (if not already from Task 4), `import { repayFromAccount } from './loans/repay';`, `import { markOverdueLoans } from './loans/tick';`, `import { loanAudit } from './loans/live';`, `import type { DealLoan } from './loans/types';`.
- After `registerInspectionRoutes(app, {...});`, add:

```ts
// ===========================================================================
// DEAL LOANS — SettlX finances part of a crypto deal's price (loans/routes.ts)
// ===========================================================================

/** A deposit that repays a loan: minted, less 0.2%, to the lender wallet, never to an account. */
async function openLoanRepayDeposit(loan: DealLoan, userId: string, asked: unknown, amount: bigint) {
  const network = railNetwork(asked);
  if (!network) return { status: 409, body: { error: 'deposits are not available on that rail here', code: 'RAIL_UNAVAILABLE' } };
  const lw = lenderWallet();
  if (!lw) return { status: 503, body: { error: 'lending is not available on this deployment', code: 'LENDING_DISABLED' } };
  const { decimals } = await securexEnv();
  const units = await railUnitsOf(network);
  const gross = depositGrossOn(amount, units);
  const depositId = randomUUID();
  let opened: { account: string; origin: string };
  try { opened = await openRailDeposit(network, depositId); } catch (e: any) {
    app.log.error({ err: e?.message }, 'could not open a loan repayment deposit');
    return { status: 502, body: { error: 'the network did not accept the new deposit address; try again', code: 'RAIL_UNAVAILABLE' } };
  }
  await repo.createDealDeposit({
    id: depositId, userId, dealId: null, loanId: loan.id, recipient: lw.address, network,
    account: opened.account, origin: opened.origin,
    gross: ethers.formatUnits(gross, decimals),
    fee: ethers.formatUnits(gross - depositNetOn(gross, units), decimals),
    net: ethers.formatUnits(depositNetOn(gross, units), decimals),
    expiresAt: new Date(Date.now() + 7 * 86_400_000),
  });
  await repo.recordAudit(null, userId, 'LOAN_REPAY_DEPOSIT_OPENED', { loanId: loan.id, network, amount: ethers.formatUnits(gross, decimals) });
  return { status: 201, body: (await depositsOf(await repo.loanDeposits(loan.id), decimals)).find((x) => x.id === depositId) };
}

/** DEVNET: make the loan's repayment deposit with SettlX's own test USDC. */
async function devnetPayLoanDeposit(loan: DealLoan, depositId: string) {
  const dep = (await repo.loanDeposits(loan.id)).find((x) => x.id === depositId);
  if (!dep) return { status: 404, body: { error: 'no such deposit on this loan' } };
  const env = await securexEnv();
  const rail = await describeRail(dep.network as Network).catch(() => null);
  if (!rail?.devnet) return { status: 409, body: { error: 'test payments are made on the devnet only', code: 'RAIL_UNAVAILABLE' } };
  const amount = displayToBase(String(dep.declaredAmount), env.decimals);
  const r = railOf(dep.network as Network);
  const txHash = r.kind === 'stellar' ? await devnetPay(r.rail, dep.accountRef, amount) : await devnetDeposit(r.rail, amount, dep.accountRef);
  return { status: 200, body: { txHash } };
}

registerLoanRoutes(app, {
  store: loanStore, repo, requireAuth, requireSettlx, requireStepUp, loadDealForCaller, refusePublicAccount,
  decimals: async () => (await securexEnv()).decimals,
  enabled: () => lenderWallet() !== null,
  settings: { get: () => repo.getLendingSettings(), set: (k, v, op) => repo.setLendingSetting(k, v, op) },
  repayFromAccount: (i) => repayFromAccount(i),
  markOverdue: () => markOverdueLoans({ markOverdue: (n) => loanStore.markOverdue(n), audit: loanAudit(repo), now: () => new Date() }),
  lender: {
    address: () => lenderWallet()?.address ?? null,
    balance: async () => { const lw = lenderWallet(); return lw ? hotBalance(lw) : 0n; },
    devnetFund: async (amount) => (await securex()!.sx.devnetIssue(lenderWallet()!.address, amount, ethers.id(`lender-devnet:${randomUUID()}`))).txHash,
  },
  isDevnet: async () => (await securexEnv()).chainId === DEVNET_CHAIN_ID,
  networks: () => availableRails(),
  openRepayDeposit: openLoanRepayDeposit,
  devnetPayRepayDeposit: devnetPayLoanDeposit,
  loanDeposits: async (loanId) => depositsOf(await repo.loanDeposits(loanId), (await securexEnv()).decimals),
});
```

- In `GET /v1/deals/:id`, after `buyerTotalDue` is computed and before `return {`, add:

```ts
  // A SettlX loan (deal loans): the buyer and SettlX see what is financed; buyerTotalDue is then what the buyer brings.
  const caller = (req as any).user;
  const seesLoan = caller?.role === 'OPERATOR' ? caller.institution === 'SETTLX' : caller?.userId === deal.buyerId;
  const financed = seesLoan ? await loanStore.financedPrincipal(deal.id) : 0n;
  let loanFields: Record<string, string> = {};
  if (financed > 0n) {
    const { decimals } = await securexEnv();
    const due = displayToBase(buyerTotalDue.toFixed(7), decimals);
    loanFields = {
      dealTotalDue: ethers.formatUnits(due, decimals),
      loanFinanced: ethers.formatUnits(financed, decimals),
      buyerTotalDue: ethers.formatUnits(due > financed ? due - financed : 0n, decimals),
    };
  }
```

  and add `...loanFields,` as the LAST entry of the returned object (it overrides `buyerTotalDue`; back-to-back's added fields stay).

- [ ] **Step 7: The coverage tests read the loans module**

In `services/deal-engine/src/error-code-coverage.test.ts`, add to `LITERAL_CODE_SOURCES`: `join(__dirname, 'loans', 'routes.ts'), join(__dirname, 'loans', 'refusals.ts'), join(__dirname, 'loans', 'interest.ts'), join(__dirname, 'loans', 'store.ts')`, and update the comment listing the helper modules to include `loans/`.

In `services/deal-engine/src/step-up-client-coverage.test.ts`, replace `stepUpRoutes()` with:

```ts
/**
 * Every route whose handler calls `requireStepUp`, read out of the source:
 * server.ts, and the route modules registered from it that take it as a
 * dependency (loans/routes.ts, whose `app.post(` lines are indented).
 */
function stepUpRoutesIn(file: string, declared: RegExp): string[] {
  const src = readFileSync(file, 'utf8');
  const routes: string[] = [];
  let current: string | null = null;
  for (const line of src.split('\n')) {
    const m = line.match(declared);
    if (m) current = m[1];
    // The helper's own DEFINITION also reads `requireStepUp(req` -- and sits
    // below a route it has nothing to do with. It did exactly that on the first run.
    if (/^async function requireStepUp/.test(line)) continue;
    if (/requireStepUp\(req/.test(line) && current) routes.push(current);
  }
  return routes;
}

function stepUpRoutes(): string[] {
  return [...new Set([
    ...stepUpRoutesIn(SERVER, /^app\.(?:post|put|delete|patch)\('([^']+)'/),
    ...stepUpRoutesIn(join(__dirname, 'loans', 'routes.ts'), /^\s*app\.(?:post|put|delete|patch)\('([^']+)'/),
  ])];
}
```

and in `'finds the guarded routes at all'` add `expect(routes).toContain('/v1/deals/:id/loan/accept');`.

(This test fails until Task 7 adds the client calls; that is expected here and is the point of the next task. Run it at the end of Task 7.)

- [ ] **Step 8: Run the tests**

Run: `cd services/deal-engine && npx jest src/loans src/step-up.test.ts`
Expected: PASS.
Run: `cd services/deal-engine && npx jest src/error-code-coverage.test.ts src/step-up-client-coverage.test.ts`
Expected: FAIL only on the loan codes and loan routes the web does not handle yet (Task 7 makes them pass).

- [ ] **Step 9: Typecheck and commit**

```bash
cd services/deal-engine && npx tsc --noEmit -p . && cd ../..
git add services/deal-engine/src/loans/view.ts services/deal-engine/src/loans/routes.ts services/deal-engine/src/loans/routes.test.ts services/deal-engine/src/step-up.ts services/deal-engine/src/step-up.test.ts services/deal-engine/src/server.ts services/deal-engine/src/error-code-coverage.test.ts services/deal-engine/src/step-up-client-coverage.test.ts
git commit -m "Loan routes: the buyer asks, accepts the terms they read with a passkey, withdraws, repays from the account or opens a deposit to the lender wallet; SettlX's operators see a queue kept current with overdue loans, offer with a passkey bound to the terms, decline or write off with a note, read the lender wallet and what is outstanding and earned, set the lending limits, and fund the lender with test money on the devnet; the deal page tells the buyer what SettlX finances and what they bring"
```

---

### Task 7: Web — the Financing panel on the deal page

**Files:**
- Modify: `apps/web/src/api.ts`
- Create: `apps/web/src/loan-ui.ts`
- Create: `apps/web/src/components/FinancingPanel.tsx`
- Modify: `apps/web/src/DealDetail.tsx`
- Modify: `apps/web/src/locales/{en,fr,zh,uk,ru}.json`

**Interfaces:**
- Consumes: the routes of Task 6.
- Produces: `api.dealFinancing`, `requestLoan`, `acceptLoan`, `cancelLoan`, `repayLoan`, `repayLoanDeposit`, `devnetPayLoanDeposit` (Task 8 adds the admin ones); types `LoanStatus`, `LoanView`, `LoanRepaymentView`, `LoanDeposit`, `DealFinancing`; `loan-ui.ts`: `loanRefusal(e, t): string | null`, `LOAN_TONE: Record<LoanStatus, PillTone>`, `rateOf(aprBps): string`.

- [ ] **Step 1: Types and calls in `api.ts`**

Add to `StepUpOperation` in `apps/web/src/api.ts`:

```ts
  | { op: 'loan-offer'; loanId: string; principal: string; aprBps: number; termDays: number }
  | { op: 'loan-decline'; loanId: string }
  | { op: 'loan-accept'; loanId: string; principal: string; aprBps: number; termDays: number }
  | { op: 'loan-repay'; loanId: string; amount: string }
  | { op: 'loan-write-off'; loanId: string }
```

Add to `interface Deal` (after `buyerTotalDue?: string;`):

```ts
  /** Deal loans: shown to the buyer and SettlX only. buyerTotalDue is then what the buyer brings. */
  dealTotalDue?: string;
  loanFinanced?: string;
```

Add the types (near `FundTopUps`):

```ts
export type LoanStatus = 'REQUESTED' | 'OFFERED' | 'DECLINED' | 'ACCEPTED' | 'DISBURSED' | 'REPAID' | 'OVERDUE' | 'WRITTEN_OFF' | 'CANCELLED';
export interface LoanRepaymentView {
  id: string; amount: string; interestPart: string; principalPart: string; excess: string;
  source: 'ACCOUNT' | 'DEAL_RETURN' | 'DEPOSIT' | 'PUBLIC_RETURN'; transfer: string; tx: string | null; createdAt: string;
}
/** A SettlX loan on a deal (deal loans): amounts in the token's units. */
export interface LoanView {
  id: string; dealId: string; borrowerId: string; status: LoanStatus; currency: string;
  requestedAmount: string; principal: string | null; aprBps: number | null; termDays: number; interestAtTerm: string | null;
  requestedAt: string; offeredAt: string | null; acceptedAt: string | null; disbursedAt: string | null; dueAt: string | null;
  closedAt: string | null; disburseTx: string | null;
  principalUnpaid: string; interestUnpaid: string; owed: string; interestPaid: string;
  repayments: LoanRepaymentView[]; note: string | null;
}
export interface LoanDeposit {
  id: string; network: string | null; address: string; amount: string; fee: string; net: string; status: string;
  receiveAddress?: string | null; escrow?: string; credited?: string;
}
export interface DealFinancing {
  enabled: boolean; canRequest: boolean; maxAmount: string; maxPct: number; maxTermDays: number;
  networks: string[]; devnet: boolean; loan: LoanView | null; deposits: LoanDeposit[];
}
```

Add to the `api` object (keep `repayLoan` ABOVE `repayLoanDeposit`: the step-up coverage test takes the first line holding a route's segments):

```ts
  dealFinancing: (dealId: string) => req<DealFinancing>('GET', `/v1/deals/${dealId}/loan`),
  requestLoan: (dealId: string, amount: string, termDays: number) => req<LoanView>('POST', `/v1/deals/${dealId}/loan`, { amount, termDays }),
  acceptLoan: (dealId: string, terms: { principal: string; aprBps: number; termDays: number }) => withStepUp<LoanView>('POST', `/v1/deals/${dealId}/loan/accept`, terms),
  cancelLoan: (dealId: string) => req<LoanView>('POST', `/v1/deals/${dealId}/loan/cancel`, {}),
  repayLoan: (loanId: string, amount: string) => withStepUp<LoanView>('POST', `/v1/loans/${loanId}/repay`, { amount }),
  repayLoanDeposit: (loanId: string, network: string) => req<LoanDeposit>('POST', `/v1/loans/${loanId}/repay/deposit`, { network }),
  devnetPayLoanDeposit: (loanId: string, depositId: string) => req<{ txHash: string }>('POST', `/v1/loans/${loanId}/repay/deposit/${depositId}/devnet-pay`, {}),
```

- [ ] **Step 2: `apps/web/src/loan-ui.ts`**

```ts
import type { LoanStatus } from './api';
import type { PillTone } from './components/StatusPill';

/**
 * Plain words for a refusal of the loan routes (and the funding that pays a
 * loan in), or null when the error is not one of these. Matching is on the
 * code, never the English message.
 */
const LOAN_CODES = [
  'LENDING_DISABLED', 'LOAN_FIAT_UNSUPPORTED', 'LOAN_TOO_LARGE', 'LOAN_TERM_INVALID', 'LOAN_EXISTS', 'LOAN_OVERDUE_BLOCKS',
  'LOAN_NOT_FOR_PURCHASE', 'LOAN_LENDER_SHORT', 'LOAN_OVERPAY', 'LOAN_OFFER_CHANGED',
] as const;

export function loanRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.body?.code;
  if (!(LOAN_CODES as readonly string[]).includes(code)) return null;
  return t(`loans.refusal.${code}`, { detail: e?.body?.error ?? '' });
}

export const LOAN_TONE: Record<LoanStatus, PillTone> = {
  REQUESTED: 'gold', OFFERED: 'steel', DECLINED: 'neutral', ACCEPTED: 'steel', DISBURSED: 'emerald',
  REPAID: 'neutral', OVERDUE: 'red', WRITTEN_OFF: 'red', CANCELLED: 'neutral',
};

/** A rate in basis points as a percentage a year, two decimals at most. */
export const rateOf = (aprBps: number | null) => (aprBps == null ? '—' : String(aprBps / 100));
```

- [ ] **Step 3: `apps/web/src/components/FinancingPanel.tsx`**

```tsx
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { Deal, DealFinancing, LoanDeposit } from '../api';
import { fmtMoney } from '../format';
import { LOAN_TONE, loanRefusal, rateOf } from '../loan-ui';
import { Spinner } from './Loading';
import { StatusPill } from './StatusPill';

/**
 * Financing by SettlX (deal loans): the buyer asks for part of the price,
 * accepts SettlX's offer, and repays -- from the account, by deposit, and
 * first from anything the deal returns. The seller never sees this panel.
 */
export function FinancingPanel({ deal, isBuyer, onChanged }: { deal: Deal; isBuyer: boolean; onChanged: () => Promise<void> | void }) {
  const { t } = useTranslation();
  const [data, setData] = useState<DealFinancing | null>(null);
  const [amount, setAmount] = useState('');
  const [term, setTerm] = useState('90');
  const [repay, setRepay] = useState('');
  const [network, setNetwork] = useState('');
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');
  const currency = deal.fundingCurrency;
  const load = () => api.dealFinancing(deal.id).then((d) => { setData(d); setNetwork((n) => n || d.networks[0] || ''); }).catch(() => setData(null));
  useEffect(() => { void load(); }, [deal.id, deal.state]);

  const act = async (label: string, fn: () => Promise<unknown>, doneText: string) => {
    setBusy(label); setErr(''); setDone('');
    try { await fn(); setDone(doneText); await load(); await onChanged(); }
    catch (e: any) { setErr(loanRefusal(e, t) ?? e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };

  if (!data || !data.enabled) return null;
  const loan = data.loan;
  const clean = (v: string) => v.trim().replace(',', '.');
  const amountOk = /^\d{1,14}(\.\d{1,6})?$/.test(clean(amount)) && Number(clean(amount)) > 0;
  const termOk = /^\d{1,4}$/.test(term) && Number(term) >= 1 && Number(term) <= data.maxTermDays;
  const repayOk = /^\d{1,14}(\.\d{1,6})?$/.test(clean(repay)) && Number(clean(repay)) > 0;
  const outstanding = loan && (loan.status === 'DISBURSED' || loan.status === 'OVERDUE');
  const secure = deal.privacy !== 'PUBLIC';
  const btn = (label: string, text: string, onClick: () => void, disabled = false, kind = 'btn-gold') => (
    <button className={`${kind} text-sm`} disabled={!!busy || disabled} onClick={onClick}>{busy === label ? <Spinner size={13} /> : text}</button>
  );
  const depositLine = (d: LoanDeposit) => (
    <li key={d.id} className="space-y-1">
      <p>{t('loans.depositTo', { amount: fmtMoney(d.amount, 6), currency, network: d.network ?? '', address: d.address })}</p>
      {d.receiveAddress && <p className="text-cream-dim">{t('loans.depositReceive', { address: d.receiveAddress })}</p>}
      <p className="text-cream-dim">{t(`loans.depositStatus.${d.status}`, { defaultValue: d.status })}</p>
      {data.devnet && isBuyer && d.status === 'AWAITING' && loan
        && btn(`pay ${d.id}`, t('loans.devnetPay'), () => act(`pay ${d.id}`, () => api.devnetPayLoanDeposit(loan.id, d.id), t('loans.done.paid')), false, 'btn')}
    </li>
  );

  return (
    <section id="financing" className="panel p-6 lc-noprint space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-lg">{t('loans.title')}</h3>
        {loan && <StatusPill label={t(`loans.status.${loan.status}`)} tone={LOAN_TONE[loan.status]} />}
      </div>

      {deal.loanFinanced && deal.dealTotalDue && (
        <p className="text-sm">{t('loans.financedLine', {
          total: fmtMoney(deal.dealTotalDue, 6), financed: fmtMoney(deal.loanFinanced, 6), own: fmtMoney(deal.buyerTotalDue ?? '0', 6), currency,
        })}</p>
      )}

      {!loan && data.canRequest && isBuyer && (
        <>
          <p className="text-cream-dim text-xs">{t('loans.hint', { pct: data.maxPct / 100, max: fmtMoney(data.maxAmount, 6), days: data.maxTermDays, currency })}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block w-48">
              <span className="label block mb-1.5">{t('loans.amount', { currency })}</span>
              <input className="field w-full" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <label className="block w-32">
              <span className="label block mb-1.5">{t('loans.term')}</span>
              <input className="field w-full" inputMode="numeric" value={term} onChange={(e) => setTerm(e.target.value.replace(/\D/g, ''))} />
            </label>
            {btn('request', t('loans.request'), () => act('request', () => api.requestLoan(deal.id, clean(amount), Number(term)), t('loans.done.requested')), !amountOk || !termOk)}
          </div>
        </>
      )}

      {loan && (
        <div className="space-y-2 text-sm">
          <p>{t('loans.requested', { amount: fmtMoney(loan.requestedAmount, 6), days: loan.termDays, currency })}</p>
          {loan.principal && (
            <p>{t('loans.offer', {
              amount: fmtMoney(loan.principal, 6), rate: rateOf(loan.aprBps), days: loan.termDays, interest: fmtMoney(loan.interestAtTerm ?? '0', 6), currency,
            })}</p>
          )}
          {loan.status === 'DECLINED' && loan.note && <p>{t('loans.declinedNote', { note: loan.note })}</p>}
          {isBuyer && loan.status === 'OFFERED' && (
            <div className="flex flex-wrap gap-3">
              {btn('accept', t('loans.accept'), () => act('accept',
                () => api.acceptLoan(deal.id, { principal: loan.principal!, aprBps: loan.aprBps!, termDays: loan.termDays }), t('loans.done.accepted')))}
              {btn('cancel', t('loans.decline'), () => act('cancel', () => api.cancelLoan(deal.id), t('loans.done.cancelled')), false, 'btn')}
            </div>
          )}
          {isBuyer && (loan.status === 'REQUESTED' || loan.status === 'ACCEPTED')
            && btn('cancel', t('loans.withdraw'), () => act('cancel', () => api.cancelLoan(deal.id), t('loans.done.cancelled')), false, 'btn')}
          {outstanding && (
            <>
              {loan.dueAt && <p>{t('loans.due', { date: new Date(loan.dueAt).toLocaleDateString() })}</p>}
              <p>{t('loans.owed', {
                amount: fmtMoney(loan.owed, 6), principal: fmtMoney(loan.principalUnpaid, 6), interest: fmtMoney(loan.interestUnpaid, 6), currency,
              })}</p>
              <p className="text-cream-dim text-xs">{t('loans.autoRepay')}</p>
              {isBuyer && secure && (
                <div className="flex flex-wrap items-end gap-3">
                  <label className="block w-48">
                    <span className="label block mb-1.5">{t('loans.repayAmount', { currency })}</span>
                    <input className="field w-full" inputMode="decimal" value={repay} placeholder={loan.owed} onChange={(e) => setRepay(e.target.value)} />
                  </label>
                  {btn('repay', t('loans.repay'), () => act('repay', () => api.repayLoan(loan.id, clean(repay)), t('loans.done.repaid')), !repayOk)}
                </div>
              )}
              {isBuyer && data.networks.length > 0 && (
                <div className="flex flex-wrap items-end gap-3">
                  <label className="block w-48">
                    <span className="label block mb-1.5">{t('loans.network')}</span>
                    <select className="field w-full" value={network} onChange={(e) => setNetwork(e.target.value)}>
                      {data.networks.map((n) => <option key={n} value={n}>{n}</option>)}
                    </select>
                  </label>
                  {btn('deposit', t('loans.repayDeposit'), () => act('deposit', () => api.repayLoanDeposit(loan.id, network), t('loans.done.deposit')), !network, 'btn')}
                </div>
              )}
            </>
          )}
          {data.deposits.length > 0 && <ul className="text-xs space-y-2">{data.deposits.map(depositLine)}</ul>}
          {loan.repayments.length > 0 && (
            <div className="space-y-1">
              <span className="label block">{t('loans.repayments')}</span>
              <ul className="text-xs text-cream-dim space-y-1">
                {loan.repayments.map((r) => (
                  <li key={r.id}>{fmtMoney(r.amount, 6)} {currency} · {t(`loans.source.${r.source}`)} · {new Date(r.createdAt).toLocaleString()}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {done && <p className="text-emerald-700 dark:text-emerald-300 text-sm">{done}</p>}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
    </section>
  );
}
```

- [ ] **Step 4: Mount it on the deal page**

In `apps/web/src/DealDetail.tsx`:
- `import { FinancingPanel } from './components/FinancingPanel';` and `import { loanRefusal } from './loan-ui';`
- In `run`'s catch, change the detail chain to `modeRefusal(e, t, 'accept')?.text ?? loanRefusal(e, t) ?? inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message` (finalise can answer `LOAN_LENDER_SHORT`).
- After the block that renders `PublicDealPanel` / `RailsPanel` add:

```tsx
      {deal.settlementChain === 'securex' && deal.rail !== 'FIAT'
        && ((isOperator && !isCustodian) || (!!session?.userId && deal.buyerId === session.userId)) && (
        <FinancingPanel deal={deal} isBuyer={!!session?.userId && deal.buyerId === session.userId} onChanged={reload} />
      )}
```

- [ ] **Step 5: Locale strings — the `loans` namespace and the ledger label**

Write this helper to the scratchpad (not the repo) as `add-locale-namespaces.cjs`:

```js
// node add-locale-namespaces.cjs <locales dir> <patch.json>
// Appends whole new top-level namespaces to each locale file, keeping its CRLF hand formatting untouched.
const fs = require('fs');
const path = require('path');
const [dir, patchFile] = process.argv.slice(2);
const patch = JSON.parse(fs.readFileSync(patchFile, 'utf8'));
for (const [lang, namespaces] of Object.entries(patch)) {
  const file = path.join(dir, `${lang}.json`);
  const s = fs.readFileSync(file, 'utf8');
  const existing = JSON.parse(s);
  for (const ns of Object.keys(namespaces)) if (ns in existing) throw new Error(`${lang}: "${ns}" exists already`);
  const body = Object.entries(namespaces)
    .map(([ns, v]) => `  ${JSON.stringify(ns)}: ${JSON.stringify(v, null, 2).replace(/\n/g, '\n  ')}`)
    .join(',\n').replace(/\n/g, '\r\n');
  const end = s.lastIndexOf('}');
  const out = `${s.slice(0, end).replace(/\s+$/, '')},\r\n${body}\r\n}\r\n`;
  JSON.parse(out);
  fs.writeFileSync(file, out);
}
```

Write `loans-patch.json` to the scratchpad:

```json
{
  "en": { "loans": {
    "title": "Financing",
    "hint": "SettlX can finance up to {{pct}}% of the price ({{max}} {{currency}}), for up to {{days}} days. You fund the guaranty fund and the rest of the price.",
    "amount": "Amount to finance ({{currency}})",
    "term": "Term (days)",
    "request": "Ask SettlX",
    "requested": "Asked: {{amount}} {{currency}} for {{days}} days",
    "offer": "SettlX offers {{amount}} {{currency}} at {{rate}}% a year for {{days}} days: {{interest}} {{currency}} of interest at term.",
    "accept": "Accept the offer",
    "decline": "Decline the offer",
    "withdraw": "Withdraw",
    "declinedNote": "SettlX declined: {{note}}",
    "financedLine": "Deal total {{total}} {{currency}}, of which financed by SettlX {{financed}} {{currency}}: you bring {{own}} {{currency}}.",
    "due": "Due {{date}}",
    "owed": "Owed today: {{amount}} {{currency}} ({{principal}} of principal, {{interest}} of interest)",
    "autoRepay": "Money this deal returns to you repays the loan first.",
    "repayAmount": "Amount to repay ({{currency}})",
    "repay": "Repay from my account",
    "network": "Network",
    "repayDeposit": "Repay by deposit",
    "depositTo": "Send {{amount}} {{currency}} on {{network}} to {{address}}",
    "depositReceive": "Or a plain transfer to {{address}}",
    "depositStatus": { "AWAITING": "Waiting for your payment", "PARTLY_CREDITED": "Partly arrived", "CREDITED": "Arrived" },
    "devnetPay": "Pay with test money",
    "repayments": "Repayments",
    "source": { "ACCOUNT": "From your account", "DEAL_RETURN": "From money the deal returned", "DEPOSIT": "By deposit", "PUBLIC_RETURN": "From a refund" },
    "status": { "REQUESTED": "Asked", "OFFERED": "Offered", "DECLINED": "Declined", "ACCEPTED": "Accepted", "DISBURSED": "Active", "REPAID": "Repaid", "OVERDUE": "Overdue", "WRITTEN_OFF": "Written off", "CANCELLED": "Withdrawn" },
    "done": { "requested": "Your request was sent to SettlX.", "accepted": "Offer accepted: SettlX pays the loan in when the deal is funded.", "cancelled": "Withdrawn.", "repaid": "Repayment recorded.", "deposit": "Deposit opened: its details are below.", "paid": "Test payment sent." },
    "refusal": {
      "LENDING_DISABLED": "Financing is not available on this deployment.",
      "LOAN_FIAT_UNSUPPORTED": "SettlX finances crypto deals only for now.",
      "LOAN_TOO_LARGE": "That is more than SettlX finances on this deal. {{detail}}",
      "LOAN_TERM_INVALID": "That term is outside what SettlX offers. {{detail}}",
      "LOAN_EXISTS": "This deal already has a loan.",
      "LOAN_OVERDUE_BLOCKS": "Repay your overdue loan before asking for another.",
      "LOAN_NOT_FOR_PURCHASE": "A purchase deal holds no money, so it cannot be financed.",
      "LOAN_LENDER_SHORT": "SettlX cannot pay the loan in right now and has been told. Try again later.",
      "LOAN_OVERPAY": "That is more than you owe. {{detail}}",
      "LOAN_OFFER_CHANGED": "The offer changed: read it again before accepting."
    }
  } },
  "fr": { "loans": {
    "title": "Financement",
    "hint": "SettlX peut financer jusqu’à {{pct}} % du prix ({{max}} {{currency}}), pour {{days}} jours au plus. Vous apportez le fonds de garantie et le reste du prix.",
    "amount": "Montant à financer ({{currency}})",
    "term": "Durée (jours)",
    "request": "Demander à SettlX",
    "requested": "Demandé : {{amount}} {{currency}} sur {{days}} jours",
    "offer": "SettlX propose {{amount}} {{currency}} à {{rate}} % l’an sur {{days}} jours : {{interest}} {{currency}} d’intérêts à l’échéance.",
    "accept": "Accepter l’offre",
    "decline": "Refuser l’offre",
    "withdraw": "Retirer",
    "declinedNote": "SettlX a refusé : {{note}}",
    "financedLine": "Total de l’opération {{total}} {{currency}}, dont {{financed}} {{currency}} financés par SettlX : vous apportez {{own}} {{currency}}.",
    "due": "Échéance le {{date}}",
    "owed": "Dû aujourd’hui : {{amount}} {{currency}} ({{principal}} de capital, {{interest}} d’intérêts)",
    "autoRepay": "L’argent que cette opération vous rend rembourse d’abord le prêt.",
    "repayAmount": "Montant à rembourser ({{currency}})",
    "repay": "Rembourser depuis mon compte",
    "network": "Réseau",
    "repayDeposit": "Rembourser par dépôt",
    "depositTo": "Envoyez {{amount}} {{currency}} sur {{network}} à {{address}}",
    "depositReceive": "Ou un simple virement à {{address}}",
    "depositStatus": { "AWAITING": "En attente de votre paiement", "PARTLY_CREDITED": "Arrivé en partie", "CREDITED": "Arrivé" },
    "devnetPay": "Payer avec de l’argent de test",
    "repayments": "Remboursements",
    "source": { "ACCOUNT": "Depuis votre compte", "DEAL_RETURN": "Sur l’argent rendu par l’opération", "DEPOSIT": "Par dépôt", "PUBLIC_RETURN": "Sur un remboursement" },
    "status": { "REQUESTED": "Demandé", "OFFERED": "Proposé", "DECLINED": "Refusé", "ACCEPTED": "Accepté", "DISBURSED": "En cours", "REPAID": "Remboursé", "OVERDUE": "En retard", "WRITTEN_OFF": "Passé en perte", "CANCELLED": "Retiré" },
    "done": { "requested": "Votre demande a été envoyée à SettlX.", "accepted": "Offre acceptée : SettlX verse le prêt quand l’opération est financée.", "cancelled": "Retiré.", "repaid": "Remboursement enregistré.", "deposit": "Dépôt ouvert : ses coordonnées sont ci-dessous.", "paid": "Paiement de test envoyé." },
    "refusal": {
      "LENDING_DISABLED": "Le financement n’est pas disponible sur ce déploiement.",
      "LOAN_FIAT_UNSUPPORTED": "SettlX ne finance pour l’instant que les opérations en crypto.",
      "LOAN_TOO_LARGE": "C’est plus que ce que SettlX finance sur cette opération. {{detail}}",
      "LOAN_TERM_INVALID": "Cette durée sort de ce que SettlX propose. {{detail}}",
      "LOAN_EXISTS": "Cette opération a déjà un prêt.",
      "LOAN_OVERDUE_BLOCKS": "Remboursez votre prêt en retard avant d’en demander un autre.",
      "LOAN_NOT_FOR_PURCHASE": "Une opération d’achat ne détient pas d’argent : elle ne peut pas être financée.",
      "LOAN_LENDER_SHORT": "SettlX ne peut pas verser le prêt pour l’instant et en a été averti. Réessayez plus tard.",
      "LOAN_OVERPAY": "C’est plus que ce que vous devez. {{detail}}",
      "LOAN_OFFER_CHANGED": "L’offre a changé : relisez-la avant de l’accepter."
    }
  } },
  "zh": { "loans": {
    "title": "融资",
    "hint": "SettlX 最多可融资价格的 {{pct}}%（{{max}} {{currency}}），期限最长 {{days}} 天。保证金和其余价款由您支付。",
    "amount": "融资金额（{{currency}}）",
    "term": "期限（天）",
    "request": "向 SettlX 申请",
    "requested": "已申请：{{amount}} {{currency}}，{{days}} 天",
    "offer": "SettlX 提供 {{amount}} {{currency}}，年利率 {{rate}}%，期限 {{days}} 天：到期利息 {{interest}} {{currency}}。",
    "accept": "接受报价",
    "decline": "拒绝报价",
    "withdraw": "撤回",
    "declinedNote": "SettlX 已拒绝：{{note}}",
    "financedLine": "交易总额 {{total}} {{currency}}，其中 SettlX 融资 {{financed}} {{currency}}：您支付 {{own}} {{currency}}。",
    "due": "到期日 {{date}}",
    "owed": "今日应还：{{amount}} {{currency}}（本金 {{principal}}，利息 {{interest}}）",
    "autoRepay": "本交易退还给您的款项将首先用于偿还贷款。",
    "repayAmount": "还款金额（{{currency}}）",
    "repay": "从我的账户还款",
    "network": "网络",
    "repayDeposit": "通过存款还款",
    "depositTo": "在 {{network}} 上向 {{address}} 发送 {{amount}} {{currency}}",
    "depositReceive": "或直接转账至 {{address}}",
    "depositStatus": { "AWAITING": "等待您的付款", "PARTLY_CREDITED": "部分到账", "CREDITED": "已到账" },
    "devnetPay": "用测试资金支付",
    "repayments": "还款记录",
    "source": { "ACCOUNT": "来自您的账户", "DEAL_RETURN": "来自交易退还的款项", "DEPOSIT": "通过存款", "PUBLIC_RETURN": "来自退款" },
    "status": { "REQUESTED": "已申请", "OFFERED": "已报价", "DECLINED": "已拒绝", "ACCEPTED": "已接受", "DISBURSED": "进行中", "REPAID": "已还清", "OVERDUE": "已逾期", "WRITTEN_OFF": "已核销", "CANCELLED": "已撤回" },
    "done": { "requested": "您的申请已发送给 SettlX。", "accepted": "已接受报价：交易注资时 SettlX 将发放贷款。", "cancelled": "已撤回。", "repaid": "还款已记录。", "deposit": "存款已开立：详情见下方。", "paid": "测试付款已发送。" },
    "refusal": {
      "LENDING_DISABLED": "此部署不提供融资。",
      "LOAN_FIAT_UNSUPPORTED": "SettlX 目前仅为加密货币交易融资。",
      "LOAN_TOO_LARGE": "超出 SettlX 对本交易的融资上限。{{detail}}",
      "LOAN_TERM_INVALID": "该期限超出 SettlX 提供的范围。{{detail}}",
      "LOAN_EXISTS": "本交易已有贷款。",
      "LOAN_OVERDUE_BLOCKS": "请先偿还逾期贷款，再申请新的贷款。",
      "LOAN_NOT_FOR_PURCHASE": "采购交易不持有资金，无法融资。",
      "LOAN_LENDER_SHORT": "SettlX 目前无法发放贷款，已收到通知。请稍后再试。",
      "LOAN_OVERPAY": "超出您的欠款。{{detail}}",
      "LOAN_OFFER_CHANGED": "报价已变更：请重新阅读后再接受。"
    }
  } },
  "uk": { "loans": {
    "title": "Фінансування",
    "hint": "SettlX може профінансувати до {{pct}}% ціни ({{max}} {{currency}}) на строк до {{days}} днів. Гарантійний фонд і решту ціни вносите ви.",
    "amount": "Сума фінансування ({{currency}})",
    "term": "Строк (днів)",
    "request": "Звернутися до SettlX",
    "requested": "Запитано: {{amount}} {{currency}} на {{days}} днів",
    "offer": "SettlX пропонує {{amount}} {{currency}} під {{rate}}% річних на {{days}} днів: {{interest}} {{currency}} відсотків на кінець строку.",
    "accept": "Прийняти пропозицію",
    "decline": "Відхилити пропозицію",
    "withdraw": "Відкликати",
    "declinedNote": "SettlX відмовив: {{note}}",
    "financedLine": "Сума угоди {{total}} {{currency}}, з них SettlX фінансує {{financed}} {{currency}}: ви вносите {{own}} {{currency}}.",
    "due": "Строк погашення {{date}}",
    "owed": "До сплати сьогодні: {{amount}} {{currency}} ({{principal}} основного боргу, {{interest}} відсотків)",
    "autoRepay": "Гроші, які угода повертає вам, спершу погашають позику.",
    "repayAmount": "Сума погашення ({{currency}})",
    "repay": "Погасити з мого рахунку",
    "network": "Мережа",
    "repayDeposit": "Погасити депозитом",
    "depositTo": "Надішліть {{amount}} {{currency}} у мережі {{network}} на {{address}}",
    "depositReceive": "Або звичайним переказом на {{address}}",
    "depositStatus": { "AWAITING": "Очікуємо ваш платіж", "PARTLY_CREDITED": "Надійшло частково", "CREDITED": "Надійшло" },
    "devnetPay": "Сплатити тестовими грошима",
    "repayments": "Погашення",
    "source": { "ACCOUNT": "З вашого рахунку", "DEAL_RETURN": "З грошей, повернутих угодою", "DEPOSIT": "Депозитом", "PUBLIC_RETURN": "З повернення коштів" },
    "status": { "REQUESTED": "Запитано", "OFFERED": "Запропоновано", "DECLINED": "Відхилено", "ACCEPTED": "Прийнято", "DISBURSED": "Діє", "REPAID": "Погашено", "OVERDUE": "Прострочено", "WRITTEN_OFF": "Списано", "CANCELLED": "Відкликано" },
    "done": { "requested": "Ваш запит надіслано до SettlX.", "accepted": "Пропозицію прийнято: SettlX видасть позику, коли угоду буде профінансовано.", "cancelled": "Відкликано.", "repaid": "Погашення записано.", "deposit": "Депозит відкрито: реквізити нижче.", "paid": "Тестовий платіж надіслано." },
    "refusal": {
      "LENDING_DISABLED": "Фінансування недоступне на цьому розгортанні.",
      "LOAN_FIAT_UNSUPPORTED": "Поки що SettlX фінансує лише криптоугоди.",
      "LOAN_TOO_LARGE": "Це більше, ніж SettlX фінансує за цією угодою. {{detail}}",
      "LOAN_TERM_INVALID": "Цей строк виходить за межі пропозиції SettlX. {{detail}}",
      "LOAN_EXISTS": "У цієї угоди вже є позика.",
      "LOAN_OVERDUE_BLOCKS": "Погасіть прострочену позику, перш ніж просити іншу.",
      "LOAN_NOT_FOR_PURCHASE": "Угода закупівлі не тримає грошей, тож її не можна профінансувати.",
      "LOAN_LENDER_SHORT": "SettlX зараз не може видати позику, і його повідомлено. Спробуйте пізніше.",
      "LOAN_OVERPAY": "Це більше, ніж ви винні. {{detail}}",
      "LOAN_OFFER_CHANGED": "Пропозиція змінилася: перечитайте її, перш ніж прийняти."
    }
  } },
  "ru": { "loans": {
    "title": "Финансирование",
    "hint": "SettlX может профинансировать до {{pct}}% цены ({{max}} {{currency}}) на срок до {{days}} дней. Гарантийный фонд и остаток цены вносите вы.",
    "amount": "Сумма финансирования ({{currency}})",
    "term": "Срок (дней)",
    "request": "Обратиться в SettlX",
    "requested": "Запрошено: {{amount}} {{currency}} на {{days}} дней",
    "offer": "SettlX предлагает {{amount}} {{currency}} под {{rate}}% годовых на {{days}} дней: {{interest}} {{currency}} процентов к концу срока.",
    "accept": "Принять предложение",
    "decline": "Отклонить предложение",
    "withdraw": "Отозвать",
    "declinedNote": "SettlX отказал: {{note}}",
    "financedLine": "Сумма сделки {{total}} {{currency}}, из них SettlX финансирует {{financed}} {{currency}}: вы вносите {{own}} {{currency}}.",
    "due": "Срок погашения {{date}}",
    "owed": "К оплате сегодня: {{amount}} {{currency}} ({{principal}} основного долга, {{interest}} процентов)",
    "autoRepay": "Деньги, которые сделка возвращает вам, сначала погашают заём.",
    "repayAmount": "Сумма погашения ({{currency}})",
    "repay": "Погасить с моего счёта",
    "network": "Сеть",
    "repayDeposit": "Погасить депозитом",
    "depositTo": "Отправьте {{amount}} {{currency}} в сети {{network}} на {{address}}",
    "depositReceive": "Или обычным переводом на {{address}}",
    "depositStatus": { "AWAITING": "Ожидаем ваш платёж", "PARTLY_CREDITED": "Поступило частично", "CREDITED": "Поступило" },
    "devnetPay": "Оплатить тестовыми деньгами",
    "repayments": "Погашения",
    "source": { "ACCOUNT": "С вашего счёта", "DEAL_RETURN": "Из денег, возвращённых сделкой", "DEPOSIT": "Депозитом", "PUBLIC_RETURN": "Из возврата средств" },
    "status": { "REQUESTED": "Запрошен", "OFFERED": "Предложен", "DECLINED": "Отклонён", "ACCEPTED": "Принят", "DISBURSED": "Действует", "REPAID": "Погашен", "OVERDUE": "Просрочен", "WRITTEN_OFF": "Списан", "CANCELLED": "Отозван" },
    "done": { "requested": "Ваш запрос отправлен в SettlX.", "accepted": "Предложение принято: SettlX выдаст заём, когда сделка будет профинансирована.", "cancelled": "Отозвано.", "repaid": "Погашение записано.", "deposit": "Депозит открыт: реквизиты ниже.", "paid": "Тестовый платёж отправлен." },
    "refusal": {
      "LENDING_DISABLED": "Финансирование недоступно в этом развёртывании.",
      "LOAN_FIAT_UNSUPPORTED": "Пока SettlX финансирует только криптосделки.",
      "LOAN_TOO_LARGE": "Это больше, чем SettlX финансирует по этой сделке. {{detail}}",
      "LOAN_TERM_INVALID": "Этот срок выходит за рамки предложения SettlX. {{detail}}",
      "LOAN_EXISTS": "У этой сделки уже есть заём.",
      "LOAN_OVERDUE_BLOCKS": "Погасите просроченный заём, прежде чем просить новый.",
      "LOAN_NOT_FOR_PURCHASE": "Сделка закупки не держит денег, поэтому её нельзя профинансировать.",
      "LOAN_LENDER_SHORT": "SettlX сейчас не может выдать заём и уже уведомлён. Попробуйте позже.",
      "LOAN_OVERPAY": "Это больше, чем вы должны. {{detail}}",
      "LOAN_OFFER_CHANGED": "Предложение изменилось: перечитайте его, прежде чем принять."
    }
  } }
}
```

Run: `node <scratchpad>/add-locale-namespaces.cjs apps/web/src/locales <scratchpad>/loans-patch.json`

Then, in each locale, add the ledger label in `account.kind` after its `"DEVNET_TOPUP"` line (the line ends without a comma: add one). With the Edit tool, e.g. in `en.json` replace `"DEVNET_TOPUP": "Test money"` with:

```
"DEVNET_TOPUP": "Test money",
      "LOAN_REPAY": "Loan repaid to SettlX"
```

- `fr.json`: `"DEVNET_TOPUP": "Argent de test"` → add `"LOAN_REPAY": "Prêt remboursé à SettlX"`
- `zh.json`: `"DEVNET_TOPUP": "测试资金"` → add `"LOAN_REPAY": "向 SettlX 偿还贷款"`
- `uk.json`: `"DEVNET_TOPUP": "Тестові гроші"` → add `"LOAN_REPAY": "Позику повернено SettlX"`
- `ru.json`: `"DEVNET_TOPUP": "Тестовые деньги"` → add `"LOAN_REPAY": "Заём возвращён SettlX"`

(If back-to-back already put `"B2B_SUPPLIER"` after `DEVNET_TOPUP`, add `LOAN_REPAY` after the last entry of `account.kind` instead.)

- [ ] **Step 6: Typecheck, build, coverage tests**

Run: `cd apps/web && npx tsc -b && SETTLX_BASE=app npm run build`
Expected: no errors.
Run: `cd services/deal-engine && npx jest src/error-code-coverage.test.ts src/step-up-client-coverage.test.ts`
Expected: PASS except the admin loan routes (`/v1/admin/loans/:id/offer`, `/decline`, `/write-off`) in the step-up test, which Task 8 adds. If you prefer each commit green, do Step 1 of Task 8's api.ts additions here.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/loan-ui.ts apps/web/src/components/FinancingPanel.tsx apps/web/src/DealDetail.tsx apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "The deal page has a Financing panel for the buyer and SettlX: ask for part of the price within the limits, read SettlX's offer with the interest at term, accept it with a passkey or decline, see what is owed today and repay from the account or by deposit, and the deal total split into what SettlX finances and what the buyer brings; every loan refusal and the account's LOAN_REPAY entry read in five languages"
```

---

### Task 8: Web — the admin Lending page and the lending settings

**Files:**
- Modify: `apps/web/src/api.ts`
- Create: `apps/web/src/Lending.tsx`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/Admin.tsx`
- Modify: `apps/web/src/locales/{en,fr,zh,uk,ru}.json`

**Interfaces:**
- Consumes: Task 6 admin routes; Task 7 `loan-ui.ts`, `LoanView`, `LoanStatus`.
- Produces: `api.adminLoans`, `offerLoan`, `declineLoan`, `writeOffLoan`, `lendingOverview`, `lendingSettings`, `setLendingSetting`, `devnetFundLender`; `Lending` page; `LendingSettingsRows` in Admin.

- [ ] **Step 1: The admin calls in `api.ts`**

Types:

```ts
export interface AdminLoanRow extends LoanView { dealReference: string | null; borrowerName: string | null }
export interface LendingOverview {
  enabled: boolean; devnet: boolean; lenderAddress: string | null; lenderBalance: string;
  outstandingPrincipal: string; interestEarned: string; acceptedPrincipal: string; depositExcess: string;
}
export type LendingKey = 'loanMaxPct' | 'loanMaxTermDays';
export interface LendingSettings { loanMaxPct: number; loanMaxTermDays: number; bounds: Record<LendingKey, { min: number; max: number }> }
```

Calls:

```ts
  adminLoans: (statuses: LoanStatus[]) => req<{ loans: AdminLoanRow[] }>('GET', `/v1/admin/loans?status=${statuses.join(',')}`),
  offerLoan: (loanId: string, b: { principal: string; aprBps: number; termDays: number }) => withStepUp<LoanView>('POST', `/v1/admin/loans/${loanId}/offer`, b),
  declineLoan: (loanId: string, note: string) => withStepUp<LoanView>('POST', `/v1/admin/loans/${loanId}/decline`, { note }),
  writeOffLoan: (loanId: string, note: string) => withStepUp<LoanView>('POST', `/v1/admin/loans/${loanId}/write-off`, { note }),
  lendingOverview: () => req<LendingOverview>('GET', '/v1/admin/lending'),
  lendingSettings: () => req<LendingSettings>('GET', '/v1/admin/lending/settings'),
  setLendingSetting: (key: LendingKey, value: number) => req<LendingSettings>('PUT', '/v1/admin/lending/settings', { key, value }),
  devnetFundLender: (amount: string) => req<{ txHash: string; amount: string }>('POST', '/v1/admin/lending/devnet-fund', { amount }),
```

- [ ] **Step 2: `apps/web/src/Lending.tsx`**

```tsx
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from './api';
import type { AdminLoanRow, LendingOverview, LoanStatus } from './api';
import { PageHeader } from './components/PageHeader';
import { StatusPill } from './components/StatusPill';
import { Spinner } from './components/Loading';
import { useToast } from './toast';
import { fmtMoney } from './format';
import { bpsOfPercent } from './fee-percent';
import { LOAN_TONE, loanRefusal, rateOf } from './loan-ui';

const FILTERS: Record<string, LoanStatus[]> = {
  REQUESTED: ['REQUESTED'], OFFERED: ['OFFERED', 'ACCEPTED'], ACTIVE: ['DISBURSED'], OVERDUE: ['OVERDUE'],
  CLOSED: ['REPAID', 'WRITTEN_OFF', 'DECLINED', 'CANCELLED'],
};
type Open = { id: string; kind: 'offer' | 'decline' | 'writeOff' } | null;

/** SettlX's lending desk (deal loans): the lender wallet, what is out and earned, and the loan queue. */
export function Lending({ onOpenDeal }: { onOpenDeal: (id: string) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [filter, setFilter] = useState('REQUESTED');
  const [rows, setRows] = useState<AdminLoanRow[] | null>(null);
  const [overview, setOverview] = useState<LendingOverview | null>(null);
  const [open, setOpen] = useState<Open>(null);
  const [form, setForm] = useState({ principal: '', rate: '', termDays: '', note: '' });
  const [busy, setBusy] = useState('');
  const load = () => {
    api.adminLoans(FILTERS[filter]).then((r) => setRows(r.loans)).catch((e) => toast.error(e.message));
    api.lendingOverview().then(setOverview).catch((e) => toast.error(e.message));
  };
  useEffect(() => { load(); }, [filter]);

  const act = async (label: string, fn: () => Promise<unknown>, ok: string) => {
    setBusy(label);
    try { await fn(); toast.success(ok); setOpen(null); load(); }
    catch (e: any) { toast.error(loanRefusal(e, t) ?? e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };
  const start = (l: AdminLoanRow, kind: NonNullable<Open>['kind']) => {
    setOpen({ id: l.id, kind });
    setForm({ principal: l.principal ?? l.requestedAmount, rate: l.aprBps == null ? '' : String(l.aprBps / 100), termDays: String(l.termDays), note: '' });
  };
  const aprBps = bpsOfPercent(form.rate, 0, 10_000);
  const money = (v: string | null) => (v == null ? '—' : `${fmtMoney(v, 6)} USDC`);

  return (
    <div className="space-y-6">
      <PageHeader title={t('lending.title')} subtitle={t('lending.subtitle')} />
      {overview && (
        <section className="panel p-6 grid gap-4 sm:grid-cols-3">
          <div><span className="label block">{t('lending.lenderBalance')}</span><p>{overview.enabled ? money(overview.lenderBalance) : t('lending.disabled')}</p>
            {overview.lenderAddress && <p className="text-xs text-cream-dim break-all">{overview.lenderAddress}</p>}</div>
          <div><span className="label block">{t('lending.outstanding')}</span><p>{money(overview.outstandingPrincipal)}</p></div>
          <div><span className="label block">{t('lending.interestEarned')}</span><p>{money(overview.interestEarned)}</p></div>
          <div><span className="label block">{t('lending.waiting')}</span><p>{money(overview.acceptedPrincipal)}</p></div>
          <div><span className="label block">{t('lending.excess')}</span><p>{money(overview.depositExcess)}</p></div>
          {overview.devnet && overview.enabled && (
            <div className="flex items-end">
              <button className="btn text-sm" disabled={!!busy}
                onClick={() => act('fund', () => api.devnetFundLender('100000'), t('lending.devnetFunded'))}>
                {busy === 'fund' ? <Spinner size={13} /> : t('lending.devnetFund')}
              </button>
            </div>
          )}
        </section>
      )}

      <div className="flex flex-wrap gap-2">
        {Object.keys(FILTERS).map((f) => (
          <button key={f} className={`btn text-sm ${filter === f ? 'btn-gold' : ''}`} onClick={() => setFilter(f)}>{t(`lending.filter.${f}`)}</button>
        ))}
      </div>

      <section className="panel p-0 overflow-x-auto">
        {rows === null ? <div className="p-6"><Spinner /></div> : rows.length === 0 ? <p className="p-6 text-cream-dim">{t('lending.empty')}</p> : (
          <table className="w-full text-sm">
            <thead><tr className="text-left text-cream-dim">
              {['deal', 'borrower', 'requested', 'offer', 'owed', 'due', 'status'].map((c) => <th key={c} className="p-3">{t(`lending.col.${c}`)}</th>)}
              <th className="p-3" />
            </tr></thead>
            <tbody>
              {rows.map((l) => (
                <tr key={l.id} className="border-t border-white/5 align-top">
                  <td className="p-3"><button className="underline" onClick={() => onOpenDeal(l.dealId)}>{l.dealReference ?? l.dealId.slice(0, 8)}</button></td>
                  <td className="p-3">{l.borrowerName ?? '—'}</td>
                  <td className="p-3">{money(l.requestedAmount)} · {l.termDays} d</td>
                  <td className="p-3">{l.principal ? `${money(l.principal)} · ${rateOf(l.aprBps)}%` : '—'}</td>
                  <td className="p-3">{money(l.owed)}</td>
                  <td className="p-3">{l.dueAt ? new Date(l.dueAt).toLocaleDateString() : '—'}</td>
                  <td className="p-3"><StatusPill label={t(`loans.status.${l.status}`)} tone={LOAN_TONE[l.status]} /></td>
                  <td className="p-3 space-y-2 min-w-[16rem]">
                    <div className="flex flex-wrap gap-2">
                      {(l.status === 'REQUESTED' || l.status === 'OFFERED') && <>
                        <button className="btn-gold text-xs" onClick={() => start(l, 'offer')}>{t('lending.offer')}</button>
                        <button className="btn text-xs" onClick={() => start(l, 'decline')}>{t('lending.decline')}</button>
                      </>}
                      {(l.status === 'DISBURSED' || l.status === 'OVERDUE') && (
                        <button className="btn text-xs" onClick={() => start(l, 'writeOff')}>{t('lending.writeOff')}</button>
                      )}
                    </div>
                    {open?.id === l.id && open.kind === 'offer' && (
                      <form className="space-y-2" onSubmit={(e) => { e.preventDefault(); if (aprBps === null) return;
                        void act('offer', () => api.offerLoan(l.id, { principal: form.principal.trim().replace(',', '.'), aprBps, termDays: Number(form.termDays) }), t('lending.offered')); }}>
                        <label className="block"><span className="label">{t('lending.offerAmount')}</span>
                          <input className="field w-full" inputMode="decimal" value={form.principal} onChange={(e) => setForm({ ...form, principal: e.target.value })} /></label>
                        <label className="block"><span className="label">{t('lending.rate')}</span>
                          <input className="field w-full" inputMode="decimal" value={form.rate} aria-invalid={aprBps === null} onChange={(e) => setForm({ ...form, rate: e.target.value })} /></label>
                        <label className="block"><span className="label">{t('lending.termDays')}</span>
                          <input className="field w-full" inputMode="numeric" value={form.termDays} onChange={(e) => setForm({ ...form, termDays: e.target.value.replace(/\D/g, '') })} /></label>
                        <button className="btn-gold text-xs" disabled={!!busy || aprBps === null}>{busy === 'offer' ? <Spinner size={13} /> : t('lending.send')}</button>
                      </form>
                    )}
                    {open?.id === l.id && open.kind !== 'offer' && (
                      <form className="space-y-2" onSubmit={(e) => { e.preventDefault();
                        const call = open.kind === 'decline' ? () => api.declineLoan(l.id, form.note) : () => api.writeOffLoan(l.id, form.note);
                        void act(open.kind, call, open.kind === 'decline' ? t('lending.declined') : t('lending.writtenOff')); }}>
                        <label className="block"><span className="label">{open.kind === 'decline' ? t('lending.declineNote') : t('lending.writeOffNote')}</span>
                          <textarea className="field w-full" rows={2} value={form.note} onChange={(e) => setForm({ ...form, note: e.target.value })} /></label>
                        <button className="btn text-xs" disabled={!!busy || !form.note.trim()}>
                          {busy === open.kind ? <Spinner size={13} /> : open.kind === 'decline' ? t('lending.decline') : t('lending.writeOff')}
                        </button>
                      </form>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}
```

- [ ] **Step 3: Navigation in `App.tsx`**

- `import { Lending } from './Lending';` and add `HandCoins` to the `lucide-react` import.
- `View` union: add `| { name: 'lending' }`.
- `allNavItems`: after the `inspections` item add `{ name: 'lending', labelKey: 'lending.nav', icon: HandCoins, show: isSettlxOperator },`.
- Render: after the `inspections` view line add `{view.name === 'lending' && isSettlxOperator && <Lending onOpenDeal={(id) => setView({ name: 'deal', id })} />}`.

- [ ] **Step 4: "Fees and lending" in `Admin.tsx`**

- In `Fees()`, replace `{t('admin.fees.title')}` with `{t('lending.feesTitle')}`, and add `<LendingSettingsRows />` as the last child of the `<section>` `Fees()` returns.
- Imports: add `LendingKey, LendingSettings` to the `./api` type import.
- Add, below `Fees()`:

```tsx
/** The lending limits (deal loans): the most of a price SettlX finances, and the longest term. */
function LendingSettingsRows() {
  const { t } = useTranslation();
  const toast = useToast();
  const [s, setS] = useState<LendingSettings | null>(null);
  const [pct, setPct] = useState('');
  const [term, setTerm] = useState('');
  const [busy, setBusy] = useState<LendingKey | ''>('');
  const adopt = (v: LendingSettings) => { setS(v); setPct(String(v.loanMaxPct / 100)); setTerm(String(v.loanMaxTermDays)); };
  useEffect(() => { api.lendingSettings().then(adopt).catch((e) => toast.error(e.message)); }, []);
  if (!s) return null;
  const pctBps = bpsOfPercent(pct, s.bounds.loanMaxPct.min, s.bounds.loanMaxPct.max);
  const termOk = /^\d+$/.test(term) && Number(term) >= s.bounds.loanMaxTermDays.min && Number(term) <= s.bounds.loanMaxTermDays.max;
  const save = async (key: LendingKey, value: number) => {
    setBusy(key);
    try { adopt(await api.setLendingSetting(key, value)); toast.success(t('lending.saved')); }
    catch (e: any) { toast.error(e?.body?.error ?? e.message); }
    finally { setBusy(''); }
  };
  return (
    <div className="space-y-4 pt-2">
      <form className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); if (pctBps !== null) void save('loanMaxPct', pctBps); }}>
        <label className="block">
          <span className="label block mb-1.5">{t('lending.maxPct')}</span>
          <span className="flex items-center gap-2">
            <input className="field w-28" inputMode="decimal" value={pct} aria-invalid={pctBps === null} onChange={(e) => setPct(e.target.value)} />
            <span className="text-cream-dim text-sm">%</span>
          </span>
          <span className={`text-xs mt-1 block ${pctBps === null ? 'text-red-600 dark:text-red-400' : 'text-cream-dim/60'}`}>
            {pctBps === null ? t('lending.invalidPct', { min: s.bounds.loanMaxPct.min / 100, max: s.bounds.loanMaxPct.max / 100 }) : t('lending.maxPctHint')}
          </span>
        </label>
        <button type="submit" className="btn text-sm" disabled={pctBps === null || pctBps === s.loanMaxPct || busy !== ''}>
          {busy === 'loanMaxPct' ? <Spinner size={13} /> : t('admin.fees.save')}
        </button>
      </form>
      <form className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end" onSubmit={(e) => { e.preventDefault(); if (termOk) void save('loanMaxTermDays', Number(term)); }}>
        <label className="block">
          <span className="label block mb-1.5">{t('lending.maxTerm')}</span>
          <input className="field w-28" inputMode="numeric" value={term} aria-invalid={!termOk} onChange={(e) => setTerm(e.target.value.replace(/\D/g, ''))} />
          <span className={`text-xs mt-1 block ${!termOk ? 'text-red-600 dark:text-red-400' : 'text-cream-dim/60'}`}>
            {!termOk ? t('lending.invalidTerm', { min: s.bounds.loanMaxTermDays.min, max: s.bounds.loanMaxTermDays.max }) : t('lending.maxTermHint')}
          </span>
        </label>
        <button type="submit" className="btn text-sm" disabled={!termOk || Number(term) === s.loanMaxTermDays || busy !== ''}>
          {busy === 'loanMaxTermDays' ? <Spinner size={13} /> : t('admin.fees.save')}
        </button>
      </form>
    </div>
  );
}
```

(`useToast`, `Spinner`, `bpsOfPercent`, `useEffect`, `useState` are already imported in Admin.tsx; add `useToast` from `./toast` if it is not.)

- [ ] **Step 5: Locale strings — the `lending` namespace**

Write `lending-patch.json` to the scratchpad and run the Task 7 helper with it:

```json
{
  "en": { "lending": {
    "nav": "Lending", "title": "Lending", "subtitle": "Loans SettlX makes to buyers from its own lender wallet.",
    "feesTitle": "Fees and lending", "disabled": "Lending is off: no lender wallet on this deployment.",
    "lenderBalance": "Lender wallet", "outstanding": "Principal outstanding", "interestEarned": "Interest earned",
    "waiting": "Accepted, waiting for funding", "excess": "Deposit surplus to return",
    "devnetFund": "Fund with test money", "devnetFunded": "Test money sent to the lender wallet.",
    "filter": { "REQUESTED": "Requested", "OFFERED": "Offered", "ACTIVE": "Active", "OVERDUE": "Overdue", "CLOSED": "Closed" },
    "col": { "deal": "Deal", "borrower": "Borrower", "requested": "Asked", "offer": "Offer", "owed": "Owed", "due": "Due", "status": "Status" },
    "offer": "Offer", "offerAmount": "Amount (USDC)", "rate": "Rate (% a year)", "termDays": "Term (days)", "send": "Send the offer",
    "offered": "Offer sent.", "decline": "Decline", "declineNote": "Why (the buyer reads this)", "declined": "Declined.",
    "writeOff": "Write off", "writeOffNote": "Why (kept with the loan)", "writtenOff": "Written off.",
    "empty": "No loans here.",
    "maxPct": "Most SettlX finances, share of the price", "maxPctHint": "The buyer always funds the guaranty fund and the rest of the price.",
    "maxTerm": "Longest term, in days", "maxTermHint": "A loan is offered for 1 day up to this.",
    "invalidPct": "A percentage from {{min}} to {{max}}, with two decimals at most.",
    "invalidTerm": "A whole number of days from {{min}} to {{max}}.", "saved": "Setting saved."
  } },
  "fr": { "lending": {
    "nav": "Prêts", "title": "Prêts", "subtitle": "Les prêts que SettlX accorde aux acheteurs depuis son propre portefeuille de prêt.",
    "feesTitle": "Frais et prêts", "disabled": "Les prêts sont désactivés : aucun portefeuille de prêt sur ce déploiement.",
    "lenderBalance": "Portefeuille de prêt", "outstanding": "Capital en cours", "interestEarned": "Intérêts perçus",
    "waiting": "Acceptés, en attente du financement", "excess": "Excédents de dépôt à rendre",
    "devnetFund": "Alimenter avec de l’argent de test", "devnetFunded": "Argent de test envoyé au portefeuille de prêt.",
    "filter": { "REQUESTED": "Demandés", "OFFERED": "Proposés", "ACTIVE": "En cours", "OVERDUE": "En retard", "CLOSED": "Clos" },
    "col": { "deal": "Opération", "borrower": "Emprunteur", "requested": "Demandé", "offer": "Offre", "owed": "Dû", "due": "Échéance", "status": "Statut" },
    "offer": "Proposer", "offerAmount": "Montant (USDC)", "rate": "Taux (% l’an)", "termDays": "Durée (jours)", "send": "Envoyer l’offre",
    "offered": "Offre envoyée.", "decline": "Refuser", "declineNote": "Pourquoi (l’acheteur le lit)", "declined": "Refusé.",
    "writeOff": "Passer en perte", "writeOffNote": "Pourquoi (conservé avec le prêt)", "writtenOff": "Passé en perte.",
    "empty": "Aucun prêt ici.",
    "maxPct": "Part maximale du prix financée par SettlX", "maxPctHint": "L’acheteur apporte toujours le fonds de garantie et le reste du prix.",
    "maxTerm": "Durée maximale, en jours", "maxTermHint": "Un prêt est proposé de 1 jour jusqu’à cette durée.",
    "invalidPct": "Un pourcentage de {{min}} à {{max}}, avec deux décimales au plus.",
    "invalidTerm": "Un nombre entier de jours de {{min}} à {{max}}.", "saved": "Réglage enregistré."
  } },
  "zh": { "lending": {
    "nav": "贷款", "title": "贷款", "subtitle": "SettlX 从自有贷款钱包向买方发放的贷款。",
    "feesTitle": "费用与贷款", "disabled": "贷款已关闭：此部署没有贷款钱包。",
    "lenderBalance": "贷款钱包", "outstanding": "未偿本金", "interestEarned": "已收利息",
    "waiting": "已接受，等待注资", "excess": "待退还的存款余额",
    "devnetFund": "用测试资金充值", "devnetFunded": "测试资金已发送到贷款钱包。",
    "filter": { "REQUESTED": "已申请", "OFFERED": "已报价", "ACTIVE": "进行中", "OVERDUE": "已逾期", "CLOSED": "已结束" },
    "col": { "deal": "交易", "borrower": "借款人", "requested": "申请金额", "offer": "报价", "owed": "应还", "due": "到期日", "status": "状态" },
    "offer": "报价", "offerAmount": "金额（USDC）", "rate": "年利率（%）", "termDays": "期限（天）", "send": "发送报价",
    "offered": "报价已发送。", "decline": "拒绝", "declineNote": "原因（买方可见）", "declined": "已拒绝。",
    "writeOff": "核销", "writeOffNote": "原因（随贷款保存）", "writtenOff": "已核销。",
    "empty": "这里没有贷款。",
    "maxPct": "SettlX 最高融资比例（占价格）", "maxPctHint": "保证金和其余价款始终由买方支付。",
    "maxTerm": "最长期限（天）", "maxTermHint": "贷款期限可为 1 天至此上限。",
    "invalidPct": "{{min}} 到 {{max}} 之间的百分比，最多两位小数。",
    "invalidTerm": "{{min}} 到 {{max}} 之间的整数天数。", "saved": "设置已保存。"
  } },
  "uk": { "lending": {
    "nav": "Позики", "title": "Позики", "subtitle": "Позики, які SettlX надає покупцям зі свого кредитного гаманця.",
    "feesTitle": "Комісії та позики", "disabled": "Позики вимкнено: на цьому розгортанні немає кредитного гаманця.",
    "lenderBalance": "Кредитний гаманець", "outstanding": "Непогашений основний борг", "interestEarned": "Отримані відсотки",
    "waiting": "Прийняті, очікують фінансування", "excess": "Надлишки депозитів до повернення",
    "devnetFund": "Поповнити тестовими грошима", "devnetFunded": "Тестові гроші надіслано на кредитний гаманець.",
    "filter": { "REQUESTED": "Запитані", "OFFERED": "Запропоновані", "ACTIVE": "Діючі", "OVERDUE": "Прострочені", "CLOSED": "Закриті" },
    "col": { "deal": "Угода", "borrower": "Позичальник", "requested": "Запитано", "offer": "Пропозиція", "owed": "Борг", "due": "Строк", "status": "Статус" },
    "offer": "Запропонувати", "offerAmount": "Сума (USDC)", "rate": "Ставка (% річних)", "termDays": "Строк (днів)", "send": "Надіслати пропозицію",
    "offered": "Пропозицію надіслано.", "decline": "Відхилити", "declineNote": "Чому (покупець це читає)", "declined": "Відхилено.",
    "writeOff": "Списати", "writeOffNote": "Чому (зберігається з позикою)", "writtenOff": "Списано.",
    "empty": "Тут немає позик.",
    "maxPct": "Найбільша частка ціни, яку фінансує SettlX", "maxPctHint": "Покупець завжди вносить гарантійний фонд і решту ціни.",
    "maxTerm": "Найдовший строк, днів", "maxTermHint": "Позику пропонують на строк від 1 дня до цього.",
    "invalidPct": "Відсоток від {{min}} до {{max}}, щонайбільше два знаки після коми.",
    "invalidTerm": "Ціле число днів від {{min}} до {{max}}.", "saved": "Налаштування збережено."
  } },
  "ru": { "lending": {
    "nav": "Займы", "title": "Займы", "subtitle": "Займы, которые SettlX выдаёт покупателям из своего кредитного кошелька.",
    "feesTitle": "Комиссии и займы", "disabled": "Займы выключены: в этом развёртывании нет кредитного кошелька.",
    "lenderBalance": "Кредитный кошелёк", "outstanding": "Непогашенный основной долг", "interestEarned": "Полученные проценты",
    "waiting": "Приняты, ждут финансирования", "excess": "Излишки депозитов к возврату",
    "devnetFund": "Пополнить тестовыми деньгами", "devnetFunded": "Тестовые деньги отправлены на кредитный кошелёк.",
    "filter": { "REQUESTED": "Запрошенные", "OFFERED": "Предложенные", "ACTIVE": "Действующие", "OVERDUE": "Просроченные", "CLOSED": "Закрытые" },
    "col": { "deal": "Сделка", "borrower": "Заёмщик", "requested": "Запрошено", "offer": "Предложение", "owed": "Долг", "due": "Срок", "status": "Статус" },
    "offer": "Предложить", "offerAmount": "Сумма (USDC)", "rate": "Ставка (% годовых)", "termDays": "Срок (дней)", "send": "Отправить предложение",
    "offered": "Предложение отправлено.", "decline": "Отклонить", "declineNote": "Почему (покупатель это читает)", "declined": "Отклонено.",
    "writeOff": "Списать", "writeOffNote": "Почему (хранится вместе с займом)", "writtenOff": "Списано.",
    "empty": "Здесь нет займов.",
    "maxPct": "Наибольшая доля цены, которую финансирует SettlX", "maxPctHint": "Покупатель всегда вносит гарантийный фонд и остаток цены.",
    "maxTerm": "Наибольший срок, дней", "maxTermHint": "Заём предлагается на срок от 1 дня до этого.",
    "invalidPct": "Процент от {{min}} до {{max}}, не более двух знаков после запятой.",
    "invalidTerm": "Целое число дней от {{min}} до {{max}}.", "saved": "Настройка сохранена."
  } }
}
```

Run: `node <scratchpad>/add-locale-namespaces.cjs apps/web/src/locales <scratchpad>/lending-patch.json`

- [ ] **Step 6: Typecheck, build, coverage**

Run: `cd apps/web && npx tsc -b && SETTLX_BASE=app npm run build`
Expected: no errors.
Run: `cd services/deal-engine && npx jest src/error-code-coverage.test.ts src/step-up-client-coverage.test.ts`
Expected: PASS.
Run the whole engine suite once: `cd services/deal-engine && npx jest`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/Lending.tsx apps/web/src/App.tsx apps/web/src/Admin.tsx apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "SettlX operators have a Lending page: the lender wallet's balance and address, principal outstanding, interest earned, loans accepted and waiting for funding, deposit surplus to return, test money for the lender on the devnet, and the loan queue by status with offer, decline and write-off behind a passkey; the admin fees panel becomes Fees and lending, with the most of a price SettlX finances and the longest term"
```

---

### Task 9: End to end on the devnet — `src/e2e-loans.ts`

**Files:**
- Create: `services/deal-engine/src/e2e-loans.ts`

**Interfaces:**
- Consumes: the live service routes; `securex/e2e-helpers.ts` (`API`, `Session`, `register`, `registerKey`, `signStep`, `dealWallet`, `operatorSession`, `newDeal`); `DealRepository`; `securex()`; `availableRails()`.
- Produces: a host-only script, typechecked here, run on the devnet host by the controller: `dotenv -e .env -- tsx src/e2e-loans.ts [network]` (default: the first EVM rail).

- [ ] **Step 1: Write the script**

```ts
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { and, eq, sql } from 'drizzle-orm';
import { makeProvider } from '@settlx/securex';
import { db, schema } from './db/client';
import { API, Session, dealWallet, newDeal, operatorSession, register, registerKey, signStep } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { securex } from './securex.service';
import { availableRails, type Network } from './rails/runtime';

/**
 * Deal loans, end to end, on the running service, through the real routes
 * (loans/routes.ts and the deal, finalise, release, refund and deposit routes):
 *
 *   The lender wallet is funded with devnet test money. A secure deal is
 *   financed at 50%: offer, accept, finalise -- the buyer's account is debited
 *   only for the rest, and the lender's transfer of the principal to the
 *   buyer's deal address is on chain. One milestone is released, then the
 *   deal is refunded: what comes back to the buyer repays the loan first
 *   (LOAN_REPAY, moved to the lender wallet). The rest is repaid by hand until
 *   REPAID. A public crypto deal is financed and repaid by deposit. The
 *   refusals. An overdue loan, by moving its due date back in the database:
 *   it blocks another loan until written off.
 *
 *   dotenv -e .env -- tsx src/e2e-loans.ts [network]
 *
 * Run ON THE HOST, against the running service, with its .env (it reads the
 * database, mints operator sessions and approves KYC as the other e2e
 * scripts do). Needs SECUREX_LENDER_KEY set on the service and chain id 90210.
 * Exits non-zero on any failed check.
 */

let failures = 0;
let passes = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) { passes++; console.log(`  ok   ${what}`); } else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};
const note = (what: string) => console.log(`  --   ${what}`);

type Answer = { status: number; body: any; method: string; path: string };
async function answer(s: Session | null, method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { ...(s ? { cookie: `settlx_session=${s.cookie}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed, method, path };
}
const shown = (r: Answer) => `${r.method} ${r.path} -> ${r.status} ${JSON.stringify(r.body).slice(0, 400)}`;
async function refusedWith(what: string, status: number, code: string | null, p: Promise<Answer>) {
  const r = await p;
  check(what, r.status === status && (code === null || r.body?.code === code), shown(r));
  return r;
}
async function must(what: string, p: Promise<Answer>, ok: (r: Answer) => boolean = (r) => r.status >= 200 && r.status < 300) {
  const r = await p;
  check(what, ok(r), shown(r));
  if (!ok(r)) throw new Error(`${what}: ${shown(r)}`);
  return r;
}
async function until<T>(what: string, fn: () => Promise<T>, ok: (v: T) => boolean, ms = 300_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (ok(v)) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

const repo = new DealRepository();
/** A fresh operator session for every call: one lasts 15 minutes, a run longer. */
const op = () => operatorSession();

async function approveKyc(s: Session, tag: string) {
  const k = await repo.upsertKyc({ userId: s.userId!, legalName: `E2E Loans ${tag}`, countryCode: 'FR', documentType: 'passport' });
  await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-loans.ts' });
}
async function securePair() {
  const buyer = await register('BUYER');
  const seller = await register('SELLER');
  await approveKyc(buyer, 'buyer');
  await approveKyc(seller, 'seller');
  await buyer.call('POST', '/v1/account/devnet-topup', {});
  return { buyer, seller };
}
async function login(email: string, password: string, userId: string): Promise<Session> {
  const res = await fetch(`${API}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const body = await res.json();
  if (!res.ok || !cookie || body.mfaRequired) throw new Error(`login ${email}: ${res.status} ${JSON.stringify(body)}`);
  return new Session(cookie, userId);
}
/** A public customer made by SettlX, signed in, KYC approved. */
async function publicPerson(party: 'BUYER' | 'SELLER', tag: string): Promise<Session> {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-loans-${tag}-${suffix}@example.test`;
  const made = await (await op()).call('POST', '/v1/admin/people', { email, name: `E2E loans ${tag} ${suffix}`, party, country: 'FR' });
  const s = await login(email, made.password, made.userId);
  await approveKyc(s, tag);
  const profile = await s.call('GET', '/v1/me/profile');
  if (profile.mode !== 'PUBLIC') await (await op()).call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: 'public' });
  return s;
}
async function signReturnPermit(s: Session, vault: Uint8Array, dealId: string) {
  const r = await s.call('GET', `/v1/deals/${dealId}/securex/return-permit`);
  if (!r.needed) return r;
  const w = await dealWallet(vault, dealId);
  const signature = await w.signTypedData(r.payload.domain, r.payload.types, r.payload.value);
  await s.call('POST', `/v1/deals/${dealId}/securex/return-permit`, { signature, deadline: r.deadline });
  return { ...r, signature };
}
const loanOf = async (s: Session, dealId: string) => (await s.call('GET', `/v1/deals/${dealId}/loan`)).loan;

/** Ask, offer, accept: the loan ACCEPTED on a PROPOSED deal. */
async function financed(label: string, buyer: Session, dealId: string, amount: string, aprBps = 1200, termDays = 30) {
  const asked = await must(`${label}: the buyer asks SettlX to finance ${amount}`,
    answer(buyer, 'POST', `/v1/deals/${dealId}/loan`, { amount, termDays }), (r) => r.status === 201 && r.body?.status === 'REQUESTED');
  await must(`${label}: SettlX offers ${amount} at ${aprBps / 100}% for ${termDays} days`,
    answer(await op(), 'POST', `/v1/admin/loans/${asked.body.id}/offer`, { principal: amount, aprBps, termDays }), (r) => r.body?.status === 'OFFERED');
  const loan = await loanOf(buyer, dealId);
  await must(`${label}: the buyer accepts the offer`, answer(buyer, 'POST', `/v1/deals/${dealId}/loan/accept`,
    { principal: loan.principal, aprBps: loan.aprBps, termDays: loan.termDays }), (r) => r.body?.status === 'ACCEPTED');
  return asked.body.id as string;
}

async function main() {
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  const decimals = await cfg.sx.tokenDecimals();
  const base = (v: string) => ethers.parseUnits(String(v), decimals);
  const units = (v: bigint) => ethers.formatUnits(v, decimals);
  const provider = makeProvider(process.env.SECUREX_RPC!, cfg.chainId);
  const token = new ethers.Contract(cfg.token, ['event Transfer(address indexed from, address indexed to, uint256 value)'], provider);

  // ---- step-up: SettlX's offer and write-off are step-up routes -----------------
  // Like the other e2e scripts, this one has no passkey at the keyboard: it relies on the service's grace mode
  // for an operator with no passkey (e2e-public-fiat.ts checks the same for Delubac).
  const enforcement = process.env.STEP_UP_ENFORCEMENT ?? 'grace';
  const opSub = JSON.parse(Buffer.from((await op()).cookie.split('.')[1], 'base64url').toString()).sub as string;
  const [passkey] = await db.select({ id: schema.authenticators.id }).from(schema.authenticators)
    .where(and(eq(schema.authenticators.subjectId, opSub), eq(schema.authenticators.kind, 'WEBAUTHN'))).limit(1);
  const stepUpOk = enforcement === 'off' || (enforcement !== 'on' && !passkey);
  check("SettlX's step-up routes can run without a passkey at the keyboard (grace, the operator has none)", stepUpOk,
    `STEP_UP_ENFORCEMENT=${enforcement}, operator ${opSub} ${passkey ? 'holds a passkey' : 'has no passkey'}`);
  if (!stepUpOk) process.exit(1);

  // ---- the lender wallet --------------------------------------------------------
  const lending = (await (await op()).call('GET', '/v1/admin/lending'));
  if (!lending.enabled || !lending.lenderAddress) throw new Error('lending is off on the service: set SECUREX_LENDER_KEY');
  await must('the lender wallet is funded with devnet test money', answer(await op(), 'POST', '/v1/admin/lending/devnet-fund', { amount: '100000' }));
  const lender: string = lending.lenderAddress;
  const lenderBal = () => cfg.sx.tokenBalance(lender);

  // ---- a secure deal financed at 50%, and the refusals -------------------------
  console.log('\n== secure deal, 50% financed ==');
  const { buyer, seller } = await securePair();
  const id = await newDeal(buyer, seller); // 1000.00, 60/40, PROPOSED
  await refusedWith('more than 80% of the price is refused', 409, 'LOAN_TOO_LARGE',
    answer(buyer, 'POST', `/v1/deals/${id}/loan`, { amount: '800.01', termDays: 30 }));
  await refusedWith('a term of 0 days is refused', 400, 'LOAN_TERM_INVALID', answer(buyer, 'POST', `/v1/deals/${id}/loan`, { amount: '500', termDays: 0 }));
  await refusedWith('the seller cannot ask', 403, null, answer(seller, 'POST', `/v1/deals/${id}/loan`, { amount: '500', termDays: 30 }));
  await refusedWith('the seller cannot read the loan', 403, null, answer(seller, 'GET', `/v1/deals/${id}/loan`));
  const loanId = await financed('secure', buyer, id, '500');
  await refusedWith('a second loan on the deal is refused', 409, 'LOAN_EXISTS', answer(buyer, 'POST', `/v1/deals/${id}/loan`, { amount: '100', termDays: 30 }));
  const view = await buyer.call('GET', `/v1/deals/${id}`);
  // Before provisioning the quoted total still adds the fee on top (bufferLocation POOLED): compare the split, not a fixed total.
  check('the deal says SettlX finances 500 and the buyer brings the rest',
    base(view.loanFinanced) === base('500') && base(view.dealTotalDue) - base(view.buyerTotalDue) === base('500'), JSON.stringify(view).slice(0, 300));

  const fiatDeal = await newDeal(buyer, seller);
  await db.execute(sql`UPDATE deals SET rail = 'FIAT' WHERE id = ${fiatDeal}`);
  await refusedWith('a fiat deal is refused', 409, 'LOAN_FIAT_UNSUPPORTED', answer(buyer, 'POST', `/v1/deals/${fiatDeal}/loan`, { amount: '100', termDays: 30 }));

  const buyerVault = randomBytes(32);
  const sellerVault = randomBytes(32);
  await registerKey(seller, sellerVault, id);
  await signReturnPermit(seller, sellerVault, id);
  await seller.call('POST', `/v1/deals/${id}/accept`, { signature: (await signStep(seller, sellerVault, id, 'activate')).signature });
  const buyerAddr = await registerKey(buyer, buyerVault, id);
  await signReturnPermit(buyer, buyerVault, id);
  const before = base((await buyer.call('GET', '/v1/account')).balance);
  const lenderBefore = await lenderBal();
  await (await op()).call('POST', `/v1/deals/${id}/finalise/propose`, {});
  const act = await signStep(buyer, buyerVault, id, 'activate');
  const permit = await signStep(buyer, buyerVault, id, 'permit');
  await must('finalised: the deal is funded and active', answer(buyer, 'POST', `/v1/deals/${id}/finalise/cosign`, {
    activateSignature: act.signature, permitSignature: permit.signature, permitDeadline: permit.deadline,
  }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
  const after = base((await buyer.call('GET', '/v1/account')).balance);
  check("the buyer's account was debited only for the rest (600)", before - after === base('600'), `${units(before)} -> ${units(after)}`);
  const loan = await loanOf(buyer, id);
  check('the loan is DISBURSED, due in 30 days', loan.status === 'DISBURSED' && !!loan.disburseTx && !!loan.dueAt, JSON.stringify(loan).slice(0, 300));
  const sent = await token.queryFilter(token.filters.Transfer(lender, buyerAddr), 0, 'latest');
  check("the lender's transfer of the principal to the buyer deal address is on chain",
    sent.length === 1 && ((sent[0] as ethers.EventLog).args[2] as bigint) === base('500') && sent[0].transactionHash === loan.disburseTx, JSON.stringify(sent.map((l) => l.transactionHash)));
  check('the lender wallet paid out exactly the principal', lenderBefore - (await lenderBal()) === base('500'));

  // ---- one release, then a refund: what comes back repays the loan first ------
  await seller.call('POST', `/v1/deals/${id}/milestones/1/claim`, {});
  await buyer.call('POST', `/v1/deals/${id}/milestones/1/accept`, {});
  await (await op()).call('POST', `/v1/deals/${id}/milestones/1/release/propose`, {});
  await seller.call('POST', `/v1/deals/${id}/milestones/1/release/cosign`, { signature: (await signStep(seller, sellerVault, id, 'release-1')).signature });
  const lenderBeforeRefund = await lenderBal();
  await (await op()).call('POST', `/v1/deals/${id}/refund/propose`, {});
  await buyer.call('POST', `/v1/deals/${id}/refund/cosign`, { signature: (await signStep(buyer, buyerVault, id, 'refund')).signature });
  const onChain = await cfg.sx.readDeal((await repo.get(id))!.escrowContractId!);
  const returned = onChain.total - onChain.released + onChain.buffer - onChain.bufferSpent;
  note(`the refund returns ${units(returned)} to the buyer`);
  const acct = await until('the refund to reach the buyer account and repay the loan', () => buyer.call('GET', '/v1/account'),
    (a: any) => a.entries.some((e: any) => e.kind === 'LOAN_REPAY' && e.deal?.id === id));
  const repayEntry = acct.entries.find((e: any) => e.kind === 'LOAN_REPAY' && e.deal?.id === id);
  check('the whole return went to the loan (it owes more): LOAN_REPAY of it', base(repayEntry.amount.replace('-', '')) === returned, repayEntry.amount);
  await until('the repayment to reach the lender wallet', lenderBal, (b) => b - lenderBeforeRefund === returned, 120_000);
  check('the lender wallet got it back', true);
  let l = await loanOf(buyer, id);
  check('the loan still owes the rest, with interest', l.status === 'DISBURSED' && base(l.owed) > base('500') - returned, l.owed);

  // ---- repaid by hand ------------------------------------------------------------
  await refusedWith('repaying more than is owed is refused', 409, 'LOAN_OVERPAY',
    answer(buyer, 'POST', `/v1/loans/${loanId}/repay`, { amount: units(base(l.owed) + base('1')) }));
  for (let i = 0; i < 3 && l.status !== 'REPAID'; i++) {
    await must(`a repayment of ${l.owed} from the account`, answer(buyer, 'POST', `/v1/loans/${loanId}/repay`, { amount: l.owed }));
    l = await loanOf(buyer, id);
  }
  check('the loan is REPAID', l.status === 'REPAID' && base(l.owed) === 0n, JSON.stringify(l).slice(0, 300));

  // ---- a public crypto deal financed, repaid by deposit --------------------------
  const chain = (process.argv[2] as Network | undefined) ?? availableRails().find((n) => n !== 'stellar-testnet');
  if (!chain) note('no EVM rail on this deployment: the public deal is skipped');
  else {
    console.log(`\n== public deal on ${chain}, financed, repaid by deposit ==`);
    const pb = await publicPerson('BUYER', 'pub-buyer');
    const ps = await publicPerson('SELLER', 'pub-seller');
    const refundWallet = ethers.Wallet.createRandom().address;
    const payoutWallet = ethers.Wallet.createRandom().address;
    const c = await must('a public crypto deal', answer(pb, 'POST', '/v1/deals', {
      sellerId: ps.userId, totalAmount: '1000.00', buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR',
      assetDescription: 'E2E loans public cashew', rail: 'CRYPTO', chain, buyerRefundWallet: refundWallet,
    }), (r) => r.status === 201);
    const pid: string = c.body.id;
    await pb.call('PUT', `/v1/deals/${pid}/milestones`, { milestones: [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }] });
    await pb.call('POST', `/v1/deals/${pid}/submit`);
    const pLoan = await financed('public', pb, pid, '500');
    const sv = randomBytes(32);
    await registerKey(ps, sv, pid);
    const sAct = await signStep(ps, sv, pid, 'activate');
    const pp = await ps.call('GET', `/v1/deals/${pid}/securex/return-permit`);
    const sw = await dealWallet(sv, pid);
    const payoutPermit = { signature: await sw.signTypedData(pp.payload.domain, pp.payload.types, pp.payload.value), deadline: pp.deadline };
    await must('the seller accepts with a payout wallet', answer(ps, 'POST', `/v1/deals/${pid}/accept`, { sellerPayoutWallet: payoutWallet, signature: sAct.signature, payoutPermit }));
    const bv = randomBytes(32);
    await registerKey(pb, bv, pid);
    await (await op()).call('POST', `/v1/deals/${pid}/finalise/propose`, {});
    const dep = await pb.call('POST', `/v1/deals/${pid}/securex/deposits`, {});
    check('the deposit asks only for what the buyer brings (600, before the 0.2% fee)',
      base(dep.net) >= base('600') && base(dep.net) - base('600') < base('0.01'), `${dep.amount} -> ${dep.net}`);
    await pb.call('POST', `/v1/deals/${pid}/securex/deposits/${dep.id}/devnet-pay`, {});
    await until('the deposit to be credited', () => pb.call('GET', `/v1/deals/${pid}/securex/deposits`),
      (f: any) => (f.deposits ?? []).some((x: any) => x.id === dep.id && x.status === 'CREDITED'), 600_000);
    const rp = await pb.call('GET', `/v1/deals/${pid}/securex/return-permit`);
    const bw = await dealWallet(bv, pid);
    const refundPermit = { signature: await bw.signTypedData(rp.payload.domain, rp.payload.types, rp.payload.value), deadline: rp.deadline };
    await pb.call('POST', `/v1/deals/${pid}/securex/return-permit`, refundPermit);
    const bAct = await signStep(pb, bv, pid, 'activate');
    const bPermit = await signStep(pb, bv, pid, 'permit');
    await must('the public deal is finalised with the loan paid in', answer(pb, 'POST', `/v1/deals/${pid}/finalise/cosign`, {
      activateSignature: bAct.signature, refundPermit, permitSignature: bPermit.signature, permitDeadline: bPermit.deadline,
    }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
    check('the public loan is DISBURSED', (await loanOf(pb, pid)).status === 'DISBURSED');
    const repayDep = await must('a deposit to the lender wallet is opened for what is owed', answer(pb, 'POST', `/v1/loans/${pLoan}/repay/deposit`, { network: chain }),
      (r) => r.status === 201);
    await pb.call('POST', `/v1/loans/${pLoan}/repay/deposit/${repayDep.body.id}/devnet-pay`, {});
    const paid = await until('the deposit to repay the loan', () => loanOf(pb, pid), (x: any) => x.status === 'REPAID', 900_000);
    check('the public loan is REPAID by DEPOSIT', paid.repayments.some((r: any) => r.source === 'DEPOSIT'), JSON.stringify(paid.repayments));
  }

  // ---- overdue ------------------------------------------------------------------
  console.log('\n== an overdue loan ==');
  const o = await securePair();
  const oid = await newDeal(o.buyer, o.seller);
  const oLoan = await financed('overdue', o.buyer, oid, '300', 1500, 10);
  const ov = randomBytes(32);
  const osv = randomBytes(32);
  await registerKey(o.seller, osv, oid);
  await signReturnPermit(o.seller, osv, oid);
  await o.seller.call('POST', `/v1/deals/${oid}/accept`, { signature: (await signStep(o.seller, osv, oid, 'activate')).signature });
  await registerKey(o.buyer, ov, oid);
  await signReturnPermit(o.buyer, ov, oid);
  await (await op()).call('POST', `/v1/deals/${oid}/finalise/propose`, {});
  const oAct = await signStep(o.buyer, ov, oid, 'activate');
  const oPermit = await signStep(o.buyer, ov, oid, 'permit');
  await must('the deal is funded with its loan', answer(o.buyer, 'POST', `/v1/deals/${oid}/finalise/cosign`, {
    activateSignature: oAct.signature, permitSignature: oPermit.signature, permitDeadline: oPermit.deadline,
  }), (r) => r.body?.status === 'EXECUTED');
  await db.execute(sql`UPDATE deal_loans SET due_at = now() - interval '1 day' WHERE id = ${oLoan}`);
  const queue = await (await op()).call('GET', '/v1/admin/loans?status=OVERDUE');
  check("past its due date, the loan is OVERDUE in SettlX's queue", queue.loans.some((x: any) => x.id === oLoan), JSON.stringify(queue.loans.map((x: any) => x.id)));
  const next = await newDeal(o.buyer, o.seller);
  await refusedWith('a buyer with an overdue loan cannot ask for another', 409, 'LOAN_OVERDUE_BLOCKS',
    answer(o.buyer, 'POST', `/v1/deals/${next}/loan`, { amount: '100', termDays: 30 }));
  await must('SettlX writes the overdue loan off, with a note', answer(await op(), 'POST', `/v1/admin/loans/${oLoan}/write-off`, { note: 'e2e: written off' }),
    (r) => r.body?.status === 'WRITTEN_OFF');
  await must('then the buyer may ask again', answer(o.buyer, 'POST', `/v1/deals/${next}/loan`, { amount: '100', termDays: 30 }), (r) => r.status === 201);

  console.log(`\n${passes} passed, ${failures} failed`);
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
```

- [ ] **Step 2: Typecheck**

Run: `cd services/deal-engine && npx tsc --noEmit -p .`
Expected: no errors. (The script is not run here: the controller runs it on the devnet host after deploying, with `SECUREX_LENDER_KEY` set on the service.)

- [ ] **Step 3: Commit**

```bash
git add services/deal-engine/src/e2e-loans.ts
git commit -m "An end-to-end script for deal loans on the devnet: the lender wallet funded with test money, a secure deal financed at 50% whose account pays only the rest while the lender's principal reaches the buyer's deal address on chain, a refund after one release repaying the loan first, a manual repayment to REPAID, a public crypto deal financed and repaid by deposit, the refusals, and an overdue loan that blocks another until written off"
```

---

### Task 10: Documentation for back-to-back deals and deal loans

**Files:**
- Modify: `docs/Technical Architecture.md`, `docs/Escrow-Transactions-Reference.md`, `docs/deal-state-machine.md`, `docs/domain-model.md`, `docs/api-specification.md`, `docs/Confidentiality-Spec.md`, `docs/How-SettlX-Is-Secured.md`, `docs/How-SettlX-Is-Secured.docx`, `docs/Mainnet-Readiness.md`

**Interfaces:**
- Consumes: both specs and the merged code of both features.
- Produces: documents that say what the code does after both features.

- [ ] **Step 1: Read before writing**

Read `docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md` and `docs/superpowers/specs/2026-11-24-deal-loans-design.md`, then the merged code: `services/deal-engine/src/loans/`, the back-to-back module and routes (find them with `git log --oneline -- services/deal-engine/src | head -30` and `grep -rn "deal_links\|registerB2bRoutes" services/deal-engine/src`), `drizzle/0039_*.sql`, `drizzle/0040_deal_loans.sql`, `accounts/sweep.ts`, `rails/public-payouts.ts`, `fiat/payouts.ts`, `rails/eraser.ts`, `compliance/record.ts`. Every statement below must match what that code does; where the code differs from a spec, describe the code and mention the difference to the controller.

- [ ] **Step 2: `docs/Technical Architecture.md`**

Add a section "Trade finance" with two subsections, each naming its module, tables and passes:
- **Back-to-back deals:** trader status (`customers.trader`, set by SETTLX with step-up `admin-trader`); the sale/purchase pair in `deal_links`; the purchase deal private, no escrow, ACTIVE with the sale; the extra `b2bFeeBps` (default 1%) collected on chain with the deal fee at activation; the split at collection in `accountsTick` / `publicPayoutsTick` / `fiatPayoutsTick` (supplier `DUE` rows in `b2b_supplier_payouts` paid first, the chain-ahead-of-database guard), supplier channels ACCOUNT / WALLET / WIRE, ledger kind `B2B_SUPPLIER`.
- **Deal loans:** the lender wallet (`SECUREX_LENDER_KEY`, refused if equal to the hot wallet key), `deal_loans` / `loan_repayments`, the operator decision, disbursement inside `SecurexSettlement.fund` before the balance read (claim, write-down before broadcast), automatic repayment hooks beside the back-to-back split (buyer side only), repayment by deposit minted to the lender, the loans pass (overdue hourly, deposits, hot→lender transfers), the bridge map's in-flight term, the public reserve's loan terms.
Update the existing component list / pass list (`railsTick` order: erase, rails, accounts, public payouts, fiat, loans, reserves) and the key list (add `SECUREX_LENDER_KEY`).

- [ ] **Step 3: `docs/Escrow-Transactions-Reference.md`**

No contract change: say so. Add the transactions both features add around the escrow: the lender's ERC-20 transfer to the buyer's deal address just before `permitAndFund` (and that the escrow cannot tell borrowed money from the buyer's); the hot wallet's transfer to the lender for each repayment; deposits minted to the lender; the back-to-back fee inside `activate`'s `FeePaid` (base + b2b bps), and the supplier's share leaving the trader's deal address at collection (account credit, vault payout, wire order) rather than through the escrow (`to == buyer || to == seller` still holds).

- [ ] **Step 4: `docs/deal-state-machine.md`**

Add the loan state machine (REQUESTED → OFFERED → ACCEPTED → DISBURSED → REPAID | OVERDUE → REPAID | WRITTEN_OFF; REQUESTED/OFFERED → DECLINED; REQUESTED/OFFERED/ACCEPTED → CANCELLED, by the buyer or by the loans pass when the deal moves on) with who moves each edge and the deal states in which it can happen (DRAFT, PROPOSED, ACCEPTED before funding). Add the back-to-back pair: the purchase deal DRAFT → PROPOSED → ACCEPTED, then ACTIVE in the same transaction as the sale's FINALISE, COMPLETED / REFUNDED following the sale; the link LINKED → ACTIVE → CLOSED | CANCELLED; the sale's accept refused until the purchase is ACCEPTED; purchase milestone states mirroring the sale's releases.

- [ ] **Step 5: `docs/domain-model.md`**

Add the entities and their relations: `customers.trader`; `deal_links` (sale ↔ purchase, trader); `b2b_supplier_payouts`; `milestones.tranche_amount` now written for purchase deals; `deals.b2b_fee_bps`; `deal_loans` (deal, borrower) and `loan_repayments`; `deposit_intents.loan_id`; ledger kinds `B2B_SUPPLIER`, `LOAN_REPAY`; platform settings `b2bFeeBps`, `loanMaxPct`, `loanMaxTermDays`.

- [ ] **Step 6: `docs/api-specification.md`**

Document every new route of both features with method, path, who may call it, body, answer, step-up op and refusal codes. Loans: the 14 routes of Task 6 with `LENDING_DISABLED`, `LOAN_FIAT_UNSUPPORTED`, `LOAN_TOO_LARGE`, `LOAN_TERM_INVALID`, `LOAN_EXISTS`, `LOAN_OVERDUE_BLOCKS`, `LOAN_NOT_FOR_PURCHASE`, `LOAN_LENDER_SHORT` (also on `finalise/cosign`), `LOAN_OVERPAY`, `LOAN_OFFER_CHANGED`; the new fields of `GET /v1/deals/:id` (`dealTotalDue`, `loanFinanced`, `buyerTotalDue` meaning what the buyer brings). Back-to-back: its routes as merged (`PUT /v1/admin/people/:userId/trader`, `POST /v1/deals/:saleId/purchase`, document forward, purchase dispute resolve, the fee fields `b2bFeeBps`/`b2bFeeAmount`/`backToBack`) with their codes (`TRADER_KYC_REQUIRED`, `TRADER_HAS_OPEN_PAIRS`, `B2B_SALE_NOT_LINKABLE`, `TRADER_REQUIRED`, `B2B_SUPPLIER_INVALID`, `B2B_MILESTONES_MISMATCH`, `B2B_MARGIN_NEGATIVE`, `B2B_PURCHASE_NOT_ACCEPTED`, `B2B_PURCHASE_DISPUTED`, and any others the merged code sends — grep `code: 'B2B_\|code: 'TRADER_'`).

- [ ] **Step 7: `docs/Confidentiality-Spec.md`**

Update the column classification (§3c.3): `deal_loans.note` sealed under the borrower's key; every other loan column structural; the back-to-back tables' classification as merged. Add the visibility rules: a loan is between the buyer and SettlX (the seller sees nothing; `GET /v1/deals/:id` shows loan fields to the buyer and SettlX only); loan audit events are platform-level; a loan and its repayments survive the deal's erasure, keeping the blanked deal's id; the compliance record carries the loan. Back-to-back: each party sees only their own deal (the table of spec §3), the purchase deal always private and erased at close, `deal_links` and supplier payouts deleted by `eraseDeal`, forwarded documents copied with their own blob and SHA-256, and the accepted public-crypto trace of a supplier payout.

- [ ] **Step 8: `docs/How-SettlX-Is-Secured.md`**

In plain words for clients: SettlX can finance part of a deal from its own money, never from client balances (the hot wallet holds exactly the clients' balances; the lender wallet is a separate key); a loan is repaid first from what the financed deal returns; nobody else learns of the loan. Back-to-back: the end buyer's escrow pays the supplier only when the matched sale milestone is released; neither outside party learns who the other is or what they pay; the purchase deal is erased when it closes. Update section 5 ("What is live today") with both features as built on the devnet.

Then regenerate the Word copy. Write this script to the scratchpad and run it with `python -I <scratchpad>/md2docx.py docs/How-SettlX-Is-Secured.md docs/How-SettlX-Is-Secured.docx` (python-docx 1.2 is installed; the conventions are those of commit 809d0a8). Open the result and compare its headings, tables and quotes with the previous version before committing:

```python
import re, sys
from docx import Document
from docx.shared import Pt

src, out = sys.argv[1], sys.argv[2]
doc = Document()
INLINE = re.compile(r'(\*\*[^*]+\*\*|`[^`]+`|\*[^*]+\*)')

def runs(par, text):
    for part in INLINE.split(text):
        if not part:
            continue
        if part.startswith('**') and part.endswith('**'):
            par.add_run(part[2:-2]).bold = True
        elif part.startswith('`') and part.endswith('`'):
            r = par.add_run(part[1:-1]); r.font.name = 'Consolas'; r.font.size = Pt(9.5)
        elif part.startswith('*') and part.endswith('*') and len(part) > 2:
            par.add_run(part[1:-1]).italic = True
        else:
            par.add_run(part)

lines = open(src, encoding='utf-8').read().splitlines()
i = 0
while i < len(lines):
    line = lines[i]
    if not line.strip():
        i += 1; continue
    m = re.match(r'^(#{1,3})\s+(.*)$', line)
    if m:
        doc.add_heading(m.group(2).strip(), level=len(m.group(1)))
        i += 1; continue
    if line.startswith('|'):
        rows = []
        while i < len(lines) and lines[i].startswith('|'):
            cells = [c.strip() for c in lines[i].strip().strip('|').split('|')]
            if not all(re.fullmatch(r':?-{3,}:?', c) for c in cells):
                rows.append(cells)
            i += 1
        table = doc.add_table(rows=len(rows), cols=max(len(r) for r in rows))
        table.style = 'Table Grid'
        for r, cells in enumerate(rows):
            for c, text in enumerate(cells):
                cell = table.cell(r, c); cell.text = ''
                runs(cell.paragraphs[0], text)
                if r == 0:
                    for run in cell.paragraphs[0].runs: run.bold = True
        continue
    if line.startswith('> '):
        quote = []
        while i < len(lines) and lines[i].startswith('>'):
            quote.append(lines[i][1:].strip()); i += 1
        runs(doc.add_paragraph(style='Intense Quote'), ' '.join(quote))
        continue
    if re.match(r'^\s*[-*]\s+', line):
        runs(doc.add_paragraph(style='List Bullet'), re.sub(r'^\s*[-*]\s+', '', line))
        i += 1; continue
    para = [line.strip()]
    i += 1
    while i < len(lines) and lines[i].strip() and not re.match(r'^(#|\||>|\s*[-*]\s)', lines[i]):
        para.append(lines[i].strip()); i += 1
    runs(doc.add_paragraph(), ' '.join(para))
doc.save(out)
```

(Fallback if python-docx is unavailable: `pandoc docs/How-SettlX-Is-Secured.md -o docs/How-SettlX-Is-Secured.docx`.)

- [ ] **Step 9: `docs/Mainnet-Readiness.md`**

- Header: `Last reviewed 2026-11-24.`
- Section A, add after A9:

```
| A10 | Counsel's position on SettlX lending to client companies from its own funds: licence, rate and disclosure rules per market, the loan terms the buyer accepts | Counsel | Open | Deal loans (`services/deal-engine/src/loans/`): SettlX lends from its own lender wallet, never client money; simple interest, actual/365; repaid first from what the financed deal returns. Crypto deals only. |
```

- Section D, add after D8:

```
| D9 | The lender wallet key (`SECUREX_LENDER_KEY`) held like the other platform keys: out of `.env` (D5), its own holder, never the hot wallet's key | Platform | Open | The engine turns lending off when the lender key is the hot wallet's. |
```

- Section E, add after E6:

```
| E7 | Lender wallet funding and limits: how SettlX's own capital reaches it, a ceiling per loan and in total, who approves a refill | SettlX + platform | Open | `loanMaxPct` (80%) and `loanMaxTermDays` (365) are settings; a short lender wallet refuses funding (`LOAN_LENDER_SHORT`) and is audited. On the devnet it is funded with test money (`POST /v1/admin/lending/devnet-fund`, chain 90210 only). |
```

- Refresh statuses that moved since 2026-10-28, checking each against `git log --oneline --since=2026-10-28` and the code before writing it:
  - G1.0 → **Done** on testnets: "Built 2026-11-13 on testnets: one generic EVM rail driven by a chain registry (chain ID, RPC, USDC address and decimals, confirmations, explorer); a mainnet chain is a registry entry, a deployment and its vaults." E1's note: the code knows the testnet EVM chains in the registry and `stellar-testnet`.
  - D6 → **In progress**: "Custody v2 on testnets: each chain's reserves in 2-of-3 vaults with guardians, a co-signer that watches with a heartbeat and alerts; the three keys still to be given to separate holders on hardware."
  - D4 → **In progress** if the co-signer's heartbeat and alerts are the only monitoring built (say so).
  - F: add `| F4 | Inspections ordered through Outspection, carried by SettlX's operator; fees charged from the guaranty fund | Platform | Done | An API integration with Outspection is open. |` (renumber if F4 exists).
  - B1's note: the escrow now keeps each operation's nonces in its own domain (per-operation escrow nonces, keyed by the operation's typehash); the audit covers that version.
  - Add to section F (or the section where back-to-back belongs, as merged): back-to-back deals built (trader status, split at collection, 1% fee), and deal loans built (crypto only, fiat loans out of scope).
- Add one line to section B:

```
| B5 | Post-quantum readiness | Platform | Open | Symmetric encryption (AES-256-GCM) and hashes (SHA-256, keccak-256) are fine. secp256k1, ed25519 and passkey (P-256) signatures are not quantum-safe and follow the chains' and WebAuthn's own migrations. Enable hybrid X25519+ML-KEM TLS on the servers. |
```

- [ ] **Step 10: Check and commit**

Re-read each changed document against the code for one claim per section (routes exist, table names, pass order). Then:

```bash
git add "docs/Technical Architecture.md" docs/Escrow-Transactions-Reference.md docs/deal-state-machine.md docs/domain-model.md docs/api-specification.md docs/Confidentiality-Spec.md docs/How-SettlX-Is-Secured.md docs/How-SettlX-Is-Secured.docx docs/Mainnet-Readiness.md
git commit -m "Docs for back-to-back deals and deal loans: the architecture, the escrow's surrounding transactions (no contract change), the deal, pair and loan state machines, the domain model, every new route and refusal code, what each party sees and what erasure keeps, the plain-words security note and its Word copy, and the mainnet list reviewed on 2026-11-24 with counsel on lending (A10), the lender key (D9), lender funding and limits (E7), the generic EVM rail done on testnets, custody v2 and its co-signer in progress, inspections through Outspection, per-operation escrow nonces, and post-quantum readiness"
```

---

## Self-review

- **Spec coverage:** §Decisions 1 (buyer only, purchase refused: Task 1/6), 2 (lender wallet, never hot: Task 3), 3 (crypto only: Task 1), 4 (principal only, buffer by the buyer: `maxPrincipal` on the price, `shortfallWithLoan`: Tasks 1/3), 5 (simple actual/365, interest first, overdue keeps accruing: Task 1/5), 6 (operator decides, step-up accept: Task 6), 7 (disbursement inside funding: Task 3), 8 (returns repay first, automatic: Task 4), 9 (survives erasure: Task 5). §1 data: Task 2. §2.1–2.7: Tasks 3–6. §3 screens: Tasks 7–8. §4: Task 5. §5: Task 10. §7 unit tests: Tasks 1–6; e2e: Task 9.
- **Integration with back-to-back:** hooks sit on the buyer side only; eraser guard by its new name `owedBeforeErase`; ledger kind list keeps `B2B_SUPPLIER`; purchase check reads `deal_links`; migration 0040 after 0039.
- **Types:** `LoanStore` methods used in routes/tests (`byId`, `ofDeal`, `hasOverdue`, `isPurchaseDeal`, `request`, `transition`, `repayments`, `list`, `totals`, `markOverdue`) are all declared in Task 2; `RepayTransferDeps.record(id, claim, s)` matches `recordRepaymentTransfer(id, claim, s)`.
