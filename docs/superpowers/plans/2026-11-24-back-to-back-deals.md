# Back-to-Back Deals Implementation Plan

> **Superseded by `docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md` for the split** (plan `2026-11-26-escrow-supplier-carveout.md`). The collection-time split this plan builds (`sale-split.ts`, `account-split.ts`, `released.ts`, `b2b_held`, `B2B_TRANCHE_DIVERTED`) was removed on 2026-11-26: the escrow pays the supplier's share in the release itself. Kept as the record of what was built first.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A trader that SettlX has granted the status links a private purchase deal with a supplier to a sale deal an end buyer proposed to them; only the sale's escrow holds money, the end buyer pays an extra 1% back-to-back fee on chain at activation, and each time the engine collects a released sale tranche from the trader's deal address it pays the supplier's matched amount first (account credit, wallet payout or wire order) and the trader the rest.

**Architecture:** Everything new lives in `services/deal-engine/src/b2b/`: pure rules (`trader.ts`, `purchase.ts`, `lifecycle.ts`, `view.ts`, `split.ts`), the money writers that run inside the split's database transaction (`tx-writes.ts`, `writers.ts`, `account-split.ts`), the purchase eraser (`eraser.ts`) and the Fastify routes (`routes.ts`, `registerB2bRoutes(app, deps)`, tested with `app.inject` like `inspections/routes.ts`). `server.ts` keeps its existing routes and only calls into `b2b/` where an existing route (accept, reject, cancel, dispute, release, refund, finalise, GET deal) must behave differently for a linked pair. The three collection passes (`accounts/sweep.ts`, `rails/public-payouts.ts`, `fiat/payouts.ts`) gain an optional split port: for a linked sale they collect only what the chain-ahead guard allows and split each collected transfer in one transaction (`repo.splitCollection`). The escrow contract is unchanged.

**Tech Stack:** TypeScript, pnpm workspaces, Fastify 5, Drizzle ORM 0.45 on Postgres (hand-written SQL migrations), ethers 6, Jest + ts-jest, React 19 + Vite + i18next.

**Spec:** `docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md` (approved; it governs). Code map: `.superpowers/sdd/trade-finance-map.md` (line numbers there drift; every path and line this plan relies on was re-read on 2026-11-24).

## Global Constraints

- Repo `D:\Sermium\SettlX-rc`, branch `trade-finance`. Never switch branches. Never push.
- Commit messages: plain sentences saying what now holds, in the repo's style (`git log --oneline -10`). No `Co-Authored-By`, no Claude or AI attribution of any kind, no conventional-commit prefixes.
- Stage exact paths only (`git add <path> <path>`). Never `git add -A` or `git add .`. Never stage `contracts/escrow/test_snapshots/*` (modified in the working tree, not ours), `.superpowers/`, or the untracked `docs/*.pdf` / `docs/*.pptx` files.
- Money is integer base units (`bigint`) in every new computation; never `Number` or floats for money. Decimal strings (`'1250.50'`) are parsed with `ethers.parseUnits` / `displayToBase` and printed with `ethers.formatUnits`. Request amounts are money with at most two decimals, matching `POST /v1/deals`'s `totalAmount` pattern `^\d+(\.\d{1,2})?$`.
- The deal escrow contract is unchanged: no change in the chain repo `D:\Sermium\private blockchain`, no change to `services/securex/src/abi.ts`.
- Migration number `0039` belongs to this feature (one file, `0039_back_to_back.sql`); `0040` is reserved for the loans feature. Migrations are hand-written SQL in `services/deal-engine/drizzle/NNNN_name.sql`, statements separated by `--> statement-breakpoint`, plus a manual entry appended to `drizzle/meta/_journal.json` with `when` = previous `when` + 86400000. Edit `src/db/schema.ts` by hand in the same task. Never run `drizzle-kit generate`.
- New encrypted-at-rest columns go in `src/crypto/schema-map.ts`. This feature adds none: the new tables carry ids, states, channels and base-unit amounts only (like `securex_withdrawals`), and erasure deletes them.
- New routes go in `services/deal-engine/src/b2b/routes.ts` as `registerB2bRoutes(app, deps)`, registered from `server.ts`, tested with `Fastify()` + `app.inject` as `src/inspections/routes.test.ts` does.
- Every machine-readable refusal `code: 'X'` written in `server.ts` or in a file listed in `LITERAL_CODE_SOURCES` (`src/error-code-coverage.test.ts`) must appear in the web source (`apps/web/src/mode-refusal.ts` for this feature) or in that test's `MESSAGE_IS_ENOUGH`. `src/b2b/refusals.ts` and `src/b2b/routes.ts` are added to `LITERAL_CODE_SOURCES`.
- Every route whose handler calls `requireStepUp` must be called through `withStepUp` in `apps/web/src/api.ts` (`src/step-up-client-coverage.test.ts`); that test is extended to read `src/b2b/routes.ts` too. New step-up operations: `admin-trader` and `b2b-resolve` (`src/step-up.ts`).
- Every user-visible string in the web app goes through i18next and exists in all five locales: `apps/web/src/locales/{en,fr,zh,uk,ru}.json`. These files are CRLF-terminated and hand-formatted (some objects on one line): edit them in place (Edit tool), never by parsing and re-serialising the JSON, which would rewrite unrelated lines.
- Tests make no network calls: chain, hot wallet, rails and database are faked.
- Comments explain why, not what. When a change makes an existing comment untrue, update that comment in the same task.
- Devnet data is disposable: no backfill of existing deals or customers.
- Never read `.env` files and never print secrets.

## Commands (verified 2026-11-24)

| Package | Unit tests | Typecheck / build |
|---|---|---|
| `services/deal-engine` | `cd services/deal-engine && npx jest <path>`; whole suite `npx jest` | `cd services/deal-engine && npx tsc --noEmit -p .` (test files are type-checked by ts-jest when they run) |
| `packages/shared`, `services/securex` | not changed by this plan | consumed as built `dist`: if a task ever touches them, run `npx tsc -b` in that package |
| `apps/web` | none (no test runner) | `cd apps/web && npx tsc -b` (NOT `tsc -p .`, which checks nothing); build: `SETTLX_BASE=app npm run build` in Git Bash (`$env:SETTLX_BASE='app'; npm run build` in PowerShell) |

## Decisions this plan takes (spec points interpreted)

1. **"At least as far as PROPOSED"** (spec §2): read with "the sale is PROPOSED with no link yet" in the same section. A purchase is linked only while the sale is exactly `PROPOSED`; a sale already ACCEPTED is past the point where the trader could still refuse it. `B2B_SALE_NOT_LINKABLE` covers: not PROPOSED, not SecureX, or a live link already there.
2. **One live link per sale:** `deal_links.sale_deal_id` is unique among links that are not `CANCELLED` (a partial unique index), so a sale whose purchase was cancelled before activation can be linked again. `purchase_deal_id` is unique outright.
3. **A persistent role on the deal row:** `deals.b2b_role` (`'SALE'`, `'PURCHASE'` or null) in addition to `b2b_fee_bps`. The link row is deleted when either side is erased (spec §5), but the purchase must still be recognised by the eraser afterwards (it has no escrow to read) and the public sale must still hide the trader's payouts from the end buyer after its link is gone. `'SALE'` is cleared when the link is cancelled before activation.
4. **The fee cap:** the escrow takes the fee from the 10% guaranty fund and `create` requires `fee <= buffer`. The back-to-back fee applied at link time is `min(setting, 1000 - baseFeeBps)`, so a sale's total `feeBps` never exceeds 1000 whatever the two settings are.
5. **Fee lines:** `GET /v1/deals/:id` returns `feeAmount` = the base deal fee only, `b2bFeeAmount` = the back-to-back fee, `b2bFeeBps`, and `backToBack: true` on a linked sale (to every party: the end buyer must see it, the trader knows). Both computed by integer arithmetic on 7-decimal units (`b2b/purchase.ts feeLines`).
6. **Cancelling the purchase "while the sale is not ACTIVE":** allowed only while the sale is `DRAFT` or `PROPOSED`. Once the trader has accepted the sale, the trader's activate signature covers the fee with the back-to-back part; resetting the fee would break the sale's activation. A purchase cancel after that is refused with `B2B_PAIR_LOCKED` (new code). Cancelling the sale (end buyer, before funding) still cancels the purchase.
7. **Operations that do not apply to a purchase deal** (edit milestones or terms, finalise, milestone release, refund) are refused with `B2B_PURCHASE_MANAGED` (new code). The trader edits a rejected purchase's amounts with `PUT /v1/deals/:saleId/purchase {amounts}` (same checks as creation) instead of the generic milestone editor.
8. **Purchase milestone states:** `PENDING` -> (`CLAIMED` by the supplier, optional) -> `RELEASED` (its sale milestone was released; the supplier's payout row is `DUE`) -> `PAID` (that row is `PAID`), or `REFUNDED`. "Every purchase milestone is PAID" (spec §4 Completion) is read on this state. The trader may dispute a purchase milestone from `PENDING`, `CLAIMED` or `ACCEPTED` (the supplier may never claim); the earlier state is kept in `milestones.pre_dispute_state` so the operator's resolve sets it back.
9. **The split when the collection is short** (spec §4.2): the pass collects only the prefix of `DUE` rows (in `seq` order) that the balance covers, leaving the rest on the deal address, and the trader gets nothing from that collection. Money owed to the supplier is never handed to the trader. At crediting time each collected transfer pays `DUE` rows in `seq` order while they fit and the trader the remainder (`b2b/split.ts allocate`).
10. **Where supplier money rows live:** the supplier's withdrawal (`securex_withdrawals`, purpose `B2B_SUPPLIER`, party `SUPPLIER`) and wire order (`fiat_wire_orders`, party `SUPPLIER`) carry the **purchase** deal's id, so nothing in the sale's views (`/payouts`, `/wire`) lists them, and the supplier's ledger credit (`B2B_SUPPLIER`) carries the purchase deal's id too. The payer treats `B2B_SUPPLIER` withdrawals as public payouts (HELD instead of FAILED, burned from the hot wallet without a permit).
11. **The end buyer does not see the trader's payout amounts:** on a back-to-back sale, `GET /v1/deals/:id/payouts` and `GET /v1/deals/:id/wire` show the end buyer only the BUYER-party rows. Otherwise tranche minus trader payout would reveal the supplier's price (spec §3: the end buyer learns only that the sale is back-to-back).
12. **Audit events that name both deals** (`B2B_LINKED`, `B2B_UNLINKED`) are written to the platform log (`dealId` null), never to either deal's chain: a party reads its own deal's history.
13. **Documents:** `deal_documents` stores no file, only a sealed filename and its SHA-256 (hash-anchored). "Its own blob copy" is therefore a new row on the sale, sealed under the sale's own deal key, with the same SHA-256; there is no blob to copy.
14. **Supplier wire orders are kept after the purchase is erased** (`eraseDeal` never deletes `fiat_*` rows: they are the bank's records and feed custody backing). The purchase eraser waits until every supplier wire order is `SENT` and every supplier withdrawal is final.
15. **Trader checks read the database:** the trader flag is not in the JWT; `actsAs(u, want)` in `server.ts` reads `customers.trader` when `u.party !== want`, so a grant or revocation holds at once. `GET /v1/deals` lists a trader's deals on both sides.
16. **Decimals:** mirror tokens are deployed with the USDC mirror's decimals (`fiat/deploy-token.ts` reads them from `SECUREX_TOKEN`), so the deal token's decimals are read once with `(await securexEnv()).decimals` wherever a deal's tranches are converted.
17. **SettlX's release signature while a purchase milestone is DISPUTED** is refused on the release propose and cosign routes when the approver is `SETTLX`. The relay route (`POST /v1/securex/deals/:dealId/release`) relays signatures the parties gathered; SettlX's seat only signs inside `quorum()` when SETTLX approved through propose/cosign, so the two guarded routes cover it.
18. **Web role on a deal page:** for a customer, `DealDetail.tsx` derives BUYER/SELLER from the deal's `buyerId`/`sellerId` (the trader is buyer on one deal, seller on the other), falling back to the session's party only while the deal loads. Creating a deal from the Deals screen stays tied to the session's party (the trader does not need it: the purchase is created from the sale page).
19. **The supplier picker** in the "Buy for this sale" form reads `GET /v1/contacts` (the trader's mode). A supplier in another mode is still accepted by the server; picking one from the web needs SettlX to add the contact in the trader's mode. Accepted limitation.

## File Structure

**services/deal-engine**
- Create `drizzle/0039_back_to_back.sql`; modify `drizzle/meta/_journal.json`.
- Modify `src/db/schema.ts`: `customers.trader`; `deals.b2bFeeBps`, `deals.b2bRole`; `milestones.preDisputeState`; tables `dealLinks`, `b2bSupplierPayouts`.
- Modify `src/settings.ts` (+ test): fee key `b2bFeeBps`.
- Modify `src/step-up.ts`: operations `admin-trader`, `b2b-resolve`.
- Create `src/b2b/refusals.ts` (every new code), `src/b2b/trader.ts`, `src/b2b/purchase.ts`, `src/b2b/lifecycle.ts`, `src/b2b/view.ts`, `src/b2b/split.ts`, `src/b2b/tx-writes.ts`, `src/b2b/writers.ts`, `src/b2b/account-split.ts`, `src/b2b/eraser.ts`, `src/b2b/routes.ts`, and tests `trader.test.ts`, `purchase.test.ts`, `lifecycle.test.ts`, `view.test.ts`, `split.test.ts`, `writers.test.ts`, `account-split.test.ts`, `eraser.test.ts`, `routes.test.ts`.
- Modify `src/deal.repository.ts`: trader reads and writes, `list({ partyId })`, purchase creation and link, purchase acceptance, finalise with the purchase, cancellations, release bookkeeping, refund close, dispute resolve, link read, document forward, split context and split transaction, eraser reads, `eraseDeal`, `openSecurexDealKeys` (`b2b_link_id`).
- Modify `src/accounts/ledger.ts`: `B2B_SUPPLIER` kind, `creditInTx`, `hasEntryInTx`.
- Modify `src/milestone-released.ts` (+ test): `markMilestoneReleased` dep.
- Modify `src/accounts/sweep.ts` (+ test), `src/rails/public-payouts.ts` (+ test), `src/rails/withdrawals.ts`, `src/fiat/payouts.ts` (+ test), `src/rails/runtime.ts`, `src/fiat/runtime.ts`.
- Modify `src/rails/eraser.ts` (+ test, `owedOnInspectionsOrTopUps` renamed `owedBeforeErase`), `src/inspections/order-machine.test.ts` (import rename), `src/compliance/record.ts`.
- Modify `src/server.ts`: registration, party checks, list, admin person view, accept/reject/cancel/dispute/release/refund/finalise/GET deal/payouts/wire behaviour for a pair.
- Modify `src/error-code-coverage.test.ts`, `src/step-up-client-coverage.test.ts`, `src/deal.repository.guards.test.ts`.
- Create `src/e2e-b2b.ts` (devnet end to end, run on the host).

**apps/web**
- Modify `src/api.ts`, `src/mode-refusal.ts`, `src/AdminUser.tsx`, `src/Admin.tsx`, `src/DealDetail.tsx`, `src/locales/{en,fr,zh,uk,ru}.json`.
- Create `src/components/B2bSalePanel.tsx`, `src/components/B2bPurchasePanel.tsx`, `src/components/PurchaseAcceptModal.tsx`.

---

### Task 1: Schema, the trader status and its admin route

**Files:**
- Create: `services/deal-engine/drizzle/0039_back_to_back.sql`
- Modify: `services/deal-engine/drizzle/meta/_journal.json` (append one entry)
- Modify: `services/deal-engine/src/db/schema.ts` (`deals` l.4-89, `customers` l.451-464, `milestones` l.468-494; new tables after `fundTopUps` l.817-838)
- Modify: `services/deal-engine/src/settings.ts`, `services/deal-engine/src/settings.test.ts`
- Modify: `services/deal-engine/src/step-up.ts` (union l.31-87, `parseStepUpOperation` l.111-170)
- Create: `services/deal-engine/src/b2b/refusals.ts`, `src/b2b/trader.ts`, `src/b2b/trader.test.ts`, `src/b2b/routes.ts`, `src/b2b/routes.test.ts`
- Modify: `services/deal-engine/src/deal.repository.ts` (`list` l.406-433, `customerByUserId` l.1419-1426, new methods after `setCustomerRails` l.1435-1440)
- Modify: `services/deal-engine/src/server.ts` (create l.1457-1461, list l.1636-1641, `adminPersonView` l.4319-4346, claim l.4646-4649, milestone accept l.4665, dispute l.4684, registration after l.4785)
- Modify: `services/deal-engine/src/error-code-coverage.test.ts` (`LITERAL_CODE_SOURCES`), `src/step-up-client-coverage.test.ts` (`stepUpRoutes`)
- Modify: `apps/web/src/mode-refusal.ts`, `apps/web/src/api.ts` (`AdminPerson` l.46, admin calls l.1345), `apps/web/src/locales/{en,fr,zh,uk,ru}.json` (`b2b.refusal`)

**Interfaces:**
- Produces (`src/b2b/refusals.ts`): `type B2bRefusal = { status: number; code?: string; error: string }`; constants `TRADER_KYC_REQUIRED`, `TRADER_HAS_OPEN_PAIRS`, `TRADER_REQUIRED`, `SALE_NOT_LINKABLE`, `SUPPLIER_INVALID`, `MILESTONES_MISMATCH`, `MARGIN_NEGATIVE`, `AMOUNT_FORMAT`, `SUPPLIER_CURRENCY`, `PURCHASE_NOT_ACCEPTED`, `PURCHASE_DISPUTED`, `PURCHASE_MANAGED`, `PAIR_LOCKED`, `NOT_DISPUTED`; `sendRefusal(reply, r: B2bRefusal)`.
- Produces (`src/b2b/trader.ts`): `partyAllows(u, want: 'BUYER' | 'SELLER', trader: boolean): boolean`; `traderChangeRefusal(i: { from: boolean; to: boolean; kycApproved: boolean; openPairs: number }): B2bRefusal | null`.
- Produces (`src/b2b/routes.ts`): `interface B2bRouteDeps` (this task's fields; later tasks add fields), `registerB2bRoutes(app, deps)`; route `PUT /v1/admin/people/:userId/trader`.
- Produces (repo): `customerByUserId(userId)` now returns `{ userId, mode, rails, party, trader: boolean } | null`; `isTrader(userId): Promise<boolean>`; `setCustomerTrader(userId, trader: boolean): Promise<void>`; `openPairCountOfTrader(userId): Promise<number>`; `list({ ..., partyId?: string })`.
- Produces (schema): `schema.dealLinks` (`id, saleDealId, purchaseDealId, traderId, state, supplierChannel, createdAt, updatedAt`), `schema.b2bSupplierPayouts` (`id, linkId, saleDealId, purchaseDealId, seq, amount, channel, status, ref, collectRef, createdAt, paidAt`), `deals.b2bFeeBps: number`, `deals.b2bRole: string | null`, `milestones.preDisputeState: string | null`, `customers.trader: boolean`.
- Produces (step-up): `{ op: 'admin-trader'; userId: string; trader: string }`, `{ op: 'b2b-resolve'; dealId: string; milestoneSeq: number }`.
- Produces (web): `b2bRefusal(e, t): string | null` in `mode-refusal.ts`; `api.setPersonTrader(userId, trader)`; `AdminPerson.trader: boolean`.

- [ ] **Step 1: Write the migration**

Create `services/deal-engine/drizzle/0039_back_to_back.sql`:

```sql
-- Back-to-back deals (docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md). A trader, a status only
-- SettlX grants (customers.trader), is the seller of a sale deal an end buyer proposed and the buyer of a purchase
-- deal with a supplier. Only the sale holds money: each time the engine collects a released sale tranche from the
-- trader's deal address it pays the supplier's matched amount first (b2b_supplier_payouts) and the trader the rest.
--
-- deals.b2b_role: 'SALE' on a sale while it has a live link, 'PURCHASE' on a purchase deal for good. Kept on the
-- row because the link goes when either side is erased, and the purchase (no escrow) must still be told apart by
-- the eraser, and a public sale must still hide the trader's payouts from its end buyer.
-- deals.b2b_fee_bps: the back-to-back part of a sale's fee_bps (fee_bps = base fee + this), 0 on any other deal.
-- milestones.pre_dispute_state: a disputed purchase milestone's state before the dispute, set back on resolve.
-- deal_links: one live link per sale (state other than CANCELLED); supplier_channel set when the supplier accepts.
-- b2b_supplier_payouts: one row per released sale milestone of a linked pair; amount in the deal token's base units;
-- ref is the ledger ref, withdrawal id or wire order id once PAID; collect_ref the collecting transfer (tx:logIndex).
-- Nothing here is sealed: ids, states, channels and amounts only, deleted when either deal is erased.
ALTER TABLE customers ADD COLUMN trader boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN b2b_fee_bps integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN b2b_role text;
--> statement-breakpoint
ALTER TABLE deals ADD CONSTRAINT deals_b2b_role_check CHECK (b2b_role IS NULL OR b2b_role IN ('SALE', 'PURCHASE'));
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN pre_dispute_state text;
--> statement-breakpoint
CREATE TABLE deal_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sale_deal_id uuid NOT NULL,
  purchase_deal_id uuid NOT NULL,
  trader_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'LINKED',
  supplier_channel text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT deal_links_purchase_unique UNIQUE (purchase_deal_id),
  CONSTRAINT deal_links_state_check CHECK (state IN ('LINKED', 'ACTIVE', 'CLOSED', 'CANCELLED')),
  CONSTRAINT deal_links_channel_check CHECK (supplier_channel IS NULL OR supplier_channel IN ('ACCOUNT', 'WALLET', 'WIRE'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX deal_links_live_sale_unique ON deal_links (sale_deal_id) WHERE state <> 'CANCELLED';
--> statement-breakpoint
CREATE INDEX deal_links_trader_idx ON deal_links (trader_id);
--> statement-breakpoint
CREATE TABLE b2b_supplier_payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL,
  sale_deal_id uuid NOT NULL,
  purchase_deal_id uuid NOT NULL,
  seq integer NOT NULL,
  amount text NOT NULL,
  channel text NOT NULL,
  status text NOT NULL DEFAULT 'DUE',
  ref text,
  collect_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  paid_at timestamptz,
  CONSTRAINT b2b_supplier_payouts_purchase_seq_unique UNIQUE (purchase_deal_id, seq),
  CONSTRAINT b2b_supplier_payouts_status_check CHECK (status IN ('DUE', 'PAID')),
  CONSTRAINT b2b_supplier_payouts_channel_check CHECK (channel IN ('ACCOUNT', 'WALLET', 'WIRE'))
);
--> statement-breakpoint
CREATE INDEX b2b_supplier_payouts_sale_idx ON b2b_supplier_payouts (sale_deal_id, status);
--> statement-breakpoint
CREATE INDEX b2b_supplier_payouts_collect_idx ON b2b_supplier_payouts (collect_ref);
```

- [ ] **Step 2: Append the journal entry**

In `services/deal-engine/drizzle/meta/_journal.json`, after the `0038_fund_top_ups` entry (`"when": 1793610000000`), add a comma and:

```json
    {
      "idx": 39,
      "version": "7",
      "when": 1793696400000,
      "tag": "0039_back_to_back",
      "breakpoints": true
    }
```

Run: `cd services/deal-engine && node -e "const j=require('./drizzle/meta/_journal.json');const e=j.entries.at(-1);console.log(e.idx,e.tag,e.when-j.entries.at(-2).when)"`
Expected: `39 0039_back_to_back 86400000`

- [ ] **Step 3: Mirror it in the ORM schema**

In `services/deal-engine/src/db/schema.ts`:

In `deals`, after `destinationCountry: text('destination_country'),` (l.88):

```ts
  /** The back-to-back part of fee_bps on a linked sale (fee_bps = base fee + this); 0 on any other deal. */
  b2bFeeBps: integer('b2b_fee_bps').notNull().default(0),
  /** 'SALE' while a sale has a live back-to-back link, 'PURCHASE' on a purchase deal for good (b2b/), else null. */
  b2bRole: text('b2b_role'),
```

In `customers`, after `mustChangePassword` (l.462):

```ts
  /** A trader: seller on a sale, buyer on its purchase (b2b/). Set only by a SettlX operator. */
  trader: boolean('trader').notNull().default(false),
```

In `milestones`, after `inspectionWaivedAt` (l.493):

```ts
  /** A disputed purchase milestone's state before the dispute, set back when SettlX resolves it (b2b/). */
  preDisputeState: text('pre_dispute_state'),
```

After the `fundTopUps` table (ends l.838), add:

```ts
/**
 * A back-to-back pair (b2b/): the trader's sale to an end buyer and purchase from a supplier. One live link per
 * sale (any state but CANCELLED). supplierChannel: how the supplier is paid, fixed when they accept the purchase.
 */
export const dealLinks = pgTable('deal_links', {
  id: uuid('id').primaryKey().defaultRandom(),
  saleDealId: uuid('sale_deal_id').notNull(),
  purchaseDealId: uuid('purchase_deal_id').notNull().unique('deal_links_purchase_unique'),
  traderId: uuid('trader_id').notNull(),
  state: text('state').notNull().default('LINKED'),            // LINKED | ACTIVE | CLOSED | CANCELLED
  supplierChannel: text('supplier_channel'),                    // ACCOUNT | WALLET | WIRE
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  liveSale: uniqueIndex('deal_links_live_sale_unique').on(t.saleDealId).where(sql`state <> 'CANCELLED'`),
  byTrader: index('deal_links_trader_idx').on(t.traderId),
}));

/**
 * What the supplier is owed for each released sale milestone of a pair (b2b/split.ts), in the deal token's base
 * units. DUE when the sale milestone is released; PAID once its ledger entry, withdrawal or wire order is written,
 * in the transaction that pays the trader the rest of the same collection (`collectRef`).
 */
export const b2bSupplierPayouts = pgTable('b2b_supplier_payouts', {
  id: uuid('id').primaryKey().defaultRandom(),
  linkId: uuid('link_id').notNull(),
  saleDealId: uuid('sale_deal_id').notNull(),
  purchaseDealId: uuid('purchase_deal_id').notNull(),
  seq: integer('seq').notNull(),
  amount: text('amount').notNull(),
  channel: text('channel').notNull(),                           // ACCOUNT | WALLET | WIRE
  status: text('status').notNull().default('DUE'),              // DUE | PAID
  ref: text('ref'),
  collectRef: text('collect_ref'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  paidAt: timestamp('paid_at', { withTimezone: true }),
}, (t) => ({
  purchaseSeq: unique('b2b_supplier_payouts_purchase_seq_unique').on(t.purchaseDealId, t.seq),
  bySale: index('b2b_supplier_payouts_sale_idx').on(t.saleDealId, t.status),
  byCollect: index('b2b_supplier_payouts_collect_idx').on(t.collectRef),
}));
```

- [ ] **Step 4: Add the fee setting (test first)**

Append to `services/deal-engine/src/settings.test.ts`:

```ts
describe('the back-to-back fee setting', () => {
  it('defaults to 1% and is one of the fee keys the admin panel edits', () => {
    expect(FEE_DEFAULTS.b2bFeeBps).toBe(100);
    expect(FEE_KEYS).toContain('b2bFeeBps');
  });
});
```

and change its first line to `import { dealFeeFor, FEE_DEFAULTS, FEE_KEYS, relayFeeBps, validFeeBps } from './settings';`.

Run: `cd services/deal-engine && npx jest src/settings.test.ts`
Expected: FAIL (`b2bFeeBps` undefined).

In `services/deal-engine/src/settings.ts` replace the first three lines with:

```ts
/** Platform fee settings: set by SettlX operators, read when a deal is created (b2bFeeBps: when a purchase is linked to a sale). */
export type FeeKey = 'dealFeeSecureBps' | 'dealFeePublicBps' | 'b2bFeeBps';
export const FEE_DEFAULTS: Record<FeeKey, number> = { dealFeeSecureBps: 200, dealFeePublicBps: 100, b2bFeeBps: 100 };
```

Run: `npx jest src/settings.test.ts`
Expected: PASS.

- [ ] **Step 5: The step-up operations**

In `services/deal-engine/src/step-up.ts`, extend the union before `| { op: 'wire-returned'; orderId: string };` (make that line end with no semicolon and append):

```ts
  /** A SettlX operator granting or revoking the trader status: bound to the person and to which way it goes. */
  | { op: 'admin-trader'; userId: string; trader: string }
  /** A SettlX operator closing a dispute on a purchase deal's milestone (b2b/routes.ts). */
  | { op: 'b2b-resolve'; dealId: string; milestoneSeq: number };
```

and in `parseStepUpOperation`, before `default:`:

```ts
    case 'admin-trader':
      return raw.userId && (raw.trader === 'true' || raw.trader === 'false')
        ? { op: 'admin-trader', userId: String(raw.userId), trader: String(raw.trader) }
        : null;
    case 'b2b-resolve':
      return raw.dealId && raw.milestoneSeq != null && Number.isFinite(Number(raw.milestoneSeq))
        ? { op: 'b2b-resolve', dealId: String(raw.dealId), milestoneSeq: Number(raw.milestoneSeq) }
        : null;
```

- [ ] **Step 6: The refusals**

Create `services/deal-engine/src/b2b/refusals.ts`:

```ts
/**
 * The back-to-back refusals (docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md).
 *
 * Each code is written as `code: 'X'`: error-code-coverage.test.ts reads them from this file, and the app words
 * each one (apps/web/src/mode-refusal.ts b2bRefusal). A refusal without a code is one whose sentence is enough.
 */
export type B2bRefusal = { status: number; code?: string; error: string };

export const TRADER_KYC_REQUIRED: B2bRefusal = {
  status: 409, code: 'TRADER_KYC_REQUIRED', error: 'a trader must have an approved identity verification',
};
export const TRADER_HAS_OPEN_PAIRS: B2bRefusal = {
  status: 409, code: 'TRADER_HAS_OPEN_PAIRS', error: 'this trader has back-to-back deals that are not closed yet',
};
export const TRADER_REQUIRED: B2bRefusal = {
  status: 403, code: 'TRADER_REQUIRED', error: 'only a trader can buy for a sale',
};
export const SALE_NOT_LINKABLE: B2bRefusal = {
  status: 409, code: 'B2B_SALE_NOT_LINKABLE',
  error: 'a purchase can be linked only to a SecureX sale proposed to you that has none yet',
};
export const SUPPLIER_INVALID: B2bRefusal = {
  status: 409, code: 'B2B_SUPPLIER_INVALID', error: 'the supplier must be a customer other than you and your buyer',
};
export const MILESTONES_MISMATCH: B2bRefusal = {
  status: 400, code: 'B2B_MILESTONES_MISMATCH', error: 'give one amount for each milestone of the sale, by its number',
};
export const MARGIN_NEGATIVE: B2bRefusal = {
  status: 409, code: 'B2B_MARGIN_NEGATIVE',
  error: 'each amount must be above zero and at most what the sale pays for that milestone',
};
export const AMOUNT_FORMAT: B2bRefusal = {
  status: 400, error: 'each amount is money with at most two decimals, like 1250.50',
};
/** A fiat sale's supplier is paid by wire in the sale currency: they must deal in fiat and hold an account in it. */
export const SUPPLIER_CURRENCY: B2bRefusal = {
  status: 409, code: 'CURRENCY_NOT_OFFERED',
  error: 'the supplier must deal in fiat and hold a bank account in the sale currency',
};
export const PURCHASE_NOT_ACCEPTED: B2bRefusal = {
  status: 409, code: 'B2B_PURCHASE_NOT_ACCEPTED', error: 'your supplier has not accepted the purchase for this sale yet',
};
export const PURCHASE_DISPUTED: B2bRefusal = {
  status: 409, code: 'B2B_PURCHASE_DISPUTED',
  error: 'the matching purchase milestone is disputed: SettlX does not sign this release until the dispute is closed',
};
export const PURCHASE_MANAGED: B2bRefusal = {
  status: 409, code: 'B2B_PURCHASE_MANAGED',
  error: 'a purchase deal holds no money and follows its sale: this step does not apply to it',
};
export const PAIR_LOCKED: B2bRefusal = {
  status: 409, code: 'B2B_PAIR_LOCKED', error: 'you accepted the sale: its purchase can no longer be cancelled on its own',
};
export const NOT_DISPUTED: B2bRefusal = { status: 409, error: 'this milestone is not disputed' };

/** Sends a refusal as every route of this module does: `{ error, code? }`. */
export function sendRefusal(reply: any, r: B2bRefusal) {
  return reply.code(r.status).send({ error: r.error, ...(r.code ? { code: r.code } : {}) });
}
```

- [ ] **Step 7: Write the failing trader tests**

Create `services/deal-engine/src/b2b/trader.test.ts`:

```ts
import { partyAllows, traderChangeRefusal } from './trader';

describe('who passes a party check', () => {
  const buyer = { role: 'CUSTOMER', party: 'BUYER' };
  const seller = { role: 'CUSTOMER', party: 'SELLER' };
  it('a customer of that party, as before', () => {
    expect(partyAllows(buyer, 'BUYER', false)).toBe(true);
    expect(partyAllows(seller, 'SELLER', false)).toBe(true);
    expect(partyAllows(seller, 'BUYER', false)).toBe(false);
  });
  it('a trader on either side: buyer on a purchase, seller on a sale', () => {
    expect(partyAllows(seller, 'BUYER', true)).toBe(true);
    expect(partyAllows(buyer, 'SELLER', true)).toBe(true);
  });
  it('never an operator or a session without a role', () => {
    expect(partyAllows({ role: 'OPERATOR', party: 'BUYER' }, 'BUYER', true)).toBe(false);
    expect(partyAllows(null, 'BUYER', true)).toBe(false);
  });
});

describe('granting and revoking the trader status', () => {
  it('a grant needs approved KYC', () => {
    expect(traderChangeRefusal({ from: false, to: true, kycApproved: false, openPairs: 0 })?.code).toBe('TRADER_KYC_REQUIRED');
    expect(traderChangeRefusal({ from: false, to: true, kycApproved: true, openPairs: 0 })).toBeNull();
  });
  it('a revocation waits for every pair to be closed', () => {
    expect(traderChangeRefusal({ from: true, to: false, kycApproved: true, openPairs: 1 })?.code).toBe('TRADER_HAS_OPEN_PAIRS');
    expect(traderChangeRefusal({ from: true, to: false, kycApproved: false, openPairs: 0 })).toBeNull();
  });
  it('setting what it already is refuses nothing', () => {
    expect(traderChangeRefusal({ from: true, to: true, kycApproved: false, openPairs: 3 })).toBeNull();
  });
});
```

Run: `cd services/deal-engine && npx jest src/b2b/trader.test.ts`
Expected: FAIL (`Cannot find module './trader'`).

- [ ] **Step 8: Implement the trader rules**

Create `services/deal-engine/src/b2b/trader.ts`:

```ts
import { TRADER_HAS_OPEN_PAIRS, TRADER_KYC_REQUIRED, type B2bRefusal } from './refusals';

/**
 * Whether a session passes a route check that tests the customer's party. A customer has one party
 * (customers.party), and a trader is both: seller on the sale, buyer on its purchase. The checks that compare the
 * caller with the deal's own buyer or seller (userId) are unchanged and still decide which deal is whose.
 */
export function partyAllows(
  u: { role?: string; party?: string } | null | undefined, want: 'BUYER' | 'SELLER', trader: boolean,
): boolean {
  return u?.role === 'CUSTOMER' && (u.party === want || trader);
}

/**
 * Why SettlX may not grant or revoke the status now, or null. A trader deals on behalf of others, so the status
 * needs a verified identity; revoking it while a pair is not closed would leave a purchase no one can act on.
 */
export function traderChangeRefusal(i: { from: boolean; to: boolean; kycApproved: boolean; openPairs: number }): B2bRefusal | null {
  if (i.from === i.to) return null;
  if (i.to && !i.kycApproved) return TRADER_KYC_REQUIRED;
  if (!i.to && i.openPairs > 0) return TRADER_HAS_OPEN_PAIRS;
  return null;
}
```

Run: `npx jest src/b2b/trader.test.ts`
Expected: PASS.

- [ ] **Step 9: The repository's trader reads and writes**

In `services/deal-engine/src/deal.repository.ts`:

Replace `customerByUserId` (l.1419-1426) with:

```ts
  async customerByUserId(userId: string): Promise<{ userId: string; mode: Mode; rails: Rails; party: string; trader: boolean } | null> {
    const [c] = await db.select({
      userId: schema.customers.userId, mode: schema.customers.mode,
      rails: schema.customers.rails, party: schema.customers.party, trader: schema.customers.trader,
    }).from(schema.customers).where(eq(schema.customers.userId, userId)).limit(1);
    return c ? { userId: c.userId, mode: c.mode as Mode, rails: c.rails as Rails, party: c.party, trader: !!c.trader } : null;
  }
```

After `setCustomerRails` (ends l.1440) add:

```ts
  /** Whether this customer is a trader (b2b/trader.ts): read on every check, so a grant or revocation holds at once. */
  async isTrader(userId: string): Promise<boolean> {
    const [c] = await db.select({ trader: schema.customers.trader }).from(schema.customers)
      .where(eq(schema.customers.userId, userId)).limit(1);
    return !!c?.trader;
  }

  async setCustomerTrader(userId: string, trader: boolean): Promise<void> {
    await db.update(schema.customers).set({ trader }).where(eq(schema.customers.userId, userId));
  }

  /** The trader's pairs that are not closed: linked, or active. */
  async openPairCountOfTrader(userId: string): Promise<number> {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.traderId, userId), inArray(schema.dealLinks.state, ['LINKED', 'ACTIVE'])));
    return n;
  }
```

In `list` (l.406-433): add `partyId?: string;` to the options type, `partyId` to the destructuring, and after `if (sellerId) ...`:

```ts
    // A trader is buyer on some deals and seller on others: both, in one list.
    if (partyId) conditions.push(or(eq(schema.deals.buyerId, partyId), eq(schema.deals.sellerId, partyId))!);
```

- [ ] **Step 10: Write the failing route test**

Create `services/deal-engine/src/b2b/routes.test.ts`:

```ts
import Fastify from 'fastify';
import { registerB2bRoutes, type B2bRouteDeps } from './routes';

const USER = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';

function trader(over: { trader?: boolean; kyc?: boolean; openPairs?: number; stepUp?: boolean } = {}) {
  const calls: Array<[string, ...unknown[]]> = [];
  const deps = {
    repo: {
      customerByUserId: async (id: string) => (id === USER ? { userId: USER, mode: 'SECURE', rails: 'CRYPTO', party: 'SELLER', trader: over.trader ?? false } : null),
      isKycApproved: async () => over.kyc ?? true,
      openPairCountOfTrader: async () => over.openPairs ?? 0,
      setCustomerTrader: async (id: string, v: boolean) => { calls.push(['setCustomerTrader', id, v]); },
      recordAudit: async (dealId: string | null, actor: string, type: string, payload: unknown) => { calls.push(['audit', dealId, actor, type, payload]); },
    },
    requireAuth: async () => {},
    requireSettlx: async (req: any) => { req.user = { role: 'OPERATOR', institution: 'SETTLX', sub: 'op-1' }; },
    requireStepUp: async (_req: any, _reply: any, op: unknown) => { calls.push(['stepUp', op]); return over.stepUp ?? true; },
    personView: async (id: string) => ({ person: { userId: id }, trader: true }),
  } as unknown as B2bRouteDeps;
  return { deps, calls };
}

async function put(deps: B2bRouteDeps, body: unknown, userId = USER) {
  const app = Fastify();
  registerB2bRoutes(app, deps);
  const res = await app.inject({ method: 'PUT', url: `/v1/admin/people/${userId}/trader`, payload: body as any });
  await app.close();
  return res;
}

describe('PUT /v1/admin/people/:userId/trader', () => {
  it('grants the status with a step-up, records the change and answers the person', async () => {
    const t = trader();
    const res = await put(t.deps, { trader: true });
    expect(res.statusCode).toBe(200);
    expect(t.calls).toEqual([
      ['stepUp', { op: 'admin-trader', userId: USER, trader: 'true' }],
      ['setCustomerTrader', USER, true],
      ['audit', null, 'op-1', 'CUSTOMER_TRADER_CHANGED', { userId: USER, from: false, to: true }],
    ]);
    expect(res.json().person.userId).toBe(USER);
  });

  it('refuses a grant without approved KYC, before any step-up', async () => {
    const t = trader({ kyc: false });
    const res = await put(t.deps, { trader: true });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('TRADER_KYC_REQUIRED');
    expect(t.calls).toEqual([]);
  });

  it('refuses a revocation while a pair is open', async () => {
    const t = trader({ trader: true, openPairs: 2 });
    const res = await put(t.deps, { trader: false });
    expect(res.statusCode).toBe(409);
    expect(res.json().code).toBe('TRADER_HAS_OPEN_PAIRS');
  });

  it('changes and records nothing when the status is already that', async () => {
    const t = trader({ trader: true });
    expect((await put(t.deps, { trader: true })).statusCode).toBe(200);
    expect(t.calls).toEqual([]);
  });

  it('stops when the step-up is not given', async () => {
    const t = trader({ stepUp: false });
    await put(t.deps, { trader: true });
    expect(t.calls.map((c) => c[0])).toEqual(['stepUp']);
  });

  it('answers 400 for anything but a boolean, 404 for no customer', async () => {
    expect((await put(trader().deps, { trader: 'yes' })).statusCode).toBe(400);
    expect((await put(trader().deps, { trader: true }, '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91')).statusCode).toBe(404);
  });
});
```

Run: `npx jest src/b2b/routes.test.ts`
Expected: FAIL (`Cannot find module './routes'`).

- [ ] **Step 11: The routes module**

Create `services/deal-engine/src/b2b/routes.ts`:

```ts
import type { FastifyInstance } from 'fastify';
import type { DealRepository } from '../deal.repository';
import type { StepUpOperation } from '../step-up';
import { UUID_RE } from '../modes-guards';
import { sendRefusal } from './refusals';
import { traderChangeRefusal } from './trader';

type Guard = (req: any, reply: any) => Promise<any>;

/**
 * What the back-to-back routes take from server.ts: its guards and helpers. Tests hand in fakes
 * (routes.test.ts), so the repository is typed loosely there.
 */
export interface B2bRouteDeps {
  repo: DealRepository;
  requireAuth: Guard;
  /** SettlX operators only. */
  requireSettlx: Guard;
  requireStepUp: (req: any, reply: any, op: StepUpOperation) => Promise<boolean>;
  /** The admin person view (server.ts adminPersonView), what the person page shows after a change. */
  personView: (userId: string) => Promise<unknown>;
}

export function registerB2bRoutes(app: FastifyInstance, d: B2bRouteDeps): void {
  /**
   * Grant or revoke the trader status (spec §1). Only SettlX, with a step-up bound to the person and the
   * direction; each change is in the platform log as CUSTOMER_TRADER_CHANGED.
   */
  app.put('/v1/admin/people/:userId/trader', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const { userId } = req.params as any;
    const want = (req.body as any)?.trader;
    if (typeof want !== 'boolean') return reply.code(400).send({ error: 'trader must be true or false' });
    const before = UUID_RE.test(String(userId)) ? await d.repo.customerByUserId(String(userId)) : null;
    if (!before) return reply.code(404).send({ error: 'this person has no customer account' });
    const refusal = traderChangeRefusal({
      from: before.trader, to: want,
      kycApproved: want && !before.trader ? await d.repo.isKycApproved(before.userId) : true,
      openPairs: !want && before.trader ? await d.repo.openPairCountOfTrader(before.userId) : 0,
    });
    if (refusal) return sendRefusal(reply, refusal);
    if (before.trader !== want) {
      if (!(await d.requireStepUp(req, reply, { op: 'admin-trader', userId: before.userId, trader: String(want) }))) return;
      await d.repo.setCustomerTrader(before.userId, want);
      await d.repo.recordAudit(null, u.sub, 'CUSTOMER_TRADER_CHANGED', { userId: before.userId, from: before.trader, to: want });
    }
    return reply.send(await d.personView(before.userId));
  });
}
```

Run: `npx jest src/b2b/routes.test.ts src/b2b/trader.test.ts`
Expected: PASS.

- [ ] **Step 12: Wire it into server.ts**

In `services/deal-engine/src/server.ts`:

1. Imports (beside `import { registerInspectionRoutes } from './inspections/routes';`, l.89):

```ts
import { registerB2bRoutes } from './b2b/routes';
import { partyAllows } from './b2b/trader';
```

2. After `isDealParty` (l.2019-2022) add:

```ts
/**
 * The caller is a customer acting as `want`: their own party, or a trader, who is both (b2b/trader.ts). The
 * trader flag is read from the database rather than the session, so a grant or a revocation holds at once.
 */
async function actsAs(u: any, want: 'BUYER' | 'SELLER'): Promise<boolean> {
  if (u?.role !== 'CUSTOMER' || !u.userId) return false;
  return partyAllows(u, want, u.party === want ? false : await repo.isTrader(u.userId));
}
```

3. `POST /v1/deals` (l.1459): replace `if (u.role !== 'CUSTOMER' || u.party !== 'BUYER') {` with `if (!(await actsAs(u, 'BUYER'))) {`.

4. `GET /v1/deals` (l.1636): before `if (u.role === 'CUSTOMER' && u.party === 'BUYER') {` insert:

```ts
  // A trader is buyer on its purchases and seller on its sales: both lists in one.
  if (u.role === 'CUSTOMER' && u.userId && await repo.isTrader(u.userId)) {
    return repo.list({ limit, offset, state, search, partyId: u.userId });
  }
```

5. Milestone claim (l.4646): replace `const isSeller = u.role === 'CUSTOMER' && u.party === 'SELLER' && u.userId === deal.sellerId;` with `const isSeller = u.userId === deal.sellerId && await actsAs(u, 'SELLER');`.

6. Milestone accept (l.4665) and dispute (l.4684): replace `if (!(u.role === 'CUSTOMER' && u.party === 'BUYER' && u.userId === deal.buyerId)) {` with `if (!(u.userId === deal.buyerId && await actsAs(u, 'BUYER'))) {` (both places).

7. `adminPersonView` (l.4337-4338): after `rails: cust?.rails ?? null,` add `trader: !!cust?.trader,`.

8. After the `registerInspectionRoutes(app, {...});` block (ends l.4785) add:

```ts
// ===========================================================================
// BACK-TO-BACK — a trader's sale and its private purchase (b2b/routes.ts)
// ===========================================================================

registerB2bRoutes(app, {
  repo, requireAuth, requireSettlx, requireStepUp,
  personView: adminPersonView,
});
```

- [ ] **Step 13: The coverage tests read the new module**

In `services/deal-engine/src/error-code-coverage.test.ts`, append to `LITERAL_CODE_SOURCES` (l.62-66): `join(__dirname, 'b2b', 'refusals.ts'), join(__dirname, 'b2b', 'routes.ts'),` and add `, b2b/` to the comment's list of helper modules above it.

In `services/deal-engine/src/step-up-client-coverage.test.ts`, replace `stepUpRoutes()` (l.30-47) with:

```ts
const B2B_ROUTES = join(__dirname, 'b2b', 'routes.ts');

function stepUpRoutes(): string[] {
  const routes: string[] = [];
  // server.ts declares its routes at the start of a line; b2b/routes.ts inside registerB2bRoutes, indented.
  for (const [file, declares] of [
    [SERVER, /^app\.(?:post|put|delete|patch)\('([^']+)'/],
    [B2B_ROUTES, /^\s*app\.(?:post|put|delete|patch)\('([^']+)'/],
  ] as const) {
    let current: string | null = null;
    for (const line of readFileSync(file, 'utf8').split('\n')) {
      const declared = line.match(declares);
      if (declared) current = declared[1];
      // The helper's own DEFINITION also reads `requireStepUp(req` -- and sits
      // below a route it has nothing to do with, so a naive match hands this
      // test a route that is not guarded and a failure that is not real. It
      // did exactly that on the first run.
      if (/^async function requireStepUp/.test(line)) continue;
      if (/requireStepUp\(req/.test(line) && current) routes.push(current);
    }
  }
  return [...new Set(routes)];
}
```

Keep the existing doc comment above it.

- [ ] **Step 14: The app words the refusals and calls the route**

In `apps/web/src/mode-refusal.ts`, append:

```ts
/**
 * The back-to-back refusals (services/deal-engine/src/b2b/refusals.ts), in plain words. Matched on the code,
 * never on the English sentence. CURRENCY_NOT_OFFERED, BANK_ACCOUNT_*, WALLET_* keep their platform-modes words.
 */
const B2B_CODES = new Set([
  'TRADER_KYC_REQUIRED', 'TRADER_HAS_OPEN_PAIRS', 'TRADER_REQUIRED', 'B2B_SALE_NOT_LINKABLE', 'B2B_SUPPLIER_INVALID',
  'B2B_MILESTONES_MISMATCH', 'B2B_MARGIN_NEGATIVE', 'B2B_PURCHASE_NOT_ACCEPTED', 'B2B_PURCHASE_DISPUTED',
  'B2B_PURCHASE_MANAGED', 'B2B_PAIR_LOCKED',
]);

/** The sentence for a back-to-back refusal, a platform-modes one, or null. */
export function b2bRefusal(e: unknown, t: T): string | null {
  const code = (e as { body?: { code?: unknown } } | null)?.body?.code;
  if (typeof code === 'string' && B2B_CODES.has(code)) return t(`b2b.refusal.${code}`);
  return modeRefusal(e, t, 'accept')?.text ?? null;
}
```

In `apps/web/src/api.ts`: in `interface AdminPerson` (l.46) add `trader: boolean;` beside `mode`/`rails`; after `setPersonMode` (l.1345-1346) add:

```ts
  /** SettlX: grant or revoke the trader status (step-up). TRADER_KYC_REQUIRED, TRADER_HAS_OPEN_PAIRS: 409. */
  setPersonTrader: (userId: string, trader: boolean) => withStepUp<AdminPerson>('PUT', `/v1/admin/people/${encodeURIComponent(userId)}/trader`, { trader }),
```

In each locale file add a top-level `"b2b"` object, as the last top-level key (after `"relay"`; mind the comma on the line before), with `"refusal"`:

`en.json`:
```json
  "b2b": {
    "refusal": {
      "TRADER_KYC_REQUIRED": "This person's identity verification must be approved before they can be a trader.",
      "TRADER_HAS_OPEN_PAIRS": "This trader still has back-to-back deals that are not closed.",
      "TRADER_REQUIRED": "Only a trader can buy for a sale. Ask SettlX.",
      "B2B_SALE_NOT_LINKABLE": "A purchase can be linked only to a SecureX sale proposed to you that has none yet.",
      "B2B_SUPPLIER_INVALID": "Choose a supplier other than yourself and your buyer.",
      "B2B_MILESTONES_MISMATCH": "Give one amount for each milestone of the sale.",
      "B2B_MARGIN_NEGATIVE": "Each amount must be above zero and at most what the sale pays for that milestone.",
      "B2B_PURCHASE_NOT_ACCEPTED": "Your supplier has not accepted the purchase for this sale yet.",
      "B2B_PURCHASE_DISPUTED": "The matching purchase milestone is disputed: SettlX signs this release once the dispute is closed.",
      "B2B_PURCHASE_MANAGED": "A purchase deal holds no money and follows its sale: this step does not apply to it.",
      "B2B_PAIR_LOCKED": "You accepted the sale: its purchase can no longer be cancelled on its own."
    }
  },
```

`fr.json`:
```json
  "b2b": {
    "refusal": {
      "TRADER_KYC_REQUIRED": "La vérification d'identité de cette personne doit être approuvée avant qu'elle devienne trader.",
      "TRADER_HAS_OPEN_PAIRS": "Ce trader a encore des deals adossés qui ne sont pas clos.",
      "TRADER_REQUIRED": "Seul un trader peut acheter pour une vente. Demandez à SettlX.",
      "B2B_SALE_NOT_LINKABLE": "Un achat ne peut être lié qu'à une vente SecureX qui vous est proposée et qui n'en a pas encore.",
      "B2B_SUPPLIER_INVALID": "Choisissez un fournisseur autre que vous-même et votre acheteur.",
      "B2B_MILESTONES_MISMATCH": "Indiquez un montant pour chaque jalon de la vente.",
      "B2B_MARGIN_NEGATIVE": "Chaque montant doit être supérieur à zéro et au plus égal à ce que la vente paie pour ce jalon.",
      "B2B_PURCHASE_NOT_ACCEPTED": "Votre fournisseur n'a pas encore accepté l'achat lié à cette vente.",
      "B2B_PURCHASE_DISPUTED": "Le jalon d'achat correspondant est en litige : SettlX signe cette libération une fois le litige clos.",
      "B2B_PURCHASE_MANAGED": "Un deal d'achat ne détient aucun fonds et suit sa vente : cette étape ne s'y applique pas.",
      "B2B_PAIR_LOCKED": "Vous avez accepté la vente : son achat ne peut plus être annulé seul."
    }
  },
```

`zh.json`:
```json
  "b2b": {
    "refusal": {
      "TRADER_KYC_REQUIRED": "此人的身份验证需先获批准，才能成为贸易商。",
      "TRADER_HAS_OPEN_PAIRS": "该贸易商仍有未关闭的背对背交易。",
      "TRADER_REQUIRED": "只有贸易商可以为销售进行采购。请联系 SettlX。",
      "B2B_SALE_NOT_LINKABLE": "采购只能关联到向您提议、且尚未关联采购的 SecureX 销售。",
      "B2B_SUPPLIER_INVALID": "请选择您本人和您的买方以外的供应商。",
      "B2B_MILESTONES_MISMATCH": "请为销售的每个里程碑填写一个金额。",
      "B2B_MARGIN_NEGATIVE": "每个金额必须大于零，且不超过销售为该里程碑支付的金额。",
      "B2B_PURCHASE_NOT_ACCEPTED": "您的供应商尚未接受此销售的采购。",
      "B2B_PURCHASE_DISPUTED": "对应的采购里程碑存在争议：争议关闭后 SettlX 才会签署此次放款。",
      "B2B_PURCHASE_MANAGED": "采购交易不持有资金，跟随其销售：此步骤不适用。",
      "B2B_PAIR_LOCKED": "您已接受销售：其采购不能再单独取消。"
    }
  },
```

`uk.json`:
```json
  "b2b": {
    "refusal": {
      "TRADER_KYC_REQUIRED": "Перевірку особи цієї людини має бути схвалено, перш ніж вона стане трейдером.",
      "TRADER_HAS_OPEN_PAIRS": "Цей трейдер ще має незакриті зустрічні угоди.",
      "TRADER_REQUIRED": "Купувати під продаж може лише трейдер. Зверніться до SettlX.",
      "B2B_SALE_NOT_LINKABLE": "Закупівлю можна пов'язати лише з продажем SecureX, запропонованим вам, який ще не має закупівлі.",
      "B2B_SUPPLIER_INVALID": "Оберіть постачальника, відмінного від вас і вашого покупця.",
      "B2B_MILESTONES_MISMATCH": "Вкажіть одну суму для кожного етапу продажу.",
      "B2B_MARGIN_NEGATIVE": "Кожна сума має бути більшою за нуль і не більшою, ніж продаж платить за цей етап.",
      "B2B_PURCHASE_NOT_ACCEPTED": "Ваш постачальник ще не прийняв закупівлю для цього продажу.",
      "B2B_PURCHASE_DISPUTED": "Відповідний етап закупівлі оскаржено: SettlX підпише це вивільнення після закриття спору.",
      "B2B_PURCHASE_MANAGED": "Угода закупівлі не тримає коштів і слідує за своїм продажем: цей крок до неї не застосовується.",
      "B2B_PAIR_LOCKED": "Ви прийняли продаж: його закупівлю більше не можна скасувати окремо."
    }
  },
```

`ru.json`:
```json
  "b2b": {
    "refusal": {
      "TRADER_KYC_REQUIRED": "Проверка личности этого человека должна быть одобрена, прежде чем он станет трейдером.",
      "TRADER_HAS_OPEN_PAIRS": "У этого трейдера ещё есть незакрытые встречные сделки.",
      "TRADER_REQUIRED": "Покупать под продажу может только трейдер. Обратитесь в SettlX.",
      "B2B_SALE_NOT_LINKABLE": "Закупку можно связать только с продажей SecureX, предложенной вам, у которой ещё нет закупки.",
      "B2B_SUPPLIER_INVALID": "Выберите поставщика, отличного от вас и вашего покупателя.",
      "B2B_MILESTONES_MISMATCH": "Укажите одну сумму для каждого этапа продажи.",
      "B2B_MARGIN_NEGATIVE": "Каждая сумма должна быть больше нуля и не больше того, что продажа платит за этот этап.",
      "B2B_PURCHASE_NOT_ACCEPTED": "Ваш поставщик ещё не принял закупку для этой продажи.",
      "B2B_PURCHASE_DISPUTED": "Соответствующий этап закупки оспорен: SettlX подпишет это высвобождение после закрытия спора.",
      "B2B_PURCHASE_MANAGED": "Сделка закупки не держит средств и следует за своей продажей: этот шаг к ней не применяется.",
      "B2B_PAIR_LOCKED": "Вы приняли продажу: её закупку больше нельзя отменить отдельно."
    }
  },
```

- [ ] **Step 15: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/b2b src/settings.test.ts src/error-code-coverage.test.ts src/step-up-client-coverage.test.ts src/step-up.test.ts`
Expected: PASS (no type errors). If `src/step-up.test.ts` does not exist, drop it from the command.

Run: `cd apps/web && npx tsc -b`
Expected: no errors.

- [ ] **Step 16: Commit**

```bash
git add services/deal-engine/drizzle/0039_back_to_back.sql services/deal-engine/drizzle/meta/_journal.json \
  services/deal-engine/src/db/schema.ts services/deal-engine/src/settings.ts services/deal-engine/src/settings.test.ts \
  services/deal-engine/src/step-up.ts services/deal-engine/src/b2b/refusals.ts services/deal-engine/src/b2b/trader.ts \
  services/deal-engine/src/b2b/trader.test.ts services/deal-engine/src/b2b/routes.ts services/deal-engine/src/b2b/routes.test.ts \
  services/deal-engine/src/deal.repository.ts services/deal-engine/src/server.ts \
  services/deal-engine/src/error-code-coverage.test.ts services/deal-engine/src/step-up-client-coverage.test.ts \
  apps/web/src/mode-refusal.ts apps/web/src/api.ts apps/web/src/locales/en.json apps/web/src/locales/fr.json \
  apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "SettlX can make a customer a trader, who passes the buyer and seller checks of the deal routes, with the back-to-back tables and fee setting in place"
```

---

### Task 2: Linking a purchase to a sale

**Files:**
- Create: `services/deal-engine/src/b2b/purchase.ts`, `services/deal-engine/src/b2b/purchase.test.ts`
- Modify: `services/deal-engine/src/b2b/routes.ts`, `services/deal-engine/src/b2b/routes.test.ts`
- Modify: `services/deal-engine/src/deal.repository.ts` (`create` input l.163-200 and insert l.214-250; new methods after `listDocuments` l.2220-2225; new private `chainAuditInTx`, refactoring `transitionInTx` l.283-313)
- Modify: `services/deal-engine/src/server.ts` (registration deps)

**Interfaces:**
- Consumes: refusals and `B2bRouteDeps` from Task 1; `trancheOf`, `displayToBase` from `src/securex/actions.ts`; `FEE_DEFAULTS`/`getFeeSettings` (`b2bFeeBps`).
- Produces (`src/b2b/purchase.ts`):
  - `const MONEY_RE = /^\d+(\.\d{1,2})?$/`
  - `interface SaleForPurchase { state: string; settlementChain: string | null; buyerId: string | null; sellerId: string | null; rail: string; currency: string | null; totalAmount: string; feeBps: number; milestones: Array<{ seq: number; pct: number; title: string }> }`
  - `interface SupplierForPurchase { userId: string; rails: 'FIAT' | 'CRYPTO' | 'BOTH'; currencies: string[] }`
  - `interface PurchaseLine { seq: number; title: string; amount: string; base: bigint; pct: number }`
  - `checkPurchase(i: { sale: SaleForPurchase; hasLiveLink: boolean; callerIsTrader: boolean; callerId: string; supplier: SupplierForPurchase | null; amounts: unknown; decimals: number }): { ok: true; lines: PurchaseLine[]; total: string } | { ok: false; refusal: B2bRefusal }`
  - `checkAmounts(sale: SaleForPurchase, amounts: unknown, decimals: number)` (same result shape, amounts only: used by the edit route)
  - `pctsFromAmounts(amounts: bigint[]): number[]` (sum 100, largest remainder)
  - `b2bFeeFor(settingBps: number, baseFeeBps: number): number` (cap: `B2B_FEE_CAP_BPS - baseFeeBps`)
  - `feeLines(totalAmount: string, feeBps: number, b2bFeeBps: number): { feeAmount: string; b2bFeeAmount: string }`
- Produces (repo): `create(...)` takes `b2bRole?: 'PURCHASE'`; `createPurchaseMilestones(purchaseId, lines: PurchaseLine[])`; `linkPurchase(i: { saleId; purchaseId; traderId; b2bFeeBps }): Promise<boolean>`; `liveLinkOfSale(saleId): Promise<DealLink | null>`; `linkOfPurchase(purchaseId): Promise<DealLink | null>`; `replacePurchaseAmounts(purchaseId, lines, total): Promise<boolean>`; type `DealLink = typeof schema.dealLinks.$inferSelect`; private `chainAuditInTx(tx, dealId, actor, payload)`.
- Produces (routes): `POST /v1/deals/:id/purchase`, `PUT /v1/deals/:id/purchase`; deps added: `loadDealForCaller`, `decimals(deal): Promise<number>`, `newReference(): string`, `emptyContext: DealContext`.

- [ ] **Step 1: Write the failing pure tests**

Create `services/deal-engine/src/b2b/purchase.test.ts`:

```ts
import { b2bFeeFor, checkPurchase, feeLines, pctsFromAmounts, type SaleForPurchase } from './purchase';

const SALE: SaleForPurchase = {
  state: 'PROPOSED', settlementChain: 'securex', buyerId: 'end-buyer', sellerId: 'trader', rail: 'CRYPTO', currency: null,
  totalAmount: '1000.00', feeBps: 200,
  milestones: [{ seq: 1, pct: 60, title: 'Loaded' }, { seq: 2, pct: 40, title: 'Delivered' }],
};
const SUPPLIER = { userId: 'supplier', rails: 'CRYPTO' as const, currencies: [] };
const base = { sale: SALE, hasLiveLink: false, callerIsTrader: true, callerId: 'trader', supplier: SUPPLIER, decimals: 6 };
const amounts = [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }];
const code = (r: ReturnType<typeof checkPurchase>) => (r.ok ? null : r.refusal.code ?? `status ${r.refusal.status}`);

describe('checking a purchase against its sale, in the spec order', () => {
  it('accepts one amount per sale milestone within its tranche, in base units', () => {
    const r = checkPurchase({ ...base, amounts });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.lines.map((l) => [l.seq, l.title, l.amount, l.base])).toEqual([[1, 'Loaded', '500.00', 500_000_000n], [2, 'Delivered', '350.00', 350_000_000n]]);
    expect(r.total).toBe('850.00');
    expect(r.lines.reduce((s, l) => s + l.pct, 0)).toBe(100);
  });

  it('a sale not PROPOSED, not on SecureX, or already linked: B2B_SALE_NOT_LINKABLE, before anything else', () => {
    for (const sale of [{ ...SALE, state: 'DRAFT' }, { ...SALE, state: 'ACCEPTED' }, { ...SALE, settlementChain: 'stellar' }]) {
      expect(code(checkPurchase({ ...base, sale, callerIsTrader: false, amounts }))).toBe('B2B_SALE_NOT_LINKABLE');
    }
    expect(code(checkPurchase({ ...base, hasLiveLink: true, amounts }))).toBe('B2B_SALE_NOT_LINKABLE');
  });

  it('a caller who is not a trader: TRADER_REQUIRED', () => {
    expect(code(checkPurchase({ ...base, callerIsTrader: false, amounts }))).toBe('TRADER_REQUIRED');
  });

  it('no supplier, the end buyer or the trader as supplier: B2B_SUPPLIER_INVALID', () => {
    expect(code(checkPurchase({ ...base, supplier: null, amounts }))).toBe('B2B_SUPPLIER_INVALID');
    expect(code(checkPurchase({ ...base, supplier: { ...SUPPLIER, userId: 'end-buyer' }, amounts }))).toBe('B2B_SUPPLIER_INVALID');
    expect(code(checkPurchase({ ...base, supplier: { ...SUPPLIER, userId: 'trader' }, amounts }))).toBe('B2B_SUPPLIER_INVALID');
  });

  it('missing, extra, repeated or unknown milestones: B2B_MILESTONES_MISMATCH', () => {
    for (const a of [[amounts[0]], [...amounts, { seq: 3, amount: '1.00' }], [amounts[0], amounts[0]], [amounts[0], { seq: 9, amount: '1.00' }], 'x', null]) {
      expect(code(checkPurchase({ ...base, amounts: a }))).toBe('B2B_MILESTONES_MISMATCH');
    }
  });

  it('an amount that is not money: a 400 without a code', () => {
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '-5' }, amounts[1]] }))).toBe('status 400');
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '1.005' }, amounts[1]] }))).toBe('status 400');
  });

  it('zero, or above the sale tranche: B2B_MARGIN_NEGATIVE; equal to it is allowed (no margin)', () => {
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '0.00' }, amounts[1]] }))).toBe('B2B_MARGIN_NEGATIVE');
    expect(code(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '600.01' }, amounts[1]] }))).toBe('B2B_MARGIN_NEGATIVE');
    expect(checkPurchase({ ...base, amounts: [{ seq: 1, amount: '600.00' }, { seq: 2, amount: '400.00' }] }).ok).toBe(true);
  });

  it('a fiat sale: a supplier in fiat with an account in the currency, else CURRENCY_NOT_OFFERED', () => {
    const sale = { ...SALE, rail: 'FIAT', currency: 'EUR' };
    expect(code(checkPurchase({ ...base, sale, amounts }))).toBe('CURRENCY_NOT_OFFERED');
    expect(code(checkPurchase({ ...base, sale, supplier: { userId: 'supplier', rails: 'FIAT', currencies: ['USD'] }, amounts }))).toBe('CURRENCY_NOT_OFFERED');
    expect(checkPurchase({ ...base, sale, supplier: { userId: 'supplier', rails: 'BOTH', currencies: ['EUR'] }, amounts }).ok).toBe(true);
  });
});

describe('display percentages of a purchase', () => {
  it('add up to 100 by largest remainder', () => {
    expect(pctsFromAmounts([500n, 350n])).toEqual([59, 41]);
    expect(pctsFromAmounts([1n, 1n, 1n])).toEqual([34, 33, 33]);
    expect(pctsFromAmounts([10n])).toEqual([100]);
  });
});

describe('the back-to-back fee', () => {
  it('is the setting, capped so the whole fee stays within the 10% guaranty fund', () => {
    expect(b2bFeeFor(100, 200)).toBe(100);
    expect(b2bFeeFor(1000, 200)).toBe(800);
    expect(b2bFeeFor(100, 1000)).toBe(0);
  });
  it('shows as its own line beside the base fee, by integer arithmetic', () => {
    expect(feeLines('1000.00', 300, 100)).toEqual({ feeAmount: '20.0', b2bFeeAmount: '10.0' });
    expect(feeLines('333.33', 300, 100)).toEqual({ feeAmount: '6.6666', b2bFeeAmount: '3.3333' });
  });
  it('without a link the base line is the whole fee and the back-to-back line is zero', () => {
    expect(feeLines('1000.00', 200, 0)).toEqual({ feeAmount: '20.0', b2bFeeAmount: '0.0' });
  });
});
```

Run: `cd services/deal-engine && npx jest src/b2b/purchase.test.ts`
Expected: FAIL (`Cannot find module './purchase'`).

- [ ] **Step 2: Implement the pure rules**

Create `services/deal-engine/src/b2b/purchase.ts`:

```ts
import { ethers } from 'ethers';
import { trancheOf } from '../securex/actions';
import {
  AMOUNT_FORMAT, MARGIN_NEGATIVE, MILESTONES_MISMATCH, SALE_NOT_LINKABLE, SUPPLIER_CURRENCY, SUPPLIER_INVALID,
  TRADER_REQUIRED, type B2bRefusal,
} from './refusals';

/** Money as POST /v1/deals takes it: digits, at most two decimals, no sign or exponent. */
export const MONEY_RE = /^\d+(\.\d{1,2})?$/;
/**
 * The escrow takes the whole fee from the 10% guaranty fund at activation, and refuses to create a deal whose fee
 * is above its buffer (DealEscrow.create). A sale's base fee plus its back-to-back fee stays within it.
 */
export const B2B_FEE_CAP_BPS = 1000;

export interface SaleForPurchase {
  state: string; settlementChain: string | null; buyerId: string | null; sellerId: string | null;
  rail: string; currency: string | null; totalAmount: string; feeBps: number;
  milestones: Array<{ seq: number; pct: number; title: string }>;
}
export interface SupplierForPurchase { userId: string; rails: 'FIAT' | 'CRYPTO' | 'BOTH'; currencies: string[] }
export interface PurchaseLine { seq: number; title: string; amount: string; base: bigint; pct: number }
type Lines = { ok: true; lines: PurchaseLine[]; total: string } | { ok: false; refusal: B2bRefusal };

/** Whole percentages for display only, adding up to 100 (largest remainder); every money figure reads tranche_amount. */
export function pctsFromAmounts(amounts: bigint[]): number[] {
  const total = amounts.reduce((s, a) => s + a, 0n);
  if (total === 0n) return amounts.map(() => 0);
  const floors = amounts.map((a) => Number((a * 100n) / total));
  const rest = amounts.map((a, i) => ({ i, r: (a * 100n) % total }));
  let left = 100 - floors.reduce((s, p) => s + p, 0);
  for (const { i } of rest.sort((x, y) => (y.r > x.r ? 1 : y.r < x.r ? -1 : x.i - y.i))) {
    if (left <= 0) break;
    floors[i]++;
    left--;
  }
  return floors;
}

/** The amounts, one per sale milestone, each above 0 and at most the sale's tranche for that seq (base units). */
export function checkAmounts(sale: SaleForPurchase, amounts: unknown, decimals: number): Lines {
  if (!Array.isArray(amounts)) return { ok: false, refusal: MILESTONES_MISMATCH };
  const want = new Map(sale.milestones.map((m) => [m.seq, m]));
  const seen = new Set<number>();
  for (const a of amounts) {
    const seq = Number((a as any)?.seq);
    if (!want.has(seq) || seen.has(seq)) return { ok: false, refusal: MILESTONES_MISMATCH };
    seen.add(seq);
  }
  if (seen.size !== want.size) return { ok: false, refusal: MILESTONES_MISMATCH };
  if (amounts.some((a) => typeof (a as any)?.amount !== 'string' || !MONEY_RE.test((a as any).amount))) {
    return { ok: false, refusal: AMOUNT_FORMAT };
  }
  const total = ethers.parseUnits(String(sale.totalAmount), decimals);
  const sorted = [...(amounts as Array<{ seq: number; amount: string }>)].sort((x, y) => Number(x.seq) - Number(y.seq));
  const bases = sorted.map((a) => ethers.parseUnits(a.amount, decimals));
  for (let i = 0; i < sorted.length; i++) {
    const tranche = trancheOf(sale, total, Number(sorted[i].seq));
    if (bases[i] <= 0n || bases[i] > tranche) return { ok: false, refusal: MARGIN_NEGATIVE };
  }
  const pcts = pctsFromAmounts(bases);
  const lines = sorted.map((a, i) => ({
    seq: Number(a.seq), title: want.get(Number(a.seq))!.title, amount: a.amount, base: bases[i], pct: pcts[i],
  }));
  // Two decimals, as the deal's own total is stored (numeric(20,2)).
  const sum = bases.reduce((s, b) => s + b, 0n);
  return { ok: true, lines, total: toCents(sum, decimals) };
}

/** A base-unit sum of amounts that each had at most two decimals, as money with exactly two. */
function toCents(v: bigint, decimals: number): string {
  const s = ethers.formatUnits(v, decimals);
  const [w, f = ''] = s.split('.');
  return `${w}.${(f + '00').slice(0, 2)}`;
}

/**
 * Whether the sale's seller may buy for it now from this supplier, with these amounts (spec §2, in its order).
 * `callerId` is the sale's seller (the route answers 404 to anyone else before asking this).
 */
export function checkPurchase(i: {
  sale: SaleForPurchase; hasLiveLink: boolean; callerIsTrader: boolean; callerId: string;
  supplier: SupplierForPurchase | null; amounts: unknown; decimals: number;
}): Lines {
  if (i.sale.state !== 'PROPOSED' || i.sale.settlementChain !== 'securex' || i.hasLiveLink) return { ok: false, refusal: SALE_NOT_LINKABLE };
  if (!i.callerIsTrader) return { ok: false, refusal: TRADER_REQUIRED };
  if (!i.supplier || i.supplier.userId === i.sale.buyerId || i.supplier.userId === i.callerId) return { ok: false, refusal: SUPPLIER_INVALID };
  const lines = checkAmounts(i.sale, i.amounts, i.decimals);
  if (!lines.ok) return lines;
  if (i.sale.rail === 'FIAT') {
    const fiat = i.supplier.rails === 'FIAT' || i.supplier.rails === 'BOTH';
    if (!fiat || !i.sale.currency || !i.supplier.currencies.includes(i.sale.currency)) return { ok: false, refusal: SUPPLIER_CURRENCY };
  }
  return lines;
}

/** The back-to-back fee a sale takes when linked: the setting, within what the guaranty fund leaves after the base fee. */
export function b2bFeeFor(settingBps: number, baseFeeBps: number): number {
  return Math.max(0, Math.min(settingBps, B2B_FEE_CAP_BPS - baseFeeBps));
}

/**
 * A sale's two fee lines for display: the base deal fee and the back-to-back fee, from the stored total by integer
 * arithmetic in seven-decimal units (the precision the fee columns were displayed in). Rounded down, as the escrow does.
 */
export function feeLines(totalAmount: string, feeBps: number, b2bFeeBps: number): { feeAmount: string; b2bFeeAmount: string } {
  const total = ethers.parseUnits(String(totalAmount), 7);
  const of = (bps: number) => ethers.formatUnits((total * BigInt(bps)) / 10_000n, 7);
  return { feeAmount: of(feeBps - b2bFeeBps), b2bFeeAmount: of(b2bFeeBps) };
}
```

Run: `npx jest src/b2b/purchase.test.ts`
Expected: PASS.

- [ ] **Step 3: Repository: the purchase deal, its milestones and the link**

In `services/deal-engine/src/deal.repository.ts`:

1. Imports: add `import type { PurchaseLine } from './b2b/purchase';` and, at module level after `pgErrorCode`, `export type DealLink = typeof schema.dealLinks.$inferSelect;`.

2. `create` input (l.163-200): add `/** A back-to-back purchase deal (b2b/): no escrow, private, erased when it closes. */ b2bRole?: 'PURCHASE';` and in the insert values (after `settlementChain`): `b2bRole: input.b2bRole ?? null,`.

3. Split the audit half of `transitionInTx` (l.283-313) into a private helper, used by it and by the direct state writes of later tasks:

```ts
  /** Append one event to a deal's audit chain inside the caller's transaction (sealed like writeAudit). */
  private async chainAuditInTx(tx: any, dealId: string, actor: string, payload: unknown, eventType = 'STATE_TRANSITION') {
    const [last] = await tx.select().from(schema.auditEvents)
      .where(eq(schema.auditEvents.dealId, dealId))
      .orderBy(desc(schema.auditEvents.id))
      .limit(1);
    const prevHash = last?.thisHash ?? null;
    const thisHash = computeHash({ dealId, actor, eventType, payload, prevHash });
    const sealed = await sealRow(keys(), 'audit_events', { thisHash, dealId, payload });
    await tx.insert(schema.auditEvents).values({ dealId, actor, eventType, payload: sealed.payload, prevHash, thisHash });
  }
```

and make `transitionInTx` end with `await this.chainAuditInTx(tx, id, actor, { event, from: deal.state, to: next }); return { ...deal, ...set, state: next };` (keep its long comment about sealing above the call).

4. After `listDocuments` (l.2220-2225) add:

```ts
  // --- back-to-back (b2b/) ----------------------------------------------------

  /** A purchase deal's milestones: the sale's seq and title, its own amount in tranche_amount, no inspection. */
  async createPurchaseMilestones(purchaseId: string, lines: PurchaseLine[]): Promise<void> {
    await db.transaction(async (tx) => {
      await tx.delete(schema.milestones).where(eq(schema.milestones.dealId, purchaseId));
      for (const l of lines) {
        await tx.insert(schema.milestones).values((await sealRow(keys(), 'milestones', {
          dealId: purchaseId, seq: l.seq, title: l.title, pct: l.pct, trancheAmount: l.amount, inspectionRequired: false,
        })) as any);
      }
    });
  }

  /**
   * Link a purchase deal to its sale, on the locked sale row: only while the sale is PROPOSED with no live link.
   * The sale's fee becomes its base fee plus the back-to-back fee, in the same transaction. False when the sale
   * moved on or was linked meanwhile (the caller cancels the purchase it just made).
   */
  async linkPurchase(i: { saleId: string; purchaseId: string; traderId: string; b2bFeeBps: number }): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [sale] = await tx.select().from(schema.deals).where(eq(schema.deals.id, i.saleId)).for('update');
      if (!sale || sale.state !== 'PROPOSED') return false;
      const [live] = await tx.select({ id: schema.dealLinks.id }).from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, i.saleId), sql`${schema.dealLinks.state} <> 'CANCELLED'`)).limit(1);
      if (live) return false;
      await tx.insert(schema.dealLinks).values({ saleDealId: i.saleId, purchaseDealId: i.purchaseId, traderId: i.traderId });
      const baseFee = sale.feeBps - sale.b2bFeeBps;
      await tx.update(schema.deals).set({ feeBps: baseFee + i.b2bFeeBps, b2bFeeBps: i.b2bFeeBps, b2bRole: 'SALE', updatedAt: new Date() })
        .where(eq(schema.deals.id, i.saleId));
      await this.chainAuditInTx(tx, i.saleId, 'system', { b2bFeeBps: i.b2bFeeBps, feeBps: baseFee + i.b2bFeeBps }, 'B2B_FEE_APPLIED');
      return true;
    });
  }

  /** The sale's link that is not cancelled, if any. */
  async liveLinkOfSale(saleId: string): Promise<DealLink | null> {
    const [l] = await db.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, saleId), sql`${schema.dealLinks.state} <> 'CANCELLED'`)).limit(1);
    return l ?? null;
  }

  async linkOfPurchase(purchaseId: string): Promise<DealLink | null> {
    const [l] = await db.select().from(schema.dealLinks).where(eq(schema.dealLinks.purchaseDealId, purchaseId)).limit(1);
    return l ?? null;
  }

  /** New amounts for a purchase the supplier sent back (DRAFT only), and its total. False when it is not DRAFT. */
  async replacePurchaseAmounts(purchaseId: string, lines: PurchaseLine[], total: string): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [p] = await tx.select({ state: schema.deals.state }).from(schema.deals).where(eq(schema.deals.id, purchaseId)).for('update');
      if (!p || p.state !== 'DRAFT') return false;
      for (const l of lines) {
        await tx.update(schema.milestones).set({ trancheAmount: l.amount, pct: l.pct, updatedAt: new Date() })
          .where(and(eq(schema.milestones.dealId, purchaseId), eq(schema.milestones.seq, l.seq)));
      }
      await tx.update(schema.deals).set({ totalAmount: total, fundedAmount: total, updatedAt: new Date() }).where(eq(schema.deals.id, purchaseId));
      return true;
    });
  }
```

- [ ] **Step 4: Write the failing route tests**

Append to `services/deal-engine/src/b2b/routes.test.ts`:

```ts
describe('POST /v1/deals/:id/purchase', () => {
  const SALE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const SALE = {
    id: SALE_ID, state: 'PROPOSED', settlementChain: 'securex', buyerId: 'end-buyer', sellerId: 'trader',
    rail: 'CRYPTO', currency: null, bankId: null, totalAmount: '1000.00', feeBps: 200, b2bFeeBps: 0,
    fundingCurrency: 'USDC', payoutCurrency: 'USDC', timelockWindowSecs: 2592000, sellerCountry: 'FR',
    hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR', productType: 'AGRI', assetDescription: 'cashew',
  };

  const SUPPLIER = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c92';

  function world(over: { trader?: boolean; linkOk?: boolean } = {}) {
    const calls: Array<[string, ...unknown[]]> = [];
    const deps = {
      repo: {
        listMilestones: async () => [{ seq: 1, pct: 60, title: 'Loaded' }, { seq: 2, pct: 40, title: 'Delivered' }],
        liveLinkOfSale: async () => null,
        isTrader: async () => over.trader ?? true,
        customerByUserId: async (id: string) => (id === SUPPLIER ? { userId: SUPPLIER, mode: 'SECURE', rails: 'CRYPTO', party: 'SELLER', trader: false } : null),
        invitesFor: async () => new Map(),
        listBankAccounts: async () => [],
        listContacts: async () => [{ userId: SUPPLIER, country: 'CI' }],
        getFeeSettings: async () => ({ dealFeeSecureBps: 200, dealFeePublicBps: 100, b2bFeeBps: 100 }),
        create: async (input: any) => { calls.push(['create', input]); return { id: 'purchase-1', ...input }; },
        createPurchaseMilestones: async (id: string, lines: any[]) => { calls.push(['milestones', id, lines.map((l) => [l.seq, l.amount, l.pct])]); },
        linkPurchase: async (i: unknown) => { calls.push(['link', i]); return over.linkOk ?? true; },
        cancelDeal: async (id: string) => { calls.push(['cancel', id]); },
        recordAudit: async (dealId: string | null, _a: string, type: string) => { calls.push(['audit', dealId, type]); },
        get: async () => ({ id: 'purchase-1', state: 'DRAFT' }),
      },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: 'trader', party: 'SELLER', sub: 'c-1' }; },
      requireSettlx: async () => {},
      requireStepUp: async () => true,
      personView: async () => ({}),
      loadDealForCaller: async () => SALE,
      decimals: async () => 6,
      newReference: () => 'SX-261124-TEST',
      emptyContext: {},
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }

  async function post(deps: B2bRouteDeps, body: unknown) {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({ method: 'POST', url: `/v1/deals/${SALE_ID}/purchase`, payload: body as any });
    await app.close();
    return res;
  }

  const BODY = { supplierId: SUPPLIER, amounts: [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }] };

  it('creates the private purchase in DRAFT, its milestones from the amounts, and links it with the 1% fee', async () => {
    const w = world();
    const res = await post(w.deps, BODY);
    expect(res.statusCode).toBe(201);
    const create = w.calls.find((c) => c[0] === 'create')![1] as any;
    expect(create).toMatchObject({
      buyerId: 'trader', sellerId: SUPPLIER, privacy: 'SECURE', rail: 'CRYPTO', feeBps: 0, totalAmount: '850.00',
      settlementChain: 'securex', b2bRole: 'PURCHASE', fundingCurrency: 'USDC', payoutCurrency: 'USDC',
    });
    expect(create.chain).toBeUndefined();
    expect(w.calls.find((c) => c[0] === 'milestones')).toEqual(['milestones', 'purchase-1', [[1, '500.00', 59], [2, '350.00', 41]]]);
    expect(w.calls.find((c) => c[0] === 'link')![1]).toEqual({ saleId: SALE_ID, purchaseId: 'purchase-1', traderId: 'trader', b2bFeeBps: 100 });
    expect(w.calls).toContainEqual(['audit', null, 'B2B_LINKED']);
  });

  it('refuses a caller who is not a trader with TRADER_REQUIRED and creates nothing', async () => {
    const w = world({ trader: false });
    const res = await post(w.deps, BODY);
    expect(res.json().code).toBe('TRADER_REQUIRED');
    expect(w.calls).toEqual([]);
  });

  it('refuses an amount above its tranche with B2B_MARGIN_NEGATIVE', async () => {
    const res = await post(world().deps, { ...BODY, amounts: [{ seq: 1, amount: '700.00' }, { seq: 2, amount: '350.00' }] });
    expect(res.json().code).toBe('B2B_MARGIN_NEGATIVE');
  });

  it('cancels the purchase it made when the sale was linked or moved on meanwhile', async () => {
    const w = world({ linkOk: false });
    const res = await post(w.deps, BODY);
    expect(res.json().code).toBe('B2B_SALE_NOT_LINKABLE');
    expect(w.calls).toContainEqual(['cancel', 'purchase-1']);
  });
});
```

Run: `npx jest src/b2b/routes.test.ts`
Expected: FAIL (404: route not declared).

- [ ] **Step 5: The routes**

In `services/deal-engine/src/b2b/routes.ts`:

1. Imports: add

```ts
import type { DealContext } from '@settlx/shared';
import { pgErrorCode } from '../deal.repository';
import { b2bFeeFor, checkAmounts, checkPurchase, type SaleForPurchase } from './purchase';
import { SALE_NOT_LINKABLE } from './refusals';
```

2. Extend `B2bRouteDeps` with:

```ts
  loadDealForCaller: (req: any, reply: any, dealId: string) => Promise<any | null>;
  /** The deal token's decimals (mirror tokens share the USDC mirror's). */
  decimals: (deal: any) => Promise<number>;
  /** A new deal reference, as POST /v1/deals makes one. */
  newReference: () => string;
  emptyContext: DealContext;
```

3. Add helpers above `registerB2bRoutes`:

```ts
const actorOf = (u: any): string => String(u?.userId ?? u?.sub);

/** The sale as the purchase rules read it, with its milestones. */
async function saleForPurchase(d: B2bRouteDeps, sale: any): Promise<SaleForPurchase> {
  const ms = await d.repo.listMilestones(sale.id);
  return {
    state: sale.state, settlementChain: sale.settlementChain ?? null, buyerId: sale.buyerId, sellerId: sale.sellerId,
    rail: sale.rail, currency: sale.currency ?? null, totalAmount: String(sale.totalAmount), feeBps: Number(sale.feeBps),
    milestones: ms.map((m: any) => ({ seq: m.seq, pct: Number(m.pct), title: m.title })),
  };
}

/** The sale, if the caller is its seller (404 otherwise: a deal id is not confirmed to anyone else). */
async function saleOfCaller(d: B2bRouteDeps, req: any, reply: any): Promise<any | null> {
  const { id } = req.params as any;
  if (!UUID_RE.test(String(id))) { reply.code(404).send({ error: 'not_found' }); return null; }
  const sale = await d.loadDealForCaller(req, reply, String(id));
  if (!sale) return null;
  if (req.user?.role !== 'CUSTOMER' || req.user.userId !== sale.sellerId) { reply.code(404).send({ error: 'not_found' }); return null; }
  return sale;
}
```

4. Inside `registerB2bRoutes`, after the trader route:

```ts
  /**
   * The trader buys for a sale proposed to them (spec §2): a private purchase deal with the supplier, one amount per
   * sale milestone, created DRAFT and linked to the sale, whose fee then carries the back-to-back part. The trader
   * submits it with POST /v1/deals/:id/submit, as any deal.
   */
  app.post('/v1/deals/:id/purchase', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const sale = await saleOfCaller(d, req, reply);
    if (!sale) return;
    const body = (req.body as any) ?? {};
    // Not a uuid: no such supplier (and never a raw database error on the cast).
    const supplierId: string | null = typeof body.supplierId === 'string' && UUID_RE.test(body.supplierId) ? body.supplierId : null;
    const [shape, live, isTrader, supplierRow, invites, decimals] = await Promise.all([
      saleForPurchase(d, sale), d.repo.liveLinkOfSale(sale.id), d.repo.isTrader(u.userId),
      supplierId ? d.repo.customerByUserId(supplierId) : Promise.resolve(null),
      supplierId ? d.repo.invitesFor([supplierId]) : Promise.resolve(new Map()),
      d.decimals(sale),
    ]);
    // An invited supplier who has not registered yet deals as the account the invitation opens: public, crypto.
    const invited = !!supplierId && invites.get(supplierId)?.status === 'PENDING';
    const supplier = supplierRow
      ? { userId: supplierRow.userId, rails: supplierRow.rails, currencies: (await d.repo.listBankAccounts(supplierRow.userId)).map((a: any) => a.currency) }
      : invited ? { userId: supplierId!, rails: 'CRYPTO' as const, currencies: [] } : null;
    const checked = checkPurchase({
      sale: shape, hasLiveLink: !!live, callerIsTrader: isTrader, callerId: u.userId, supplier, amounts: body.amounts, decimals,
    });
    if (!checked.ok) return sendRefusal(reply, checked.refusal);

    const contacts = await d.repo.listContacts();
    const supplierCountry = contacts.find((c: any) => c.userId === supplierId)?.country ?? undefined;
    let purchase: any;
    for (let attempt = 1; ; attempt++) {
      try {
        purchase = await d.repo.create({
          reference: d.newReference(),
          buyerId: u.userId, sellerId: supplierId!,
          fundingCurrency: sale.fundingCurrency, payoutCurrency: sale.payoutCurrency,
          totalAmount: checked.total, fundedAmount: checked.total,
          // A purchase holds no money and pays no fee: only the sale's escrow moves anything.
          feeBps: 0, feeAmount: '0', feePayer: 'BUYER',
          context: d.emptyContext,
          privacy: 'SECURE', rail: sale.rail, currency: sale.currency ?? undefined, bankId: sale.bankId ?? undefined,
          settlementChain: 'securex', b2bRole: 'PURCHASE',
          assetDescription: typeof body.assetDescription === 'string' ? body.assetDescription : sale.assetDescription ?? undefined,
          productType: sale.productType ?? undefined,
          // The trader buys: their country is the one the sale's seller was given.
          buyerCountry: sale.sellerCountry ?? undefined, sellerCountry: supplierCountry, governingLawCountry: supplierCountry,
          hsCode: sale.hsCode ?? undefined, originCountry: sale.originCountry ?? undefined, destinationCountry: sale.destinationCountry ?? undefined,
        });
        break;
      } catch (e) {
        if (pgErrorCode(e) !== '23505' || attempt >= 5) throw e;
      }
    }
    await d.repo.createPurchaseMilestones(purchase.id, checked.lines);
    const fees = await d.repo.getFeeSettings();
    const b2bFeeBps = b2bFeeFor(fees.b2bFeeBps, Number(sale.feeBps) - Number(sale.b2bFeeBps ?? 0));
    if (!(await d.repo.linkPurchase({ saleId: sale.id, purchaseId: purchase.id, traderId: u.userId, b2bFeeBps }))) {
      await d.repo.cancelDeal(purchase.id, 'system');
      return sendRefusal(reply, SALE_NOT_LINKABLE);
    }
    // Both deals in one line: the platform log only, never either deal's own history (each party reads theirs).
    await d.repo.recordAudit(null, actorOf(u), 'B2B_LINKED', { saleDealId: sale.id, purchaseDealId: purchase.id, traderId: u.userId, b2bFeeBps });
    return reply.code(201).send(await d.repo.get(purchase.id));
  });

  /** New amounts for a purchase the supplier sent back to DRAFT (spec §2 "Supplier rejects"), checked as at creation. */
  app.put('/v1/deals/:id/purchase', { preHandler: d.requireAuth }, async (req, reply) => {
    const sale = await saleOfCaller(d, req, reply);
    if (!sale) return;
    const link = await d.repo.liveLinkOfSale(sale.id);
    if (!link || link.state !== 'LINKED') return sendRefusal(reply, SALE_NOT_LINKABLE);
    const checked = checkAmounts(await saleForPurchase(d, sale), ((req.body as any) ?? {}).amounts, await d.decimals(sale));
    if (!checked.ok) return sendRefusal(reply, checked.refusal);
    if (!(await d.repo.replacePurchaseAmounts(link.purchaseDealId, checked.lines, checked.total))) {
      return reply.code(409).send({ error: 'the purchase can be changed only while it is a draft: your supplier has it' });
    }
    return reply.send(await d.repo.get(link.purchaseDealId));
  });
```

- [ ] **Step 6: Wire the new deps in server.ts**

In `services/deal-engine/src/server.ts`, extend the `registerB2bRoutes(app, {...})` call:

```ts
registerB2bRoutes(app, {
  repo, requireAuth, requireSettlx, requireStepUp,
  personView: adminPersonView,
  loadDealForCaller,
  // Mirror tokens are deployed with the USDC mirror's decimals (fiat/deploy-token.ts).
  decimals: async () => (await securexEnv()).decimals,
  newReference: generateDealReference,
  emptyContext,
});
```

(`securexEnv` is already imported in server.ts; check with `grep -n "securexEnv" src/server.ts | head -2`.)

- [ ] **Step 7: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/b2b`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add services/deal-engine/src/b2b/purchase.ts services/deal-engine/src/b2b/purchase.test.ts \
  services/deal-engine/src/b2b/routes.ts services/deal-engine/src/b2b/routes.test.ts \
  services/deal-engine/src/deal.repository.ts services/deal-engine/src/server.ts
git commit -m "A trader buys for a sale proposed to them: a private purchase deal with one amount per sale milestone within its tranche, linked to the sale, whose fee then carries the back-to-back part"
```

---

### Task 3: Supplier acceptance, pair activation and cancellation

**Files:**
- Create: `services/deal-engine/src/b2b/lifecycle.ts`, `services/deal-engine/src/b2b/lifecycle.test.ts`
- Modify: `services/deal-engine/src/deal.repository.ts` (new methods after the Task 2 block; private `forceStateInTx`)
- Modify: `services/deal-engine/src/server.ts`: accept (l.2334-2382), reject (l.2384-2392), cancel (l.2406-2467), `finalizeActivation` (l.2527-2535), finalise propose/cosign (l.2605-2700), PUT milestones (l.1756), terms (l.2293), release propose/cosign (l.4705-4760), refund propose/cosign (l.4004-4050)

**Interfaces:**
- Consumes: `DealLink`, `liveLinkOfSale`, `linkOfPurchase`, `chainAuditInTx` (Task 2); refusals (Task 1); `walletValidForChain`, `normaliseWallet`, `BankAccountRef` from `src/modes.ts`.
- Produces (`src/b2b/lifecycle.ts`):
  - `type SupplierChannel = 'ACCOUNT' | 'WALLET' | 'WIRE'`
  - `checkPurchaseAccept(i: { rail: string; currency: string | null; supplier: { userId: string; mode: 'PUBLIC' | 'SECURE' }; requiredChain: string | null; availableChains: string[]; account?: BankAccountRef; wallet?: string; chain?: string }): { ok: true; channel: SupplierChannel; stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string; chain?: string } } | { ok: false; refusal: { code: string; message: string } }`
  - `requiredChainOf(sale: { privacy: string; rail: string; chain: string | null }): string | null`
  - `saleAcceptRefusal(link: { state: string } | null, purchaseState: string | null): B2bRefusal | null`
  - `purchaseCancelRefusal(saleState: string): B2bRefusal | null`
  - `PURCHASE_MANAGED` usage helper: `managedRefusal(deal: { b2bRole?: string | null }): B2bRefusal | null`
- Produces (repo): `acceptPurchase(purchaseId, channel, stamp): Promise<void>` (throws `'deal not in PROPOSED state'`); `finaliseWithLinkedPurchase(saleId, actor): Promise<void>`; `cancelPurchase(purchaseId, actor): Promise<void>` (throws `'B2B_PAIR_LOCKED'` or `'DEAL_NOT_CANCELLABLE'`); `cancelPurchaseOfSale(saleId, actor): Promise<string | null>` (the purchase id it cancelled); private `forceStateInTx(tx, deal, to, actor, why, set?)`.

- [ ] **Step 1: Write the failing pure tests**

Create `services/deal-engine/src/b2b/lifecycle.test.ts`:

```ts
import { checkPurchaseAccept, managedRefusal, purchaseCancelRefusal, requiredChainOf, saleAcceptRefusal } from './lifecycle';

const ACCOUNT = { id: 'acc-1', userId: 'supplier', currency: 'EUR', verified: true };
const SECURE = { userId: 'supplier', mode: 'SECURE' as const };
const PUBLIC = { userId: 'supplier', mode: 'PUBLIC' as const };
const EVM = '0x52908400098527886E0F7030069857D2E4169EE7';

describe("the supplier's payout channel at acceptance", () => {
  it('fiat: a verified account of their own in the currency, paid by wire', () => {
    const r = checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: ACCOUNT });
    expect(r).toEqual({ ok: true, channel: 'WIRE', stamp: { sellerBankAccountId: 'acc-1' } });
    const code = (x: ReturnType<typeof checkPurchaseAccept>) => (x.ok ? null : x.refusal.code);
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [] }))).toBe('BANK_ACCOUNT_REQUIRED');
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: { ...ACCOUNT, currency: 'USD' } }))).toBe('BANK_ACCOUNT_REQUIRED');
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: { ...ACCOUNT, userId: 'other' } }))).toBe('BANK_ACCOUNT_REQUIRED');
    expect(code(checkPurchaseAccept({ rail: 'FIAT', currency: 'EUR', supplier: PUBLIC, requiredChain: null, availableChains: [], account: { ...ACCOUNT, verified: false } }))).toBe('BANK_ACCOUNT_UNVERIFIED');
  });

  it('crypto, secure supplier: their SecureX account, nothing more to give', () => {
    expect(checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: SECURE, requiredChain: null, availableChains: [] }))
      .toEqual({ ok: true, channel: 'ACCOUNT', stamp: {} });
  });

  it("crypto, public supplier of a public sale: a wallet on the sale's chain", () => {
    const r = checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: 'ethereum-sepolia', availableChains: ['ethereum-sepolia', 'bnb-testnet'], wallet: EVM.toLowerCase(), chain: 'bnb-testnet' });
    expect(r).toEqual({ ok: true, channel: 'WALLET', stamp: { sellerPayoutWallet: EVM, chain: 'ethereum-sepolia' } });
  });

  it('crypto, public supplier of a secure sale: any available chain, and a wallet valid on it', () => {
    expect(checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: null, availableChains: ['bnb-testnet'], wallet: EVM, chain: 'bnb-testnet' }))
      .toEqual({ ok: true, channel: 'WALLET', stamp: { sellerPayoutWallet: EVM, chain: 'bnb-testnet' } });
    const bad = checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: null, availableChains: ['bnb-testnet'], wallet: EVM, chain: 'polygon-amoy' });
    expect(bad.ok ? null : bad.refusal.code).toBe('WALLET_INVALID_FOR_CHAIN');
    const noWallet = checkPurchaseAccept({ rail: 'CRYPTO', currency: null, supplier: PUBLIC, requiredChain: null, availableChains: ['bnb-testnet'], chain: 'bnb-testnet' });
    expect(noWallet.ok ? null : noWallet.refusal.code).toBe('WALLET_INVALID_FOR_CHAIN');
  });

  it("the chain a public supplier must use: the sale's own on a public crypto sale, else theirs to pick", () => {
    expect(requiredChainOf({ privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'stellar-testnet' })).toBe('stellar-testnet');
    expect(requiredChainOf({ privacy: 'SECURE', rail: 'CRYPTO', chain: null })).toBeNull();
  });
});

describe('the pair before activation', () => {
  it('the trader accepts the sale only once the purchase is accepted', () => {
    expect(saleAcceptRefusal(null, null)).toBeNull();
    expect(saleAcceptRefusal({ state: 'LINKED' }, 'PROPOSED')?.code).toBe('B2B_PURCHASE_NOT_ACCEPTED');
    expect(saleAcceptRefusal({ state: 'LINKED' }, 'DRAFT')?.code).toBe('B2B_PURCHASE_NOT_ACCEPTED');
    expect(saleAcceptRefusal({ state: 'LINKED' }, 'ACCEPTED')).toBeNull();
  });

  it('the purchase is cancelled on its own only while the sale is DRAFT or PROPOSED', () => {
    expect(purchaseCancelRefusal('PROPOSED')).toBeNull();
    expect(purchaseCancelRefusal('DRAFT')).toBeNull();
    for (const s of ['ACCEPTED', 'ACTIVE', 'COMPLETED']) expect(purchaseCancelRefusal(s)?.code).toBe('B2B_PAIR_LOCKED');
  });

  it('a purchase deal refuses the steps that need an escrow or its own milestones', () => {
    expect(managedRefusal({ b2bRole: 'PURCHASE' })?.code).toBe('B2B_PURCHASE_MANAGED');
    expect(managedRefusal({ b2bRole: 'SALE' })).toBeNull();
    expect(managedRefusal({ b2bRole: null })).toBeNull();
  });
});
```

Run: `cd services/deal-engine && npx jest src/b2b/lifecycle.test.ts`
Expected: FAIL (`Cannot find module './lifecycle'`).

- [ ] **Step 2: Implement the lifecycle rules**

Create `services/deal-engine/src/b2b/lifecycle.ts`:

```ts
import { normaliseWallet, walletValidForChain, type BankAccountRef, type ModeCode } from '../modes';
import { PAIR_LOCKED, PURCHASE_MANAGED, PURCHASE_NOT_ACCEPTED, type B2bRefusal } from './refusals';

/** How the supplier is paid, fixed when they accept (spec §2 "Supplier acceptance"). */
export type SupplierChannel = 'ACCOUNT' | 'WALLET' | 'WIRE';
type Accepted = { ok: true; channel: SupplierChannel; stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string; chain?: string } };
type Refused = { ok: false; refusal: { code: ModeCode; message: string } };

/**
 * The supplier's payout channel. A purchase is private whatever the supplier's mode, so no mode match and no escrow
 * signature: only where the supplier is paid. A public supplier's wallet is on the public sale's own chain
 * (`requiredChain`), or, on a secure sale, on any chain this deployment runs.
 */
export function checkPurchaseAccept(i: {
  rail: string; currency: string | null; supplier: { userId: string; mode: 'PUBLIC' | 'SECURE' };
  requiredChain: string | null; availableChains: string[];
  account?: BankAccountRef; wallet?: string; chain?: string;
}): Accepted | Refused {
  if (i.rail === 'FIAT') {
    const a = i.account;
    if (!a || a.userId !== i.supplier.userId || a.currency !== i.currency) {
      return { ok: false, refusal: { code: 'BANK_ACCOUNT_REQUIRED', message: `a bank account in ${i.currency ?? 'the deal currency'} is needed to be paid` } };
    }
    if (!a.verified) return { ok: false, refusal: { code: 'BANK_ACCOUNT_UNVERIFIED', message: 'that bank account is not verified yet' } };
    return { ok: true, channel: 'WIRE', stamp: { sellerBankAccountId: a.id } };
  }
  if (i.supplier.mode === 'SECURE') return { ok: true, channel: 'ACCOUNT', stamp: {} };
  const chain = i.requiredChain ?? i.chain ?? '';
  const wallet = (i.wallet ?? '').trim();
  if (!i.availableChains.includes(chain) || !walletValidForChain(chain, wallet)) {
    return { ok: false, refusal: { code: 'WALLET_INVALID_FOR_CHAIN', message: `give a payout wallet on ${chain || 'one of the available chains'}` } };
  }
  return { ok: true, channel: 'WALLET', stamp: { sellerPayoutWallet: normaliseWallet(chain, wallet), chain } };
}

/** A public crypto sale pays out on its own chain only: a public supplier's wallet must be there. */
export function requiredChainOf(sale: { privacy: string; rail: string; chain: string | null }): string | null {
  return sale.privacy === 'PUBLIC' && sale.rail === 'CRYPTO' ? sale.chain : null;
}

/** The trader accepts a linked sale only once the supplier accepted the purchase (spec §2 "Activating the pair"). */
export function saleAcceptRefusal(link: { state: string } | null, purchaseState: string | null): B2bRefusal | null {
  if (!link || link.state !== 'LINKED') return null;
  return purchaseState === 'ACCEPTED' ? null : PURCHASE_NOT_ACCEPTED;
}

/**
 * The trader cancels the purchase alone only before accepting the sale: their activate signature on the sale
 * covers its fee with the back-to-back part, which a cancel would take back out.
 */
export function purchaseCancelRefusal(saleState: string): B2bRefusal | null {
  return saleState === 'DRAFT' || saleState === 'PROPOSED' ? null : PAIR_LOCKED;
}

/** A purchase deal has no escrow and follows its sale: the steps that need one, or edit its milestones, do not apply. */
export function managedRefusal(deal: { b2bRole?: string | null } | null | undefined): B2bRefusal | null {
  return deal?.b2bRole === 'PURCHASE' ? PURCHASE_MANAGED : null;
}
```

Run: `npx jest src/b2b/lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 3: Repository: acceptance, activation with the sale, cancellations**

In `services/deal-engine/src/deal.repository.ts`, after `chainAuditInTx` add:

```ts
  /**
   * A state written directly, outside the state machine, with its audit line: for a purchase deal, which has no
   * escrow, so FINALISE (escrowFunded), COMPLETE and the refund events cannot apply. `why` names the reason.
   */
  private async forceStateInTx(tx: any, deal: { id: string; state: string }, to: DealState, actor: string, why: string, set: Record<string, unknown> = {}) {
    await tx.update(schema.deals).set({ ...set, state: to, updatedAt: new Date() }).where(eq(schema.deals.id, deal.id));
    await this.chainAuditInTx(tx, deal.id, actor, { event: why, from: deal.state, to });
  }
```

After the Task 2 back-to-back methods add:

```ts
  /**
   * The supplier accepts a purchase (spec §2): the stamp of where they are paid, the acceptance and the transition,
   * on the locked row, only from PROPOSED; the channel on the link in the same transaction.
   */
  async acceptPurchase(purchaseId: string, channel: string, stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string; chain?: string }) {
    await db.transaction(async (tx) => {
      const [deal] = await tx.select().from(schema.deals).where(eq(schema.deals.id, purchaseId)).for('update');
      if (!deal) throw new Error(`Deal ${purchaseId} not found`);
      if (deal.state !== 'PROPOSED') throw new Error('deal not in PROPOSED state');
      const context = { ...(deal.context as DealContext), sellerAccepted: true };
      await this.transitionInTx(tx, deal, 'SELLER_ACCEPT', 'seller', {
        context, sellerAcceptedAt: new Date(), ...acceptStampColumns(stamp), ...(stamp.chain ? { chain: stamp.chain } : {}),
      });
      await tx.update(schema.dealLinks).set({ supplierChannel: channel, updatedAt: new Date() })
        .where(eq(schema.dealLinks.purchaseDealId, purchaseId));
    });
  }

  /**
   * FINALISE on a sale and, if it is linked, its purchase to ACTIVE and the link to ACTIVE, in one transaction
   * (spec §2 "Activating the pair"). An unlinked deal is finalised exactly as repo.apply did.
   */
  async finaliseWithLinkedPurchase(saleId: string, actor: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [sale] = await tx.select().from(schema.deals).where(eq(schema.deals.id, saleId)).for('update');
      if (!sale) throw new Error(`Deal ${saleId} not found`);
      await this.transitionInTx(tx, sale, 'FINALISE', actor, {});
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleId), eq(schema.dealLinks.state, 'LINKED'))).for('update').limit(1);
      if (!link) return;
      const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
      if (purchase?.state === 'ACCEPTED') {
        await this.forceStateInTx(tx, purchase, 'ACTIVE', 'system', 'B2B_SALE_ACTIVATED', { activatedAt: new Date() });
      }
      await tx.update(schema.dealLinks).set({ state: 'ACTIVE', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
    });
  }

  /** Undo a link before activation: the link CANCELLED, the sale an ordinary deal again with its base fee. */
  private async unlinkInTx(tx: any, link: DealLink) {
    await tx.update(schema.dealLinks).set({ state: 'CANCELLED', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
    const [sale] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.saleDealId)).for('update');
    if (sale) {
      await tx.update(schema.deals).set({ feeBps: sale.feeBps - sale.b2bFeeBps, b2bFeeBps: 0, b2bRole: null, updatedAt: new Date() })
        .where(eq(schema.deals.id, sale.id));
      await this.chainAuditInTx(tx, sale.id, 'system', { b2bFeeBps: 0, feeBps: sale.feeBps - sale.b2bFeeBps }, 'B2B_FEE_REMOVED');
    }
  }

  /**
   * The trader (or SettlX) cancels a purchase on its own (spec §2 "Before activation"): only while the sale is DRAFT
   * or PROPOSED, and the purchase cancellable. Throws 'B2B_PAIR_LOCKED' or 'DEAL_NOT_CANCELLABLE'.
   */
  async cancelPurchase(purchaseId: string, actor: string): Promise<void> {
    await db.transaction(async (tx) => {
      const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, purchaseId)).for('update');
      if (!purchase) throw new Error(`Deal ${purchaseId} not found`);
      const [link] = await tx.select().from(schema.dealLinks).where(eq(schema.dealLinks.purchaseDealId, purchaseId)).for('update').limit(1);
      if (link && link.state !== 'CANCELLED') {
        const [sale] = await tx.select({ state: schema.deals.state }).from(schema.deals).where(eq(schema.deals.id, link.saleDealId));
        if (sale && sale.state !== 'DRAFT' && sale.state !== 'PROPOSED') throw new Error('B2B_PAIR_LOCKED');
      }
      if (!['DRAFT', 'PROPOSED', 'ACCEPTED'].includes(purchase.state)) throw new Error('DEAL_NOT_CANCELLABLE');
      await this.transitionInTx(tx, purchase, 'CANCEL', actor, {});
      if (link && link.state !== 'CANCELLED') await this.unlinkInTx(tx, link);
    });
  }

  /**
   * The sale went back to DRAFT (the trader rejected it) or was cancelled: its purchase is cancelled with it and the
   * link undone. Answers the purchase it cancelled, or null when the sale had no live link. Idempotent.
   */
  async cancelPurchaseOfSale(saleId: string, actor: string): Promise<string | null> {
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleId), eq(schema.dealLinks.state, 'LINKED'))).for('update').limit(1);
      if (!link) return null;
      const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
      if (purchase && ['DRAFT', 'PROPOSED', 'ACCEPTED'].includes(purchase.state)) {
        await this.transitionInTx(tx, purchase, 'CANCEL', actor, {});
      }
      await this.unlinkInTx(tx, link);
      return link.purchaseDealId;
    });
  }
```

(`DealState` is already imported from `@settlx/shared` at the top of the file.)

- [ ] **Step 4: server.ts: the accept route**

In `services/deal-engine/src/server.ts`:

1. Imports: `import { checkPurchaseAccept, managedRefusal, purchaseCancelRefusal, requiredChainOf, saleAcceptRefusal } from './b2b/lifecycle';` and `import { sendRefusal } from './b2b/refusals';`.

2. In `POST /v1/deals/:id/accept`, right after `if (acceptRefusedInState(deal.state)) return ...;` (l.2342) insert:

```ts
  // A purchase deal (b2b/): no escrow to sign for and no mode match, only where the supplier is paid.
  if (deal.b2bRole === 'PURCHASE') return answerPurchaseAccept(req, reply, deal);
  // A linked sale: the trader accepts it only once the supplier accepted the purchase.
  const link = await repo.liveLinkOfSale(id);
  const noPurchase = saleAcceptRefusal(link, link ? (await repo.get(link.purchaseDealId))?.state ?? null : null);
  if (noPurchase) return sendRefusal(reply, noPurchase);
```

3. Above the accept route add:

```ts
/**
 * The supplier accepts a purchase deal (spec §2 "Supplier acceptance"): the payout channel, checked as a public
 * seller's is (b2b/lifecycle.ts), stored on the deal and the link. A Stellar wallet must exist and trust USDC.
 */
async function answerPurchaseAccept(req: any, reply: any, deal: any) {
  const u = req.user;
  const body = (req.body as any) ?? {};
  const [supplier, link] = await Promise.all([repo.customerByUserId(u.userId), repo.linkOfPurchase(deal.id)]);
  if (!supplier || !link) return reply.code(404).send({ error: 'not_found' });
  const sale = await repo.get(link.saleDealId);
  const account = typeof body.sellerBankAccountId === 'string' && UUID_RE.test(body.sellerBankAccountId)
    ? await repo.getBankAccount(body.sellerBankAccountId) : null;
  const checked = checkPurchaseAccept({
    rail: deal.rail, currency: deal.currency ?? null, supplier: { userId: u.userId, mode: supplier.mode },
    requiredChain: requiredChainOf({ privacy: sale.privacy, rail: sale.rail, chain: sale.chain ?? null }),
    availableChains: availableRails(),
    account: account ? { id: account.id, userId: account.userId, currency: account.currency, verified: !!account.verifiedAt } : undefined,
    wallet: typeof body.sellerPayoutWallet === 'string' ? body.sellerPayoutWallet : undefined,
    chain: typeof body.chain === 'string' ? body.chain.trim() : undefined,
  });
  if (!checked.ok) return reply.code(409).send({ error: checked.refusal.message, code: checked.refusal.code });
  if (checked.stamp.chain && checked.stamp.sellerPayoutWallet
    && await refuseWalletCannotReceive(reply, checked.stamp.chain, checked.stamp.sellerPayoutWallet)) return;
  try { await repo.acceptPurchase(deal.id, checked.channel, checked.stamp); }
  catch (e: any) {
    if (String(e?.message) === 'deal not in PROPOSED state') return reply.code(409).send({ error: 'deal not in PROPOSED state' });
    throw e;
  }
  return reply.send(await repo.get(deal.id));
}
```

- [ ] **Step 5: server.ts: reject, cancel, finalise, and the steps a purchase does not take**

1. `POST /v1/deals/:id/reject` (l.2390): after `await repo.sellerReject(id);` add:

```ts
  // The trader sent the sale back to the buyer: its purchase goes with the link (b2b/).
  if (deal.b2bRole === 'SALE') await repo.cancelPurchaseOfSale(id, 'seller');
```

2. `POST /v1/deals/:id/cancel`: after `if (!cancelActor(u, deal)) return ...;` (l.2411) insert:

```ts
  // A purchase deal: cancelled alone only before the trader accepted the sale; the link undone with it.
  if (deal.b2bRole === 'PURCHASE') {
    const link = await repo.linkOfPurchase(id);
    const locked = link && link.state !== 'CANCELLED' ? purchaseCancelRefusal((await repo.get(link.saleDealId))?.state ?? 'DRAFT') : null;
    if (locked) return sendRefusal(reply, locked);
    const actor = cancelActor(u, deal)!;
    if (actor === 'SETTLX') {
      if (MFA_ENFORCEMENT === 'on' && !sessionUsedWebAuthn(u)) {
        return reply.code(403).send({
          error: 'this session was not established with a security key; operator actions require WebAuthn',
          code: 'WEBAUTHN_REQUIRED',
        });
      }
      if (!(await requireStepUp(req, reply, { op: 'deal-cancel', dealId: id }))) return;
    }
    try { await repo.cancelPurchase(id, actor === 'BUYER' ? 'buyer' : 'settlx'); }
    catch (e: any) {
      const m = String(e?.message);
      if (m === 'B2B_PAIR_LOCKED') return sendRefusal(reply, purchaseCancelRefusal('ACCEPTED')!);
      if (m === 'DEAL_NOT_CANCELLABLE') return reply.code(409).send({ error: 'this purchase is active with its sale: it ends with the sale', code: 'DEAL_NOT_CANCELLABLE' });
      throw e;
    }
    await repo.recordAudit(null, u.sub ?? u.userId, 'B2B_UNLINKED', { purchaseDealId: id, saleDealId: link?.saleDealId ?? null, by: actor });
    return reply.send(await repo.get(id));
  }
```

and after the successful `repo.cancelDeal(...)` + its `DEAL_CANCELLED` audit (l.2453-2455) add:

```ts
  if (deal.b2bRole === 'SALE') {
    const purchaseId = await repo.cancelPurchaseOfSale(id, 'system');
    if (purchaseId) await repo.recordAudit(null, 'system', 'B2B_UNLINKED', { purchaseDealId: purchaseId, saleDealId: id, by: 'SALE_CANCELLED' });
  }
```

3. `finalizeActivation` (l.2530): replace `await repo.apply(dealId, 'FINALISE', 'settlx+delubac');` with:

```ts
  // A linked sale takes its purchase to ACTIVE in the same transaction (b2b/): the purchase has no escrow to fund.
  await repo.finaliseWithLinkedPurchase(dealId, 'settlx+delubac');
```

and update the function's doc comment: "...flips the deal to ACTIVE (and a linked purchase with it), then opens...".

4. The steps a purchase deal does not take: insert, right after each route loads its deal (and before any other check), `const managed = managedRefusal(<deal variable>); if (managed) return sendRefusal(reply, managed);` in:
   - `PUT /v1/deals/:id/milestones` (after `if (!deal) return ...`, l.1760)
   - `POST /v1/deals/:id/terms` (after its deal load, l.~2296)
   - `POST /v1/deals/:id/finalise/propose` and `/finalise/cosign` (after their deal loads, l.~2608 / ~2640)
   - `POST /v1/deals/:id/milestones/:seq/release/propose` and `/release/cosign` (after `const dealForApproval = await repo.get(id);`)
   - `POST /v1/deals/:id/refund/propose` and `/refund/cosign` (after their deal loads; in cosign after `if (!dealForRefund) ...`)

Find each with: `grep -n "app.post('/v1/deals/:id/finalise\|app.post('/v1/deals/:id/terms\|app.post('/v1/deals/:id/refund/" src/server.ts`.

- [ ] **Step 6: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/b2b src/error-code-coverage.test.ts`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add services/deal-engine/src/b2b/lifecycle.ts services/deal-engine/src/b2b/lifecycle.test.ts \
  services/deal-engine/src/deal.repository.ts services/deal-engine/src/server.ts
git commit -m "The supplier accepts a purchase by giving where they are paid, the trader accepts the sale only after that, activating the sale activates its purchase in the same transaction, and either side's cancellation before then undoes the link and the back-to-back fee"
```

---
### Task 4: What each party sees, and forwarding a document

**Files:**
- Create: `services/deal-engine/src/b2b/view.ts`, `services/deal-engine/src/b2b/view.test.ts`
- Modify: `services/deal-engine/src/b2b/routes.ts`, `services/deal-engine/src/b2b/routes.test.ts` (forward route)
- Modify: `services/deal-engine/src/deal.repository.ts` (`b2bLinkRead`, `forwardDocument`)
- Modify: `services/deal-engine/src/server.ts`: `GET /v1/deals/:id` (l.1654-1681), `GET /v1/deals/:id/payouts` (l.1731-1753), `dealWire` (l.~5226-5275)

**Interfaces:**
- Consumes: `feeLines` (Task 2), `DealLink` (Task 2), `trancheOf`/`displayToBase` (`src/securex/actions.ts`), `inspectionStore.ordersOf(dealId, seq?)` (`src/inspections/store.ts`).
- Produces (`src/b2b/view.ts`):
  - `type Viewer = 'BUYER' | 'SELLER' | 'SETTLX' | 'OTHER'`
  - `type SaleStatus = 'WAITING' | 'RELEASED' | 'PAID' | 'REFUNDED'`
  - `interface LinkRead { link: { id: string; saleDealId: string; purchaseDealId: string; traderId: string; state: string; supplierChannel: string | null }; sale: { id: string; state: string; totalAmount: string; privacy: string; rail: string; chain: string | null; milestones: Array<{ seq: number; pct: number; state: string }> }; purchase: { id: string; state: string; milestones: Array<{ seq: number; state: string; trancheAmount: string | null }> }; payouts: Array<{ seq: number; amount: string; status: string; channel: string }> }`
  - `saleStatusOf(seq: number, read: LinkRead): SaleStatus`
  - `b2bExtras(i: { deal: { id: string; b2bRole: string | null; totalAmount: string; feeBps: number; b2bFeeBps: number }; viewer: Viewer; read: LinkRead | null; decimals: number; verdicts: Map<number, string | null> }): { fee: { feeAmount: string; b2bFeeAmount: string }; backToBack: boolean; b2b?: Record<string, unknown> }`
  - `hidesSellerMoney(viewer: 'BUYER' | 'SELLER' | null, b2bRole: string | null | undefined): boolean`
- Produces (repo): `b2bLinkRead(dealId): Promise<LinkRead | null>`; `forwardDocument(purchaseId, docId, saleId, actor): Promise<unknown | null>`.
- Produces (route): `POST /v1/deals/:id/documents/:docId/forward`.

- [ ] **Step 1: Write the failing view tests**

Create `services/deal-engine/src/b2b/view.test.ts`:

```ts
import { b2bExtras, hidesSellerMoney, saleStatusOf, type LinkRead } from './view';

const READ: LinkRead = {
  link: { id: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', traderId: 'trader', state: 'ACTIVE', supplierChannel: 'ACCOUNT' },
  sale: {
    id: 'sale', state: 'ACTIVE', totalAmount: '1000.00', privacy: 'SECURE', rail: 'CRYPTO', chain: null,
    milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'ACCEPTED' }],
  },
  purchase: { id: 'purchase', state: 'ACTIVE', milestones: [{ seq: 1, state: 'PAID', trancheAmount: '500.0000000' }, { seq: 2, state: 'PENDING', trancheAmount: '350.0000000' }] },
  payouts: [{ seq: 1, amount: '500000000', status: 'PAID', channel: 'ACCOUNT' }],
};
const SALE = { id: 'sale', b2bRole: 'SALE', totalAmount: '1000.00', feeBps: 300, b2bFeeBps: 100 };
const PURCHASE = { id: 'purchase', b2bRole: 'PURCHASE', totalAmount: '850.00', feeBps: 0, b2bFeeBps: 0 };
const verdicts = new Map<number, string | null>([[1, 'PASS']]);

describe("what the end buyer sees of a back-to-back sale", () => {
  it('that it is back-to-back and its two fee lines, nothing of the purchase', () => {
    const x = b2bExtras({ deal: SALE, viewer: 'BUYER', read: READ, decimals: 6, verdicts });
    expect(x).toEqual({ fee: { feeAmount: '20.0', b2bFeeAmount: '10.0' }, backToBack: true });
  });
});

describe('what the trader sees', () => {
  it('on the sale: the purchase, the margin per milestone and the supplier payouts', () => {
    const x = b2bExtras({ deal: SALE, viewer: 'SELLER', read: READ, decimals: 6, verdicts });
    expect(x.b2b).toEqual({
      side: 'SALE', purchaseDealId: 'purchase', purchaseState: 'ACTIVE', linkState: 'ACTIVE', supplierChannel: 'ACCOUNT',
      margins: [{ seq: 1, sale: '600.0', purchase: '500.0', margin: '100.0' }, { seq: 2, sale: '400.0', purchase: '350.0', margin: '50.0' }],
      payouts: [{ seq: 1, amount: '500.0', status: 'PAID', channel: 'ACCOUNT' }],
    });
  });
  it('on the purchase: the sale it belongs to, and the same margins', () => {
    const x = b2bExtras({ deal: PURCHASE, viewer: 'BUYER', read: READ, decimals: 6, verdicts });
    expect(x.b2b).toMatchObject({ side: 'PURCHASE', saleDealId: 'sale', covered: true });
    expect((x.b2b as any).margins).toHaveLength(2);
  });
});

describe('what the supplier sees of their purchase', () => {
  it('covered, and per milestone the sale status and inspection outcome: no amount, no name, no deal id of the sale', () => {
    const x = b2bExtras({ deal: PURCHASE, viewer: 'SELLER', read: READ, decimals: 6, verdicts });
    expect(x.b2b).toEqual({
      side: 'PURCHASE', covered: true, requiredChain: null, supplierChannel: 'ACCOUNT',
      milestones: [{ seq: 1, saleStatus: 'PAID', inspectionOutcome: 'PASS' }, { seq: 2, saleStatus: 'WAITING', inspectionOutcome: null }],
      payouts: [{ seq: 1, amount: '500.0', status: 'PAID', channel: 'ACCOUNT' }],
    });
    expect(JSON.stringify(x)).not.toContain('sale"');
    expect(x.backToBack).toBe(false);
  });
  it('is not covered before the sale is active', () => {
    const x = b2bExtras({ deal: PURCHASE, viewer: 'SELLER', read: { ...READ, sale: { ...READ.sale, state: 'PROPOSED' } }, decimals: 6, verdicts });
    expect((x.b2b as any).covered).toBe(false);
  });
});

describe('the sale status of a purchase milestone', () => {
  it('WAITING, RELEASED (owed), PAID, REFUNDED', () => {
    expect(saleStatusOf(2, READ)).toBe('WAITING');
    expect(saleStatusOf(1, READ)).toBe('PAID');
    const owed = { ...READ, payouts: [{ ...READ.payouts[0], status: 'DUE' }] };
    expect(saleStatusOf(1, owed)).toBe('RELEASED');
    const refunded = { ...READ, purchase: { ...READ.purchase, milestones: [READ.purchase.milestones[0], { seq: 2, state: 'REFUNDED', trancheAmount: '350' }] } };
    expect(saleStatusOf(2, refunded)).toBe('REFUNDED');
  });
});

describe('a deal that is not back-to-back', () => {
  it('has its whole fee on the base line', () => {
    const x = b2bExtras({ deal: { id: 'd', b2bRole: null, totalAmount: '1000.00', feeBps: 200, b2bFeeBps: 0 }, viewer: 'BUYER', read: null, decimals: 6, verdicts: new Map() });
    expect(x).toEqual({ fee: { feeAmount: '20.0', b2bFeeAmount: '0.0' }, backToBack: false });
  });
});

describe("the trader's payouts on a back-to-back sale", () => {
  it('are hidden from the end buyer only', () => {
    expect(hidesSellerMoney('BUYER', 'SALE')).toBe(true);
    expect(hidesSellerMoney('SELLER', 'SALE')).toBe(false);
    expect(hidesSellerMoney(null, 'SALE')).toBe(false);
    expect(hidesSellerMoney('BUYER', null)).toBe(false);
  });
});
```

Run: `cd services/deal-engine && npx jest src/b2b/view.test.ts`
Expected: FAIL (`Cannot find module './view'`).

- [ ] **Step 2: Implement the view**

Create `services/deal-engine/src/b2b/view.ts`:

```ts
import { ethers } from 'ethers';
import { displayToBase, trancheOf } from '../securex/actions';
import { feeLines } from './purchase';

/**
 * What each party sees of a pair (spec §3). The end buyer: that the sale is back-to-back and its two fee lines.
 * The supplier: their purchase, whether it is covered, and per milestone the sale's status and inspection outcome,
 * never a sale amount, name or id. The trader and SettlX: both deals, the margins, the supplier's payouts.
 */
export type Viewer = 'BUYER' | 'SELLER' | 'SETTLX' | 'OTHER';
export type SaleStatus = 'WAITING' | 'RELEASED' | 'PAID' | 'REFUNDED';

export interface LinkRead {
  link: { id: string; saleDealId: string; purchaseDealId: string; traderId: string; state: string; supplierChannel: string | null };
  sale: {
    id: string; state: string; totalAmount: string; privacy: string; rail: string; chain: string | null;
    milestones: Array<{ seq: number; pct: number; state: string }>;
  };
  purchase: { id: string; state: string; milestones: Array<{ seq: number; state: string; trancheAmount: string | null }> };
  payouts: Array<{ seq: number; amount: string; status: string; channel: string }>;
}

export function saleStatusOf(seq: number, read: LinkRead): SaleStatus {
  if (read.purchase.milestones.find((m) => m.seq === seq)?.state === 'REFUNDED') return 'REFUNDED';
  const payout = read.payouts.find((p) => p.seq === seq);
  if (payout?.status === 'PAID') return 'PAID';
  if (payout || read.sale.milestones.find((m) => m.seq === seq)?.state === 'RELEASED') return 'RELEASED';
  return 'WAITING';
}

function margins(read: LinkRead, decimals: number) {
  const total = ethers.parseUnits(String(read.sale.totalAmount), decimals);
  return read.sale.milestones.map((m) => {
    const sale = trancheOf(read.sale, total, m.seq);
    const stored = read.purchase.milestones.find((p) => p.seq === m.seq)?.trancheAmount;
    const purchase = stored ? displayToBase(String(stored), decimals) : 0n;
    return { seq: m.seq, sale: ethers.formatUnits(sale, decimals), purchase: ethers.formatUnits(purchase, decimals), margin: ethers.formatUnits(sale - purchase, decimals) };
  });
}

const payoutsOf = (read: LinkRead, decimals: number) =>
  read.payouts.map((p) => ({ seq: p.seq, amount: ethers.formatUnits(BigInt(p.amount), decimals), status: p.status, channel: p.channel }));

export function b2bExtras(i: {
  deal: { id: string; b2bRole: string | null; totalAmount: string; feeBps: number; b2bFeeBps: number };
  viewer: Viewer; read: LinkRead | null; decimals: number; verdicts: Map<number, string | null>;
}): { fee: { feeAmount: string; b2bFeeAmount: string }; backToBack: boolean; b2b?: Record<string, unknown> } {
  const fee = feeLines(String(i.deal.totalAmount), Number(i.deal.feeBps), Number(i.deal.b2bFeeBps ?? 0));
  const backToBack = i.deal.b2bRole === 'SALE';
  const r = i.read;
  if (!r) return { fee, backToBack };
  const insider = i.viewer === 'SETTLX' || (i.deal.b2bRole === 'SALE' ? i.viewer === 'SELLER' : i.viewer === 'BUYER');
  if (i.deal.b2bRole === 'SALE') {
    if (!insider) return { fee, backToBack };
    return {
      fee, backToBack,
      b2b: {
        side: 'SALE', purchaseDealId: r.link.purchaseDealId, purchaseState: r.purchase.state, linkState: r.link.state,
        supplierChannel: r.link.supplierChannel, margins: margins(r, i.decimals), payouts: payoutsOf(r, i.decimals),
      },
    };
  }
  if (i.deal.b2bRole !== 'PURCHASE') return { fee, backToBack };
  const covered = r.sale.state === 'ACTIVE' || r.sale.state === 'COMPLETED';
  const requiredChain = r.sale.privacy === 'PUBLIC' && r.sale.rail === 'CRYPTO' ? r.sale.chain : null;
  const supplierPart = {
    side: 'PURCHASE', covered, requiredChain, supplierChannel: r.link.supplierChannel,
    milestones: r.purchase.milestones.map((m) => ({ seq: m.seq, saleStatus: saleStatusOf(m.seq, r), inspectionOutcome: i.verdicts.get(m.seq) ?? null })),
    payouts: payoutsOf(r, i.decimals),
  };
  if (!insider) return { fee, backToBack, ...(i.viewer === 'SELLER' ? { b2b: supplierPart } : {}) };
  return { fee, backToBack, b2b: { ...supplierPart, saleDealId: r.link.saleDealId, saleState: r.sale.state, margins: margins(r, i.decimals) } };
}

/** The trader's payouts on a back-to-back sale would tell the end buyer the supplier's price: hidden from them only. */
export function hidesSellerMoney(viewer: 'BUYER' | 'SELLER' | null, b2bRole: string | null | undefined): boolean {
  return viewer === 'BUYER' && b2bRole === 'SALE';
}
```

Run: `npx jest src/b2b/view.test.ts`
Expected: PASS.

- [ ] **Step 3: Repository: the link read and the forward**

In `services/deal-engine/src/deal.repository.ts`, in the back-to-back block:

```ts
  /** A pair as b2b/view.ts reads it, from either of its deals; null when the deal has no link. */
  async b2bLinkRead(dealId: string): Promise<import('./b2b/view').LinkRead | null> {
    const [link] = await db.select().from(schema.dealLinks)
      .where(or(
        and(eq(schema.dealLinks.saleDealId, dealId), sql`${schema.dealLinks.state} <> 'CANCELLED'`),
        eq(schema.dealLinks.purchaseDealId, dealId),
      )).limit(1);
    if (!link) return null;
    const [sale] = await db.select().from(schema.deals).where(eq(schema.deals.id, link.saleDealId));
    const [purchase] = await db.select({ id: schema.deals.id, state: schema.deals.state }).from(schema.deals)
      .where(eq(schema.deals.id, link.purchaseDealId));
    if (!sale || !purchase) return null;
    const m = schema.milestones;
    const [saleMs, purchaseMs, payouts] = await Promise.all([
      db.select({ seq: m.seq, pct: m.pct, state: m.state }).from(m).where(eq(m.dealId, sale.id)).orderBy(asc(m.seq)),
      db.select({ seq: m.seq, state: m.state, trancheAmount: m.trancheAmount }).from(m).where(eq(m.dealId, purchase.id)).orderBy(asc(m.seq)),
      db.select().from(schema.b2bSupplierPayouts).where(eq(schema.b2bSupplierPayouts.linkId, link.id)).orderBy(asc(schema.b2bSupplierPayouts.seq)),
    ]);
    return {
      link: { id: link.id, saleDealId: link.saleDealId, purchaseDealId: link.purchaseDealId, traderId: link.traderId, state: link.state, supplierChannel: link.supplierChannel },
      sale: { id: sale.id, state: sale.state, totalAmount: String(sale.totalAmount), privacy: sale.privacy, rail: sale.rail, chain: sale.chain ?? null, milestones: saleMs },
      purchase: { id: purchase.id, state: purchase.state, milestones: purchaseMs.map((x) => ({ ...x, trancheAmount: x.trancheAmount == null ? null : String(x.trancheAmount) })) },
      payouts: payouts.map((p) => ({ seq: p.seq, amount: p.amount, status: p.status, channel: p.channel })),
    };
  }

  /**
   * The trader forwards one of the purchase's documents to the sale (spec §3 "Documents"): a new row on the sale,
   * sealed under the sale's own key, with the same SHA-256. deal_documents keeps no file, only its name and hash.
   */
  async forwardDocument(purchaseId: string, docId: string, saleId: string, actor: string) {
    const [row] = await db.select().from(schema.dealDocuments)
      .where(and(eq(schema.dealDocuments.id, docId), eq(schema.dealDocuments.dealId, purchaseId))).limit(1);
    if (!row) return null;
    const doc = (await openRow(keys(), 'deal_documents', row))!;
    const copy = await this.addDocument(saleId, { filename: doc.filename, sha256: doc.sha256, uploadedBy: actor });
    await this.writeAudit(purchaseId, actor, 'B2B_DOCUMENT_FORWARDED', { documentId: docId, sha256: doc.sha256 });
    return copy;
  }
```

- [ ] **Step 4: Write the failing forward-route tests**

Append to `services/deal-engine/src/b2b/routes.test.ts`:

```ts
describe('POST /v1/deals/:id/documents/:docId/forward', () => {
  const PURCHASE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  const DOC_ID = '0b9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c91';

  function world(over: { caller?: string; role?: string | null; link?: unknown; copy?: unknown } = {}) {
    const calls: unknown[] = [];
    const deps = {
      repo: {
        linkOfPurchase: async () => (over.link === undefined ? { saleDealId: 'sale-1', state: 'ACTIVE' } : over.link),
        forwardDocument: async (...a: unknown[]) => { calls.push(a); return over.copy === undefined ? { id: 'copy-1' } : over.copy; },
      },
      requireAuth: async (req: any) => { req.user = { role: 'CUSTOMER', userId: over.caller ?? 'trader' }; },
      requireSettlx: async () => {}, requireStepUp: async () => true, personView: async () => ({}),
      loadDealForCaller: async () => ({ id: PURCHASE_ID, buyerId: 'trader', sellerId: 'supplier', b2bRole: over.role === undefined ? 'PURCHASE' : over.role }),
      decimals: async () => 6, newReference: () => 'r', emptyContext: {},
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }
  async function forward(deps: B2bRouteDeps) {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({ method: 'POST', url: `/v1/deals/${PURCHASE_ID}/documents/${DOC_ID}/forward`, payload: {} });
    await app.close();
    return res;
  }

  it('copies the document to the sale for the trader', async () => {
    const w = world();
    const res = await forward(w.deps);
    expect(res.statusCode).toBe(201);
    expect(w.calls).toEqual([[PURCHASE_ID, DOC_ID, 'sale-1', 'trader']]);
  });
  it('is not found for the supplier, for a deal that is not a purchase, for a cancelled link, or a document of another deal', async () => {
    expect((await forward(world({ caller: 'supplier' }).deps)).statusCode).toBe(404);
    expect((await forward(world({ role: null }).deps)).statusCode).toBe(404);
    expect((await forward(world({ link: { saleDealId: 'sale-1', state: 'CANCELLED' } }).deps)).statusCode).toBe(404);
    expect((await forward(world({ copy: null }).deps)).statusCode).toBe(404);
  });
});
```

Run: `npx jest src/b2b/routes.test.ts`
Expected: FAIL (the new cases answer 404 for the first test).

- [ ] **Step 5: The forward route**

In `services/deal-engine/src/b2b/routes.ts`, inside `registerB2bRoutes`:

```ts
  /**
   * The trader forwards a purchase document to the sale (spec §3): the web app warns first that it may name the
   * supplier. Only the purchase's buyer (the trader), only while the link stands.
   */
  app.post('/v1/deals/:id/documents/:docId/forward', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id, docId } = req.params as any;
    if (!UUID_RE.test(String(id)) || !UUID_RE.test(String(docId))) return reply.code(404).send({ error: 'not_found' });
    const purchase = await d.loadDealForCaller(req, reply, String(id));
    if (!purchase) return;
    if (purchase.b2bRole !== 'PURCHASE' || u?.role !== 'CUSTOMER' || u.userId !== purchase.buyerId) return reply.code(404).send({ error: 'not_found' });
    const link = await d.repo.linkOfPurchase(purchase.id);
    if (!link || link.state === 'CANCELLED') return reply.code(404).send({ error: 'not_found' });
    const copy = await d.repo.forwardDocument(purchase.id, String(docId), link.saleDealId, u.userId);
    if (!copy) return reply.code(404).send({ error: 'document not found' });
    return reply.code(201).send(copy);
  });
```

Run: `npx jest src/b2b/routes.test.ts`
Expected: PASS.

- [ ] **Step 6: server.ts: the deal view, the payouts and the wire**

1. Imports: `import { b2bExtras, hidesSellerMoney, type Viewer } from './b2b/view';`.

2. Above `app.get('/v1/deals/:id', ...)` add:

```ts
/** Who is reading a deal, for what b2b/view.ts lets them see. */
function viewerOf(u: any, deal: any): Viewer {
  if (u?.role === 'OPERATOR') return u.institution === 'SETTLX' ? 'SETTLX' : 'OTHER';
  if (u?.userId && u.userId === deal.buyerId) return 'BUYER';
  if (u?.userId && u.userId === deal.sellerId) return 'SELLER';
  return 'OTHER';
}

/** A back-to-back deal's fee lines and pair view (b2b/view.ts); the inspection outcomes come from the sale's orders. */
async function b2bDealExtras(deal: any, viewer: Viewer) {
  const read = await repo.b2bLinkRead(deal.id);
  const verdicts = new Map<number, string | null>();
  if (read && deal.b2bRole === 'PURCHASE') {
    for (const o of await inspectionStore.ordersOf(read.link.saleDealId)) verdicts.set(o.milestoneSeq, o.verdict ?? verdicts.get(o.milestoneSeq) ?? null);
  }
  const decimals = read ? (await securexEnv()).decimals : 6;
  return b2bExtras({
    deal: { id: deal.id, b2bRole: deal.b2bRole ?? null, totalAmount: String(deal.totalAmount), feeBps: Number(deal.feeBps), b2bFeeBps: Number(deal.b2bFeeBps ?? 0) },
    viewer, read, decimals, verdicts,
  });
}
```

3. In `GET /v1/deals/:id`, replace the final `return { ...deal, feeAmount, ... };` with:

```ts
  // A back-to-back deal: the fee on two lines, and what this viewer sees of the pair (b2b/view.ts).
  const pair = deal.b2bRole ? await b2bDealExtras(deal, viewerOf((req as any).user, deal)) : null;
  return {
    ...deal,
    feeAmount: pair ? pair.fee.feeAmount : feeAmount,
    b2bFeeAmount: pair ? pair.fee.b2bFeeAmount : '0',
    backToBack: pair?.backToBack ?? false,
    ...(pair?.b2b ? { b2b: pair.b2b } : {}),
    bufferAmount,
    sellerPayout: Number(deal.totalAmount).toFixed(7),
    buyerTotalDue: buyerTotalDue.toFixed(7),
    feeSource: deal.bufferLocation === 'ESCROW' ? 'BUFFER_AT_COMPLETION' : 'ADDED_AT_FUNDING',
    feePayer: 'BUYER',
  };
```

(`buyerTotalDue` keeps using the whole `feeAmount` computed above it, i.e. the full fee: unchanged.)

4. `GET /v1/deals/:id/payouts`: after `const rows = await repo.listPublicPayouts(id);` add:

```ts
  // On a back-to-back sale the end buyer sees their own refunds only (b2b/view.ts hidesSellerMoney).
  const hide = hidesSellerMoney(viewerOf((req as any).user, deal) === 'BUYER' ? 'BUYER' : null, deal.b2bRole);
  const shown = hide ? rows.filter((w) => w.party === 'BUYER') : rows;
```

and use `shown.map(...)` instead of `rows.map(...)`; filter `waitingForWallet` likewise: `waitingForWallet: (await publicMoneyWaitingForWallet(deal)).filter((w) => !hide || w.party === 'BUYER'),`.

5. `dealWire(deal, viewer)`: where it maps `orders: orders.map((o) => ({...}))`, change the source to `(hidesSellerMoney(viewer, deal.b2bRole) ? orders.filter((o) => o.party === 'BUYER') : orders).map(...)`.

- [ ] **Step 7: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/b2b`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add services/deal-engine/src/b2b/view.ts services/deal-engine/src/b2b/view.test.ts \
  services/deal-engine/src/b2b/routes.ts services/deal-engine/src/b2b/routes.test.ts \
  services/deal-engine/src/deal.repository.ts services/deal-engine/src/server.ts
git commit -m "Each party sees only their own deal of a pair: the end buyer a back-to-back fee line, the supplier whether they are covered and each sale milestone's status, the trader both deals with their margins, and the trader can forward a purchase document to the sale"
```

---

### Task 5: Release bookkeeping, the sale refund and purchase disputes

**Files:**
- Modify: `services/deal-engine/src/milestone-released.ts`, `services/deal-engine/src/milestone-released.test.ts`
- Modify: `services/deal-engine/src/b2b/lifecycle.ts`, `services/deal-engine/src/b2b/lifecycle.test.ts`
- Modify: `services/deal-engine/src/b2b/routes.ts`, `services/deal-engine/src/b2b/routes.test.ts` (resolve route)
- Modify: `services/deal-engine/src/deal.repository.ts` (`setMilestoneState` l.540-546; new methods)
- Modify: `services/deal-engine/src/server.ts`: `milestoneReleasedDeps` (l.~569), dispute (l.4678-4697), release propose/cosign (l.4705-4760), refund cosign (l.4021-4050)
- Modify: `apps/web/src/api.ts` (`resolvePurchaseDispute`)

**Interfaces:**
- Consumes: `DealLink`, `forceStateInTx`, `chainAuditInTx` (Tasks 2-3); `displayToBase` (`src/securex/actions.ts`).
- Produces (`MilestoneReleasedDeps.repo`): `markMilestoneReleased(dealId: string, m: { id: string; seq: number }, patch: { txHash: string; releasedAt: Date }): Promise<unknown>` replaces `setMilestoneState`.
- Produces (repo): `markMilestoneReleased(dealId, m, patch, decimals: () => Promise<number>)`; `closePurchaseOnSaleRefund(saleId): Promise<string | null>`; `purchaseMilestoneStateOfSale(saleId, seq): Promise<string | null>`; `resolvePurchaseDispute(purchaseId, seq): Promise<string | null>`; `setMilestoneState` patch accepts `preDisputeState?: string | null`.
- Produces (`src/b2b/lifecycle.ts`): `disputableFrom(purchase: boolean): string[]`; `settlxReleaseRefusal(signers: string[], purchaseMilestoneState: string | null): B2bRefusal | null`.
- Produces (route): `POST /v1/deals/:id/milestones/:seq/resolve` (SETTLX, step-up `b2b-resolve`).
- Produces (web): `api.resolvePurchaseDispute(dealId, seq)`.

- [ ] **Step 1: Write the failing lifecycle tests**

Append to `services/deal-engine/src/b2b/lifecycle.test.ts` (and add `disputableFrom, settlxReleaseRefusal` to its import):

```ts
describe('disputes on a purchase', () => {
  it('the trader disputes a purchase milestone before it is released, the supplier may never have claimed it', () => {
    expect(disputableFrom(true)).toEqual(['PENDING', 'CLAIMED', 'ACCEPTED']);
    expect(disputableFrom(false)).toEqual(['CLAIMED']);
  });
  it('SettlX does not sign a sale release while the matching purchase milestone is disputed; the parties still can', () => {
    expect(settlxReleaseRefusal(['SETTLX'], 'DISPUTED')?.code).toBe('B2B_PURCHASE_DISPUTED');
    expect(settlxReleaseRefusal(['BUYER', 'SETTLX'], 'DISPUTED')?.code).toBe('B2B_PURCHASE_DISPUTED');
    expect(settlxReleaseRefusal(['BUYER', 'SELLER'], 'DISPUTED')).toBeNull();
    expect(settlxReleaseRefusal(['SETTLX'], 'PENDING')).toBeNull();
    expect(settlxReleaseRefusal(['SETTLX'], null)).toBeNull();
  });
});
```

Run: `cd services/deal-engine && npx jest src/b2b/lifecycle.test.ts`
Expected: FAIL (`disputableFrom is not a function`).

- [ ] **Step 2: Implement them**

Append to `services/deal-engine/src/b2b/lifecycle.ts` (and add `PURCHASE_DISPUTED` to its refusals import):

```ts
/**
 * Where a buyer may dispute a milestone from. On a purchase the trader disputes what the supplier owes, e.g.
 * documents that do not comply, whether or not the supplier claimed the milestone; nothing is released on a
 * purchase but through its sale, so a released or paid one cannot be.
 */
export function disputableFrom(purchase: boolean): string[] {
  return purchase ? ['PENDING', 'CLAIMED', 'ACCEPTED'] : ['CLAIMED'];
}

/**
 * SettlX is not a signer of a sale release while the matching purchase milestone is disputed (spec §4 "Refunds and
 * disputes"). `signers`: who has approved so far, this caller included. The end buyer and the trader still release
 * together: the trader's signature says they accept.
 */
export function settlxReleaseRefusal(signers: string[], purchaseMilestoneState: string | null): B2bRefusal | null {
  return signers.includes('SETTLX') && purchaseMilestoneState === 'DISPUTED' ? PURCHASE_DISPUTED : null;
}
```

Run: `npx jest src/b2b/lifecycle.test.ts`
Expected: PASS.

- [ ] **Step 3: Change the released-milestone dependency (test first)**

In `services/deal-engine/src/milestone-released.test.ts`:
- replace the fake line `setMilestoneState: async (id, patch) => { calls.push(['setMilestoneState', id, patch]); },` with
  `markMilestoneReleased: async (dealId, m, patch) => { calls.push(['markMilestoneReleased', dealId, m.id, patch]); },`
- replace every `'setMilestoneState'` in the expected name arrays with `'markMilestoneReleased'`;
- replace `expect(w.calls[0]).toEqual(['setMilestoneState', 'm-2', { state: 'RELEASED', txHash: '0xrelease', releasedAt: expect.any(Date) }]);` with
  `expect(w.calls[0]).toEqual(['markMilestoneReleased', DEAL, 'm-2', { txHash: '0xrelease', releasedAt: expect.any(Date) }]);`.

Check no other test builds these deps: `grep -rn "MilestoneReleasedDeps\|setMilestoneState" src --include=*.test.ts` (expected: only `milestone-released.test.ts`).

Run: `npx jest src/milestone-released.test.ts`
Expected: FAIL (type error: `markMilestoneReleased` does not exist on the deps type).

In `services/deal-engine/src/milestone-released.ts`: in `MilestoneReleasedDeps.repo` replace the `setMilestoneState(...)` member with

```ts
    /**
     * The milestone RELEASED and, on a back-to-back sale, the supplier's payout DUE and the purchase milestone
     * RELEASED, in one database step (deal.repository.ts markMilestoneReleased; b2b/).
     */
    markMilestoneReleased(dealId: string, m: { id: string; seq: number }, patch: { txHash: string; releasedAt: Date }): Promise<unknown>;
```

and the first line of `recordMilestoneReleased` with `await d.repo.markMilestoneReleased(dealId, m, { txHash, releasedAt: new Date() });`.

Run: `npx jest src/milestone-released.test.ts`
Expected: PASS.

- [ ] **Step 4: Repository: release, refund close, dispute resolve**

In `services/deal-engine/src/deal.repository.ts`:

1. `setMilestoneState` patch type (l.540-541): add `preDisputeState?: string | null;`.

2. Imports: add `import { displayToBase } from './securex/actions';` (check it is not already imported: `grep -n "securex/actions" src/deal.repository.ts`).

3. In the back-to-back block:

```ts
  /**
   * A sale milestone released on chain, recorded (milestone-released.ts). On a back-to-back sale, in the same
   * transaction: the supplier's payout for the matching purchase milestone DUE (its tranche_amount in base units,
   * once: ON CONFLICT DO NOTHING) and that purchase milestone RELEASED. `decimals` is only read for a linked sale.
   */
  async markMilestoneReleased(dealId: string, m: { id: string; seq: number }, patch: { txHash: string; releasedAt: Date }, decimals: () => Promise<number>) {
    const [link] = await db.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, dealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).limit(1);
    const dec = link ? await decimals() : 0;
    await db.transaction(async (tx) => {
      await tx.update(schema.milestones).set({ state: 'RELEASED', txHash: patch.txHash, releasedAt: patch.releasedAt, updatedAt: new Date() })
        .where(eq(schema.milestones.id, m.id));
      if (!link) return;
      const [pm] = await tx.select({ id: schema.milestones.id, trancheAmount: schema.milestones.trancheAmount }).from(schema.milestones)
        .where(and(eq(schema.milestones.dealId, link.purchaseDealId), eq(schema.milestones.seq, m.seq))).for('update');
      // Both sides were made with the same seqs (b2b/purchase.ts checkAmounts): a gap is a bug, not a state.
      if (!pm || pm.trancheAmount == null) throw new Error(`purchase ${link.purchaseDealId} has no milestone ${m.seq}`);
      await tx.insert(schema.b2bSupplierPayouts).values({
        linkId: link.id, saleDealId: dealId, purchaseDealId: link.purchaseDealId, seq: m.seq,
        amount: displayToBase(String(pm.trancheAmount), dec).toString(), channel: link.supplierChannel ?? 'ACCOUNT',
      }).onConflictDoNothing({ target: [schema.b2bSupplierPayouts.purchaseDealId, schema.b2bSupplierPayouts.seq] });
      await tx.update(schema.milestones).set({ state: 'RELEASED', releasedAt: patch.releasedAt, updatedAt: new Date() })
        .where(and(eq(schema.milestones.id, pm.id), notInArray(schema.milestones.state, ['PAID', 'REFUNDED'])));
    });
  }

  /**
   * The sale was refunded (spec §4): every purchase milestone not released yet REFUNDED, the purchase REFUNDED and
   * the link CLOSED. No money moves on the purchase; payouts already DUE are still paid (released before). Answers
   * the purchase it closed, or null.
   */
  async closePurchaseOnSaleRefund(saleId: string): Promise<string | null> {
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleId), eq(schema.dealLinks.state, 'ACTIVE'))).for('update').limit(1);
      if (!link) return null;
      const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
      await tx.update(schema.milestones).set({ state: 'REFUNDED', updatedAt: new Date() })
        .where(and(eq(schema.milestones.dealId, link.purchaseDealId), notInArray(schema.milestones.state, ['RELEASED', 'PAID', 'REFUNDED'])));
      if (purchase && purchase.state === 'ACTIVE') {
        await this.forceStateInTx(tx, purchase, 'REFUNDED', 'system', 'B2B_SALE_REFUNDED');
      }
      await tx.update(schema.dealLinks).set({ state: 'CLOSED', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
      return link.purchaseDealId;
    });
  }

  /** The state of the purchase milestone matching a sale milestone, or null when the sale has no live link. */
  async purchaseMilestoneStateOfSale(saleId: string, seq: number): Promise<string | null> {
    const link = await this.liveLinkOfSale(saleId);
    if (!link) return null;
    const [m] = await db.select({ state: schema.milestones.state }).from(schema.milestones)
      .where(and(eq(schema.milestones.dealId, link.purchaseDealId), eq(schema.milestones.seq, seq))).limit(1);
    return m?.state ?? null;
  }

  /** SettlX closes a purchase milestone's dispute: back to the state it had before. Null when it is not DISPUTED. */
  async resolvePurchaseDispute(purchaseId: string, seq: number): Promise<string | null> {
    return db.transaction(async (tx) => {
      const [m] = await tx.select({ id: schema.milestones.id, state: schema.milestones.state, before: schema.milestones.preDisputeState })
        .from(schema.milestones).where(and(eq(schema.milestones.dealId, purchaseId), eq(schema.milestones.seq, seq))).for('update');
      if (!m || m.state !== 'DISPUTED') return null;
      const to = m.before ?? 'PENDING';
      await tx.update(schema.milestones).set({ state: to, preDisputeState: null, updatedAt: new Date() }).where(eq(schema.milestones.id, m.id));
      return to;
    });
  }
```

- [ ] **Step 5: server.ts: release bookkeeping, disputes, SettlX's signature, the refund**

1. Imports: add `disputableFrom, settlxReleaseRefusal` to the `./b2b/lifecycle` import.

2. `milestoneReleasedDeps` (l.~569): replace `repo, orch, closeInspectionOnRelease, ...` with:

```ts
const milestoneReleasedDeps: MilestoneReleasedDeps = {
  repo: {
    // Mirror tokens share the USDC mirror's decimals (fiat/deploy-token.ts): one read serves every deal token.
    markMilestoneReleased: (dealId, m, patch) => repo.markMilestoneReleased(dealId, m, patch, async () => (await securexEnv()).decimals),
    markMilestoneProposalExecuted: (dealId, id, txHash) => repo.markMilestoneProposalExecuted(dealId, id, txHash),
    recordSettlement: (dealId, txHash) => repo.recordSettlement(dealId, txHash),
    maybeComplete: (dealId) => repo.maybeComplete(dealId),
    recordBufferRefund: (dealId, amount, txHash) => repo.recordBufferRefund(dealId, amount, txHash),
    setRefundDeadline: (dealId, at) => repo.setRefundDeadline(dealId, at),
  },
  orch, closeInspectionOnRelease, warn: (detail, message) => app.log.warn(detail, message),
};
```

3. Dispute route (l.4678-4697): replace from `const m = await repo.getMilestone(id, Number(seq));` to the `setMilestoneState` call with:

```ts
  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });
  // A purchase milestone is disputed by the trader whether or not the supplier claimed it (b2b/lifecycle.ts).
  const purchase = deal.b2bRole === 'PURCHASE';
  if (!disputableFrom(purchase).includes(m.state)) return reply.code(409).send({ error: `milestone is ${m.state}` });
  if (purchase && deal.state !== 'ACTIVE') return reply.code(409).send({ error: 'a purchase milestone is disputed while its pair is active' });

  const disputedAt = new Date();
  await repo.setMilestoneState(m.id, {
    state: 'DISPUTED', disputeReason: reason ?? '', disputedAt, ...(purchase ? { preDisputeState: m.state } : {}),
  });
```

4. Release propose (l.4705-4722): after `if (!approver) return;` insert:

```ts
  if (dealForApproval?.b2bRole === 'SALE') {
    const held = settlxReleaseRefusal([approver], await repo.purchaseMilestoneStateOfSale(id, m.seq));
    if (held) return sendRefusal(reply, held);
  }
```

5. Release cosign (l.4724-...): after `if (!approver) return;` insert:

```ts
  if (dealForApproval?.b2bRole === 'SALE') {
    // SettlX's seat signs in quorum() whenever SettlX approved, here or on the proposal.
    const before = await repo.getMilestoneProposal(id, m.id);
    const signers = [approver, ...(((before?.approvals as Array<{ approver: string }>) ?? []).map((a) => a.approver))];
    const held = settlxReleaseRefusal(signers, await repo.purchaseMilestoneStateOfSale(id, m.seq));
    if (held) return sendRefusal(reply, held);
  }
```

6. Refund cosign (l.4041-4042): after `await repo.apply(id, 'ARBITRATE_REFUND', approverActor(p));` add:

```ts
  // A refunded sale ends its purchase: nothing not released yet is owed to the supplier (b2b/, spec §4).
  if (dealBefore?.b2bRole === 'SALE') await repo.closePurchaseOnSaleRefund(id);
```

- [ ] **Step 6: The resolve route (test first)**

Append to `services/deal-engine/src/b2b/routes.test.ts`:

```ts
describe('POST /v1/deals/:id/milestones/:seq/resolve', () => {
  const PURCHASE_ID = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';
  function world(over: { role?: string; state?: string; stepUp?: boolean } = {}) {
    const calls: Array<[string, ...unknown[]]> = [];
    const deps = {
      repo: {
        get: async () => ({ id: PURCHASE_ID, b2bRole: over.role ?? 'PURCHASE' }),
        getMilestone: async () => ({ seq: 2, state: over.state ?? 'DISPUTED' }),
        resolvePurchaseDispute: async (id: string, seq: number) => { calls.push(['resolve', id, seq]); return 'CLAIMED'; },
        recordAudit: async (dealId: string, _a: string, type: string, payload: unknown) => { calls.push(['audit', dealId, type, payload]); },
      },
      requireAuth: async () => {},
      requireSettlx: async (req: any) => { req.user = { role: 'OPERATOR', institution: 'SETTLX', sub: 'op-1' }; },
      requireStepUp: async (_q: any, _r: any, op: unknown) => { calls.push(['stepUp', op]); return over.stepUp ?? true; },
      personView: async () => ({}), loadDealForCaller: async () => null, decimals: async () => 6, newReference: () => 'r', emptyContext: {},
    } as unknown as B2bRouteDeps;
    return { deps, calls };
  }
  async function resolve(deps: B2bRouteDeps, seq = '2') {
    const app = Fastify();
    registerB2bRoutes(app, deps);
    const res = await app.inject({ method: 'POST', url: `/v1/deals/${PURCHASE_ID}/milestones/${seq}/resolve`, payload: {} });
    await app.close();
    return res;
  }

  it('sets a disputed purchase milestone back, with a step-up, and records it', async () => {
    const w = world();
    const res = await resolve(w.deps);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ seq: 2, state: 'CLAIMED' });
    expect(w.calls).toEqual([
      ['stepUp', { op: 'b2b-resolve', dealId: PURCHASE_ID, milestoneSeq: 2 }],
      ['resolve', PURCHASE_ID, 2],
      ['audit', PURCHASE_ID, 'B2B_DISPUTE_RESOLVED', { seq: 2, to: 'CLAIMED' }],
    ]);
  });
  it('refuses a milestone that is not disputed, before any step-up', async () => {
    const w = world({ state: 'PENDING' });
    expect((await resolve(w.deps)).statusCode).toBe(409);
    expect(w.calls).toEqual([]);
  });
  it('is not found on a deal that is not a purchase, or for a bad milestone number', async () => {
    expect((await resolve(world({ role: 'SALE' }).deps)).statusCode).toBe(404);
    expect((await resolve(world().deps, '0')).statusCode).toBe(400);
  });
});
```

Run: `npx jest src/b2b/routes.test.ts`
Expected: FAIL (route not declared).

In `services/deal-engine/src/b2b/routes.ts`: add `import { seqParam } from '../inspections/routes';` and `NOT_DISPUTED` to the refusals import; inside `registerB2bRoutes`:

```ts
  /**
   * SettlX closes a dispute on a purchase milestone (spec §4): the milestone goes back to its earlier state. No
   * money moves: a purchase holds none.
   */
  app.post('/v1/deals/:id/milestones/:seq/resolve', { preHandler: d.requireSettlx }, async (req, reply) => {
    const u = (req as any).user;
    const { id, seq } = req.params as any;
    const n = seqParam(seq);
    if (n === null) return reply.code(400).send({ error: 'the milestone number is a whole number from 1 to 99' });
    const deal = UUID_RE.test(String(id)) ? await d.repo.get(String(id)) : null;
    if (!deal || deal.b2bRole !== 'PURCHASE') return reply.code(404).send({ error: 'not_found' });
    const m = await d.repo.getMilestone(deal.id, n);
    if (!m || m.state !== 'DISPUTED') return sendRefusal(reply, NOT_DISPUTED);
    if (!(await d.requireStepUp(req, reply, { op: 'b2b-resolve', dealId: deal.id, milestoneSeq: n }))) return;
    const to = await d.repo.resolvePurchaseDispute(deal.id, n);
    if (!to) return sendRefusal(reply, NOT_DISPUTED);
    await d.repo.recordAudit(deal.id, u.sub, 'B2B_DISPUTE_RESOLVED', { seq: n, to });
    return reply.send({ seq: n, state: to });
  });
```

Run: `npx jest src/b2b/routes.test.ts`
Expected: PASS.

- [ ] **Step 7: The app's call (the step-up coverage test needs it)**

In `apps/web/src/api.ts`, next to `setPersonTrader`:

```ts
  /** SettlX: close a dispute on a purchase milestone (step-up); it goes back to its earlier state. */
  resolvePurchaseDispute: (dealId: string, seq: number) => withStepUp<{ seq: number; state: string }>('POST', `/v1/deals/${dealId}/milestones/${seq}/resolve`, {}),
```

- [ ] **Step 8: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/b2b src/milestone-released.test.ts src/step-up-client-coverage.test.ts src/error-code-coverage.test.ts`
Expected: PASS.

Run: `cd apps/web && npx tsc -b`
Expected: no errors.

- [ ] **Step 9: Commit**

```bash
git add services/deal-engine/src/milestone-released.ts services/deal-engine/src/milestone-released.test.ts \
  services/deal-engine/src/b2b/lifecycle.ts services/deal-engine/src/b2b/lifecycle.test.ts \
  services/deal-engine/src/b2b/routes.ts services/deal-engine/src/b2b/routes.test.ts \
  services/deal-engine/src/deal.repository.ts services/deal-engine/src/server.ts apps/web/src/api.ts
git commit -m "Releasing a sale milestone of a pair makes the supplier's matching amount due in the same database step, a refunded sale ends its purchase, and while a purchase milestone is disputed SettlX does not sign its sale release until an operator resolves the dispute"
```

---

### Task 6: The split: planner, money writers and the split transaction

**Files:**
- Create: `services/deal-engine/src/b2b/split.ts`, `src/b2b/split.test.ts`, `src/b2b/tx-writes.ts`, `src/b2b/writers.ts`, `src/b2b/writers.test.ts`
- Modify: `services/deal-engine/src/accounts/ledger.ts` (`EntryKind` l.11-12, `credit` l.42-55)
- Modify: `services/deal-engine/src/fiat/payouts.ts` (`WireOrderRow.party` type only)
- Modify: `services/deal-engine/src/deal.repository.ts` (`openSecurexDealKeys` l.3218-3234; `b2bSplitContext`, `splitCollection`, private `completePurchaseIfPaidInTx`)

**Interfaces:**
- Consumes: `trancheOf` (`src/securex/actions.ts`), `withdrawNet` (`src/rails/fees.ts`), `wireOrderAmounts` (`src/fiat/amounts.ts`), `SYSTEM_SENT`/`AccountProblem` (`src/fiat/payouts.ts`), `SupplierChannel` (Task 3), `forceStateInTx` (Task 3).
- Produces (`src/b2b/split.ts`):
  - `interface DueRow { id: string; seq: number; amount: bigint }`
  - `interface CollectedTransfer { ref: string; tx: string; amount: bigint }`
  - `interface SaleShape { total: bigint; milestones: Array<{ seq: number; pct: number; state: string }> }`
  - `interface SplitContext { linkId; saleDealId; purchaseDealId; supplierId: string; channel: SupplierChannel; supplierWallet: string | null; supplierChain: string | null; supplierBankAccountId: string | null; currency: string | null; bankId: string | null; sale: SaleShape; due: DueRow[]; splitRefs: string[] }`
  - `interface SplitWriters { recorded(tx: LedgerTx): Promise<boolean>; supplier(tx: LedgerTx, row: DueRow): Promise<string>; trader(tx: LedgerTx, amount: bigint): Promise<void> }`
  - `interface SplitOutcome { paid: DueRow[]; trader: bigint }`
  - `interface B2bSplitPort { context(saleDealId: string, decimals: number): Promise<SplitContext | null>; split(saleDealId: string, t: CollectedTransfer, w: SplitWriters): Promise<SplitOutcome | null> }`
  - `releasedInDb(sale: SaleShape): bigint`; `allocate(collected: bigint, due: DueRow[]): SplitOutcome`; `collectDecision(i: { balance: bigint; due: DueRow[]; releasedOnChain: bigint; releasedInDb: bigint }): { collect: bigint; hold: 'CHAIN_AHEAD' | 'SHORT' | null }`; `supplierCollectRef(t: CollectedTransfer, row: DueRow): string`
- Produces (`src/b2b/tx-writes.ts`): `insertWithdrawalInTx(tx, row): Promise<string | null>`; `withdrawalRecordedInTx(tx, collectRef): Promise<boolean>`; `insertWireOrderInTx(tx, row: WireOrderRow): Promise<string | null>`; `wireOrderRecordedInTx(tx, collectRef): Promise<boolean>`.
- Produces (`src/b2b/writers.ts`): `interface Redemption { redemptionRef: string; payoutNonce: string | null }`; `type RedemptionOf = (network, destination, gross: bigint, collectRef) => Promise<Redemption | null>`; `interface TxSink`; `DB_SINK`; `interface SupplierEnv { decimals; hotWallet; nowMs; redemptions: Map<string, Redemption>; wireProblem: AccountProblem | null }`; `supplierRedemptions(ctx, t, redemption): Promise<Map<string, Redemption>>`; `supplierWriter(ctx, t, env, sink?)`; `accountTraderWriter(i, sink?)`; `publicTraderWriter(i, sink?)`; `wireTraderWriter(i, sink?)`.
- Produces (ledger): `EntryKind` includes `'B2B_SUPPLIER'`; `creditInTx(tx, e): Promise<boolean>`; `hasEntryInTx(tx, kind, ref): Promise<boolean>`.
- Produces (repo): `openSecurexDealKeys()` rows carry `b2b_link_id: string | null`; `b2bSplitContext(saleDealId, decimals): Promise<SplitContext | null>`; `splitCollection(saleDealId, t, w): Promise<SplitOutcome | null>`.

- [ ] **Step 1: Write the failing planner tests**

Create `services/deal-engine/src/b2b/split.test.ts`:

```ts
import { allocate, collectDecision, releasedInDb, supplierCollectRef, type DueRow, type SaleShape } from './split';

const SALE: SaleShape = { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'ACCEPTED' }] };
const P1: DueRow = { id: 'p1', seq: 1, amount: 500_000_000n };
const P2: DueRow = { id: 'p2', seq: 2, amount: 350_000_000n };

describe('what the database says was released', () => {
  it("is the sum of the RELEASED milestones' tranches, the last one taking the remainder", () => {
    expect(releasedInDb(SALE)).toBe(600_000_000n);
    const odd: SaleShape = { total: 1_000_000_001n, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'RELEASED' }] };
    expect(releasedInDb(odd)).toBe(1_000_000_001n);
    expect(releasedInDb({ ...SALE, milestones: SALE.milestones.map((m) => ({ ...m, state: 'PENDING' })) })).toBe(0n);
  });
});

describe('splitting one collected transfer', () => {
  it('pays the supplier first, in seq order, and the trader the rest', () => {
    expect(allocate(600_000_000n, [P1])).toEqual({ paid: [P1], trader: 100_000_000n });
  });
  it('two releases bundled into one collection: both supplier rows, then the trader', () => {
    expect(allocate(1_000_000_000n, [P2, P1])).toEqual({ paid: [P1, P2], trader: 150_000_000n });
  });
  it('a row is paid in full or not at all, and the ones after it wait', () => {
    expect(allocate(400_000_000n, [P1, P2])).toEqual({ paid: [], trader: 400_000_000n });
    expect(allocate(500_000_000n, [P1, P2])).toEqual({ paid: [P1], trader: 0n });
  });
  it('nothing owed: all to the trader', () => {
    expect(allocate(7n, [])).toEqual({ paid: [], trader: 7n });
  });
});

describe('what a pass collects from a linked sale', () => {
  it('nothing while the chain released more than the database recorded (bookkeeping behind)', () => {
    expect(collectDecision({ balance: 1_000_000_000n, due: [P1], releasedOnChain: 1_000_000_000n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 0n, hold: 'CHAIN_AHEAD' });
  });
  it('the whole balance when it covers every DUE row', () => {
    expect(collectDecision({ balance: 600_000_000n, due: [P1], releasedOnChain: 600_000_000n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 600_000_000n, hold: null });
  });
  it("a short balance: only the rows it covers, the rest stays on the deal address, never handed to the trader", () => {
    expect(collectDecision({ balance: 600_000_000n, due: [P1, P2], releasedOnChain: 600_000_000n, releasedInDb: 1_000_000_000n }))
      .toEqual({ collect: 500_000_000n, hold: 'SHORT' });
    expect(collectDecision({ balance: 100n, due: [P1], releasedOnChain: 0n, releasedInDb: 600_000_000n }))
      .toEqual({ collect: 0n, hold: 'SHORT' });
  });
});

describe("a supplier row's collect reference", () => {
  it('derives from the collecting transfer, one per row', () => {
    expect(supplierCollectRef({ ref: '0xabc:3', tx: '0xabc', amount: 1n }, P1)).toBe('0xabc:3#b2b:p1');
  });
});
```

Run: `cd services/deal-engine && npx jest src/b2b/split.test.ts`
Expected: FAIL (`Cannot find module './split'`).

- [ ] **Step 2: Implement the planner and the port types**

Create `services/deal-engine/src/b2b/split.ts`:

```ts
import type { LedgerTx } from '../accounts/ledger';
import { trancheOf } from '../securex/actions';
import type { SupplierChannel } from './lifecycle';

/**
 * Splitting a released sale tranche between the supplier and the trader (spec §4).
 *
 * The escrow pays the whole tranche to the trader's deal address for the sale, as for any seller. Each collection
 * pass that collects that address (accounts/sweep.ts, rails/public-payouts.ts, fiat/payouts.ts) splits each
 * collected transfer in one transaction (repo.splitCollection): the supplier's DUE rows first, in seq order, each in
 * full or not at all, then the trader the rest. Before collecting, a pass checks that the database has recorded
 * every release the chain made; otherwise the trader could be paid what the supplier is owed.
 */
export interface DueRow { id: string; seq: number; amount: bigint }
export interface CollectedTransfer { ref: string; tx: string; amount: bigint }
export interface SaleShape { total: bigint; milestones: Array<{ seq: number; pct: number; state: string }> }

export interface SplitContext {
  linkId: string; saleDealId: string; purchaseDealId: string; supplierId: string; channel: SupplierChannel;
  supplierWallet: string | null; supplierChain: string | null; supplierBankAccountId: string | null;
  currency: string | null; bankId: string | null;
  sale: SaleShape;
  /** The supplier rows still owed, in seq order. */
  due: DueRow[];
  /** The collecting transfers a split already used (b2b_supplier_payouts.collect_ref). */
  splitRefs: string[];
}

/** What a pass writes for one split, inside its transaction. */
export interface SplitWriters {
  /** The trader's part of this transfer is already recorded (a split, or an earlier credit of it). */
  recorded(tx: LedgerTx): Promise<boolean>;
  /** Writes the supplier's money for one row; answers its ref (ledger ref, withdrawal id, wire order id). */
  supplier(tx: LedgerTx, row: DueRow): Promise<string>;
  /** Writes the trader's part (only called above zero). */
  trader(tx: LedgerTx, amount: bigint): Promise<void>;
}
export interface SplitOutcome { paid: DueRow[]; trader: bigint }

/** The repository side of the split, as the passes use it (deal.repository.ts). */
export interface B2bSplitPort {
  context(saleDealId: string, decimals: number): Promise<SplitContext | null>;
  split(saleDealId: string, t: CollectedTransfer, w: SplitWriters): Promise<SplitOutcome | null>;
}

/** What the database records as released on the sale: its RELEASED milestones' tranches, as the escrow paid them. */
export function releasedInDb(sale: SaleShape): bigint {
  return sale.milestones.filter((m) => m.state === 'RELEASED')
    .reduce((s, m) => s + trancheOf(sale, sale.total, m.seq), 0n);
}

/** One collected transfer: DUE rows in seq order while each fits in full, the trader the remainder. */
export function allocate(collected: bigint, due: DueRow[]): SplitOutcome {
  const paid: DueRow[] = [];
  let left = collected;
  for (const r of [...due].sort((a, b) => a.seq - b.seq)) {
    if (r.amount > left) break;
    paid.push(r);
    left -= r.amount;
  }
  return { paid, trader: left };
}

/**
 * How much a pass collects from the trader's deal address. Nothing while the chain released more than the
 * database recorded (a release whose bookkeeping has not run, e.g. after a crash): tried again next pass. When the
 * balance cannot cover every DUE row, only the rows it covers, so the trader is never paid from what is owed.
 */
export function collectDecision(i: { balance: bigint; due: DueRow[]; releasedOnChain: bigint; releasedInDb: bigint })
  : { collect: bigint; hold: 'CHAIN_AHEAD' | 'SHORT' | null } {
  if (i.releasedOnChain > i.releasedInDb) return { collect: 0n, hold: 'CHAIN_AHEAD' };
  const owed = i.due.reduce((s, r) => s + r.amount, 0n);
  if (owed <= i.balance) return { collect: i.balance, hold: null };
  const covered = allocate(i.balance, i.due).paid.reduce((s, r) => s + r.amount, 0n);
  return { collect: covered, hold: 'SHORT' };
}

/** A supplier withdrawal's or wire order's collect reference: the collecting transfer's, one per row (both unique). */
export function supplierCollectRef(t: CollectedTransfer, row: DueRow): string {
  return `${t.ref}#b2b:${row.id}`;
}
```

Run: `npx jest src/b2b/split.test.ts`
Expected: PASS.

- [ ] **Step 3: Ledger: the supplier kind and in-transaction writes**

In `services/deal-engine/src/accounts/ledger.ts`:

1. `EntryKind` (l.11-12): add `| 'B2B_SUPPLIER'` (a supplier's share of a released back-to-back sale tranche, b2b/).

2. Replace `credit` (l.42-55) with:

```ts
/** Insert a credit in the caller's transaction (a back-to-back split writes several in one). False when already recorded. */
export async function creditInTx(q: typeof db | LedgerTx, e: Entry): Promise<boolean> {
  const rows = await q.insert(schema.accountEntries).values({
    userId: e.userId, kind: e.kind, amount: e.amount, ref: e.ref, dealId: e.dealId ?? null, network: e.network ?? null, tx: e.tx ?? null,
  }).onConflictDoNothing({ target: [schema.accountEntries.kind, schema.accountEntries.ref] }).returning({ id: schema.accountEntries.id });
  return rows.length > 0;
}

/** Whether (kind, ref) is recorded, read in the caller's transaction. */
export async function hasEntryInTx(q: typeof db | LedgerTx, kind: EntryKind, ref: string): Promise<boolean> {
  const [row] = await q.select({ id: schema.accountEntries.id }).from(schema.accountEntries)
    .where(and(eq(schema.accountEntries.kind, kind), eq(schema.accountEntries.ref, ref))).limit(1);
  return !!row;
}

/** Record a credit. False when it was already recorded. */
export async function credit(e: Entry, guard?: LedgerGuard): Promise<boolean> {
  if (!guard) return creditInTx(db, e);
  return db.transaction(async (tx) => {
    await guard(tx);
    return creditInTx(tx, e);
  });
}
```

3. In `services/deal-engine/src/db/schema.ts`, the `accountEntries.kind` comment: add `B2B_SUPPLIER` to the list.

- [ ] **Step 4: In-transaction inserts of withdrawals and wire orders**

In `services/deal-engine/src/fiat/payouts.ts`, `WireOrderRow`: change `party: 'SELLER' | 'BUYER';` to `party: 'SELLER' | 'BUYER' | 'SUPPLIER';` with the comment `/** SUPPLIER: a back-to-back supplier's share of a sale's tranche, on the purchase deal (b2b/writers.ts). */`. Run `npx tsc --noEmit -p .` to confirm nothing narrows on it.

Create `services/deal-engine/src/b2b/tx-writes.ts`:

```ts
import { eq } from 'drizzle-orm';
import { schema } from '../db/client';
import type { LedgerTx } from '../accounts/ledger';
import type { WireOrderRow } from '../fiat/payouts';

/**
 * The inserts a back-to-back split makes inside its transaction (deal.repository.ts splitCollection), keyed by
 * their unique collect reference as rails/public-payouts.ts and fiat/payouts.ts key theirs: a second insert of the
 * same collection is a no-op.
 */
export type WithdrawalInsert = typeof schema.securexWithdrawals.$inferInsert;

export async function insertWithdrawalInTx(tx: LedgerTx, row: WithdrawalInsert): Promise<string | null> {
  const rows = await tx.insert(schema.securexWithdrawals).values(row)
    .onConflictDoNothing({ target: schema.securexWithdrawals.collectRef }).returning({ id: schema.securexWithdrawals.id });
  return rows[0]?.id ?? null;
}

export async function withdrawalRecordedInTx(tx: LedgerTx, collectRef: string): Promise<boolean> {
  const [row] = await tx.select({ id: schema.securexWithdrawals.id }).from(schema.securexWithdrawals)
    .where(eq(schema.securexWithdrawals.collectRef, collectRef)).limit(1);
  return !!row;
}

export async function insertWireOrderInTx(tx: LedgerTx, row: WireOrderRow): Promise<string | null> {
  const rows = await tx.insert(schema.fiatWireOrders).values({
    dealId: row.dealId, bankId: row.bankId, currency: row.currency, party: row.party, userId: row.userId,
    bankAccountId: row.bankAccountId, purpose: row.purpose, reason: row.reason, milestoneSeq: row.milestoneSeq,
    gross: row.gross, fee: row.fee, net: row.net, status: row.status, heldReason: row.heldReason,
    attempt: row.attempt, sentBy: row.sentBy, collectRef: row.collectRef, collectTx: row.collectTx,
  }).onConflictDoNothing({ target: schema.fiatWireOrders.collectRef }).returning({ id: schema.fiatWireOrders.id });
  return rows[0]?.id ?? null;
}

export async function wireOrderRecordedInTx(tx: LedgerTx, collectRef: string): Promise<boolean> {
  const [row] = await tx.select({ id: schema.fiatWireOrders.id }).from(schema.fiatWireOrders)
    .where(eq(schema.fiatWireOrders.collectRef, collectRef)).limit(1);
  return !!row;
}
```

- [ ] **Step 5: Write the failing writer tests**

Create `services/deal-engine/src/b2b/writers.test.ts`:

```ts
import { accountTraderWriter, publicTraderWriter, supplierWriter, wireTraderWriter, type TxSink } from './writers';
import type { SplitContext } from './split';

function sink() {
  const credits: any[] = [], withdrawals: any[] = [], wires: any[] = [];
  const s: TxSink = {
    credit: async (_tx, e) => { credits.push(e); return true; },
    hasEntry: async () => false,
    insertWithdrawal: async (_tx, row) => { withdrawals.push(row); return `w-${withdrawals.length}`; },
    withdrawalRecorded: async () => false,
    insertWireOrder: async (_tx, row) => { wires.push(row); return `o-${wires.length}`; },
    wireOrderRecorded: async () => false,
  };
  return { s, credits, withdrawals, wires };
}

const CTX: SplitContext = {
  linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'ACCOUNT',
  supplierWallet: null, supplierChain: null, supplierBankAccountId: null, currency: null, bankId: null,
  sale: { total: 1_000_000_000n, milestones: [] }, due: [], splitRefs: [],
};
const T = { ref: '0xc:1', tx: '0xc', amount: 600_000_000n };
const ROW = { id: 'p1', seq: 1, amount: 500_000_000n };
const ENV = { decimals: 6, hotWallet: '0xHot', nowMs: 1_800_000_000_000, redemptions: new Map(), wireProblem: null };
const tx = {} as any;

describe("the supplier's money, by channel", () => {
  it('ACCOUNT: a B2B_SUPPLIER credit to their account, on the purchase deal', async () => {
    const k = sink();
    expect(await supplierWriter(CTX, T, ENV, k.s)(tx, ROW)).toBe('b2b:p1');
    expect(k.credits).toEqual([{ userId: 'supplier', kind: 'B2B_SUPPLIER', amount: '500.0', ref: 'b2b:p1', dealId: 'purchase', tx: '0xc' }]);
  });

  it('WALLET: a B2B_SUPPLIER withdrawal from the hot wallet to their wallet, less 0.2%, under its own collect reference', async () => {
    const k = sink();
    const ctx = { ...CTX, channel: 'WALLET' as const, supplierWallet: '0xSupplier', supplierChain: 'bnb-testnet' };
    const env = { ...ENV, redemptions: new Map([['p1', { redemptionRef: '0xred', payoutNonce: '7' }]]) };
    expect(await supplierWriter(ctx, T, env, k.s)(tx, ROW)).toBe('w-1');
    expect(k.withdrawals[0]).toMatchObject({
      dealId: 'purchase', userId: 'supplier', party: 'SUPPLIER', holder: '0xHot', network: 'bnb-testnet', destination: '0xSupplier',
      gross: '500000000', fee: '1000000', net: '499000000', redemptionRef: '0xred', payoutNonce: '7', permitSignature: '0x',
      purpose: 'B2B_SUPPLIER', milestoneSeq: 1, collectRef: '0xc:1#b2b:p1',
    });
  });

  it('WALLET without its redemption throws, so the split rolls back and runs again next pass', async () => {
    const ctx = { ...CTX, channel: 'WALLET' as const, supplierWallet: '0xSupplier', supplierChain: 'bnb-testnet' };
    await expect(supplierWriter(ctx, T, ENV, sink().s)(tx, ROW)).rejects.toThrow('redemption');
  });

  it('WIRE: a PAYOUT wire order of party SUPPLIER to their account, held when the account cannot be paid', async () => {
    const ctx = { ...CTX, channel: 'WIRE' as const, supplierBankAccountId: 'acc-s', currency: 'EUR', bankId: 'bank-1' };
    const k = sink();
    await supplierWriter(ctx, T, ENV, k.s)(tx, ROW);
    expect(k.wires[0]).toMatchObject({
      dealId: 'purchase', bankId: 'bank-1', currency: 'EUR', party: 'SUPPLIER', userId: 'supplier', bankAccountId: 'acc-s',
      purpose: 'PAYOUT', milestoneSeq: 1, gross: '500000000', fee: '1000000', net: '499000000', status: 'QUEUED', heldReason: null,
      collectRef: '0xc:1#b2b:p1', collectTx: '0xc',
    });
    const held = sink();
    await supplierWriter(ctx, T, { ...ENV, wireProblem: 'UNVERIFIED' }, held.s)(tx, ROW);
    expect(held.wires[0]).toMatchObject({ status: 'HELD', heldReason: 'ACCOUNT' });
  });
});

describe("the trader's part, by the sale's mode", () => {
  it('secure: a DEAL_RETURN credit under the collecting transfer', async () => {
    const k = sink();
    await accountTraderWriter({ traderId: 'trader', saleDealId: 'sale', t: T, decimals: 6 }, k.s).trader(tx, 100_000_000n);
    expect(k.credits).toEqual([{ userId: 'trader', kind: 'DEAL_RETURN', amount: '100.0', ref: '0xc:1', dealId: 'sale', tx: '0xc' }]);
  });

  it('public crypto: a PUBLIC_PAYOUT to the stamped wallet; refused if the amount moved since its redemption', async () => {
    const k = sink();
    const w = publicTraderWriter({
      traderId: 'trader', saleDealId: 'sale', t: T, hotWallet: '0xHot', chain: 'bnb-testnet', wallet: '0xTrader', nowMs: ENV.nowMs,
      milestoneSeq: 1, redemption: { amount: 100_000_000n, value: { redemptionRef: '0xr2', payoutNonce: '8' } },
    }, k.s);
    await w.trader(tx, 100_000_000n);
    expect(k.withdrawals[0]).toMatchObject({ party: 'SELLER', purpose: 'PUBLIC_PAYOUT', destination: '0xTrader', gross: '100000000', collectRef: '0xc:1', redemptionRef: '0xr2' });
    await expect(w.trader(tx, 99n)).rejects.toThrow('changed');
  });

  it('public fiat: a PAYOUT wire order of party SELLER', async () => {
    const k = sink();
    await wireTraderWriter({
      traderId: 'trader', saleDealId: 'sale', t: T, bankId: 'bank-1', currency: 'EUR', bankAccountId: 'acc-t', decimals: 6, problem: null, milestoneSeq: 1,
    }, k.s).trader(tx, 100_000_000n);
    expect(k.wires[0]).toMatchObject({ dealId: 'sale', party: 'SELLER', userId: 'trader', bankAccountId: 'acc-t', purpose: 'PAYOUT', collectRef: '0xc:1', status: 'QUEUED' });
  });
});
```

Run: `npx jest src/b2b/writers.test.ts`
Expected: FAIL (`Cannot find module './writers'`).

- [ ] **Step 6: Implement the writers**

Create `services/deal-engine/src/b2b/writers.ts`:

```ts
import { ethers } from 'ethers';
import { creditInTx, hasEntryInTx, type Entry, type EntryKind, type LedgerTx } from '../accounts/ledger';
import { wireOrderAmounts } from '../fiat/amounts';
import { SYSTEM_SENT, type AccountProblem, type WireOrderRow } from '../fiat/payouts';
import { withdrawNet } from '../rails/fees';
import { supplierCollectRef, type CollectedTransfer, type DueRow, type SplitContext, type SplitWriters } from './split';
import {
  insertWireOrderInTx, insertWithdrawalInTx, wireOrderRecordedInTx, withdrawalRecordedInTx, type WithdrawalInsert,
} from './tx-writes';

/**
 * What each side of a split writes, by channel (spec §4): the supplier by the channel fixed at acceptance, the
 * trader as the sale's mode always pays a seller. Everything goes through a TxSink, the database in the passes and
 * a recorder in the tests.
 */
export interface Redemption { redemptionRef: string; payoutNonce: string | null }
export type RedemptionOf = (network: string, destination: string, gross: bigint, collectRef: string) => Promise<Redemption | null>;

export interface TxSink {
  credit(tx: LedgerTx, e: Entry): Promise<boolean>;
  hasEntry(tx: LedgerTx, kind: EntryKind, ref: string): Promise<boolean>;
  insertWithdrawal(tx: LedgerTx, row: WithdrawalInsert): Promise<string | null>;
  withdrawalRecorded(tx: LedgerTx, collectRef: string): Promise<boolean>;
  insertWireOrder(tx: LedgerTx, row: WireOrderRow): Promise<string | null>;
  wireOrderRecorded(tx: LedgerTx, collectRef: string): Promise<boolean>;
}
export const DB_SINK: TxSink = {
  credit: creditInTx, hasEntry: hasEntryInTx,
  insertWithdrawal: insertWithdrawalInTx, withdrawalRecorded: withdrawalRecordedInTx,
  insertWireOrder: insertWireOrderInTx, wireOrderRecorded: wireOrderRecordedInTx,
};

/** A payout burns from the hot wallet, which has approved the Issuer: no permit expires (as rails/public-payouts.ts). */
const NO_PERMIT_SECS = 365 * 86_400;

export interface SupplierEnv {
  decimals: number;
  hotWallet: string;
  nowMs: number;
  /** WALLET: each DUE row's redemption, computed before the transaction (it may read the rail). */
  redemptions: Map<string, Redemption>;
  /** WIRE: why the supplier's stamped account cannot be paid now, or null (fiat/payouts.ts accountProblem). */
  wireProblem: AccountProblem | null;
}

/** WALLET: the redemption of each DUE row, deterministic in its collect reference, read before the split's transaction. */
export async function supplierRedemptions(ctx: SplitContext, t: CollectedTransfer, redemption: RedemptionOf): Promise<Map<string, Redemption>> {
  const out = new Map<string, Redemption>();
  if (ctx.channel !== 'WALLET' || !ctx.supplierChain || !ctx.supplierWallet) return out;
  for (const row of ctx.due) {
    const r = await redemption(ctx.supplierChain, ctx.supplierWallet, row.amount, supplierCollectRef(t, row));
    if (r) out.set(row.id, r);
  }
  return out;
}

const publicRow = (i: {
  dealId: string; userId: string; party: string; hotWallet: string; network: string; destination: string; gross: bigint;
  red: Redemption; nowMs: number; purpose: string; milestoneSeq: number | null; collectRef: string;
}): WithdrawalInsert => ({
  dealId: i.dealId, userId: i.userId, party: i.party, holder: i.hotWallet, network: i.network, destination: i.destination,
  gross: i.gross.toString(), fee: (i.gross - withdrawNet(i.gross)).toString(), net: withdrawNet(i.gross).toString(),
  redemptionRef: i.red.redemptionRef, payoutNonce: i.red.payoutNonce,
  permitDeadline: String(Math.floor(i.nowMs / 1000) + NO_PERMIT_SECS), permitSignature: '0x', intentSignature: '',
  purpose: i.purpose, milestoneSeq: i.milestoneSeq, reason: null, collectRef: i.collectRef,
});

const wireRow = (i: {
  dealId: string; bankId: string; currency: string; party: 'SELLER' | 'SUPPLIER'; userId: string; bankAccountId: string;
  gross: bigint; decimals: number; problem: AccountProblem | null; milestoneSeq: number | null; collectRef: string; collectTx: string;
}): WireOrderRow => {
  const a = wireOrderAmounts(i.gross, i.decimals);
  // Dust (under a cent once 0.2% is taken) is settled at once, as fiat/payouts.ts settles it.
  const dust = a.net === 0n;
  return {
    dealId: i.dealId, bankId: i.bankId, currency: i.currency, party: i.party, userId: i.userId, bankAccountId: i.bankAccountId,
    purpose: 'PAYOUT', reason: null, milestoneSeq: i.milestoneSeq,
    gross: a.gross.toString(), fee: a.fee.toString(), net: a.net.toString(),
    status: dust ? 'SENT' : i.problem ? 'HELD' : 'QUEUED', heldReason: !dust && i.problem ? 'ACCOUNT' : null,
    attempt: dust ? 1 : 0, sentBy: dust ? SYSTEM_SENT : null, collectRef: i.collectRef, collectTx: i.collectTx,
  };
};

/** The supplier's money for one DUE row, by their channel; answers the ref the payout row keeps. */
export function supplierWriter(ctx: SplitContext, t: CollectedTransfer, env: SupplierEnv, sink: TxSink = DB_SINK): SplitWriters['supplier'] {
  return async (tx, row: DueRow) => {
    if (ctx.channel === 'ACCOUNT') {
      const ref = `b2b:${row.id}`;
      await sink.credit(tx, {
        userId: ctx.supplierId, kind: 'B2B_SUPPLIER', amount: ethers.formatUnits(row.amount, env.decimals), ref, dealId: ctx.purchaseDealId, tx: t.tx,
      });
      return ref;
    }
    const collectRef = supplierCollectRef(t, row);
    if (ctx.channel === 'WALLET') {
      const red = env.redemptions.get(row.id);
      if (!red || !ctx.supplierWallet || !ctx.supplierChain) throw new Error(`no redemption for supplier payout ${row.id} yet: retried next pass`);
      const id = await sink.insertWithdrawal(tx, publicRow({
        dealId: ctx.purchaseDealId, userId: ctx.supplierId, party: 'SUPPLIER', hotWallet: env.hotWallet, network: ctx.supplierChain,
        destination: ctx.supplierWallet, gross: row.amount, red, nowMs: env.nowMs, purpose: 'B2B_SUPPLIER', milestoneSeq: row.seq, collectRef,
      }));
      if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
      return id;
    }
    if (!ctx.supplierBankAccountId || !ctx.bankId || !ctx.currency) throw new Error(`supplier payout ${row.id}: the purchase has no stamped account, bank or currency`);
    const id = await sink.insertWireOrder(tx, wireRow({
      dealId: ctx.purchaseDealId, bankId: ctx.bankId, currency: ctx.currency, party: 'SUPPLIER', userId: ctx.supplierId,
      bankAccountId: ctx.supplierBankAccountId, gross: row.amount, decimals: env.decimals, problem: env.wireProblem,
      milestoneSeq: row.seq, collectRef, collectTx: t.tx,
    }));
    if (!id) throw new Error(`supplier payout ${row.id}: its collect reference is already used`);
    return id;
  };
}

/** Secure sale: the trader's part credited as DEAL_RETURN under the collecting transfer, as the sweep credits any. */
export function accountTraderWriter(i: { traderId: string; saleDealId: string; t: CollectedTransfer; decimals: number }, sink: TxSink = DB_SINK)
  : Pick<SplitWriters, 'recorded' | 'trader'> {
  return {
    recorded: (tx) => sink.hasEntry(tx, 'DEAL_RETURN', i.t.ref),
    trader: async (tx, amount) => {
      await sink.credit(tx, { userId: i.traderId, kind: 'DEAL_RETURN', amount: ethers.formatUnits(amount, i.decimals), ref: i.t.ref, dealId: i.saleDealId, tx: i.t.tx });
    },
  };
}

/**
 * Public crypto sale: the trader's part as a PUBLIC_PAYOUT to their stamped wallet. Its redemption depends on the
 * amount (EVM), computed before the transaction from the same plan: a different amount inside it means the DUE
 * rows changed meanwhile, and the split runs again next pass.
 */
export function publicTraderWriter(i: {
  traderId: string; saleDealId: string; t: CollectedTransfer; hotWallet: string; chain: string; wallet: string; nowMs: number;
  milestoneSeq: number | null; redemption: { amount: bigint; value: Redemption } | null;
}, sink: TxSink = DB_SINK): Pick<SplitWriters, 'recorded' | 'trader'> {
  return {
    recorded: (tx) => sink.withdrawalRecorded(tx, i.t.ref),
    trader: async (tx, amount) => {
      if (!i.redemption || i.redemption.amount !== amount) throw new Error("the trader's part changed since its redemption was computed: retried next pass");
      const id = await sink.insertWithdrawal(tx, publicRow({
        dealId: i.saleDealId, userId: i.traderId, party: 'SELLER', hotWallet: i.hotWallet, network: i.chain, destination: i.wallet,
        gross: amount, red: i.redemption.value, nowMs: i.nowMs, purpose: 'PUBLIC_PAYOUT', milestoneSeq: i.milestoneSeq, collectRef: i.t.ref,
      }));
      if (!id) throw new Error(`the trader's payout for ${i.t.ref} is already recorded`);
    },
  };
}

/** Public fiat sale: the trader's part as a PAYOUT wire order to their stamped account. */
export function wireTraderWriter(i: {
  traderId: string; saleDealId: string; t: CollectedTransfer; bankId: string; currency: string; bankAccountId: string;
  decimals: number; problem: AccountProblem | null; milestoneSeq: number | null;
}, sink: TxSink = DB_SINK): Pick<SplitWriters, 'recorded' | 'trader'> {
  return {
    recorded: (tx) => sink.wireOrderRecorded(tx, i.t.ref),
    trader: async (tx, amount) => {
      const id = await sink.insertWireOrder(tx, wireRow({
        dealId: i.saleDealId, bankId: i.bankId, currency: i.currency, party: 'SELLER', userId: i.traderId, bankAccountId: i.bankAccountId,
        gross: amount, decimals: i.decimals, problem: i.problem, milestoneSeq: i.milestoneSeq, collectRef: i.t.ref, collectTx: i.t.tx,
      }));
      if (!id) throw new Error(`the trader's wire order for ${i.t.ref} is already recorded`);
    },
  };
}
```

`Entry` and `EntryKind` must be exported from `accounts/ledger.ts` (they are: `export type EntryKind`, `export interface Entry`).

Run: `npx jest src/b2b/writers.test.ts src/b2b/split.test.ts`
Expected: PASS.

- [ ] **Step 7: Repository: the split context, the split transaction, the keys**

In `services/deal-engine/src/deal.repository.ts`:

1. Imports: `import { ethers } from 'ethers';` (if absent), `import { allocate, type CollectedTransfer, type SplitContext, type SplitOutcome, type SplitWriters } from './b2b/split';`, `import type { SupplierChannel } from './b2b/lifecycle';`.

2. `openSecurexDealKeys` (l.3218-3234): add to the SELECT list, after `released_seq`:

```sql
        (SELECT l.id FROM deal_links l WHERE l.sale_deal_id = d.id AND l.state IN ('ACTIVE', 'CLOSED') LIMIT 1) AS b2b_link_id
```

(add a comma after the `released_seq` line), and `b2b_link_id: string | null;` to the row type.

3. In the back-to-back block:

```ts
  /** A linked sale as a collection pass splits it (b2b/split.ts); null when the sale has no active or closed link. */
  async b2bSplitContext(saleDealId: string, decimals: number): Promise<SplitContext | null> {
    const [link] = await db.select().from(schema.dealLinks)
      .where(and(eq(schema.dealLinks.saleDealId, saleDealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).limit(1);
    if (!link?.supplierChannel) return null;
    const d = schema.deals;
    const [sale] = await db.select({ totalAmount: d.totalAmount, currency: d.currency, bankId: d.bankId }).from(d).where(eq(d.id, saleDealId));
    const [purchase] = await db.select({
      sellerId: d.sellerId, sellerPayoutWallet: d.sellerPayoutWallet, chain: d.chain, sellerBankAccountId: d.sellerBankAccountId,
    }).from(d).where(eq(d.id, link.purchaseDealId));
    if (!sale || !purchase?.sellerId) return null;
    const m = schema.milestones;
    const ms = await db.select({ seq: m.seq, pct: m.pct, state: m.state }).from(m).where(eq(m.dealId, saleDealId));
    const p = schema.b2bSupplierPayouts;
    const rows = await db.select().from(p).where(eq(p.saleDealId, saleDealId));
    return {
      linkId: link.id, saleDealId, purchaseDealId: link.purchaseDealId, supplierId: purchase.sellerId,
      channel: link.supplierChannel as SupplierChannel,
      supplierWallet: purchase.sellerPayoutWallet ?? null, supplierChain: purchase.chain ?? null,
      supplierBankAccountId: purchase.sellerBankAccountId ?? null, currency: sale.currency ?? null, bankId: sale.bankId ?? null,
      sale: { total: ethers.parseUnits(String(sale.totalAmount), decimals), milestones: ms },
      due: rows.filter((r) => r.status === 'DUE').sort((a, b) => a.seq - b.seq).map((r) => ({ id: r.id, seq: r.seq, amount: BigInt(r.amount) })),
      splitRefs: [...new Set(rows.map((r) => r.collectRef).filter((x): x is string => !!x))],
    };
  }

  /**
   * Split one collected transfer of a linked sale (spec §4), in one transaction on the locked link: the supplier's
   * DUE rows in seq order, each written by its channel and marked PAID with its ref, its purchase milestone PAID;
   * then the trader's part; then, if the sale is COMPLETED and every purchase milestone PAID, the purchase COMPLETED
   * and the link CLOSED. Null when this transfer was already split or credited: a crash between collecting and
   * recording is repaired by the next pass reading the transfer back from the chain.
   */
  async splitCollection(saleDealId: string, t: CollectedTransfer, w: SplitWriters): Promise<SplitOutcome | null> {
    return db.transaction(async (tx) => {
      const [link] = await tx.select().from(schema.dealLinks)
        .where(and(eq(schema.dealLinks.saleDealId, saleDealId), inArray(schema.dealLinks.state, ['ACTIVE', 'CLOSED']))).for('update').limit(1);
      if (!link) return null;
      const p = schema.b2bSupplierPayouts;
      const [usedBefore] = await tx.select({ id: p.id }).from(p).where(eq(p.collectRef, t.ref)).limit(1);
      if (usedBefore || await w.recorded(tx)) return null;
      const due = (await tx.select().from(p).where(and(eq(p.saleDealId, saleDealId), eq(p.status, 'DUE'))).orderBy(asc(p.seq)).for('update'))
        .map((r) => ({ id: r.id, seq: r.seq, amount: BigInt(r.amount) }));
      const plan = allocate(t.amount, due);
      const now = new Date();
      for (const row of plan.paid) {
        const ref = await w.supplier(tx, row);
        await tx.update(p).set({ status: 'PAID', ref, collectRef: t.ref, paidAt: now }).where(and(eq(p.id, row.id), eq(p.status, 'DUE')));
        await tx.update(schema.milestones).set({ state: 'PAID', updatedAt: now })
          .where(and(eq(schema.milestones.dealId, link.purchaseDealId), eq(schema.milestones.seq, row.seq)));
      }
      if (plan.trader > 0n) await w.trader(tx, plan.trader);
      await this.completePurchaseIfPaidInTx(tx, link);
      return plan;
    });
  }

  /** The pair is over once the sale COMPLETED and the supplier was paid for every milestone (spec §4 "Completion"). */
  private async completePurchaseIfPaidInTx(tx: any, link: DealLink) {
    const [sale] = await tx.select({ state: schema.deals.state }).from(schema.deals).where(eq(schema.deals.id, link.saleDealId));
    if (sale?.state !== 'COMPLETED') return;
    const ms = await tx.select({ state: schema.milestones.state }).from(schema.milestones).where(eq(schema.milestones.dealId, link.purchaseDealId));
    if (!ms.length || ms.some((m: { state: string }) => m.state !== 'PAID')) return;
    const [purchase] = await tx.select().from(schema.deals).where(eq(schema.deals.id, link.purchaseDealId)).for('update');
    if (purchase?.state === 'ACTIVE') {
      await this.forceStateInTx(tx, purchase, 'COMPLETED', 'system', 'B2B_SUPPLIER_PAID', { completedAt: new Date() });
    }
    await tx.update(schema.dealLinks).set({ state: 'CLOSED', updatedAt: new Date() }).where(eq(schema.dealLinks.id, link.id));
  }
```

- [ ] **Step 8: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/b2b src/accounts src/fiat/payouts.test.ts`
Expected: PASS.

- [ ] **Step 9: Commit**

```bash
git add services/deal-engine/src/b2b/split.ts services/deal-engine/src/b2b/split.test.ts \
  services/deal-engine/src/b2b/tx-writes.ts services/deal-engine/src/b2b/writers.ts services/deal-engine/src/b2b/writers.test.ts \
  services/deal-engine/src/accounts/ledger.ts services/deal-engine/src/fiat/payouts.ts services/deal-engine/src/db/schema.ts \
  services/deal-engine/src/deal.repository.ts
git commit -m "A collected tranche of a linked sale is split in one transaction, the supplier's due amounts first in milestone order and the trader the rest, and nothing is collected while the chain has released more than the database recorded"
```

---
### Task 7: The secure sale's split in the account sweep

**Files:**
- Create: `services/deal-engine/src/b2b/fake-port.ts` (a test double shared by Tasks 7 and 8; plain module, no `.test` suffix, so ts-jest and `tsc` both see it)
- Create: `services/deal-engine/src/b2b/account-split.ts`, `services/deal-engine/src/b2b/account-split.test.ts`
- Modify: `services/deal-engine/src/accounts/sweep.ts` (`accountsTick` l.43-134), `services/deal-engine/src/accounts/sweep.test.ts`
- Modify: `services/deal-engine/src/rails/public-payouts.ts` (`isPublicPurpose` l.46-48), `services/deal-engine/src/rails/withdrawals.ts` (`isPublic` l.32)
- Modify: `services/deal-engine/src/deal.repository.ts` (`publicPayoutsInHotWallet` l.3513-3520)
- Modify: `services/deal-engine/src/rails/runtime.ts` (`railsTick` l.290-295)

**Interfaces:**
- Consumes: `B2bSplitPort`, `collectDecision`, `releasedInDb`, `allocate` (Task 6); `accountTraderWriter`, `supplierWriter`, `supplierRedemptions`, `TxSink`, `RedemptionOf` (Task 6); `repo.b2bSplitContext`, `repo.splitCollection`, `openSecurexDealKeys().b2b_link_id` (Task 6).
- Produces (`src/b2b/account-split.ts`): `interface AccountSplitDeps { port: B2bSplitPort; decimals: number; hotWalletAddress: string; collectedFrom(address): Promise<CollectedTransfer[]>; canCollect(address): Promise<boolean>; collect(address, amount: bigint): Promise<unknown>; balance(address): Promise<bigint>; dealReturnRefsAmong(refs: string[]): Promise<Set<string>>; redemption: RedemptionOf; log(msg, detail?): void; now?: () => number; sink?: TxSink }`; `splitLinkedSaleAccount(d, sale: { dealId: string; traderId: string }, address: string, releasedOnChain: bigint): Promise<{ credited: number; collected: number; balance: bigint }>`.
- Produces (`src/b2b/fake-port.ts`): `fakeSplitPort(ctx: SplitContext): { port: B2bSplitPort; sink: TxSink; state: SplitContext; credits: Entry[]; withdrawals: WithdrawalInsert[]; wires: WireOrderRow[] }`.
- Produces: `accountsTick(repo, decimals, log, settleTopUps?, b2b?: AccountSplitDeps)`; `isPublicPurpose` true for `'B2B_SUPPLIER'`.

- [ ] **Step 1: The fake port**

Create `services/deal-engine/src/b2b/fake-port.ts`:

```ts
import type { Entry } from '../accounts/ledger';
import type { WireOrderRow } from '../fiat/payouts';
import { allocate, type B2bSplitPort, type SplitContext } from './split';
import type { WithdrawalInsert } from './tx-writes';
import type { TxSink } from './writers';

/**
 * An in-memory stand-in for the repository's split (deal.repository.ts splitCollection) and its database writes,
 * for the pass tests. It keeps the same rules: a transfer is split once, DUE rows are paid in seq order, the writers
 * do the writing.
 */
export function fakeSplitPort(ctx: SplitContext) {
  const credits: Entry[] = [];
  const withdrawals: WithdrawalInsert[] = [];
  const wires: WireOrderRow[] = [];
  const sink: TxSink = {
    credit: async (_tx, e) => { if (credits.some((c) => c.kind === e.kind && c.ref === e.ref)) return false; credits.push(e); return true; },
    hasEntry: async (_tx, kind, ref) => credits.some((c) => c.kind === kind && c.ref === ref),
    insertWithdrawal: async (_tx, row) => {
      if (withdrawals.some((w) => w.collectRef === row.collectRef)) return null;
      withdrawals.push(row);
      return `w-${withdrawals.length}`;
    },
    withdrawalRecorded: async (_tx, ref) => withdrawals.some((w) => w.collectRef === ref),
    insertWireOrder: async (_tx, row) => {
      if (wires.some((w) => w.collectRef === row.collectRef)) return null;
      wires.push(row);
      return `o-${wires.length}`;
    },
    wireOrderRecorded: async (_tx, ref) => wires.some((w) => w.collectRef === ref),
  };
  const state: SplitContext = { ...ctx, due: [...ctx.due], splitRefs: [...ctx.splitRefs] };
  const tx = {} as any;
  const port: B2bSplitPort = {
    context: async () => ({ ...state, due: [...state.due], splitRefs: [...state.splitRefs] }),
    split: async (_saleId, t, w) => {
      if (state.splitRefs.includes(t.ref) || await w.recorded(tx)) return null;
      const plan = allocate(t.amount, state.due);
      for (const row of plan.paid) {
        await w.supplier(tx, row);
        state.due = state.due.filter((r) => r.id !== row.id);
      }
      if (plan.paid.length) state.splitRefs.push(t.ref);
      if (plan.trader > 0n) await w.trader(tx, plan.trader);
      return plan;
    },
  };
  return { port, sink, state, credits, withdrawals, wires };
}
```

- [ ] **Step 2: Write the failing account-split tests**

Create `services/deal-engine/src/b2b/account-split.test.ts`:

```ts
import { splitLinkedSaleAccount, type AccountSplitDeps } from './account-split';
import { fakeSplitPort } from './fake-port';
import type { SplitContext } from './split';

const P1 = { id: 'p1', seq: 1, amount: 500_000_000n };
const P2 = { id: 'p2', seq: 2, amount: 350_000_000n };
const CTX: SplitContext = {
  linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'ACCOUNT',
  supplierWallet: null, supplierChain: null, supplierBankAccountId: null, currency: null, bankId: null,
  sale: { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'ACCEPTED' }] },
  due: [P1], splitRefs: [],
};
const ADDR = '0xTraderSale';

function world(ctx: SplitContext, balance: bigint, earlier: Array<{ ref: string; tx: string; amount: bigint }> = []) {
  const f = fakeSplitPort(ctx);
  let bal = balance;
  const transfers = [...earlier];
  const collects: bigint[] = [];
  const deps: AccountSplitDeps = {
    port: f.port, sink: f.sink, decimals: 6, hotWalletAddress: '0xHot',
    collectedFrom: async () => transfers,
    canCollect: async () => true,
    collect: async (_a, amount) => { collects.push(amount); bal -= amount; transfers.push({ ref: `0xc${transfers.length + 1}:0`, tx: `0xc${transfers.length + 1}`, amount }); },
    balance: async () => bal,
    dealReturnRefsAmong: async (refs) => new Set(refs.filter((r) => f.credits.some((c) => c.kind === 'DEAL_RETURN' && c.ref === r))),
    redemption: async () => ({ redemptionRef: '0xred', payoutNonce: null }),
    log: () => {},
    now: () => 1_800_000_000_000,
  };
  return { deps, f, collects, bal: () => bal };
}

describe("the account sweep of a secure back-to-back sale", () => {
  it("collects the released tranche and pays the supplier's account first, the trader's account the rest", async () => {
    const w = world(CTX, 600_000_000n);
    const r = await splitLinkedSaleAccount(w.deps, { dealId: 'sale', traderId: 'trader' }, ADDR, 600_000_000n);
    expect(w.collects).toEqual([600_000_000n]);
    expect(w.f.credits.map((c) => [c.userId, c.kind, c.amount, c.ref])).toEqual([
      ['supplier', 'B2B_SUPPLIER', '500.0', 'b2b:p1'],
      ['trader', 'DEAL_RETURN', '100.0', '0xc1:0'],
    ]);
    expect(r).toEqual({ credited: 2, collected: 1, balance: 0n });
  });

  it('collects nothing while the chain released more than the database recorded', async () => {
    const w = world(CTX, 1_000_000_000n);
    await splitLinkedSaleAccount(w.deps, { dealId: 'sale', traderId: 'trader' }, ADDR, 1_000_000_000n);
    expect(w.collects).toEqual([]);
    expect(w.f.credits).toEqual([]);
  });

  it('splits a transfer collected before a crash, without collecting again', async () => {
    const w = world(CTX, 0n, [{ ref: '0xold:0', tx: '0xold', amount: 600_000_000n }]);
    await splitLinkedSaleAccount(w.deps, { dealId: 'sale', traderId: 'trader' }, ADDR, 600_000_000n);
    expect(w.collects).toEqual([]);
    expect(w.f.credits.map((c) => c.kind)).toEqual(['B2B_SUPPLIER', 'DEAL_RETURN']);
    // A second pass changes nothing.
    await splitLinkedSaleAccount(w.deps, { dealId: 'sale', traderId: 'trader' }, ADDR, 600_000_000n);
    expect(w.f.credits).toHaveLength(2);
  });

  it('a short balance: only the rows it covers are collected; the rest waits, and the trader gets nothing from it', async () => {
    const both = { ...CTX, due: [P1, P2], sale: { ...CTX.sale, milestones: CTX.sale.milestones.map((m) => ({ ...m, state: 'RELEASED' })) } };
    const w = world(both, 600_000_000n);
    const r = await splitLinkedSaleAccount(w.deps, { dealId: 'sale', traderId: 'trader' }, ADDR, 600_000_000n);
    expect(w.collects).toEqual([500_000_000n]);
    expect(w.f.credits.map((c) => [c.kind, c.amount])).toEqual([['B2B_SUPPLIER', '500.0']]);
    expect(r.balance).toBe(100_000_000n);
  });
});
```

Run: `cd services/deal-engine && npx jest src/b2b/account-split.test.ts`
Expected: FAIL (`Cannot find module './account-split'`).

- [ ] **Step 3: Implement the account split**

Create `services/deal-engine/src/b2b/account-split.ts`:

```ts
import { collectDecision, releasedInDb, type B2bSplitPort, type CollectedTransfer } from './split';
import { accountTraderWriter, supplierRedemptions, supplierWriter, type RedemptionOf, type TxSink } from './writers';

/** What the account sweep (accounts/sweep.ts) hands a secure back-to-back sale: its hot wallet, chain and split. */
export interface AccountSplitDeps {
  port: B2bSplitPort;
  decimals: number;
  hotWalletAddress: string;
  collectedFrom(address: string): Promise<CollectedTransfer[]>;
  canCollect(address: string): Promise<boolean>;
  collect(address: string, amount: bigint): Promise<unknown>;
  balance(address: string): Promise<bigint>;
  /** Which transfer refs the ledger already holds as DEAL_RETURN: credited (or split) before. */
  dealReturnRefsAmong(refs: string[]): Promise<Set<string>>;
  /** WALLET suppliers: their payout's redemption (rails/runtime.ts publicPayoutDeps.redemption). */
  redemption: RedemptionOf;
  log(msg: string, detail?: unknown): void;
  now?: () => number;
  /** The database by default; the tests' recorder (b2b/fake-port.ts). */
  sink?: TxSink;
}

const said = new Set<string>();
const once = (key: string, say: () => void) => { if (!said.has(key)) { said.add(key); say(); } };

/**
 * A secure sale of a pair (spec §4): the trader's deal address is collected only as far as collectDecision allows,
 * and each collected transfer is split, the supplier first, instead of being credited whole to the trader as
 * accounts/sweep.ts credits any other seller. Every transfer is read back from the chain, so a crash between
 * collecting and splitting is repaired by the next pass. Answers what it recorded, collected, and the balance left.
 */
export async function splitLinkedSaleAccount(
  d: AccountSplitDeps, sale: { dealId: string; traderId: string }, address: string, releasedOnChain: bigint,
): Promise<{ credited: number; collected: number; balance: bigint }> {
  const now = d.now ?? (() => Date.now());
  const record = async (): Promise<number> => {
    let n = 0;
    let ctx = await d.port.context(sale.dealId, d.decimals);
    if (!ctx) return 0;
    const transfers = (await d.collectedFrom(address)).filter((t) => t.amount > 0n);
    const credited = transfers.length ? await d.dealReturnRefsAmong(transfers.map((t) => t.ref)) : new Set<string>();
    for (const t of transfers) {
      if (credited.has(t.ref) || ctx.splitRefs.includes(t.ref)) continue;
      const redemptions = await supplierRedemptions(ctx, t, d.redemption);
      try {
        const out = await d.port.split(sale.dealId, t, {
          ...accountTraderWriter({ traderId: sale.traderId, saleDealId: sale.dealId, t, decimals: d.decimals }, d.sink),
          supplier: supplierWriter(ctx, t, { decimals: d.decimals, hotWallet: d.hotWalletAddress, nowMs: now(), redemptions, wireProblem: null }, d.sink),
        });
        if (out) n += out.paid.length + (out.trader > 0n ? 1 : 0);
      } catch (e) {
        once(`split:${t.ref}`, () => d.log('back-to-back: a split did not go through; retried next pass', { dealId: sale.dealId, ref: t.ref, error: String(e) }));
      }
      ctx = (await d.port.context(sale.dealId, d.decimals)) ?? ctx;
    }
    return n;
  };

  let credited = await record();
  let collected = 0;
  let balance = await d.balance(address);
  const ctx = await d.port.context(sale.dealId, d.decimals);
  if (!ctx || balance === 0n) return { credited, collected, balance };
  const decision = collectDecision({ balance, due: ctx.due, releasedOnChain, releasedInDb: releasedInDb(ctx.sale) });
  if (decision.hold) {
    once(`${sale.dealId}:${decision.hold}:${balance}`, () => d.log(decision.hold === 'CHAIN_AHEAD'
      ? 'back-to-back: the escrow released more than the database recorded; nothing collected until it catches up'
      : "back-to-back: the deal address cannot cover the supplier's next amount; the rest waits there", { dealId: sale.dealId }));
  }
  if (decision.collect > 0n) {
    if (!(await d.canCollect(address))) {
      once(`permit:${address}`, () => d.log('deal address holds money but its owner has not let the account collect it', { dealId: sale.dealId }));
    } else {
      await d.collect(address, decision.collect);
      collected++;
      credited += await record();
      balance = await d.balance(address);
    }
  }
  return { credited, collected, balance };
}
```

Run: `npx jest src/b2b/account-split.test.ts`
Expected: PASS.

- [ ] **Step 4: The sweep hands a linked sale to it (test first)**

Append to `services/deal-engine/src/accounts/sweep.test.ts`:

```ts
describe('a secure back-to-back sale in the sweep', () => {
  it("is split through the back-to-back port, never credited whole to the trader", async () => {
    const { fakeSplitPort } = await import('../b2b/fake-port');
    const f = fakeSplitPort({
      linkId: 'l1', saleDealId: 'sale', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'ACCOUNT',
      supplierWallet: null, supplierChain: null, supplierBankAccountId: null, currency: null, bankId: null,
      sale: { total: 1_000n, milestones: [{ seq: 1, pct: 100, state: 'RELEASED' }] },
      due: [{ id: 'p1', seq: 1, amount: 800n }], splitRefs: [],
    });
    balances.set('0xTraderSale', 1_000n);
    const linked = { ...key('sale', 'SECURE', '0xTraderSale'), b2b_link_id: 'l1' };
    let bal = 1_000n;
    await accountsTick(repo([linked]), 6, () => {}, undefined, {
      port: f.port, sink: f.sink, decimals: 6, hotWalletAddress: '0xHot',
      collectedFrom: async () => transfers.get('0xTraderSale') ?? [],
      canCollect: async () => true,
      collect: async (from, amount) => {
        collected.push({ from, amount }); bal -= amount;
        transfers.set(from, [...(transfers.get(from) ?? []), { ref: '0xs:0', tx: '0xs', amount }]);
      },
      balance: async () => bal,
      dealReturnRefsAmong: async () => new Set(),
      redemption: async () => null,
      log: () => {},
    });
    expect(collected).toEqual([{ from: '0xTraderSale', amount: 1_000n }]);
    expect(credits).toEqual([]);
    expect(f.credits.map((c) => [c.userId, c.kind, c.ref])).toEqual([['supplier', 'B2B_SUPPLIER', 'b2b:p1'], ['u-seller', 'DEAL_RETURN', '0xs:0']]);
  });
});
```

(The mocked `readDeal` answers `{ state: 'Funded' }` without `released`: the sweep reads it as 0, so the chain is not ahead.)

Run: `npx jest src/accounts/sweep.test.ts`
Expected: FAIL (`accountsTick` takes 4 arguments; the linked key is credited the old way).

In `services/deal-engine/src/accounts/sweep.ts`:

1. Import: `import { splitLinkedSaleAccount, type AccountSplitDeps } from '../b2b/account-split';`.

2. Signature: add a fifth parameter `b2b?: AccountSplitDeps,` with the doc line `` * `b2b` splits a secure back-to-back sale's tranches with its supplier (b2b/account-split.ts). ``

3. Inside the `try {` of the key loop, before `const creditReturns = ...`, insert:

```ts
      // A back-to-back sale (b2b/): the trader's tranches are split with the supplier, never credited whole.
      if (b2b && (k as { b2b_link_id?: string | null }).b2b_link_id && k.subject_id === k.seller_id) {
        const onChainDeal = k.escrow_contract_id ? await sx.readDeal(k.escrow_contract_id) : null;
        const r = await splitLinkedSaleAccount(b2b, { dealId: k.deal_id, traderId: k.subject_id }, address,
          BigInt((onChainDeal as { released?: bigint } | null)?.released ?? 0n));
        credited += r.credited;
        collected += r.collected;
        const over = k.state === 'CANCELLED' || (onChainDeal !== null && CLOSED_ON_CHAIN.has(onChainDeal.state));
        if (over && r.balance === 0n) {
          await repo.closeDealKey(k.id);
          closed++;
        }
        continue;
      }
```

4. Update the module comment's point 3: "...credited to that party, except a back-to-back sale's tranche, which is split with its supplier (b2b/account-split.ts)."

Run: `npx jest src/accounts/sweep.test.ts src/b2b/account-split.test.ts`
Expected: PASS.

- [ ] **Step 5: A supplier's wallet payout is a public payout to the payer**

1. `services/deal-engine/src/rails/public-payouts.ts`, replace `isPublicPurpose` (l.46-48):

```ts
/**
 * A payout owed to a stamped wallet and to nobody else: a public deal's, or a back-to-back supplier's share of a
 * sale tranche (b2b/writers.ts, purpose B2B_SUPPLIER). The payer holds it rather than failing it, and burns it from
 * the hot wallet without a permit; nothing may return it to an account.
 */
export function isPublicPurpose(purpose: string | null | undefined): purpose is PayoutPurpose | 'B2B_SUPPLIER' {
  return purpose === 'PUBLIC_PAYOUT' || purpose === 'PUBLIC_REFUND' || purpose === 'B2B_SUPPLIER';
}
```

2. `services/deal-engine/src/rails/withdrawals.ts` l.32: replace the inline `isPublic` with `const isPublic = (w: { purpose?: string | null }) => isPublicPurpose(w.purpose);` and import `isPublicPurpose` from `./public-payouts` (check for a cycle: `grep -n "withdrawals" src/rails/public-payouts.ts` must print nothing). Extend the comment above it: "...A public deal's payout or refund, or a back-to-back supplier's payout (b2b/), is owed to..."

3. `services/deal-engine/src/deal.repository.ts` `publicPayoutsInHotWallet` (l.3513-3520): change `IN ('PUBLIC_PAYOUT', 'PUBLIC_REFUND')` to `IN ('PUBLIC_PAYOUT', 'PUBLIC_REFUND', 'B2B_SUPPLIER')` and its comment: "Public payouts, and back-to-back supplier payouts, collected into the hot wallet and not burned yet: there, but no account's."

Run: `npx jest src/rails src/accounts`
Expected: PASS.

- [ ] **Step 6: Wire the live split into the rails pass**

In `services/deal-engine/src/rails/runtime.ts`, replace the `accountsTick` call (l.290-295) with:

```ts
  // Company accounts: credit what arrived, collect what deals paid out, close finished deal addresses.
  // A pending guaranty-fund top-up of a deal it finds closed is settled there, so its buyer's address is swept.
  // A secure back-to-back sale's tranches are split with its supplier there (b2b/account-split.ts).
  try {
    const hw = hotWallet();
    const b2b: AccountSplitDeps | undefined = hw ? {
      port: { context: (id, dec) => repo.b2bSplitContext(id, dec), split: (id, t, w) => repo.splitCollection(id, t, w) },
      decimals, hotWalletAddress: hw.address,
      collectedFrom: (a) => collectedFrom(hw, a), canCollect: (a) => canCollect(hw, a), collect: (a, amount) => collect(hw, a, amount),
      balance: (a) => sx.tokenBalance(a),
      dealReturnRefsAmong: (refs) => repo.dealReturnRefsAmong(refs),
      redemption: publicPayoutDeps(repo, sx, log).redemption,
      log,
    } : undefined;
    await accountsTick(repo, decimals, log, (dealId) => settleClosedDealTopUps(repo, dealId, (m, d) => log(m, d)), b2b);
  } catch (e) { log('accounts pass failed', String(e)); }
```

Imports: `import type { AccountSplitDeps } from '../b2b/account-split';` and, if not already imported from `../accounts/hot-wallet`, `collectedFrom` (check: `grep -n "from '../accounts/hot-wallet'" src/rails/runtime.ts`).

- [ ] **Step 7: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/b2b src/accounts src/rails`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add services/deal-engine/src/b2b/fake-port.ts services/deal-engine/src/b2b/account-split.ts services/deal-engine/src/b2b/account-split.test.ts \
  services/deal-engine/src/accounts/sweep.ts services/deal-engine/src/accounts/sweep.test.ts \
  services/deal-engine/src/rails/public-payouts.ts services/deal-engine/src/rails/withdrawals.ts \
  services/deal-engine/src/rails/runtime.ts services/deal-engine/src/deal.repository.ts
git commit -m "The account sweep splits a secure back-to-back sale's released tranches, crediting the supplier's account or queueing their wallet payout before the trader's remainder, and a supplier's wallet payout is held and retried like any public payout"
```

---

### Task 8: The public crypto and public fiat passes split a public sale

**Files:**
- Modify: `services/deal-engine/src/rails/public-payouts.ts` (`PublicDealKey` l.129-136, `PublicPayoutDeps` l.145-178, `publicPayoutsTick` l.208-365), `services/deal-engine/src/rails/public-payouts.test.ts`
- Modify: `services/deal-engine/src/fiat/payouts.ts` (`FiatPayoutDeps`, `fiatPayoutsTick`), `services/deal-engine/src/fiat/payouts.test.ts`
- Modify: `services/deal-engine/src/rails/runtime.ts` (`publicPayoutDeps` l.~220-260), `services/deal-engine/src/fiat/runtime.ts` (`fiatPayoutDeps` l.103-150)
- Modify: `services/deal-engine/src/deal.repository.ts` (`publicReserveRows` l.3542-3568)

**Interfaces:**
- Consumes: Task 6 (`allocate`, `collectDecision`, `releasedInDb`, writers), Task 7 (`fakeSplitPort`).
- Produces: `PublicDealKey.b2b_link_id?: string | null`; `PublicPayoutDeps.b2b?: { port: B2bSplitPort; decimals: number; sink?: TxSink }`; `PublicPayoutDeps.sx.readDeal` returns `{ state: string; released?: bigint }`; `FiatPayoutDeps.b2b?: { port: B2bSplitPort; sink?: TxSink }`; same `readDeal` widening in `FiatPayoutDeps.forCurrency(...).sx`.

- [ ] **Step 1: Write the failing public-crypto test**

Append to `services/deal-engine/src/rails/public-payouts.test.ts` (add `import { fakeSplitPort } from '../b2b/fake-port';` at the top):

```ts
describe('a public back-to-back sale in the public payout pass', () => {
  const ctx = {
    linkId: 'l1', saleDealId: 'd1', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'WALLET' as const,
    supplierWallet: '0x52908400098527886E0F7030069857D2E4169EE7', supplierChain: 'ethereum-sepolia', supplierBankAccountId: null,
    currency: null, bankId: null,
    sale: { total: 1_000_000n, milestones: [{ seq: 1, pct: 60, state: 'RELEASED' }, { seq: 2, pct: 40, state: 'ACCEPTED' }] },
    due: [{ id: 'p1', seq: 1, amount: 500_000n }], splitRefs: [],
  };

  it("pays the supplier's wallet first and the trader's wallet the rest, out of one collection", async () => {
    const f = fakeSplitPort(ctx);
    const w = world([key({ b2b_link_id: 'l1' }), buyerKey({ b2b_link_id: 'l1' })], { '0xSellerAddr': 600_000n });
    w.deps.sx.readDeal = async () => ({ state: 'Active', released: 600_000n });
    w.deps.b2b = { port: f.port, decimals: 6, sink: f.sink };
    await publicPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual(['collect 0xSellerAddr 600000']);
    expect(w.rows).toEqual([]);
    expect(f.withdrawals.map((r) => [r.party, r.purpose, r.dealId, r.destination, r.gross, r.collectRef])).toEqual([
      ['SUPPLIER', 'B2B_SUPPLIER', 'purchase', ctx.supplierWallet, '500000', '0xtx1:0#b2b:p1'],
      ['SELLER', 'PUBLIC_PAYOUT', 'd1', SELLER_WALLET, '100000', '0xtx1:0'],
    ]);
    // The sale's own history (read by its end buyer) names no amount of the split.
    expect(w.audits.map((a) => a.type)).not.toContain('PUBLIC_PAYOUT_QUEUED');
  });

  it('collects nothing while the escrow released more than the database recorded', async () => {
    const f = fakeSplitPort(ctx);
    const w = world([key({ b2b_link_id: 'l1' })], { '0xSellerAddr': 1_000_000n });
    w.deps.sx.readDeal = async () => ({ state: 'Active', released: 1_000_000n });
    w.deps.b2b = { port: f.port, decimals: 6, sink: f.sink };
    await publicPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual([]);
  });
});
```

Run: `cd services/deal-engine && npx jest src/rails/public-payouts.test.ts`
Expected: FAIL (type errors: `b2b_link_id`, `released`, `b2b`).

- [ ] **Step 2: Implement it in the public crypto pass**

In `services/deal-engine/src/rails/public-payouts.ts`:

1. Imports: `import { allocate, collectDecision, releasedInDb, type B2bSplitPort } from '../b2b/split';` and `import { publicTraderWriter, supplierRedemptions, supplierWriter, type TxSink } from '../b2b/writers';`.

2. `PublicDealKey`: add `/** The sale's back-to-back link (b2b/), when it has an active or closed one. */ b2b_link_id?: string | null;`.

3. `PublicPayoutDeps`: change `sx.readDeal(id: string): Promise<{ state: string }>` to `Promise<{ state: string; released?: bigint }>` and add:

```ts
  /** A back-to-back sale's split (b2b/split.ts): its seller's tranches are shared with the supplier. */
  b2b?: { port: B2bSplitPort; decimals: number; sink?: TxSink };
```

4. In `publicPayoutsTick`, replace `const onChain = head.escrow_contract_id ? (await sx.readDeal(head.escrow_contract_id)).state : null;` with:

```ts
      const onChainDeal = head.escrow_contract_id ? await sx.readDeal(head.escrow_contract_id) : null;
      const onChain = onChainDeal?.state ?? null;
      const b2b = deps.b2b && head.b2b_link_id ? deps.b2b : null;
```

5. Right after `recordCollected` is defined, add:

```ts
      // A back-to-back sale (b2b/): each collection from the trader's address is split, the supplier first. Nothing
      // about it goes into the sale's own history: its end buyer reads that, and the split tells the supplier's price.
      const recordSplit = async (p: (typeof parties)[number]): Promise<number> => {
        let unrecorded = 0;
        let ctx = await b2b!.port.context(dealId, b2b!.decimals);
        if (!ctx) return 0;
        const wallet = head.seller_payout_wallet ?? null;
        const known = new Set([...(await repo.publicCollectRefs(dealId)), ...ctx.splitRefs]);
        for (const t of (await hw.collectedFrom(p.address)).filter((x) => !known.has(x.ref) && x.amount > 0n)) {
          if (!wallet || !chain) { unrecorded++; continue; }
          const plan = allocate(t.amount, ctx.due);
          const traderRed = plan.trader > 0n ? await deps.redemption(chain, wallet, plan.trader, t.ref) : null;
          const redemptions = await supplierRedemptions(ctx, t, deps.redemption);
          try {
            const out = await b2b!.port.split(dealId, t, {
              ...publicTraderWriter({
                traderId: p.key.subject_id, saleDealId: dealId, t, hotWallet: hw.address, chain, wallet, nowMs: now(),
                milestoneSeq: head.released_seq ?? null, redemption: traderRed ? { amount: plan.trader, value: traderRed } : null,
              }, b2b!.sink),
              supplier: supplierWriter(ctx, t, { decimals: b2b!.decimals, hotWallet: hw.address, nowMs: now(), redemptions, wireProblem: null }, b2b!.sink),
            });
            if (out) {
              queued += out.paid.length + (out.trader > 0n ? 1 : 0);
              await repo.recordAudit(null, 'system', 'B2B_SPLIT', {
                saleDealId: dealId, collectTx: t.tx, gross: t.amount.toString(), supplierRows: out.paid.length, trader: out.trader.toString(),
              });
            }
          } catch (e) {
            once(`split:${t.ref}`, () => log('public payout: a back-to-back split did not go through; retried next pass', { dealId, ref: t.ref, error: String(e) }));
            unrecorded++;
          }
          ctx = (await b2b!.port.context(dealId, b2b!.decimals)) ?? ctx;
        }
        return unrecorded;
      };
      const recordFor = (p: (typeof parties)[number]) => (b2b && p.party === 'SELLER' ? recordSplit(p) : recordCollected(p));
```

and replace both calls `recordCollected(p)` below (the initial loop and after `hw.collect`) with `recordFor(p)`.

6. After `const moves = planPublicMoves(...)` add:

```ts
      // How much of the trader's address may be collected now (b2b/split.ts collectDecision).
      let sellerCap: bigint | null = null;
      if (b2b && seller) {
        const ctx = await b2b.port.context(dealId, b2b.decimals);
        if (ctx) {
          const decision = collectDecision({
            balance: balances.get(seller.address)!, due: ctx.due,
            releasedOnChain: BigInt(onChainDeal?.released ?? 0n), releasedInDb: releasedInDb(ctx.sale),
          });
          if (decision.hold) once(`b2b:${dealId}:${decision.hold}`, () => log(`public payout: back-to-back sale held (${decision.hold})`, { dealId }));
          sellerCap = decision.collect;
        } else sellerCap = 0n;
      }
```

and at the top of `for (const m of moves) {` insert:

```ts
        if (m.party === 'SELLER' && sellerCap !== null) {
          if (sellerCap === 0n) continue;
          m.gross = sellerCap;
        }
```

Run: `npx jest src/rails/public-payouts.test.ts`
Expected: PASS (old cases unchanged: no `b2b` in their deps).

- [ ] **Step 3: Write the failing public-fiat test**

Append to `services/deal-engine/src/fiat/payouts.test.ts` (add `import { fakeSplitPort } from '../b2b/fake-port';`):

```ts
describe('a public fiat back-to-back sale in the fiat payout pass', () => {
  it("orders one wire to the supplier and one to the trader out of one collection", async () => {
    const f = fakeSplitPort({
      linkId: 'l1', saleDealId: 'd1', purchaseDealId: 'purchase', supplierId: 'supplier', channel: 'WIRE',
      supplierWallet: null, supplierChain: null, supplierBankAccountId: 'acc-supplier', currency: 'EUR', bankId: 'bank-delubac',
      sale: { total: 1_000_000_000n, milestones: [{ seq: 1, pct: 100, state: 'RELEASED' }] },
      due: [{ id: 'p1', seq: 1, amount: 850_000_000n }], splitRefs: [],
    });
    const w = world([key({ b2b_link_id: 'l1' }), buyerKey({ b2b_link_id: 'l1' })], { '0xSellerAddr': 1_000_000_000n });
    w.accounts.set('acc-supplier', { id: 'acc-supplier', userId: 'supplier', currency: 'EUR', verifiedAt: new Date('2026-10-01') });
    const cur = (await w.deps.forCurrency('EUR'))!;
    w.deps.forCurrency = async () => ({ ...cur, sx: { ...cur.sx, readDeal: async () => ({ state: 'Active', released: 1_000_000_000n }) } });
    w.deps.b2b = { port: f.port, sink: f.sink };
    await fiatPayoutsTick(w.deps);
    expect(collects(w.calls)).toEqual(['collect 0xSellerAddr 1000000000']);
    expect(w.rows).toEqual([]);
    expect(f.wires.map((o) => [o.dealId, o.party, o.userId, o.bankAccountId, o.gross, o.status, o.collectRef])).toEqual([
      ['purchase', 'SUPPLIER', 'supplier', 'acc-supplier', '850000000', 'QUEUED', '0xtx1:0#b2b:p1'],
      ['d1', 'SELLER', 'u-seller', SELLER_ACCOUNT, '150000000', 'QUEUED', '0xtx1:0'],
    ]);
  });
});
```

Run: `npx jest src/fiat/payouts.test.ts`
Expected: FAIL (type errors: `b2b_link_id`, `b2b`, `released`).

- [ ] **Step 4: Implement it in the fiat pass**

In `services/deal-engine/src/fiat/payouts.ts`:

1. Imports: `import { collectDecision, releasedInDb, type B2bSplitPort } from '../b2b/split';` and `import { supplierWriter, wireTraderWriter, type TxSink } from '../b2b/writers';`. `b2b/writers.ts` imports `SYSTEM_SENT` from this file and this file now imports the writers: both use the other's exports only inside functions, which CommonJS resolves at call time. Keep it that way (no top-level use of an import from the other module).

2. `FiatPayoutDeps`: widen `forCurrency(...).sx.readDeal` to `Promise<{ state: string; released?: bigint }>` and add `/** A back-to-back sale's split (b2b/split.ts). */ b2b?: { port: B2bSplitPort; sink?: TxSink };`.

3. In `fiatPayoutsTick`: replace `const onChain = head.escrow_contract_id ? (await sx.readDeal(head.escrow_contract_id)).state : null;` with

```ts
      const onChainDeal = head.escrow_contract_id ? await sx.readDeal(head.escrow_contract_id) : null;
      const onChain = onChainDeal?.state ?? null;
      const b2b = deps.b2b && head.b2b_link_id ? deps.b2b : null;
```

4. After `recordCollected` add:

```ts
      // A back-to-back sale (b2b/): each collection from the trader's address becomes the supplier's wire order(s)
      // and the trader's, in one transaction. The supplier's account is checked as any stamped account: a problem
      // holds their order (fiat/runtime.ts requeues it once the account can be paid).
      const recordSplit = async (p: (typeof parties)[number]): Promise<number> => {
        let unrecorded = 0;
        let ctx = await b2b!.port.context(dealId, decimals);
        if (!ctx) return 0;
        const known = new Set([...(await repo.wireCollectRefs(dealId)), ...ctx.splitRefs]);
        const stamped = head.seller_bank_account_id ?? null;
        for (const t of (await hw.collectedFrom(p.address)).filter((x) => !known.has(x.ref) && x.amount > 0n)) {
          if (!stamped || !head.bank_id) { unrecorded++; continue; }
          const traderProblem = await stampedProblem(stamped, p.key.subject_id);
          const supplierProblem = ctx.supplierBankAccountId
            ? accountProblem(await repo.getBankAccount(ctx.supplierBankAccountId), ctx.supplierId, currency) : 'MISSING';
          try {
            const out = await b2b!.port.split(dealId, t, {
              ...wireTraderWriter({
                traderId: p.key.subject_id, saleDealId: dealId, t, bankId: head.bank_id, currency, bankAccountId: stamped,
                decimals, problem: traderProblem, milestoneSeq: head.released_seq ?? null,
              }, b2b!.sink),
              supplier: supplierWriter(ctx, t, { decimals, hotWallet: hw.address, nowMs: Date.now(), redemptions: new Map(), wireProblem: supplierProblem }, b2b!.sink),
            });
            if (out) {
              queued += out.paid.length + (out.trader > 0n ? 1 : 0);
              await repo.recordAudit(null, 'system', 'B2B_SPLIT', {
                saleDealId: dealId, collectTx: t.tx, gross: t.amount.toString(), supplierRows: out.paid.length, trader: out.trader.toString(),
              });
            }
          } catch (e) {
            once(`split:${t.ref}`, () => log('fiat payout: a back-to-back split did not go through; retried next pass', { dealId, ref: t.ref, error: String(e) }));
            unrecorded++;
          }
          ctx = (await b2b!.port.context(dealId, decimals)) ?? ctx;
        }
        return unrecorded;
      };
      const recordFor = (p: (typeof parties)[number]) => (b2b && p.party === 'SELLER' ? recordSplit(p) : recordCollected(p));
```

and replace both `recordCollected(p)` calls below with `recordFor(p)`.

5. After `const moves = planFiatMoves(...)` add the same cap as the crypto pass:

```ts
      let sellerCap: bigint | null = null;
      if (b2b && seller) {
        const ctx = await b2b.port.context(dealId, decimals);
        if (ctx) {
          const decision = collectDecision({
            balance: balances.get(seller.address)!, due: ctx.due,
            releasedOnChain: BigInt(onChainDeal?.released ?? 0n), releasedInDb: releasedInDb(ctx.sale),
          });
          if (decision.hold) once(`b2b:${dealId}:${decision.hold}`, () => log(`fiat payout: back-to-back sale held (${decision.hold})`, { dealId }));
          sellerCap = decision.collect;
        } else sellerCap = 0n;
      }
```

and at the top of `for (const m of moves) {`:

```ts
        if (m.party === 'SELLER' && sellerCap !== null) {
          if (sellerCap === 0n) continue;
          m.gross = sellerCap;
        }
```

Run: `npx jest src/fiat/payouts.test.ts src/rails/public-payouts.test.ts`
Expected: PASS.

- [ ] **Step 5: Wire the live split into both passes**

1. `services/deal-engine/src/rails/runtime.ts` `publicPayoutDeps` (returned object): add

```ts
    // A public back-to-back sale's split (b2b/): the repository's context and transaction, the token's decimals.
    b2b: { port: { context: (id, dec) => repo.b2bSplitContext(id, dec), split: (id, t, w) => repo.splitCollection(id, t, w) }, decimals },
```

`publicPayoutDeps` does not have `decimals` today: add a `decimals: number` parameter (`publicPayoutDeps(repo, sx, log, decimals)`) and pass `decimals` at both call sites (`railsTick`, and the Task 7 `redemption:` line, which may pass `decimals` too). Find them with `grep -n "publicPayoutDeps(" src -r`.

2. `services/deal-engine/src/fiat/runtime.ts` `fiatPayoutDeps` (l.103): add to the returned object

```ts
    b2b: { port: { context: (id, dec) => repo.b2bSplitContext(id, dec), split: (id, t, w) => repo.splitCollection(id, t, w) } },
```

- [ ] **Step 6: The chain's reserve counts the supplier's payout of a public sale**

In `services/deal-engine/src/deal.repository.ts` `publicReserveRows`, the `public_rows` subquery: replace

```sql
        COALESCE((SELECT SUM(w.gross::numeric) FROM securex_withdrawals w
          WHERE w.deal_id = d.id AND w.purpose IN ('PUBLIC_PAYOUT', 'PUBLIC_REFUND')
            AND w.status <> 'FAILED'), 0)::text AS public_rows
```

with

```sql
        (COALESCE((SELECT SUM(w.gross::numeric) FROM securex_withdrawals w
          WHERE w.deal_id = d.id AND w.purpose IN ('PUBLIC_PAYOUT', 'PUBLIC_REFUND')
            AND w.status <> 'FAILED'), 0)
         + COALESCE((SELECT SUM(w.gross::numeric) FROM securex_withdrawals w
          JOIN b2b_supplier_payouts p ON p.ref = w.id::text
          WHERE p.sale_deal_id = d.id AND w.purpose = 'B2B_SUPPLIER' AND w.status <> 'FAILED'), 0))::text AS public_rows
```

and add to the method's comment: "A back-to-back sale's supplier payouts (b2b/) sit on the purchase deal but come out of this deal's funding: counted here through their payout rows."

- [ ] **Step 7: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest src/rails src/fiat src/b2b src/accounts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add services/deal-engine/src/rails/public-payouts.ts services/deal-engine/src/rails/public-payouts.test.ts \
  services/deal-engine/src/fiat/payouts.ts services/deal-engine/src/fiat/payouts.test.ts \
  services/deal-engine/src/rails/runtime.ts services/deal-engine/src/fiat/runtime.ts services/deal-engine/src/deal.repository.ts
git commit -m "The public crypto and public fiat payout passes split a back-to-back sale's collections, the supplier's wallet payout or wire order first and the trader's the rest, and collect nothing while the escrow is ahead of the database"
```

---

### Task 9: Erasing the purchase, and the compliance record of a pair

**Files:**
- Create: `services/deal-engine/src/b2b/eraser.ts`, `services/deal-engine/src/b2b/eraser.test.ts`
- Modify: `services/deal-engine/src/rails/eraser.ts`, `services/deal-engine/src/rails/eraser.test.ts`, `services/deal-engine/src/inspections/order-machine.test.ts` (rename only)
- Modify: `services/deal-engine/src/deal.repository.ts` (`eraseDeal` l.3606-3684, `inspectionsAndTopUpsOf` l.3822-3830, `closedUnerasedSecurexDeals` l.3833-3845; new `closedUnerasedPurchaseDeals`, `unsentWireOrderCount`; `b2bLinkRead` payouts gain `ref`, `paidAt`)
- Modify: `services/deal-engine/src/b2b/view.ts` (`LinkRead.payouts` optional `ref`, `paidAt`)
- Modify: `services/deal-engine/src/rails/runtime.ts` (`eraseTick` l.206-240)
- Modify: `services/deal-engine/src/compliance/record.ts` (`complianceSnapshot` l.59-130)

**Interfaces:**
- Consumes: `recordCompliance`, `forgetDeal`, `ERASE_AFTER_MS` (`src/rails/runtime.ts`), `b2bLinkRead` (Task 4).
- Produces (`src/rails/eraser.ts`): `interface OwedBeforeErase { orders; topUps; supplierPayouts?: Array<{ status: string }> }` (was `InspectionsAndTopUps`); `owedBeforeErase(x): string | null` (was `owedOnInspectionsOrTopUps`); `EraserDeps.owedBeforeErase(dealId)` (was `inspectionsAndTopUps`).
- Produces (`src/b2b/eraser.ts`): `interface PurchaseEraserDeps { candidates(): Promise<Array<{ id: string; closedAt: Date }>>; owedBeforeErase(dealId): Promise<OwedBeforeErase>; pendingWithdrawals(dealId): Promise<number>; unsentWireOrders(dealId): Promise<number>; erase(dealId): Promise<void>; graceMs: number; now?: () => number; log?: (msg: string, detail?: unknown) => void }`; `eraseClosedPurchases(d): Promise<{ erased: number }>`.
- Produces (repo): `owedBeforeEraseOf(dealId)` (was `inspectionsAndTopUpsOf`, now with `supplierPayouts`); `closedUnerasedPurchaseDeals(): Promise<Array<{ id: string; updatedAt: Date }>>`; `unsentWireOrderCount(dealId): Promise<number>`.

- [ ] **Step 1: Rename the eraser's guard**

Run from `services/deal-engine` (Git Bash):

```bash
sed -i 's/owedOnInspectionsOrTopUps/owedBeforeErase/g; s/InspectionsAndTopUps/OwedBeforeErase/g; s/inspectionsAndTopUps/owedBeforeErase/g' \
  src/rails/eraser.ts src/rails/eraser.test.ts src/inspections/order-machine.test.ts src/deal.repository.ts src/rails/runtime.ts
grep -rn "owedOnInspectionsOrTopUps\|InspectionsAndTopUps\|inspectionsAndTopUps" src || echo "renamed everywhere"
```

Expected: `renamed everywhere`. (`repo.inspectionsAndTopUpsOf` is now `repo.owedBeforeEraseOf`; in `rails/eraser.ts` the deps field `d.owedBeforeErase(...)` and the function `owedBeforeErase(...)` sit side by side.)

Run: `npx tsc --noEmit -p . && npx jest src/rails/eraser.test.ts src/inspections/order-machine.test.ts`
Expected: PASS.

- [ ] **Step 2: A supplier payout still due keeps a deal (test first)**

Append to `services/deal-engine/src/rails/eraser.test.ts`:

```ts
describe('a back-to-back supplier payout still due', () => {
  it('keeps either deal of the pair from being erased', () => {
    expect(owedBeforeErase({ orders: [], topUps: [], supplierPayouts: [{ status: 'PAID' }, { status: 'DUE' }] }))
      .toBe('a back-to-back supplier payout is still due');
    expect(owedBeforeErase({ orders: [], topUps: [], supplierPayouts: [{ status: 'PAID' }] })).toBeNull();
    expect(owedBeforeErase({ orders: [], topUps: [] })).toBeNull();
  });
});
```

Run: `npx jest src/rails/eraser.test.ts`
Expected: FAIL.

In `services/deal-engine/src/rails/eraser.ts`: add to `OwedBeforeErase`

```ts
  /** The deal's back-to-back supplier payouts, from either side of the pair (b2b/): one still DUE is money owed. */
  supplierPayouts?: Array<{ status: string }>;
```

and make the first line of `owedBeforeErase`:

```ts
  if (x.supplierPayouts?.some((p) => p.status === 'DUE')) return 'a back-to-back supplier payout is still due';
```

Update its doc comment: "Why the deal must wait on its inspections, top-ups or back-to-back supplier payouts, or null...". Also update the module's top comment list: "...nothing is owed on its inspections, guaranty-fund top-ups or back-to-back supplier payouts...".

Run: `npx jest src/rails/eraser.test.ts`
Expected: PASS.

- [ ] **Step 3: Write the failing purchase-eraser tests**

Create `services/deal-engine/src/b2b/eraser.test.ts`:

```ts
import { eraseClosedPurchases, type PurchaseEraserDeps } from './eraser';

function world(over: Partial<{ closedAgoMs: number; due: boolean; pending: number; unsent: number; eraseFails: boolean }> = {}) {
  const erased: string[] = [];
  const logs: string[] = [];
  const NOW = 1_800_000_000_000;
  const d: PurchaseEraserDeps = {
    candidates: async () => [{ id: 'purchase', closedAt: new Date(NOW - (over.closedAgoMs ?? 600_000)) }],
    owedBeforeErase: async () => ({ orders: [], topUps: [], supplierPayouts: [{ status: over.due ? 'DUE' : 'PAID' }] }),
    pendingWithdrawals: async () => over.pending ?? 0,
    unsentWireOrders: async () => over.unsent ?? 0,
    erase: async (id) => { if (over.eraseFails) throw new Error('compliance record could not be kept'); erased.push(id); },
    graceMs: 300_000,
    now: () => NOW,
    log: (m) => { logs.push(m); },
  };
  return { d, erased, logs };
}

describe('erasing a closed purchase deal (no escrow: nothing read on chain)', () => {
  it('erases it once the grace has passed and nothing is owed or moving', async () => {
    const w = world();
    expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 1 });
    expect(w.erased).toEqual(['purchase']);
  });
  it('waits within the grace, while a supplier payout is due, a supplier withdrawal runs, or a supplier wire is not sent', async () => {
    for (const over of [{ closedAgoMs: 10_000 }, { due: true }, { pending: 1 }, { unsent: 1 }]) {
      const w = world(over);
      expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
      expect(w.erased).toEqual([]);
    }
  });
  it('keeps going when the erase fails, and says so', async () => {
    const w = world({ eraseFails: true });
    expect(await eraseClosedPurchases(w.d)).toEqual({ erased: 0 });
    expect(w.logs.some((l) => l.includes('erase failed'))).toBe(true);
  });
});
```

Run: `npx jest src/b2b/eraser.test.ts`
Expected: FAIL (`Cannot find module './eraser'`).

- [ ] **Step 4: Implement the purchase eraser**

Create `services/deal-engine/src/b2b/eraser.ts`:

```ts
import { owedBeforeErase, type OwedBeforeErase } from '../rails/eraser';

/**
 * Erasing a closed purchase deal (spec §5). A purchase has no escrow, so nothing is read or attested on chain: it
 * goes once it is COMPLETED, REFUNDED or CANCELLED, the grace has passed, no supplier payout of it is DUE, no
 * supplier withdrawal of it is still running, and every supplier wire order of it is sent (those stay with the bank's
 * records). The `erase` callback keeps the compliance record first, then erases (rails/runtime.ts).
 */
export interface PurchaseEraserDeps {
  candidates(): Promise<Array<{ id: string; closedAt: Date }>>;
  owedBeforeErase(dealId: string): Promise<OwedBeforeErase>;
  pendingWithdrawals(dealId: string): Promise<number>;
  unsentWireOrders(dealId: string): Promise<number>;
  erase(dealId: string): Promise<void>;
  graceMs: number;
  now?: () => number;
  log?: (msg: string, detail?: unknown) => void;
}

/** The last reason logged for each purchase, so a waiting deal is told once per reason, not every pass. */
const told = new Map<string, string>();

export async function eraseClosedPurchases(d: PurchaseEraserDeps): Promise<{ erased: number }> {
  const log = d.log ?? (() => {});
  const now = d.now ?? (() => Date.now());
  let erased = 0;
  const waits = (id: string, why: string) => {
    if (told.get(id) === why) return;
    told.set(id, why);
    log(`purchase ${id}: not erased yet: ${why}`);
  };
  for (const c of await d.candidates()) {
    try {
      if (now() - c.closedAt.getTime() < d.graceMs) { waits(c.id, 'within the grace period'); continue; }
      const owed = owedBeforeErase(await d.owedBeforeErase(c.id));
      if (owed) { waits(c.id, owed); continue; }
      if ((await d.pendingWithdrawals(c.id)) > 0) { waits(c.id, 'a supplier withdrawal is still running'); continue; }
      if ((await d.unsentWireOrders(c.id)) > 0) { waits(c.id, 'a supplier wire order is not sent yet'); continue; }
      await d.erase(c.id);
      told.delete(c.id);
      erased++;
      log(`purchase ${c.id}: erased`);
    } catch (e) {
      log(`purchase ${c.id}: erase failed, will retry`, String(e));
    }
  }
  return { erased };
}
```

Run: `npx jest src/b2b/eraser.test.ts`
Expected: PASS.

- [ ] **Step 5: Repository: reads for the erasers, and eraseDeal**

In `services/deal-engine/src/deal.repository.ts`:

1. `owedBeforeEraseOf` (renamed in Step 1): add the supplier payouts of either side:

```ts
  /** What the erasers wait on (rails/eraser.ts owedBeforeErase): inspection orders, top-ups, back-to-back supplier payouts. None is sealed. */
  async owedBeforeEraseOf(dealId: string) {
    const o = schema.inspectionOrders;
    const p = schema.b2bSupplierPayouts;
    const [orders, topUps, supplierPayouts] = await Promise.all([
      db.select({ status: o.status, refundDue: o.refundDue, refundPaidAt: o.refundPaidAt }).from(o).where(eq(o.dealId, dealId)),
      db.select({ status: schema.fundTopUps.status }).from(schema.fundTopUps).where(eq(schema.fundTopUps.dealId, dealId)),
      db.select({ status: p.status }).from(p).where(or(eq(p.saleDealId, dealId), eq(p.purchaseDealId, dealId))),
    ]);
    return { orders, topUps, supplierPayouts };
  }
```

2. `closedUnerasedSecurexDeals`: add to its `and(...)` the condition

```ts
        // A purchase deal has no escrow to read: b2b/eraser.ts erases it on its own path.
        sql`${schema.deals.b2bRole} IS DISTINCT FROM 'PURCHASE'`,
```

3. New methods next to it:

```ts
  /** Closed purchase deals not yet erased (b2b/eraser.ts): completed, refunded or cancelled. */
  async closedUnerasedPurchaseDeals() {
    return db.select({ id: schema.deals.id, updatedAt: schema.deals.updatedAt }).from(schema.deals)
      .where(and(
        eq(schema.deals.b2bRole, 'PURCHASE'),
        isNull(schema.deals.erasedAt),
        inArray(schema.deals.state, ['COMPLETED', 'REFUNDED', 'CANCELLED']),
      ));
  }

  /** A deal's wire orders the bank has not sent yet (queued, held or returned). */
  async unsentWireOrderCount(dealId: string): Promise<number> {
    const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(schema.fiatWireOrders)
      .where(and(eq(schema.fiatWireOrders.dealId, dealId), sql`${schema.fiatWireOrders.status} <> 'SENT'`));
    return n;
  }
```

4. `eraseDeal`, inside the transaction: replace

```ts
      const owed = owedBeforeErase({ orders, topUps });
```

with

```ts
      const sp = schema.b2bSupplierPayouts;
      const supplierPayouts = await tx.select({ status: sp.status }).from(sp)
        .where(or(eq(sp.saleDealId, dealId), eq(sp.purchaseDealId, dealId)));
      const owed = owedBeforeErase({ orders, topUps, supplierPayouts });
```

and before `await tx.delete(schema.milestones)...` add:

```ts
      // The pair goes with whichever of its deals is erased first (spec §5): a kept public sale keeps its
      // b2b_fee_bps and loses its link once the purchase is erased.
      await tx.delete(sp).where(or(eq(sp.saleDealId, dealId), eq(sp.purchaseDealId, dealId)));
      await tx.delete(schema.dealLinks).where(or(eq(schema.dealLinks.saleDealId, dealId), eq(schema.dealLinks.purchaseDealId, dealId)));
```

5. `b2bLinkRead`: map payouts as `payouts.map((p) => ({ seq: p.seq, amount: p.amount, status: p.status, channel: p.channel, ref: p.ref, paidAt: p.paidAt }))`, and in `src/b2b/view.ts` `LinkRead.payouts` add `ref?: string | null; paidAt?: Date | null;`.

Run: `npx tsc --noEmit -p . && npx jest src/deal.repository.guards.test.ts src/rails/eraser.test.ts`
Expected: PASS.

- [ ] **Step 6: Run the purchase eraser, and keep the pair in the compliance record**

1. `services/deal-engine/src/rails/runtime.ts` `eraseTick`: after `if (r.erased) log('erase pass', r);` add:

```ts
  // A purchase deal of a back-to-back pair has no escrow: its own path, same compliance rule (b2b/eraser.ts).
  const p = await eraseClosedPurchases({
    candidates: async () => (await repo.closedUnerasedPurchaseDeals()).map((x) => ({ id: x.id, closedAt: x.updatedAt })),
    owedBeforeErase: (id) => repo.owedBeforeEraseOf(id),
    pendingWithdrawals: (id) => repo.pendingWithdrawalCount(id),
    unsentWireOrders: (id) => repo.unsentWireOrderCount(id),
    erase: async (id) => {
      if (!(await recordCompliance(repo, id))) throw new Error('compliance record could not be kept: not erasing');
      await repo.eraseDeal(id);
      await forgetDeal(id);
    },
    graceMs: ERASE_AFTER_MS,
    log,
  });
  if (p.erased) log('purchase erase pass', p);
```

Import `eraseClosedPurchases` from `../b2b/eraser`.

2. `services/deal-engine/src/compliance/record.ts` `complianceSnapshot`: after `const milestones = await repo.listMilestones(dealId);` add `const pair = deal.b2bRole ? await repo.b2bLinkRead(dealId) : null;` and in the returned object, after `goods: {...},`:

```ts
    // A back-to-back pair (b2b/): which side this deal is, its other deal, how the supplier was paid, and each
    // supplier payout. The purchase is erased when it closes, so this is where who was paid what is kept.
    backToBack: deal.b2bRole ? {
      role: deal.b2bRole,
      saleDealId: pair?.link.saleDealId ?? null, purchaseDealId: pair?.link.purchaseDealId ?? null,
      traderId: pair?.link.traderId ?? null, supplierChannel: pair?.link.supplierChannel ?? null,
      supplierPayouts: (pair?.payouts ?? []).map((p) => ({ seq: p.seq, amount: money(p.amount), channel: p.channel, status: p.status, ref: p.ref ?? null, paidAt: p.paidAt ?? null })),
    } : null,
```

- [ ] **Step 7: Verify**

Run: `cd services/deal-engine && npx tsc --noEmit -p . && npx jest`
Expected: the whole suite PASSES.

- [ ] **Step 8: Commit**

```bash
git add services/deal-engine/src/b2b/eraser.ts services/deal-engine/src/b2b/eraser.test.ts services/deal-engine/src/b2b/view.ts \
  services/deal-engine/src/rails/eraser.ts services/deal-engine/src/rails/eraser.test.ts services/deal-engine/src/inspections/order-machine.test.ts \
  services/deal-engine/src/deal.repository.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/compliance/record.ts
git commit -m "A closed purchase deal is erased on its own path once nothing is owed to or moving for its supplier, its compliance record keeps the pair and the supplier payouts, and erasing either deal removes the link"
```

---
### Task 10: The app's types, the admin trader switch and fee, and every new word

**Files:**
- Modify: `apps/web/src/api.ts` (`MyProfile` l.28-36, `AdminFees` l.38-43, `FeeKey` l.44, account entry `kind` l.413, `Deal` l.539-599, client methods near `acceptDeal` l.1397)
- Create: `apps/web/src/b2b-money.ts`
- Modify: `apps/web/src/AdminUser.tsx`, `apps/web/src/Admin.tsx` (`Fees` l.252-320)
- Modify: `apps/web/src/locales/{en,fr,zh,uk,ru}.json`
- Modify: `services/deal-engine/src/server.ts` (`profileOf` l.4220-4237: `trader`)

**Interfaces:**
- Consumes: `b2bRefusal` (Task 1), `api.setPersonTrader` (Task 1), the server views of Tasks 2-5.
- Produces (`api.ts`): types `SaleStatus`, `B2bMargin`, `B2bPayout`, `B2bSaleView`, `B2bPurchaseView`; `Deal.b2bFeeBps?`, `Deal.b2bFeeAmount?`, `Deal.b2bRole?`, `Deal.backToBack?`, `Deal.b2b?`; `MyProfile.trader?`; `AdminFees.b2bFeeBps`; `FeeKey` includes `'b2bFeeBps'`; methods `createPurchase(saleId, b)`, `updatePurchase(saleId, amounts)`, `forwardDocument(purchaseId, docId)`, `acceptPurchase(id, b)`.
- Produces (`b2b-money.ts`): `cents(v: string): bigint | null`, `centsText(c: bigint): string`, `saleTranchesCents(total: string, ms: Array<{ seq: number; pct: number }>): Map<number, bigint>`.
- Produces (locales): keys `b2b.pill`, `b2b.feeLine`, `b2b.sale.*`, `b2b.purchase.*`, `b2b.accept.*`, `b2b.forward.*`, `adminUser.trader*`, `adminUser.makeTrader*`, `adminUser.removeTrader*`, `admin.fees.b2b`, `admin.fees.b2bHint`, `account.kind.B2B_SUPPLIER`, `milestoneState.PAID`, `milestoneState.REFUNDED`.

- [ ] **Step 1: The profile says whether I am a trader**

In `services/deal-engine/src/server.ts` `profileOf`, after `mode: c.mode, rails: c.rails, bankAccounts,` add:

```ts
    // A trader buys for the sales proposed to them (b2b/): the sale page offers "Buy for this sale".
    trader: c.trader,
```

Run: `cd services/deal-engine && npx tsc --noEmit -p .`
Expected: no errors.

- [ ] **Step 2: The client's types and calls**

In `apps/web/src/api.ts`:

1. `MyProfile`: add `/** SettlX made this account a trader: it can buy for the sales proposed to it. */ trader?: boolean;`.
2. `AdminFees`: add `b2bFeeBps: number;` beside the deal fees; `FeeKey` becomes `'dealFeeSecureBps' | 'dealFeePublicBps' | 'b2bFeeBps'`.
3. The account entry `kind` union (l.413): add `| 'B2B_SUPPLIER'`.
4. Before `export interface Deal {` add:

```ts
// ---- Back-to-back deals (services/deal-engine/src/b2b/view.ts)
export type SaleStatus = 'WAITING' | 'RELEASED' | 'PAID' | 'REFUNDED';
/** Per milestone, money as the server prints it: what the sale pays, what the trader pays, the difference. */
export interface B2bMargin { seq: number; sale: string; purchase: string; margin: string }
export interface B2bPayout { seq: number; amount: string; status: 'DUE' | 'PAID'; channel: 'ACCOUNT' | 'WALLET' | 'WIRE' }
/** The trader's (and SettlX's) view of a sale's purchase. */
export interface B2bSaleView {
  side: 'SALE'; purchaseDealId: string; purchaseState: string; linkState: string;
  supplierChannel: 'ACCOUNT' | 'WALLET' | 'WIRE' | null; margins: B2bMargin[]; payouts: B2bPayout[];
}
/** A purchase as its supplier sees it; the trader and SettlX also get the sale's id, state and the margins. */
export interface B2bPurchaseView {
  side: 'PURCHASE'; covered: boolean; requiredChain: string | null; supplierChannel: 'ACCOUNT' | 'WALLET' | 'WIRE' | null;
  milestones: Array<{ seq: number; saleStatus: SaleStatus; inspectionOutcome: 'PASS' | 'FAIL' | 'CONDITIONAL' | null }>;
  payouts: B2bPayout[];
  saleDealId?: string; saleState?: string; margins?: B2bMargin[];
}
```

5. In `interface Deal`, after `feeAmount?: string;`:

```ts
  /** A back-to-back sale: the part of feeBps that is the back-to-back fee, and its amount (`feeAmount` is then the base fee only). */
  b2bFeeBps?: number;
  b2bFeeAmount?: string;
  /** 'SALE' on a back-to-back sale, 'PURCHASE' on a purchase deal. */
  b2bRole?: 'SALE' | 'PURCHASE' | null;
  /** The end buyer is told their sale is back-to-back; the other side of the pair stays hidden from them. */
  backToBack?: boolean;
  b2b?: B2bSaleView | B2bPurchaseView;
```

6. Next to `acceptDeal` (l.1397) add:

```ts
  /** A trader buys for a sale proposed to them: B2B_* refusals, TRADER_REQUIRED, CURRENCY_NOT_OFFERED (mode-refusal.ts b2bRefusal). */
  createPurchase: (saleId: string, b: { supplierId: string; assetDescription?: string; amounts: Array<{ seq: number; amount: string }> }) =>
    req<Deal>('POST', `/v1/deals/${saleId}/purchase`, b),
  /** New amounts for a purchase the supplier sent back to draft. */
  updatePurchase: (saleId: string, amounts: Array<{ seq: number; amount: string }>) => req<Deal>('PUT', `/v1/deals/${saleId}/purchase`, { amounts }),
  forwardDocument: (purchaseId: string, docId: string) => req<DealDocument>('POST', `/v1/deals/${purchaseId}/documents/${docId}/forward`, {}),
  /** The supplier accepts a purchase: no signature, only where they are paid. */
  acceptPurchase: (id: string, b: { sellerBankAccountId?: string; sellerPayoutWallet?: string; chain?: string }) =>
    req<Deal>('POST', `/v1/deals/${id}/accept`, b),
```

- [ ] **Step 3: Money in cents for the purchase form**

Create `apps/web/src/b2b-money.ts`:

```ts
/**
 * The purchase form's arithmetic, in whole cents: amounts are money with at most two decimals (the server's own
 * pattern), so the margin a trader sees as they type is exact, never a float. The server checks again in base units.
 */
const MONEY = /^\d+(\.\d{1,2})?$/;

export function cents(v: string): bigint | null {
  const s = v.trim();
  if (!MONEY.test(s)) return null;
  const [w, f = ''] = s.split('.');
  return BigInt(w) * 100n + BigInt((f + '00').slice(0, 2));
}

export function centsText(c: bigint): string {
  const neg = c < 0n;
  const a = neg ? -c : c;
  return `${neg ? '-' : ''}${a / 100n}.${String(a % 100n).padStart(2, '0')}`;
}

/** Each sale milestone's tranche, as the escrow splits the total: its percentage rounded down, the last one the rest. */
export function saleTranchesCents(total: string, ms: Array<{ seq: number; pct: number }>): Map<number, bigint> {
  const t = cents(String(total).replace(/(\.\d{2})\d+$/, '$1')) ?? 0n;
  const sorted = [...ms].sort((a, b) => a.seq - b.seq);
  const out = new Map<number, bigint>();
  let used = 0n;
  sorted.forEach((m, i) => {
    const share = i < sorted.length - 1 ? (t * BigInt(m.pct)) / 100n : t - used;
    used += share;
    out.set(m.seq, share);
  });
  return out;
}
```

- [ ] **Step 4: The admin trader switch**

In `apps/web/src/AdminUser.tsx`:

1. Imports: `import { b2bRefusal } from './mode-refusal';`.
2. State, after the `verifyErr` state:

```tsx
  // The trader status (b2b/): which way the operator is switching it, and the server's refusal if any.
  const [traderTo, setTraderTo] = useState<boolean | null>(null);
  const [traderBusy, setTraderBusy] = useState(false);
  const [traderErr, setTraderErr] = useState('');
```

3. After `confirmSwitch` add:

```tsx
  const confirmTrader = async () => {
    if (traderTo === null) return;
    setTraderBusy(true); setTraderErr('');
    try {
      setView(await api.setPersonTrader(userId, traderTo));
      setTraderTo(null);
      toast.success(t('adminUser.traderChanged'));
    } catch (e: any) {
      // TRADER_KYC_REQUIRED, TRADER_HAS_OPEN_PAIRS: the app's own words for them.
      setTraderErr(b2bRefusal(e, t) ?? e.message);
    } finally { setTraderBusy(false); }
  };
```

4. In the mode section, inside `{view.mode ? (<> ... </>)`, after the closing `</div>` of the `flex flex-wrap` row, add:

```tsx
              <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
                <div>
                  <span className="label block mb-1">{t('adminUser.traderTitle')}</span>
                  <StatusPill label={view.trader ? t('adminUser.traderOn') : t('adminUser.traderOff')} tone={view.trader ? 'gold' : 'neutral'} />
                </div>
                <button className="btn text-sm ml-auto" onClick={() => { setTraderTo(!view.trader); setTraderErr(''); }}>
                  {view.trader ? t('adminUser.removeTrader') : t('adminUser.makeTrader')}
                </button>
              </div>
```

5. Beside the mode `ConfirmDialog` add:

```tsx
      {traderTo !== null && (
        <ConfirmDialog
          title={traderTo ? t('adminUser.makeTraderTitle') : t('adminUser.removeTraderTitle')}
          message={t(traderTo ? 'adminUser.traderIntro' : 'adminUser.traderRemoveIntro', { name: person.name ?? person.email ?? '' })}
          confirmLabel={t('adminUser.confirm')}
          cancelLabel={t('common.cancel')}
          busy={traderBusy}
          onConfirm={confirmTrader}
          onCancel={() => { setTraderTo(null); setTraderErr(''); }}
        >
          {traderErr && <p className="text-red-600 dark:text-red-400 text-sm">{traderErr}</p>}
        </ConfirmDialog>
      )}
```

- [ ] **Step 5: The back-to-back fee in the fees panel**

In `apps/web/src/Admin.tsx` `Fees`:

1. Initial draft: `useState<Record<FeeKey, string>>({ dealFeeSecureBps: '', dealFeePublicBps: '', b2bFeeBps: '' })`.
2. `adopt`: add `b2bFeeBps: String(f.b2bFeeBps / 100)` to the object passed to `setDraft`.
3. After `{row('dealFeePublicBps', t('admin.fees.public'), t('admin.fees.publicHint'))}` add `{row('b2bFeeBps', t('admin.fees.b2b'), t('admin.fees.b2bHint'))}`.

- [ ] **Step 6: The words, in all five languages**

The locale files are CRLF-terminated and hand-formatted (some objects sit on one line): edit them in place, never by re-serialising the JSON. In each file:
- inside the existing top-level `"b2b"` object (Task 1), before `"refusal"`, add the `pill`, `feeLine`, `sale`, `purchase`, `accept`, `forward` keys below;
- inside `"adminUser"`, after `"modeChanged"`, add the trader keys;
- inside `"admin"` -> `"fees"`, after `"publicHint"`, add `b2b` and `b2bHint`;
- inside `"account"` -> `"kind"`, after `"DEVNET_TOPUP"`, add `B2B_SUPPLIER`;
- inside `"milestoneState"`, after `"RELEASED"`, add `PAID` and `REFUNDED`.

**en.json**

```json
    "pill": "Back-to-back",
    "feeLine": "Back-to-back fee",
    "sale": {
      "title": "Back-to-back",
      "buy": "Buy for this sale",
      "buyHint": "Create a private purchase from your supplier, with one amount per milestone. Your supplier is paid from this sale's escrow as each milestone is released; your buyer never learns who they are.",
      "supplier": "Supplier",
      "pickSupplier": "Choose a supplier",
      "assetDescription": "What you buy (optional)",
      "milestone": "Milestone",
      "salePays": "Sale pays",
      "amount": "You pay",
      "margin": "Your margin",
      "create": "Create the purchase",
      "created": "Purchase created. Submit it to your supplier from its page.",
      "purchase": "Purchase",
      "open": "Open the purchase",
      "edit": "Change the amounts",
      "save": "Save the amounts",
      "payouts": "Supplier payouts",
      "noPayouts": "Nothing paid to the supplier yet.",
      "acceptAfter": "You can accept this sale once your supplier has accepted the purchase."
    },
    "purchase": {
      "title": "Purchase for a sale",
      "covered": "Covered in escrow",
      "notCovered": "Not covered yet",
      "paidWhen": "You are paid when the matching sale milestone is released.",
      "saleStatus": "Sale",
      "inspection": "Inspection",
      "paidTo": "You are paid",
      "channel": { "ACCOUNT": "to your SecureX account", "WALLET": "to your wallet", "WIRE": "by wire to your bank account" },
      "status": { "WAITING": "Waiting", "RELEASED": "Released, payment due", "PAID": "Paid", "REFUNDED": "Refunded" },
      "outcome": { "PASS": "Passed", "FAIL": "Failed", "CONDITIONAL": "Conditional" },
      "openSale": "Open the sale",
      "resolve": "Close the dispute",
      "resolved": "Dispute closed."
    },
    "accept": {
      "title": "Accept the purchase",
      "secure": "You will be paid to your SecureX account.",
      "chain": "Chain",
      "wallet": "Your wallet on this chain",
      "account": "Your bank account in {{currency}}",
      "confirm": "Accept"
    },
    "forward": {
      "button": "Forward to the sale",
      "title": "Forward this document to the sale?",
      "warning": "This document may name your supplier. Your buyer will see it on the sale.",
      "done": "Document forwarded to the sale."
    },
```

adminUser: `"traderTitle": "Trader", "traderOn": "Trader", "traderOff": "Not a trader", "makeTrader": "Make trader", "removeTrader": "Remove trader status", "makeTraderTitle": "Make this person a trader?", "removeTraderTitle": "Remove the trader status?", "traderIntro": "{{name}} will be able to buy for the sales proposed to them through private purchase deals, paid from each sale's escrow.", "traderRemoveIntro": "{{name}} will no longer be able to buy for a sale. Pairs that are not closed must be closed first.", "traderChanged": "Trader status saved."`
admin.fees: `"b2b": "Back-to-back fee", "b2bHint": "Added to the deal fee of a sale its trader buys for. The end buyer pays it, on its own line."`
account.kind: `"B2B_SUPPLIER": "Paid for goods you supplied"`
milestoneState: `"PAID": "Paid out", "REFUNDED": "Refunded"`

**fr.json**

```json
    "pill": "Adossé",
    "feeLine": "Frais adossés",
    "sale": {
      "title": "Adossé",
      "buy": "Acheter pour cette vente",
      "buyHint": "Créez un achat privé auprès de votre fournisseur, avec un montant par jalon. Votre fournisseur est payé par l'escrow de cette vente à la libération de chaque jalon ; votre acheteur ne sait jamais qui il est.",
      "supplier": "Fournisseur",
      "pickSupplier": "Choisir un fournisseur",
      "assetDescription": "Ce que vous achetez (facultatif)",
      "milestone": "Jalon",
      "salePays": "La vente paie",
      "amount": "Vous payez",
      "margin": "Votre marge",
      "create": "Créer l'achat",
      "created": "Achat créé. Soumettez-le à votre fournisseur depuis sa page.",
      "purchase": "Achat",
      "open": "Ouvrir l'achat",
      "edit": "Modifier les montants",
      "save": "Enregistrer les montants",
      "payouts": "Paiements au fournisseur",
      "noPayouts": "Rien n'a encore été payé au fournisseur.",
      "acceptAfter": "Vous pourrez accepter cette vente une fois que votre fournisseur aura accepté l'achat."
    },
    "purchase": {
      "title": "Achat pour une vente",
      "covered": "Couvert en escrow",
      "notCovered": "Pas encore couvert",
      "paidWhen": "Vous êtes payé à la libération du jalon de vente correspondant.",
      "saleStatus": "Vente",
      "inspection": "Inspection",
      "paidTo": "Vous êtes payé",
      "channel": { "ACCOUNT": "sur votre compte SecureX", "WALLET": "sur votre wallet", "WIRE": "par virement sur votre compte bancaire" },
      "status": { "WAITING": "En attente", "RELEASED": "Libéré, paiement dû", "PAID": "Payé", "REFUNDED": "Remboursé" },
      "outcome": { "PASS": "Conforme", "FAIL": "Non conforme", "CONDITIONAL": "Sous réserve" },
      "openSale": "Ouvrir la vente",
      "resolve": "Clore le litige",
      "resolved": "Litige clos."
    },
    "accept": {
      "title": "Accepter l'achat",
      "secure": "Vous serez payé sur votre compte SecureX.",
      "chain": "Chaîne",
      "wallet": "Votre wallet sur cette chaîne",
      "account": "Votre compte bancaire en {{currency}}",
      "confirm": "Accepter"
    },
    "forward": {
      "button": "Transmettre à la vente",
      "title": "Transmettre ce document à la vente ?",
      "warning": "Ce document peut nommer votre fournisseur. Votre acheteur le verra sur la vente.",
      "done": "Document transmis à la vente."
    },
```

adminUser: `"traderTitle": "Trader", "traderOn": "Trader", "traderOff": "Pas trader", "makeTrader": "Rendre trader", "removeTrader": "Retirer le statut de trader", "makeTraderTitle": "Faire de cette personne un trader ?", "removeTraderTitle": "Retirer le statut de trader ?", "traderIntro": "{{name}} pourra acheter pour les ventes qui lui sont proposées, au moyen de deals d'achat privés payés par l'escrow de chaque vente.", "traderRemoveIntro": "{{name}} ne pourra plus acheter pour une vente. Les paires non closes doivent d'abord être closes.", "traderChanged": "Statut de trader enregistré."`
admin.fees: `"b2b": "Frais adossés", "b2bHint": "Ajoutés aux frais de deal d'une vente pour laquelle son trader achète. L'acheteur final les paie, sur une ligne à part."`
account.kind: `"B2B_SUPPLIER": "Payé pour des marchandises fournies"`
milestoneState: `"PAID": "Versé", "REFUNDED": "Remboursé"`

**zh.json**

```json
    "pill": "背对背",
    "feeLine": "背对背费用",
    "sale": {
      "title": "背对背",
      "buy": "为此销售采购",
      "buyHint": "向您的供应商创建一笔私密采购，每个里程碑一个金额。每个里程碑放款时，您的供应商从此销售的托管中获得付款；您的买方永远不会知道供应商是谁。",
      "supplier": "供应商",
      "pickSupplier": "选择供应商",
      "assetDescription": "采购内容（可选）",
      "milestone": "里程碑",
      "salePays": "销售支付",
      "amount": "您支付",
      "margin": "您的利润",
      "create": "创建采购",
      "created": "采购已创建。请在其页面提交给您的供应商。",
      "purchase": "采购",
      "open": "打开采购",
      "edit": "修改金额",
      "save": "保存金额",
      "payouts": "供应商付款",
      "noPayouts": "尚未向供应商付款。",
      "acceptAfter": "供应商接受采购后，您才能接受此销售。"
    },
    "purchase": {
      "title": "销售对应的采购",
      "covered": "已由托管覆盖",
      "notCovered": "尚未覆盖",
      "paidWhen": "对应的销售里程碑放款时，您将获得付款。",
      "saleStatus": "销售",
      "inspection": "检验",
      "paidTo": "付款方式",
      "channel": { "ACCOUNT": "付至您的 SecureX 账户", "WALLET": "付至您的钱包", "WIRE": "电汇至您的银行账户" },
      "status": { "WAITING": "等待中", "RELEASED": "已放款，待付款", "PAID": "已付款", "REFUNDED": "已退款" },
      "outcome": { "PASS": "合格", "FAIL": "不合格", "CONDITIONAL": "有条件" },
      "openSale": "打开销售",
      "resolve": "关闭争议",
      "resolved": "争议已关闭。"
    },
    "accept": {
      "title": "接受采购",
      "secure": "您将收款至您的 SecureX 账户。",
      "chain": "链",
      "wallet": "您在此链上的钱包",
      "account": "您的 {{currency}} 银行账户",
      "confirm": "接受"
    },
    "forward": {
      "button": "转发至销售",
      "title": "将此文件转发至销售？",
      "warning": "此文件可能包含您供应商的名称。您的买方将在销售中看到它。",
      "done": "文件已转发至销售。"
    },
```

adminUser: `"traderTitle": "贸易商", "traderOn": "贸易商", "traderOff": "非贸易商", "makeTrader": "设为贸易商", "removeTrader": "取消贸易商身份", "makeTraderTitle": "将此人设为贸易商？", "removeTraderTitle": "取消贸易商身份？", "traderIntro": "{{name}} 将可以通过私密采购交易为向其提议的销售进行采购，款项由每笔销售的托管支付。", "traderRemoveIntro": "{{name}} 将不能再为销售进行采购。未关闭的交易对须先关闭。", "traderChanged": "贸易商身份已保存。"`
admin.fees: `"b2b": "背对背费用", "b2bHint": "加在贸易商为其采购的销售的交易费上，由最终买方支付，单独列示。"`
account.kind: `"B2B_SUPPLIER": "您所供货物的付款"`
milestoneState: `"PAID": "已付出", "REFUNDED": "已退款"`

**uk.json**

```json
    "pill": "Зустрічна",
    "feeLine": "Комісія за зустрічну угоду",
    "sale": {
      "title": "Зустрічна угода",
      "buy": "Купити під цей продаж",
      "buyHint": "Створіть закриту закупівлю у свого постачальника з однією сумою на етап. Постачальнику платять з ескроу цього продажу під час вивільнення кожного етапу; ваш покупець ніколи не дізнається, хто він.",
      "supplier": "Постачальник",
      "pickSupplier": "Оберіть постачальника",
      "assetDescription": "Що ви купуєте (необов'язково)",
      "milestone": "Етап",
      "salePays": "Продаж платить",
      "amount": "Ви платите",
      "margin": "Ваша маржа",
      "create": "Створити закупівлю",
      "created": "Закупівлю створено. Надішліть її постачальнику з її сторінки.",
      "purchase": "Закупівля",
      "open": "Відкрити закупівлю",
      "edit": "Змінити суми",
      "save": "Зберегти суми",
      "payouts": "Виплати постачальнику",
      "noPayouts": "Постачальнику ще нічого не виплачено.",
      "acceptAfter": "Ви зможете прийняти цей продаж, коли постачальник прийме закупівлю."
    },
    "purchase": {
      "title": "Закупівля під продаж",
      "covered": "Покрито в ескроу",
      "notCovered": "Ще не покрито",
      "paidWhen": "Вам заплатять, коли буде вивільнено відповідний етап продажу.",
      "saleStatus": "Продаж",
      "inspection": "Інспекція",
      "paidTo": "Вам платять",
      "channel": { "ACCOUNT": "на ваш рахунок SecureX", "WALLET": "на ваш гаманець", "WIRE": "переказом на ваш банківський рахунок" },
      "status": { "WAITING": "Очікує", "RELEASED": "Вивільнено, оплата належить", "PAID": "Оплачено", "REFUNDED": "Повернуто" },
      "outcome": { "PASS": "Відповідає", "FAIL": "Не відповідає", "CONDITIONAL": "Умовно" },
      "openSale": "Відкрити продаж",
      "resolve": "Закрити спір",
      "resolved": "Спір закрито."
    },
    "accept": {
      "title": "Прийняти закупівлю",
      "secure": "Вам заплатять на ваш рахунок SecureX.",
      "chain": "Мережа",
      "wallet": "Ваш гаманець у цій мережі",
      "account": "Ваш банківський рахунок у {{currency}}",
      "confirm": "Прийняти"
    },
    "forward": {
      "button": "Переслати до продажу",
      "title": "Переслати цей документ до продажу?",
      "warning": "Цей документ може називати вашого постачальника. Ваш покупець побачить його в продажі.",
      "done": "Документ переслано до продажу."
    },
```

adminUser: `"traderTitle": "Трейдер", "traderOn": "Трейдер", "traderOff": "Не трейдер", "makeTrader": "Зробити трейдером", "removeTrader": "Зняти статус трейдера", "makeTraderTitle": "Зробити цю людину трейдером?", "removeTraderTitle": "Зняти статус трейдера?", "traderIntro": "{{name}} зможе купувати під запропоновані йому продажі через закриті угоди закупівлі, оплачувані з ескроу кожного продажу.", "traderRemoveIntro": "{{name}} більше не зможе купувати під продаж. Незакриті пари треба спершу закрити.", "traderChanged": "Статус трейдера збережено."`
admin.fees: `"b2b": "Комісія за зустрічну угоду", "b2bHint": "Додається до комісії за угоду продажу, під який купує його трейдер. Її сплачує кінцевий покупець окремим рядком."`
account.kind: `"B2B_SUPPLIER": "Оплата за поставлений товар"`
milestoneState: `"PAID": "Виплачено", "REFUNDED": "Повернуто"`

**ru.json**

```json
    "pill": "Встречная",
    "feeLine": "Комиссия за встречную сделку",
    "sale": {
      "title": "Встречная сделка",
      "buy": "Купить под эту продажу",
      "buyHint": "Создайте закрытую закупку у своего поставщика с одной суммой на этап. Поставщику платят из эскроу этой продажи при высвобождении каждого этапа; ваш покупатель никогда не узнает, кто он.",
      "supplier": "Поставщик",
      "pickSupplier": "Выберите поставщика",
      "assetDescription": "Что вы покупаете (необязательно)",
      "milestone": "Этап",
      "salePays": "Продажа платит",
      "amount": "Вы платите",
      "margin": "Ваша маржа",
      "create": "Создать закупку",
      "created": "Закупка создана. Отправьте её поставщику с её страницы.",
      "purchase": "Закупка",
      "open": "Открыть закупку",
      "edit": "Изменить суммы",
      "save": "Сохранить суммы",
      "payouts": "Выплаты поставщику",
      "noPayouts": "Поставщику ещё ничего не выплачено.",
      "acceptAfter": "Вы сможете принять эту продажу, когда поставщик примет закупку."
    },
    "purchase": {
      "title": "Закупка под продажу",
      "covered": "Покрыто в эскроу",
      "notCovered": "Ещё не покрыто",
      "paidWhen": "Вам заплатят, когда будет высвобожден соответствующий этап продажи.",
      "saleStatus": "Продажа",
      "inspection": "Инспекция",
      "paidTo": "Вам платят",
      "channel": { "ACCOUNT": "на ваш счёт SecureX", "WALLET": "на ваш кошелёк", "WIRE": "переводом на ваш банковский счёт" },
      "status": { "WAITING": "Ожидает", "RELEASED": "Высвобождено, оплата причитается", "PAID": "Оплачено", "REFUNDED": "Возвращено" },
      "outcome": { "PASS": "Соответствует", "FAIL": "Не соответствует", "CONDITIONAL": "Условно" },
      "openSale": "Открыть продажу",
      "resolve": "Закрыть спор",
      "resolved": "Спор закрыт."
    },
    "accept": {
      "title": "Принять закупку",
      "secure": "Вам заплатят на ваш счёт SecureX.",
      "chain": "Сеть",
      "wallet": "Ваш кошелёк в этой сети",
      "account": "Ваш банковский счёт в {{currency}}",
      "confirm": "Принять"
    },
    "forward": {
      "button": "Переслать в продажу",
      "title": "Переслать этот документ в продажу?",
      "warning": "Этот документ может называть вашего поставщика. Ваш покупатель увидит его в продаже.",
      "done": "Документ переслан в продажу."
    },
```

adminUser: `"traderTitle": "Трейдер", "traderOn": "Трейдер", "traderOff": "Не трейдер", "makeTrader": "Сделать трейдером", "removeTrader": "Снять статус трейдера", "makeTraderTitle": "Сделать этого человека трейдером?", "removeTraderTitle": "Снять статус трейдера?", "traderIntro": "{{name}} сможет покупать под предложенные ему продажи через закрытые сделки закупки, оплачиваемые из эскроу каждой продажи.", "traderRemoveIntro": "{{name}} больше не сможет покупать под продажу. Незакрытые пары нужно сначала закрыть.", "traderChanged": "Статус трейдера сохранён."`
admin.fees: `"b2b": "Комиссия за встречную сделку", "b2bHint": "Добавляется к комиссии за сделку продажи, под которую покупает её трейдер. Её платит конечный покупатель отдельной строкой."`
account.kind: `"B2B_SUPPLIER": "Оплата за поставленный товар"`
milestoneState: `"PAID": "Выплачено", "REFUNDED": "Возвращено"`

Check every file still parses and the five agree on the new keys:

Run (from `apps/web/src/locales`):

```bash
node -e "
const keys = (o, p = '') => Object.entries(o).flatMap(([k, v]) => v && typeof v === 'object' ? keys(v, p + k + '.') : [p + k]);
const pick = (l) => keys(require('./' + l + '.json')).filter((k) => /^(b2b\.|adminUser\.(trader|makeTrader|removeTrader)|admin\.fees\.b2b|account\.kind\.B2B_SUPPLIER|milestoneState\.(PAID|REFUNDED))/.test(k)).sort().join('|');
const en = pick('en');
for (const l of ['fr', 'zh', 'uk', 'ru']) console.log(l, pick(l) === en ? 'same keys' : 'DIFFERENT');
console.log('en', en.split('|').length, 'keys');"
```

Expected: `fr same keys`, `zh same keys`, `uk same keys`, `ru same keys`, and the en key count (73).

- [ ] **Step 7: Verify**

Run: `cd apps/web && npx tsc -b`
Expected: no errors.

Run: `cd services/deal-engine && npx jest src/error-code-coverage.test.ts src/step-up-client-coverage.test.ts`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add services/deal-engine/src/server.ts apps/web/src/api.ts apps/web/src/b2b-money.ts apps/web/src/AdminUser.tsx apps/web/src/Admin.tsx \
  apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "A SettlX operator grants or removes the trader status from the person page and sets the back-to-back fee in the fees panel, and the app has the back-to-back words in all five languages"
```

---

### Task 11: The deal pages of a pair

**Files:**
- Create: `apps/web/src/components/B2bSalePanel.tsx`, `apps/web/src/components/B2bPurchasePanel.tsx`, `apps/web/src/components/PurchaseAcceptModal.tsx`
- Modify: `apps/web/src/DealDetail.tsx` (roles l.151-164, props l.143-147, header pills l.754-755, accept button l.776-780, fee grid l.815-816, funding panels l.831-836, documents list l.951-962, tabs), `apps/web/src/App.tsx` (l.442)

**Interfaces:**
- Consumes: Task 10 types and calls; `b2bRefusal`; `VerifiedAccountPicker` (`components/RailDetails.tsx`); `Modal`, `ConfirmDialog` (`components/Modal.tsx`); `StatusPill`; `fmtMoney`; `railLabel` (`rail-names.ts`).
- Produces: `B2bSalePanel({ deal, milestones, me, onReload, onOpenDeal })`, `B2bPurchasePanel({ deal, milestones, me, isSettlx, onReload, onOpenDeal })`, `PurchaseAcceptModal({ deal, onClose, onDone, onProfile })`; `DealDetail` prop `onOpenDeal?: (id: string) => void`.

- [ ] **Step 1: The sale panel**

Create `apps/web/src/components/B2bSalePanel.tsx`:

```tsx
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Repeat } from 'lucide-react';
import { api } from '../api';
import type { B2bSaleView, Contact, Deal, Milestone } from '../api';
import { b2bRefusal } from '../mode-refusal';
import { cents, centsText, saleTranchesCents } from '../b2b-money';
import { fmtMoney } from '../format';
import { StatusPill } from './StatusPill';
import { Spinner } from './Loading';
import { useToast } from '../toast';

/**
 * A sale as its trader sees it (spec §6): while it is proposed with no purchase, "Buy for this sale" with the
 * margin per milestone as they type; once linked, the purchase's state, margins and the supplier's payouts.
 * Shown to nobody else: the end buyer only gets the "Back-to-back" pill and fee line (DealDetail.tsx).
 */
export function B2bSalePanel({ deal, milestones, me, onReload, onOpenDeal }: {
  deal: Deal; milestones: Milestone[]; me?: string; onReload: () => unknown; onOpenDeal?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const view = deal.b2b?.side === 'SALE' ? (deal.b2b as B2bSaleView) : null;
  const canBuy = me === 'SELLER' && deal.state === 'PROPOSED' && deal.settlementChain === 'securex' && !view;
  const canEdit = me === 'SELLER' && view?.linkState === 'LINKED' && view.purchaseState === 'DRAFT';
  const [trader, setTrader] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [open, setOpen] = useState(false);
  const [supplierId, setSupplierId] = useState('');
  const [asset, setAsset] = useState('');
  const [amounts, setAmounts] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    if (!canBuy) return;
    api.myProfile().then((p) => setTrader(!!p.trader)).catch(() => setTrader(false));
    api.contacts().then(setContacts).catch(() => setContacts([]));
  }, [canBuy]);

  const startEdit = () => {
    setAmounts(Object.fromEntries((view?.margins ?? []).map((m) => [m.seq, m.purchase.replace(/(\.\d{2})\d+$/, '$1')])));
    setErr(''); setOpen(true);
  };

  const tranches = saleTranchesCents(deal.totalAmount, milestones);
  const lines = [...milestones].sort((a, b) => a.seq - b.seq).map((m) => {
    const sale = tranches.get(m.seq) ?? 0n;
    const mine = cents(amounts[m.seq] ?? '');
    return { m, sale, mine, margin: mine === null ? null : sale - mine };
  });
  const valid = lines.length > 0 && lines.every((l) => l.mine !== null && l.mine > 0n && l.mine <= l.sale) && (!!view || !!supplierId);

  const submit = async () => {
    setBusy(true); setErr('');
    const body = lines.map((l) => ({ seq: l.m.seq, amount: (amounts[l.m.seq] ?? '').trim() }));
    try {
      if (view) await api.updatePurchase(deal.id, body);
      else {
        await api.createPurchase(deal.id, { supplierId, amounts: body, ...(asset.trim() ? { assetDescription: asset.trim() } : {}) });
        toast.success(t('b2b.sale.created'));
      }
      setOpen(false);
      await onReload();
    } catch (e: any) {
      setErr(b2bRefusal(e, t) ?? e.message);
    } finally { setBusy(false); }
  };

  if (!view && !(canBuy && trader)) return null;
  const suppliers = contacts.filter((c) => c.userId !== deal.buyerId && c.userId !== deal.sellerId);

  return (
    <section className="panel p-6 space-y-4">
      <h3 className="text-lg inline-flex items-center gap-2"><Repeat size={18} className="text-gold" />{t('b2b.sale.title')}</h3>
      {view ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <span className="label">{t('b2b.sale.purchase')}</span>
            <StatusPill label={view.purchaseState} tone={view.purchaseState === 'ACCEPTED' || view.purchaseState === 'ACTIVE' ? 'emerald' : 'gold'} />
            {onOpenDeal && <button className="btn text-sm" onClick={() => onOpenDeal(view.purchaseDealId)}>{t('b2b.sale.open')}</button>}
            {canEdit && !open && <button className="btn text-sm" onClick={startEdit}>{t('b2b.sale.edit')}</button>}
          </div>
          {deal.state === 'PROPOSED' && view.purchaseState !== 'ACCEPTED' && <p className="text-cream-dim text-sm">{t('b2b.sale.acceptAfter')}</p>}
          <table className="w-full text-sm">
            <thead><tr className="text-cream-dim text-left">
              <th className="py-1">{t('b2b.sale.milestone')}</th><th>{t('b2b.sale.salePays')}</th><th>{t('b2b.sale.amount')}</th><th>{t('b2b.sale.margin')}</th>
            </tr></thead>
            <tbody>{view.margins.map((m) => (
              <tr key={m.seq} className="border-t border-ink-600/60">
                <td className="py-1">{m.seq}</td><td>{fmtMoney(m.sale)}</td><td>{fmtMoney(m.purchase)}</td><td>{fmtMoney(m.margin)}</td>
              </tr>
            ))}</tbody>
          </table>
          <div>
            <span className="label block mb-1">{t('b2b.sale.payouts')}</span>
            {view.payouts.length === 0 ? <p className="text-cream-dim/60 text-sm">{t('b2b.sale.noPayouts')}</p> : (
              <ul className="text-sm space-y-1">{view.payouts.map((p) => (
                <li key={p.seq} className="flex items-center gap-2">
                  <span>{p.seq}</span><span>{fmtMoney(p.amount)} {deal.fundingCurrency}</span>
                  <StatusPill label={t(`b2b.purchase.status.${p.status === 'PAID' ? 'PAID' : 'RELEASED'}`)} tone={p.status === 'PAID' ? 'emerald' : 'gold'} />
                </li>
              ))}</ul>
            )}
          </div>
        </>
      ) : !open ? (
        <>
          <p className="text-cream-dim text-sm">{t('b2b.sale.buyHint')}</p>
          <button className="btn-gold" onClick={() => { setErr(''); setOpen(true); }}>{t('b2b.sale.buy')}</button>
        </>
      ) : null}

      {open && (
        <div className="space-y-3">
          {!view && (
            <>
              <label className="block">
                <span className="label block mb-1.5">{t('b2b.sale.supplier')}</span>
                <select className="field w-full" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                  <option value="">{t('b2b.sale.pickSupplier')}</option>
                  {suppliers.map((c) => <option key={c.userId} value={c.userId}>{c.name}</option>)}
                </select>
              </label>
              <label className="block">
                <span className="label block mb-1.5">{t('b2b.sale.assetDescription')}</span>
                <input className="field w-full" value={asset} onChange={(e) => setAsset(e.target.value)} />
              </label>
            </>
          )}
          <table className="w-full text-sm">
            <thead><tr className="text-cream-dim text-left">
              <th className="py-1">{t('b2b.sale.milestone')}</th><th>{t('b2b.sale.salePays')}</th><th>{t('b2b.sale.amount')}</th><th>{t('b2b.sale.margin')}</th>
            </tr></thead>
            <tbody>{lines.map((l) => (
              <tr key={l.m.seq} className="border-t border-ink-600/60">
                <td className="py-1">{l.m.seq} · {l.m.title}</td>
                <td>{centsText(l.sale)}</td>
                <td><input className="field w-28" inputMode="decimal" value={amounts[l.m.seq] ?? ''}
                  aria-invalid={l.mine === null || l.mine <= 0n || l.mine > l.sale}
                  onChange={(e) => setAmounts((a) => ({ ...a, [l.m.seq]: e.target.value }))} /></td>
                <td className={l.margin !== null && l.margin < 0n ? 'text-red-600 dark:text-red-400' : ''}>{l.margin === null ? '—' : centsText(l.margin)}</td>
              </tr>
            ))}</tbody>
          </table>
          {err && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{err}</p>}
          <div className="flex gap-3">
            <button className="btn-gold" disabled={!valid || busy} onClick={submit}>
              {busy ? <Spinner size={13} /> : view ? t('b2b.sale.save') : t('b2b.sale.create')}
            </button>
            <button className="btn" onClick={() => setOpen(false)}>{t('common.cancel')}</button>
          </div>
        </div>
      )}
    </section>
  );
}
```

- [ ] **Step 2: The purchase panel**

Create `apps/web/src/components/B2bPurchasePanel.tsx`:

```tsx
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ShieldCheck } from 'lucide-react';
import { api } from '../api';
import type { B2bPurchaseView, Deal, Milestone } from '../api';
import { b2bRefusal } from '../mode-refusal';
import { fmtMoney } from '../format';
import { StatusPill } from './StatusPill';
import type { PillTone } from './StatusPill';
import { Spinner } from './Loading';
import { useToast } from '../toast';

const STATUS_TONE: Record<string, PillTone> = { WAITING: 'neutral', RELEASED: 'gold', PAID: 'emerald', REFUNDED: 'red' };
const OUTCOME_TONE: Record<string, PillTone> = { PASS: 'emerald', FAIL: 'red', CONDITIONAL: 'gold' };

/**
 * A purchase deal (spec §6). The supplier: covered in escrow or not, how they are paid, and for each milestone the
 * sale's status and inspection outcome (nothing else of the sale). The trader and SettlX: the sale it belongs to and
 * the margins; SettlX closes a dispute on a milestone from here.
 */
export function B2bPurchasePanel({ deal, milestones, me, isSettlx, onReload, onOpenDeal }: {
  deal: Deal; milestones: Milestone[]; me?: string; isSettlx: boolean; onReload: () => unknown; onOpenDeal?: (id: string) => void;
}) {
  const { t } = useTranslation();
  const toast = useToast();
  const [busy, setBusy] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const view = deal.b2b?.side === 'PURCHASE' ? (deal.b2b as B2bPurchaseView) : null;
  if (!view) return null;
  const title = (seq: number) => milestones.find((m) => m.seq === seq)?.title ?? '';
  const resolve = async (seq: number) => {
    setBusy(seq); setErr('');
    try { await api.resolvePurchaseDispute(deal.id, seq); toast.success(t('b2b.purchase.resolved')); await onReload(); }
    catch (e: any) { setErr(b2bRefusal(e, t) ?? e.message); }
    finally { setBusy(null); }
  };

  return (
    <section className="panel p-6 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="text-lg inline-flex items-center gap-2"><ShieldCheck size={18} className="text-gold" />{t('b2b.purchase.title')}</h3>
        <StatusPill label={view.covered ? t('b2b.purchase.covered') : t('b2b.purchase.notCovered')} tone={view.covered ? 'emerald' : 'neutral'} />
      </div>
      {me === 'SELLER' && <p className="text-cream-dim text-sm">{t('b2b.purchase.paidWhen')}</p>}
      {view.supplierChannel && (
        <p className="text-sm"><span className="label mr-2">{t('b2b.purchase.paidTo')}</span>{t(`b2b.purchase.channel.${view.supplierChannel}`)}</p>
      )}
      {view.saleDealId && onOpenDeal && (
        <button className="btn text-sm" onClick={() => onOpenDeal(view.saleDealId!)}>{t('b2b.purchase.openSale')}</button>
      )}
      <table className="w-full text-sm">
        <thead><tr className="text-cream-dim text-left">
          <th className="py-1">{t('b2b.sale.milestone')}</th><th>{t('b2b.purchase.saleStatus')}</th><th>{t('b2b.purchase.inspection')}</th>
          {view.margins && <th>{t('b2b.sale.margin')}</th>}
          {isSettlx && <th />}
        </tr></thead>
        <tbody>{view.milestones.map((m) => {
          const disputed = milestones.find((x) => x.seq === m.seq)?.state === 'DISPUTED';
          const margin = view.margins?.find((x) => x.seq === m.seq)?.margin;
          return (
            <tr key={m.seq} className="border-t border-ink-600/60">
              <td className="py-1">{m.seq} · {title(m.seq)}</td>
              <td><StatusPill label={t(`b2b.purchase.status.${m.saleStatus}`)} tone={STATUS_TONE[m.saleStatus]} /></td>
              <td>{m.inspectionOutcome ? <StatusPill label={t(`b2b.purchase.outcome.${m.inspectionOutcome}`)} tone={OUTCOME_TONE[m.inspectionOutcome]} /> : '—'}</td>
              {view.margins && <td>{margin ? fmtMoney(margin) : '—'}</td>}
              {isSettlx && <td>{disputed && (
                <button className="btn text-xs" disabled={busy !== null} onClick={() => resolve(m.seq)}>
                  {busy === m.seq ? <Spinner size={12} /> : t('b2b.purchase.resolve')}
                </button>
              )}</td>}
            </tr>
          );
        })}</tbody>
      </table>
      {err && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{err}</p>}
    </section>
  );
}
```

- [ ] **Step 3: The supplier's acceptance**

Create `apps/web/src/components/PurchaseAcceptModal.tsx`:

```tsx
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { B2bPurchaseView, Deal, MyProfile } from '../api';
import { b2bRefusal } from '../mode-refusal';
import { railLabel } from '../rail-names';
import { VerifiedAccountPicker } from './RailDetails';
import { Modal } from './Modal';
import { Spinner } from './Loading';

/**
 * The supplier accepts a purchase (spec §2): nothing to sign, only where they are paid. A fiat purchase pays a
 * verified account in its currency; a secure supplier their SecureX account; a public one a wallet, on the sale's
 * own chain when the sale is public crypto, else on a chain of their choice.
 */
export function PurchaseAcceptModal({ deal, onClose, onDone, onProfile }: {
  deal: Deal; onClose: () => void; onDone: () => unknown; onProfile?: () => void;
}) {
  const { t } = useTranslation();
  const view = deal.b2b?.side === 'PURCHASE' ? (deal.b2b as B2bPurchaseView) : null;
  const fixedChain = view?.requiredChain ?? null;
  const [profile, setProfile] = useState<MyProfile | null>(null);
  const [accountId, setAccountId] = useState('');
  const [wallet, setWallet] = useState('');
  const [chain, setChain] = useState(fixedChain ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    api.myProfile().then((p) => { setProfile(p); if (!fixedChain) setChain(p.availableChains[0] ?? ''); }).catch((e) => setErr(e.message));
  }, [fixedChain]);

  const fiat = deal.rail === 'FIAT';
  const secure = profile?.mode === 'SECURE';
  const ready = !!profile && (fiat ? !!accountId : secure || (!!chain && !!wallet.trim()));

  const submit = async () => {
    setBusy(true); setErr('');
    try {
      await api.acceptPurchase(deal.id, fiat ? { sellerBankAccountId: accountId } : secure ? {} : { sellerPayoutWallet: wallet.trim(), chain });
      await onDone();
      onClose();
    } catch (e: any) { setErr(b2bRefusal(e, t) ?? e.message); }
    finally { setBusy(false); }
  };

  return (
    <Modal onClose={onClose}>
      <div className="space-y-4">
        <h3 className="text-lg">{t('b2b.accept.title')}</h3>
        {!profile && !err && <Spinner size={16} />}
        {profile && fiat && (
          <VerifiedAccountPicker accounts={profile.bankAccounts} currency={deal.currency ?? ''} value={accountId}
            onChange={setAccountId} onProfile={onProfile} title={t('b2b.accept.account', { currency: deal.currency ?? '' })} />
        )}
        {profile && !fiat && secure && <p className="text-cream-dim text-sm">{t('b2b.accept.secure')}</p>}
        {profile && !fiat && !secure && (
          <>
            <label className="block">
              <span className="label block mb-1.5">{t('b2b.accept.chain')}</span>
              <select className="field w-full" value={chain} disabled={!!fixedChain} onChange={(e) => setChain(e.target.value)}>
                {(fixedChain ? [fixedChain] : profile.availableChains).map((c) => <option key={c} value={c}>{railLabel(c)}</option>)}
              </select>
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('b2b.accept.wallet')}</span>
              <input className="field w-full font-mono" value={wallet} onChange={(e) => setWallet(e.target.value)} />
            </label>
          </>
        )}
        {err && <p className="text-red-600 dark:text-red-400 text-sm" role="alert">{err}</p>}
        <div className="flex justify-end gap-3">
          <button className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button className="btn-gold" disabled={!ready || busy} onClick={submit}>{busy ? <Spinner size={13} /> : t('b2b.accept.confirm')}</button>
        </div>
      </div>
    </Modal>
  );
}
```

- [ ] **Step 4: DealDetail: who I am on this deal, the pill, the fee line, the panels**

In `apps/web/src/DealDetail.tsx`:

1. Imports:

```tsx
import { B2bSalePanel } from './components/B2bSalePanel';
import { B2bPurchasePanel } from './components/B2bPurchasePanel';
import { PurchaseAcceptModal } from './components/PurchaseAcceptModal';
import { b2bRefusal } from './mode-refusal';
```

2. Props: add `/** Opens another deal: a sale's purchase, a purchase's sale (b2b/). */ onOpenDeal?: (id: string) => void;` to the props type and destructuring.

3. Roles (decision 18). Move the block from `const isOperator = ...` (l.151) through `const canApproveSettlement = canApprove;` (l.164) to just below `const [deal, setDeal] = useState<Deal | null>(null);`, and replace its `isBuyer` / `isSeller` lines with:

```tsx
  // A customer's side of THIS deal: a trader is buyer on a purchase and seller on its sale (b2b/), so the
  // session's one party is only the guess while the deal loads.
  const myUserId = session?.role === 'CUSTOMER' ? session.userId : undefined;
  const sideOf = deal && myUserId ? (deal.buyerId === myUserId ? 'BUYER' : deal.sellerId === myUserId ? 'SELLER' : null) : undefined;
  const isBuyer = session?.role === 'CUSTOMER' && (sideOf === undefined ? session?.party === 'BUYER' : sideOf === 'BUYER');
  const isSeller = session?.role === 'CUSTOMER' && (sideOf === undefined ? session?.party === 'SELLER' : sideOf === 'SELLER');
```

(`isInspector` keeps `session?.party === 'INSPECTOR'`.) Run `npx tsc -b` right after this move: a use of `isBuyer`/`me` above the new position is a "used before declaration" error to fix by moving that use down as well.

4. State, next to the accept states: `const [purchaseAcceptOpen, setPurchaseAcceptOpen] = useState(false);` and `const [forwardDoc, setForwardDoc] = useState<DealDocument | null>(null); const [forwardBusy, setForwardBusy] = useState(false);`. After `deal` is known (where `publicCrypto`/`publicFiat` are derived) add `const purchase = deal.b2bRole === 'PURCHASE';`.

5. Header pills (l.755): after the `deal.privacy === 'SECURE'` pill add `{deal.backToBack && <StatusPill label={t('b2b.pill')} tone="steel" />}`.

6. Accept button (l.778): replace `onClick={() => deal.privacy === 'PUBLIC' ? openAccept()` with `onClick={() => purchase ? setPurchaseAcceptOpen(true) : deal.privacy === 'PUBLIC' ? openAccept()` (the rest of the expression unchanged).

7. Fee grid (l.816): after the `dealDetail.fee` Meta add:

```tsx
          {Number(deal.b2bFeeBps ?? 0) > 0 && (
            <Meta icon={Coins} label={t('b2b.feeLine')} value={`${fmtMoney(deal.b2bFeeAmount ?? '0')} ${deal.fundingCurrency}`} />
          )}
```

8. Funding panels (l.831-836): a purchase has no escrow and no deal address to fund. Change the `RailsPanel`/`PublicDealPanel` condition `deal.settlementChain === 'securex' && !publicFiat && (me === 'BUYER' || me === 'SELLER')` to `deal.settlementChain === 'securex' && !publicFiat && !purchase && (me === 'BUYER' || me === 'SELLER')`, and add `!purchase &&` in front of the `<TopUpPanel` render (`grep -n "<TopUpPanel" src/DealDetail.tsx`). Below the funding panels add:

```tsx
      {(deal.b2bRole === 'SALE' || (me === 'SELLER' && deal.state === 'PROPOSED')) && (
        <B2bSalePanel deal={deal} milestones={milestones} me={me} onReload={reload} onOpenDeal={onOpenDeal} />
      )}
      {purchase && (
        <B2bPurchasePanel deal={deal} milestones={milestones} me={me} isSettlx={isOperator && session?.institution === 'SETTLX'}
          onReload={reload} onOpenDeal={onOpenDeal} />
      )}
      {purchaseAcceptOpen && (
        <PurchaseAcceptModal deal={deal} onClose={() => setPurchaseAcceptOpen(false)} onDone={reload} onProfile={onProfile} />
      )}
```

9. A purchase's releases and finalisation go through its sale: hide the governance tab entry and the release buttons when `purchase`. Find them with `grep -n "id: 'governance'\|proposeMs(\|cosignMs(" src/DealDetail.tsx`; wrap the governance tab item as `...(purchase ? [] : [<the existing item>])` and add `!purchase &&` to the condition of each button whose `onClick` calls `proposeMs` or `cosignMs`.

10. Documents list (l.951-962): inside the `docs.map((d) => (...))` row, after the upload-time `<p>`, add:

```tsx
                  {purchase && me === 'BUYER' && (
                    <button className="btn text-xs shrink-0" onClick={() => setForwardDoc(d)}>{t('b2b.forward.button')}</button>
                  )}
```

and next to the other `ConfirmDialog`s:

```tsx
      {forwardDoc && (
        <ConfirmDialog
          title={t('b2b.forward.title')}
          message={t('b2b.forward.warning')}
          confirmLabel={t('b2b.forward.button')}
          cancelLabel={t('common.cancel')}
          busy={forwardBusy}
          onConfirm={async () => {
            setForwardBusy(true);
            try { await api.forwardDocument(deal.id, forwardDoc.id); toast.success(t('b2b.forward.done')); setForwardDoc(null); }
            catch (e: any) { toast.error(b2bRefusal(e, t) ?? e.message); }
            finally { setForwardBusy(false); }
          }}
          onCancel={() => setForwardDoc(null)}
        />
      )}
```

(`reload` is the page's existing reload function used after accept; check its name with `grep -n "const reload\|async function reload" src/DealDetail.tsx` and use that.)

11. `apps/web/src/App.tsx` (l.442): pass `onOpenDeal={(dealId) => setView({ name: 'deal', id: dealId })}` to `DealDetail`.

- [ ] **Step 5: Verify**

Run: `cd apps/web && npx tsc -b`
Expected: no errors.

Run (Git Bash): `cd apps/web && SETTLX_BASE=app npm run build`
Expected: the build completes.

Run: `cd services/deal-engine && npx jest src/error-code-coverage.test.ts`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/components/B2bSalePanel.tsx apps/web/src/components/B2bPurchasePanel.tsx apps/web/src/components/PurchaseAcceptModal.tsx \
  apps/web/src/DealDetail.tsx apps/web/src/App.tsx
git commit -m "The deal page shows a pair to each of its parties: the trader buys for a proposed sale and follows margins and supplier payouts, the end buyer sees a back-to-back pill and fee line, the supplier accepts with their payout channel and sees what is covered, and the trader can forward a purchase document"
```

---

### Task 12: End to end on the devnet

**Files:**
- Create: `services/deal-engine/src/e2e-b2b.ts`

The script is written and typechecked here; **the controller runs it later on the devnet host** (after `npm run db:migrate` applies `0039_back_to_back.sql` and the deal-engine and web app are deployed with `ops/deploy-deal-engine.sh`). It is not run in this task.

**Interfaces:**
- Consumes: the real routes of Tasks 1-11; `securex/e2e-helpers.ts` (`API`, `Session`, `dealWallet`, `operatorSession`, `registerKey`, `signStep`); `DealRepository`; `securex()`; `amountsOf`, `chainDealId`; `availableRails`; `db`, `schema`.

- [ ] **Step 1: Write the script**

Create `services/deal-engine/src/e2e-b2b.ts`:

```ts
import 'dotenv/config';
import { randomBytes } from 'node:crypto';
import { ethers } from 'ethers';
import { and, eq } from 'drizzle-orm';
import { API, Session, dealWallet, operatorSession, registerKey, signStep } from './securex/e2e-helpers';
import { DealRepository } from './deal.repository';
import { securex } from './securex.service';
import { amountsOf, chainDealId } from './securex/actions';
import { availableRails } from './rails/runtime';
import { db, schema } from './db/client';

/**
 * Back-to-back deals end to end on the devnet (docs/superpowers/specs/2026-11-24-back-to-back-deals-design.md §8),
 * through the real routes, with the running service's passes collecting and splitting.
 *
 *   A  a secure crypto pair with a secure supplier (60/40, purchase 500.00/350.00 of 1000.00): the escrow's fee is
 *      the base fee plus the back-to-back fee; two releases; the supplier's account gets B2B_SUPPLIER 500.00 and
 *      350.00, the trader's DEAL_RETURN adds up to 150.00; the purchase COMPLETED, the link CLOSED.
 *   B  a secure sale with a public supplier paid to a wallet: a B2B_SUPPLIER withdrawal on the purchase, PAID.
 *   C  a public crypto pair on an EVM chain: the trader's PUBLIC_PAYOUT rows are tranche minus purchase, the end
 *      buyer's payout view shows none of them, the supplier's B2B_SUPPLIER rows go to their wallet.
 *   D  a public fiat pair in EUR, one milestone: Delubac confirms the buyer's wire; the release makes two wire
 *      orders, the trader's (SELLER, on the sale) and the supplier's (SUPPLIER, on the purchase); both sent.
 *   E  a secure sale refunded after its first release: the supplier is paid for milestone 1 only, milestone 2 and
 *      the purchase REFUNDED.
 *   F  refusals: an amount above its tranche (B2B_MARGIN_NEGATIVE), the trader accepting the sale before the
 *      supplier accepted the purchase (B2B_PURCHASE_NOT_ACCEPTED), revoking a trader with an open pair
 *      (TRADER_HAS_OPEN_PAIRS).
 *   G  the purchase of A erased once closed (only when SECUREX_ERASE=on; otherwise reported as skipped).
 *
 * Step-up: the trader switch and the bank's routes take a passkey ceremony from whoever holds one; as the other
 * scripts, this one relies on the service's `grace` step-up for subjects without a passkey (the SETTLX and DELUBAC
 * operators operatorSession() picks must have none).
 *
 * Run ON THE HOST, against the running service, with the service's .env:
 *
 *   node_modules/.bin/dotenv -e .env -- node_modules/.bin/tsx src/e2e-b2b.ts
 *
 * Exits non-zero on any failed check. Fresh users and deals each run.
 */

const minutes = (v: string | undefined, d: number) => (v ? Number(v) : d * 60_000);
const ROW_WAIT_MS = minutes(process.env.E2E_ROW_WAIT_MS, 10);
const ERASE_WAIT_MS = minutes(process.env.E2E_ERASE_WAIT_MS, 12);
const repo = new DealRepository();

let failures = 0;
const check = (what: string, ok: boolean, detail = '') => {
  if (ok) console.log(`  ok   ${what}`);
  else { failures++; console.error(`  FAIL ${what}${detail ? ` -- ${detail}` : ''}`); }
};

/** The raw answer, for checking refusals by status and code rather than by message. */
async function answer(s: Session, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  if (s instanceof Renewing) await s.fresh();
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { cookie: `settlx_session=${s.cookie}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed: any;
  try { parsed = text ? JSON.parse(text) : undefined; } catch { parsed = text; }
  return { status: res.status, body: parsed };
}
async function must(what: string, p: Promise<{ status: number; body: any }>, ok = (r: { status: number }) => r.status === 200 || r.status === 201) {
  const r = await p;
  check(what, ok(r), `${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
  if (!ok(r)) throw new Error(`${what}: ${r.status}`);
  return r.body;
}
async function refusedWith(what: string, code: string, p: Promise<{ status: number; body: any }>) {
  const r = await p;
  check(what, r.status >= 400 && r.body?.code === code, `${r.status} ${JSON.stringify(r.body).slice(0, 300)}`);
}
async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms: number): Promise<{ value: T; timedOut: boolean }> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (ok(value)) return { value, timedOut: false };
    if (Date.now() > end) return { value, timedOut: true };
    await new Promise((r) => setTimeout(r, 5000));
  }
}

/** A session renewed before it can expire: a run is longer than an operator session (15 min). */
class Renewing extends Session {
  private at = Date.now();
  constructor(s: Session, private renew: () => Promise<Session>) { super(s.cookie, s.userId); }
  async fresh(): Promise<void> {
    if (Date.now() - this.at < 8 * 60_000) return;
    this.cookie = (await this.renew()).cookie;
    this.at = Date.now();
  }
  async call(method: string, path: string, body?: unknown): Promise<any> { await this.fresh(); return super.call(method, path, body); }
}

async function login(email: string, password: string, userId: string): Promise<Session> {
  const res = await fetch(`${API}/v1/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, password }) });
  const cookie = /settlx_session=([^;]+)/.exec(res.headers.get('set-cookie') ?? '')?.[1];
  const body = await res.json();
  if (!res.ok || !cookie || body.mfaRequired) throw new Error(`login ${email}: ${res.status} ${JSON.stringify(body)}`);
  return new Session(cookie, userId);
}

/** A customer made by SettlX, signed in, KYC approved, in `mode`; a fiat user gets a verified EUR account of their own. */
async function person(op: Session, party: 'BUYER' | 'SELLER', tag: string, mode: 'SECURE' | 'PUBLIC', fiat = false) {
  const suffix = `${Date.now()}-${randomBytes(3).toString('hex')}`;
  const email = `e2e-b2b-${tag}-${suffix}@example.test`;
  const made = await op.call('POST', '/v1/admin/people', { email, name: `E2E b2b ${tag} ${suffix}`, party, country: 'FR' });
  const s = new Renewing(await login(email, made.password, made.userId), () => login(email, made.password, made.userId));
  const k = await repo.upsertKyc({ userId: s.userId!, legalName: `E2E B2B ${tag}`, countryCode: 'FR', documentType: 'passport' });
  await repo.decideKyc(k!.id, { status: 'APPROVED', reviewedBy: 'SETTLX_CLI', note: 'e2e-b2b.ts' });
  const profile = await s.call('GET', '/v1/me/profile');
  if (profile.mode !== mode) await op.call('PUT', `/v1/admin/people/${s.userId}/mode`, { mode: mode.toLowerCase() });
  let accountId: string | null = null;
  if (fiat) {
    await s.call('PUT', '/v1/me/rails', { rails: 'FIAT' });
    const acc = await s.call('POST', '/v1/me/bank-accounts', { holderName: `E2E B2B ${tag}`, accountNumber: `FR76${Date.now()}${randomBytes(4).toString('hex').toUpperCase()}`, currency: 'EUR' });
    await op.call('POST', `/v1/admin/bank-accounts/${acc.id}/verify`, { updatedAt: acc.updatedAt });
    accountId = acc.id;
  }
  return { s, vault: randomBytes(32), accountId };
}
type Person = Awaited<ReturnType<typeof person>>;

const SALE = { buyerCountry: 'FR', hsCode: '080131', originCountry: 'CI', destinationCountry: 'FR', assetDescription: 'E2E b2b cashew, 2 t' };
const TWO = [{ seq: 1, title: 'Loaded', pct: 60 }, { seq: 2, title: 'Delivered', pct: 40 }];
const AMOUNTS = [{ seq: 1, amount: '500.00' }, { seq: 2, amount: '350.00' }];

async function proposedSale(buyer: Person, trader: Person, extra: Record<string, unknown>, milestones = TWO) {
  const sale = await must('the end buyer creates the sale with the trader as seller',
    answer(buyer.s, 'POST', '/v1/deals', { ...SALE, sellerId: trader.s.userId, totalAmount: '1000.00', ...extra }));
  await must('the sale milestones', answer(buyer.s, 'PUT', `/v1/deals/${sale.id}/milestones`, { milestones }));
  await must('the sale is submitted to the trader', answer(buyer.s, 'POST', `/v1/deals/${sale.id}/submit`, {}));
  return sale.id as string;
}

/** The trader buys for the sale, submits the purchase; the supplier accepts it with `acceptBody`. */
async function linkedPair(trader: Person, supplier: Person, saleId: string, acceptBody: Record<string, unknown>, amounts = AMOUNTS) {
  const purchase = await must('the trader buys for the sale', answer(trader.s, 'POST', `/v1/deals/${saleId}/purchase`, { supplierId: supplier.s.userId, amounts }));
  await must('the trader submits the purchase', answer(trader.s, 'POST', `/v1/deals/${purchase.id}/submit`, {}));
  await must('the supplier accepts the purchase with their payout channel', answer(supplier.s, 'POST', `/v1/deals/${purchase.id}/accept`, acceptBody));
  return purchase.id as string;
}

/** The return permit of a party's deal address (payout or refund), signed with their deal key. */
async function permit(p: Person, dealId: string) {
  const r = await p.s.call('GET', `/v1/deals/${dealId}/securex/return-permit`);
  if (!r.needed) return undefined;
  const w = await dealWallet(p.vault, dealId);
  return { signature: await w.signTypedData(r.payload.domain, r.payload.types, r.payload.value), deadline: r.deadline };
}

/** The trader accepts the sale: activation signature, and on a public sale the payout channel (`extra`) and payout permit. */
async function traderAccepts(trader: Person, saleId: string, extra: Record<string, unknown> = {}, publicSale = false) {
  await registerKey(trader.s, trader.vault, saleId);
  const { signature } = await signStep(trader.s, trader.vault, saleId, 'activate');
  const payoutPermit = publicSale ? await permit(trader, saleId) : undefined;
  return answer(trader.s, 'POST', `/v1/deals/${saleId}/accept`, { signature, ...extra, ...(payoutPermit ? { payoutPermit } : {}) });
}

/** SettlX proposes finalisation; the buyer co-signs (activation, and the funding permit). */
async function finalise(op: Session, buyer: Person, saleId: string, extra: Record<string, unknown> = {}) {
  await must('SettlX proposes finalisation', answer(op, 'POST', `/v1/deals/${saleId}/finalise/propose`, {}));
  const act = await signStep(buyer.s, buyer.vault, saleId, 'activate');
  const fundingPermit = await signStep(buyer.s, buyer.vault, saleId, 'permit');
  return must('the end buyer co-signs: the sale is ACTIVE', answer(buyer.s, 'POST', `/v1/deals/${saleId}/finalise/cosign`, {
    activateSignature: act.signature, permitSignature: fundingPermit.signature, permitDeadline: fundingPermit.deadline, ...extra,
  }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
}

/** The trader claims, the buyer accepts, SettlX proposes and the buyer co-signs the release of `seq`. */
async function release(op: Session, buyer: Person, trader: Person, saleId: string, seq: number) {
  await must(`the trader claims milestone ${seq}`, answer(trader.s, 'POST', `/v1/deals/${saleId}/milestones/${seq}/claim`, {}));
  await must(`the end buyer accepts milestone ${seq}`, answer(buyer.s, 'POST', `/v1/deals/${saleId}/milestones/${seq}/accept`, {}));
  await must(`SettlX proposes releasing milestone ${seq}`, answer(op, 'POST', `/v1/deals/${saleId}/milestones/${seq}/release/propose`, {}));
  const sig = await signStep(buyer.s, buyer.vault, saleId, `release-${seq}`);
  await must(`milestone ${seq} released`, answer(buyer.s, 'POST', `/v1/deals/${saleId}/milestones/${seq}/release/cosign`, { signature: sig.signature }),
    (r) => r.status === 200 && r.body?.status === 'EXECUTED');
}

const entries = (userId: string) => db.select().from(schema.accountEntries).where(eq(schema.accountEntries.userId, userId));
/** Ledger amounts (numeric(38,6)) summed in base units: no float ever adds money here. */
const sumOf = (rows: Array<{ amount: string | number }>) => rows.reduce((s, r) => s + ethers.parseUnits(String(r.amount), 6), 0n);
const money6 = (v: string) => ethers.parseUnits(v, 6);
const supplierRows = (purchaseId: string) => db.select().from(schema.securexWithdrawals)
  .where(and(eq(schema.securexWithdrawals.dealId, purchaseId), eq(schema.securexWithdrawals.purpose, 'B2B_SUPPLIER')));

async function securePair(op: Session, label: string, supplierMode: 'SECURE' | 'PUBLIC', chain?: string) {
  console.log(`\n${label}`);
  const buyer = await person(op, 'BUYER', `${label}-buyer`, 'SECURE');
  const trader = await person(op, 'SELLER', `${label}-trader`, 'SECURE');
  const supplier = await person(op, 'SELLER', `${label}-supplier`, supplierMode);
  await must('SettlX makes the seller a trader', answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: true }));
  for (let i = 0; i < 2; i++) await must('test money for the end buyer', answer(buyer.s, 'POST', '/v1/account/devnet-topup', {}));
  const saleId = await proposedSale(buyer, trader, { rail: 'CRYPTO' });
  const wallet = ethers.Wallet.createRandom().address;
  const purchaseId = await linkedPair(trader, supplier, saleId, supplierMode === 'SECURE' ? {} : { sellerPayoutWallet: wallet, chain });
  await must('the trader accepts the sale', traderAccepts(trader, saleId));
  // The account sweep collects the trader's deal address with their return permit.
  const rp = await permit(trader, saleId);
  if (rp) await trader.s.call('POST', `/v1/deals/${saleId}/securex/return-permit`, rp);
  await registerKey(buyer.s, buyer.vault, saleId);
  await finalise(op, buyer, saleId);
  check('the purchase is ACTIVE with its sale', (await repo.get(purchaseId))?.state === 'ACTIVE');
  return { buyer, trader, supplier, saleId, purchaseId, wallet };
}

async function scenarioA(op: Session, decimals: number) {
  const fees = await op.call('GET', '/v1/admin/fees');
  const p = await securePair(op, 'A: secure pair, secure supplier', 'SECURE');
  const sale = await repo.get(p.saleId);
  const b2bBps = Math.max(0, Math.min(fees.b2bFeeBps, 1000 - fees.dealFeeSecureBps));
  check('the sale fee is the base fee plus the back-to-back fee', sale.feeBps === fees.dealFeeSecureBps + b2bBps && sale.b2bFeeBps === b2bBps,
    `${sale.feeBps} = ${fees.dealFeeSecureBps} + ${b2bBps}?`);
  const onChain = await securex()!.sx.readDeal(chainDealId(p.saleId));
  check('the escrow took that fee at activation', onChain.fee === amountsOf({ totalAmount: sale.totalAmount, feeBps: sale.feeBps }, decimals).fee,
    `${onChain.fee}`);
  const view = await p.buyer.s.call('GET', `/v1/deals/${p.saleId}`);
  check('the end buyer sees a back-to-back sale with two fee lines and nothing of the purchase', view.backToBack === true && !!view.b2bFeeAmount && view.b2b === undefined);
  const peek = await answer(p.buyer.s, 'GET', `/v1/deals/${p.purchaseId}`);
  check('the purchase is not found for the end buyer', peek.status === 404, String(peek.status));
  const sView = await p.supplier.s.call('GET', `/v1/deals/${p.purchaseId}`);
  check('the supplier sees their purchase covered', sView.b2b?.covered === true && !('saleDealId' in (sView.b2b ?? {})), JSON.stringify(sView.b2b));
  await release(op, p.buyer, p.trader, p.saleId, 1);
  await release(op, p.buyer, p.trader, p.saleId, 2);
  const paid = await waitFor(() => entries(p.supplier.s.userId!), (rows) => rows.filter((r) => r.kind === 'B2B_SUPPLIER').length === 2, ROW_WAIT_MS);
  check("the supplier's account got 500.00 and 350.00", sumOf(paid.value.filter((r) => r.kind === 'B2B_SUPPLIER')) === money6('850'), JSON.stringify(paid.value));
  const tr = await waitFor(() => entries(p.trader.s.userId!), (rows) => sumOf(rows.filter((r) => r.kind === 'DEAL_RETURN' && r.dealId === p.saleId)) === money6('150'), ROW_WAIT_MS);
  check("the trader's account got the 150.00 margin", !tr.timedOut, JSON.stringify(tr.value));
  const done = await waitFor(() => repo.get(p.purchaseId), (d) => d?.state === 'COMPLETED', ROW_WAIT_MS);
  check('the purchase is COMPLETED and the link CLOSED', !done.timedOut && (await repo.linkOfPurchase(p.purchaseId))?.state === 'CLOSED');
  return p.purchaseId;
}

async function scenarioB(op: Session, chain: string) {
  const p = await securePair(op, `B: secure sale, public supplier paid on ${chain}`, 'PUBLIC', chain);
  check("the supplier's wallet is stamped on the purchase", (await repo.get(p.purchaseId))?.sellerPayoutWallet === p.wallet);
  await release(op, p.buyer, p.trader, p.saleId, 1);
  const rows = await waitFor(() => supplierRows(p.purchaseId), (r) => r.length === 1 && r[0].status === 'PAID', ROW_WAIT_MS);
  check('a B2B_SUPPLIER withdrawal of 500.00 to the supplier wallet, PAID', !rows.timedOut && rows.value[0]?.destination === p.wallet,
    JSON.stringify(rows.value.map((r) => [r.gross, r.status, r.error])));
}

async function scenarioC(op: Session, chain: string, decimals: number) {
  console.log(`\nC: public crypto pair on ${chain}`);
  const buyer = await person(op, 'BUYER', 'C-buyer', 'PUBLIC');
  const trader = await person(op, 'SELLER', 'C-trader', 'PUBLIC');
  const supplier = await person(op, 'SELLER', 'C-supplier', 'PUBLIC');
  await must('SettlX makes the seller a trader', answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: true }));
  const saleId = await proposedSale(buyer, trader, { rail: 'CRYPTO', chain, buyerRefundWallet: ethers.Wallet.createRandom().address });
  const supplierWallet = ethers.Wallet.createRandom().address;
  const purchaseId = await linkedPair(trader, supplier, saleId, { sellerPayoutWallet: supplierWallet });
  check("the supplier's chain is the sale's", (await repo.get(purchaseId))?.chain === chain);
  await must('the trader accepts the sale with a payout wallet and the payout permit',
    traderAccepts(trader, saleId, { sellerPayoutWallet: ethers.Wallet.createRandom().address }, true));
  await registerKey(buyer.s, buyer.vault, saleId);
  await must('SettlX proposes finalisation', answer(op, 'POST', `/v1/deals/${saleId}/finalise/propose`, {}));
  const dep = await buyer.s.call('POST', `/v1/deals/${saleId}/securex/deposits`, {});
  await buyer.s.call('POST', `/v1/deals/${saleId}/securex/deposits/${dep.id}/devnet-pay`, {});
  await waitFor(() => buyer.s.call('GET', `/v1/deals/${saleId}/securex/deposits`), (f: any) => (f.deposits ?? []).some((x: any) => x.status === 'CREDITED'), ROW_WAIT_MS);
  const refundPermit = await permit(buyer, saleId);
  if (refundPermit) await buyer.s.call('POST', `/v1/deals/${saleId}/securex/return-permit`, refundPermit);
  const act = await signStep(buyer.s, buyer.vault, saleId, 'activate');
  const fp = await signStep(buyer.s, buyer.vault, saleId, 'permit');
  await must('the end buyer co-signs: the public sale is ACTIVE', answer(buyer.s, 'POST', `/v1/deals/${saleId}/finalise/cosign`, {
    activateSignature: act.signature, refundPermit, permitSignature: fp.signature, permitDeadline: fp.deadline,
  }), (r) => r.status === 200 && r.body?.status === 'EXECUTED');
  await release(op, buyer, trader, saleId, 1);
  await release(op, buyer, trader, saleId, 2);
  const sup = await waitFor(() => supplierRows(purchaseId), (r) => r.length === 2, ROW_WAIT_MS);
  check('two B2B_SUPPLIER rows to the supplier wallet, 500.00 and 350.00', !sup.timedOut && sup.value.every((r) => r.destination === supplierWallet));
  const traderView = await trader.s.call('GET', `/v1/deals/${saleId}/payouts`);
  const traderPayouts = (traderView.payouts ?? []).filter((r: any) => r.purpose === 'PUBLIC_PAYOUT');
  check("the trader's payouts add up to the 150.00 margin", traderPayouts.reduce((s: bigint, r: any) => s + ethers.parseUnits(String(r.gross), decimals), 0n) === ethers.parseUnits('150', decimals), JSON.stringify(traderPayouts));
  const buyerView = await buyer.s.call('GET', `/v1/deals/${saleId}/payouts`);
  check("the end buyer's payout view shows none of the trader's payouts", (buyerView.payouts ?? []).every((r: any) => r.party === 'BUYER'));
}

async function scenarioD(op: Session, delubac: Session) {
  console.log('\nD: public fiat pair in EUR, one milestone');
  const buyer = await person(op, 'BUYER', 'D-buyer', 'PUBLIC', true);
  const trader = await person(op, 'SELLER', 'D-trader', 'PUBLIC', true);
  const supplier = await person(op, 'SELLER', 'D-supplier', 'PUBLIC', true);
  await must('SettlX makes the seller a trader', answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: true }));
  const saleId = await proposedSale(buyer, trader, { rail: 'FIAT', currency: 'EUR', buyerBankAccountId: buyer.accountId },
    [{ seq: 1, title: 'Delivered', pct: 100 }]);
  const purchaseId = await linkedPair(trader, supplier, saleId, { sellerBankAccountId: supplier.accountId }, [{ seq: 1, amount: '850.00' }]);
  await must('the trader accepts the sale to their verified account', traderAccepts(trader, saleId, { sellerBankAccountId: trader.accountId }, true));
  await registerKey(buyer.s, buyer.vault, saleId);
  const refundPermit = await permit(buyer, saleId);
  const wire = await must('the end buyer opens the wire', answer(buyer.s, 'POST', `/v1/deals/${saleId}/wire`, { refundPermit }));
  await must('Delubac confirms the wire', answer(delubac, 'POST', `/v1/bank/expected/${wire.expected.id}/arrivals`, {
    amount: wire.expected.amount, valueDate: new Date().toISOString().slice(0, 10), bankRef: `E2E-B2B-${Date.now()}`,
  }));
  await waitFor(async () => ({ all: await repo.arrivalsForDeal(saleId), left: await repo.unissuedArrivalCount(saleId) }), (x) => x.all.length > 0 && x.left === 0, ROW_WAIT_MS);
  await finalise(op, buyer, saleId);
  await release(op, buyer, trader, saleId, 1);
  const orders = await waitFor(async () => [
    ...(await repo.wireOrdersForDeal(saleId)).filter((o) => o.party === 'SELLER'),
    ...(await repo.wireOrdersForDeal(purchaseId)).filter((o) => o.party === 'SUPPLIER'),
  ], (o) => o.length === 2, ROW_WAIT_MS);
  check("two wire orders: the trader's on the sale, the supplier's on the purchase", !orders.timedOut, JSON.stringify(orders.value.map((o) => [o.party, o.gross, o.status])));
  for (const o of orders.value) {
    await must(`Delubac sends the ${o.party} wire`, answer(delubac, 'POST', `/v1/bank/wire-orders/${o.id}/sent`, { bankRef: `E2E-B2B-W-${o.id.slice(0, 8)}`, sentDate: new Date().toISOString().slice(0, 10) }));
  }
}

async function scenarioE(op: Session) {
  const p = await securePair(op, 'E: secure sale refunded after one release', 'SECURE');
  await release(op, p.buyer, p.trader, p.saleId, 1);
  await must('SettlX proposes a refund', answer(op, 'POST', `/v1/deals/${p.saleId}/refund/propose`, {}));
  const sig = await signStep(p.buyer.s, p.buyer.vault, p.saleId, 'refund');
  await must('the end buyer co-signs: the sale is REFUNDED', answer(p.buyer.s, 'POST', `/v1/deals/${p.saleId}/refund/cosign`, { signature: sig.signature }));
  const purchase = await repo.get(p.purchaseId);
  const ms = await repo.listMilestones(p.purchaseId);
  check('the purchase is REFUNDED, milestone 2 REFUNDED', purchase?.state === 'REFUNDED' && ms.find((m) => m.seq === 2)?.state === 'REFUNDED',
    `${purchase?.state} ${JSON.stringify(ms.map((m) => [m.seq, m.state]))}`);
  const paid = await waitFor(() => entries(p.supplier.s.userId!), (rows) => rows.some((r) => r.kind === 'B2B_SUPPLIER'), ROW_WAIT_MS);
  check('the supplier was paid for milestone 1 only (500.00)', sumOf(paid.value.filter((r) => r.kind === 'B2B_SUPPLIER')) === money6('500'), JSON.stringify(paid.value));
}

async function scenarioF(op: Session) {
  console.log('\nF: refusals');
  const buyer = await person(op, 'BUYER', 'F-buyer', 'SECURE');
  const trader = await person(op, 'SELLER', 'F-trader', 'SECURE');
  const supplier = await person(op, 'SELLER', 'F-supplier', 'SECURE');
  await must('SettlX makes the seller a trader', answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: true }));
  const saleId = await proposedSale(buyer, trader, { rail: 'CRYPTO' });
  await refusedWith('an amount above its sale tranche', 'B2B_MARGIN_NEGATIVE',
    answer(trader.s, 'POST', `/v1/deals/${saleId}/purchase`, { supplierId: supplier.s.userId, amounts: [{ seq: 1, amount: '600.01' }, { seq: 2, amount: '1.00' }] }));
  const purchase = await must('the trader buys for the sale', answer(trader.s, 'POST', `/v1/deals/${saleId}/purchase`, { supplierId: supplier.s.userId, amounts: AMOUNTS }));
  await must('the trader submits the purchase', answer(trader.s, 'POST', `/v1/deals/${purchase.id}/submit`, {}));
  await refusedWith('the trader cannot accept the sale before the supplier accepted the purchase', 'B2B_PURCHASE_NOT_ACCEPTED', traderAccepts(trader, saleId));
  await refusedWith('SettlX cannot revoke a trader with an open pair', 'TRADER_HAS_OPEN_PAIRS',
    answer(op, 'PUT', `/v1/admin/people/${trader.s.userId}/trader`, { trader: false }));
  await must('the trader cancels the purchase alone, the sale still proposed', answer(trader.s, 'POST', `/v1/deals/${purchase.id}/cancel`, {}));
  check('the sale is an ordinary deal again', (await repo.get(saleId))?.b2bFeeBps === 0);
}

async function scenarioG(purchaseId: string | null) {
  console.log('\nG: the purchase erased after closing');
  if (!purchaseId) { check('scenario A left a closed purchase', false); return; }
  if (process.env.SECUREX_ERASE !== 'on') { console.log('  skip SECUREX_ERASE is not on here: erasure is not running'); return; }
  const gone = await waitFor(() => repo.get(purchaseId), (d) => !!d?.erasedAt, ERASE_WAIT_MS);
  check('the purchase is erased', !gone.timedOut, String(gone.value?.state));
  check('its link and supplier payouts went with it', !(await repo.linkOfPurchase(purchaseId)));
}

async function main() {
  const cfg = securex();
  if (!cfg) throw new Error('this host has no SecureX configuration');
  console.log(`Back-to-back deals, end to end (escrow ${cfg.escrow})`);
  const op = new Renewing(await operatorSession(), () => operatorSession());
  const delubac = await operatorSession('DELUBAC').then((s) => new Renewing(s, () => operatorSession('DELUBAC'))).catch(() => null);
  const decimals = await cfg.sx.tokenDecimals();
  const evm = availableRails().find((n) => n !== 'stellar-testnet') ?? null;
  const run = async <T>(name: string, f: () => Promise<T>): Promise<T | null> => {
    try { return await f(); } catch (e) { check(`${name}: went to the end`, false, String((e as Error).message ?? e)); return null; }
  };
  const closedPurchase = await run('A', () => scenarioA(op, decimals));
  if (evm) {
    await run('B', () => scenarioB(op, evm));
    await run('C', () => scenarioC(op, evm, decimals));
  } else console.log('\n  skip B and C: this deployment runs no EVM rail');
  if (delubac) await run('D', () => scenarioD(op, delubac));
  else check('D: a DELUBAC operator exists to confirm the wire', false);
  await run('E', () => scenarioE(op));
  await run('F', () => scenarioF(op));
  await run('G', () => scenarioG(closedPurchase));
  console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
```

- [ ] **Step 2: Typecheck it**

Run: `cd services/deal-engine && npx tsc --noEmit -p .`
Expected: no errors. (`repo.arrivalsForDeal`, `repo.unissuedArrivalCount`, `repo.wireOrdersForDeal` and `wire.expected.amount` are the names `src/e2e-public-fiat.ts` and the repository use on 2026-11-24.)

Do not run the script here: it needs the devnet host's service, database and keys. The controller runs it there after migrating and deploying.

- [ ] **Step 3: Commit**

```bash
git add services/deal-engine/src/e2e-b2b.ts
git commit -m "An end-to-end script covers back-to-back pairs on the devnet: secure, public crypto and public fiat pairs, a refunded sale, the refusals and the purchase's erasure"
```

---

## Self-review notes (for the executor)

- Spec §1 (trader status, KYC, open pairs, party checks, admin switch): Tasks 1, 10. §2 (purchase creation and its checks in order, link and fee, supplier acceptance and channel, activation in one transaction, cancellation before activation): Tasks 2, 3. §3 (visibility, covered, documents forward, public-crypto trace accepted): Task 4. §4 (DUE rows at release, chain-ahead guard, supplier first, per-channel writes, PAID in the trader's transaction, completion, sale refund, purchase disputes and SettlX's signature, resolve): Tasks 5-8. §5 (purchase erasure branch, links and payouts deleted by `eraseDeal`, compliance snapshot, `owedBeforeErase`): Task 9. §6 (screens, locales, refusal coverage): Tasks 1, 10, 11. §8 (unit tests listed per task; devnet scenarios): every task, Task 12.
- Names used across tasks: `b2bRole` ('SALE' | 'PURCHASE'), `b2bFeeBps`, `DealLink`, `liveLinkOfSale`, `linkOfPurchase`, `forceStateInTx`, `chainAuditInTx`, `B2bSplitPort.context/split`, `SplitContext.due/splitRefs`, `supplierCollectRef`, `TxSink`/`DB_SINK`, `owedBeforeErase`/`owedBeforeEraseOf`. A rename in one task must be carried into the later ones.
