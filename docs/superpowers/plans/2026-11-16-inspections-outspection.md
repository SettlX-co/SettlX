# Inspections through Outspection Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A buyer makes any milestone of a SecureX deal depend on a physical inspection ordered from Outspection's network, stating the quantity and packing to inspect; a SettlX operator carries each order to outspection.com by hand (provider `manual`), the accepted offer's price is charged to the guaranty fund on the buyer's signature (the buyer can top the fund up mid-deal when it is short), SettlX pays back what a cancellation after acceptance leaves owing, and the verdict gates the milestone's release. The in-house inspector flow is retired.

**Architecture:** Pure rules shared by the engine and the app live in `packages/shared/src/inspections.ts` (terms, site and window parsing, offer ranking, who acts next). The deal-engine gets an `inspections/` module: a state machine (`order-machine.ts`, the only code that changes an order's status, written against an `InspectionStore` port so it is unit-tested in memory), a provider interface (`manual` now), a release gate, the copy-ready Outspection request, an inbox of what waits on each party, a drizzle store, and the Fastify routes registered from `server.ts`. The fee goes through the existing SecureX guaranty-fund charge, extended with a per-order charge slot so a re-inspection gets its own nonce. A guaranty-fund top-up needs a contract change: `DealEscrow` fixes the buffer at `create` and pulls money only in `fund`, so a buyer-signed `topUpBuffer` is added in the chain repo (`D:\Sermium\private blockchain`), relayed by `@settlx/securex` and driven by the deal-engine like funding is. The web app gets a terms editor in deal creation, a site form during negotiation, an inspection card per milestone, an inbox on the deals screen, and a SettlX-only operator console.

**Tech Stack:** TypeScript, pnpm + Turborepo, Fastify 5, Drizzle ORM 0.45 on Postgres (hand-written SQL migrations), ethers 6, Jest + ts-jest, React 19 + Vite + i18next.

**Spec:** `docs/superpowers/specs/2026-11-16-inspections-outspection-design.md` (approved approach A).

## Global Constraints

- Branch `reserve-custody`, repo `D:\Sermium\SettlX-rc`. Do not push.
- Task 2a works in the chain repo `D:\Sermium\private blockchain` (its own git, on its current branch): same commit rules, exact paths only, never stage its untracked `docs/SettlX · Investor Deck.*` files, do not push. `artifacts/`, `typechain-types/` and `packages/core/dist/` are ignored there and are never staged.
- A contract change on SecureX means a NEW `DealEscrow` deployment (`scripts/upgrade-escrow.ts`): deals live inside the contract, so every deal on the old escrow is orphaned. On the devnet that is accepted (devnet data is disposable); the script refuses to run without `I_UNDERSTAND_THIS_ORPHANS_DEALS=yes` once a deal exists. Task 18 covers it.
- Commit messages: plain sentences saying what now holds, in the repo's style (see `git log --oneline -10`). No `Co-Authored-By`, no Claude or AI attribution, no conventional-commit prefixes.
- Stage exact paths only (`git add <path> <path>`), never `git add -A` or `git add .`. Delete tracked files with `git rm <path>`.
- Never stage `contracts/escrow/test_snapshots/**` (already modified in the working tree, not ours) or `.superpowers/`.
- Tests make no network calls: the order machine is tested with an in-memory store, SecureX and the fund are faked, the database is mocked where a repository method is tested.
- Never read `.env` files and never print secrets (keys, tokens, passwords, `DOC_ENCRYPTION_KEY`).
- Comments explain why, not what. When a change makes an existing comment untrue, update that comment in the same task.
- Inspections need a deal that settles on SecureX (the fee is a SecureX guaranty-fund charge); any other deal is refused with `INSPECTION_NEEDS_SECUREX`.
- Every machine-readable refusal `code: 'X'` written in `server.ts` or in a file listed in `LITERAL_CODE_SOURCES` (`services/deal-engine/src/error-code-coverage.test.ts`) must appear in the web source or in that test's `MESSAGE_IS_ENOUGH` list.
- Every user-visible string in the web app goes through i18next and exists in all five locales (`en`, `fr`, `zh`, `uk`, `ru`): the repo keeps them at parity.
- No push or e-mail channel exists (checked: no notification, mail, SMTP or webhook code in `services/deal-engine/src` or `apps/web/src`; screens poll through `apps/web/src/usePolling.ts`). "Notify whoever acts next" is therefore: an audit event per transition, the parties' inbox (`GET /v1/inspections/inbox`) shown on the deals screen, and the operator queue with a nav badge, all polled every 30 s.
- Devnet data is disposable: no backfill of existing deals or `inspection_missions` rows.

## Commands (verified 2026-11-16)

| Package | Unit tests | Typecheck / build |
|---|---|---|
| `packages/shared` | `cd packages/shared && npx jest src/inspections.test.ts` | `cd packages/shared && npx tsc -b` (rebuilds `dist`, which the engine and the app import; run after every shared change) |
| `services/deal-engine` | `cd services/deal-engine && npx jest <path>`; whole suite `npx jest` | `cd services/deal-engine && npx tsc --noEmit` (test files are excluded from it; ts-jest type-checks them when they run) |
| `apps/web` | none (no test runner in the app) | `cd apps/web && npx tsc -b` (not `tsc -p .`, which checks nothing); build `SETTLX_BASE=app pnpm build` in Git Bash, `$env:SETTLX_BASE='app'; pnpm build` in PowerShell |
| chain repo `D:\Sermium\private blockchain` | `npx hardhat test test/DealEscrow.buffer.test.ts` (34 passing on 2026-11-16, ~20 s); whole suite `npx hardhat test` | `npx tsc --noEmit -p .`; rebuild `@securex/core` with `cd packages/core && npx tsc -b .` (SettlX links its `dist`) |
| `services/securex` | `cd services/securex && npx jest src/top-up.test.ts test/escrow.int.test.ts` (the second needs the rebuilt `@securex/core`) | `cd services/securex && npx tsc -b` (rebuilds `dist`, which the deal-engine imports) |

Migrations are hand-written SQL in `services/deal-engine/drizzle/NNNN_name.sql` with `--> statement-breakpoint` between statements, plus an entry in `drizzle/meta/_journal.json` (`when` steps by 86400000). No snapshot is generated. They are applied with `pnpm db:migrate` on the devnet host (Task 18).

## File Structure

**chain repo `D:\Sermium\private blockchain`**
- Modify `contracts/DealEscrow.sol` (`topUpBuffer`, `BufferToppedUp`), `src/eip712.ts` (`TOP_UP_BUFFER_TYPES`), `packages/core/src/index.ts` (export it), `test/DealEscrow.buffer.test.ts`.

**services/securex**
- Modify `src/typed-data.ts`, `src/abi.ts`, `src/escrow.ts`, `src/index.ts`; create `src/top-up.test.ts`.

**packages/shared**
- Create `src/inspections.ts`: scope, site-type, quantity-unit, packing, status, verdict, file-kind constants and types; `parseInspectionTerms`, `parseInspectionGoods`, `parseInspectionSite`, `parseInspectionWindow`, `isIsoDate`, `inspectionSiteMissing`, `rankOffers`, `nextInspectionActor`.
- Create `src/inspections.test.ts`. Modify `src/index.ts` (export it).

**services/deal-engine**
- Create `drizzle/0037_inspection_orders.sql`; modify `drizzle/meta/_journal.json`.
- Modify `src/db/schema.ts`: milestone inspection columns; `inspectionOrders`, `inspectionOffers`, `inspectionResults`, `inspectionFiles`.
- Modify `src/crypto/schema-map.ts` (+ test): encrypted inspection columns.
- Modify `src/deal.repository.ts`: export `pgErrorCode`; `replaceMilestones` carries inspection terms and keeps the seller's site; `setInspectionSite`; `eraseDeal` erases inspections. Create `src/deal.repository.erase-inspections.test.ts`.
- Modify `src/securex/nonces.ts`, `src/securex/actions.ts`, `src/securex/settlement.ts` (+ their tests): charge slots.
- Create `src/inspections/types.ts`, `refusals.ts`, `provider.ts`, `milestone-terms.ts`, `release-gate.ts`, `order-machine.ts`, `summary.ts`, `inbox.ts`, `store.ts`, `routes.ts`, and tests `provider.test.ts`, `milestone-terms.test.ts`, `release-gate.test.ts`, `order-machine.test.ts`, `summary.test.ts`, `inbox.test.ts`.
- Modify `src/server.ts`: inspection-aware milestones, routes registration, fee path, order creation at validation, accept gate, release gate, retirement of the in-house inspector flow, guaranty-fund top-up routes.
- Create `drizzle/0038_fund_top_ups.sql`, `src/securex/top-up.ts` (+ test); modify `src/securex/runtime.ts`, `src/accounts/ledger.ts` (`DEAL_TOPUP`): the top-up.
- Modify `src/error-code-coverage.test.ts`.

**apps/web**
- Create `src/inspection-refusal.ts`, `src/fund-refusal.ts`, `src/components/InspectionTermsEditor.tsx`, `src/components/InspectionSiteForm.tsx`, `src/components/InspectionsSection.tsx`, `src/components/InspectionCard.tsx`, `src/components/InspectionInbox.tsx`, `src/components/TopUpPanel.tsx`, `src/Inspections.tsx`.
- Modify `src/api.ts`, `src/securex-sign.ts`, `src/components/CreateDealModal.tsx`, `src/DealDetail.tsx`, `src/Deals.tsx`, `src/App.tsx`, `src/Admin.tsx`, `src/locales/{en,fr,zh,uk,ru}.json`.
- Delete `src/Control.tsx`.

---

### Task 1: Shared inspection terms

**Files:**
- Create: `packages/shared/src/inspections.ts`
- Create: `packages/shared/src/inspections.test.ts`
- Modify: `packages/shared/src/index.ts` (append one export line)

**Interfaces:**
- Produces (exported from `@settlx/shared`):
  - `INSPECTION_SCOPES`, `InspectionScope`; `INSPECTION_SITE_TYPES`, `InspectionSiteType`; `INSPECTION_ORDER_STATUSES`, `InspectionOrderStatus`; `INSPECTION_ORDER_ENDED: readonly InspectionOrderStatus[]` (`CLOSED`, `CANCELLED`); `INSPECTION_VERDICTS`, `InspectionVerdict`; `InspectionOfferStatus`; `INSPECTION_FILE_KINDS`, `InspectionFileKind`.
  - `InspectionCriterion { name; target; limit; unit }`, `InspectionTerms { scopes; criteria; goods: InspectionGoods }`, `InspectionSite { country; city; siteType; address; contactName; contactPhone }`, `InspectionWindow { from; to }`, `InspectionParse<T>`, `InspectionActor = 'OPERATOR' | 'BUYER'`.
  - `INSPECTION_QUANTITY_UNITS` (`t`, `bags`, `containers`, `units`), `InspectionQuantityUnit`; `INSPECTION_PACKING_TYPES` (`bulk`, `bags`, `containers`), `InspectionPackingType`; `InspectionGoods { quantity: string; unit; packing; packingDetail: string }`; `parseInspectionGoods(raw: unknown): InspectionParse<InspectionGoods>`; `nextInspectionActor` also takes `refundDue`/`refundPaidAt` (a cancelled order owing a refund waits on the operator).
  - `isIsoDate(s: unknown): s is string`, `parseInspectionTerms(raw: unknown): InspectionParse<InspectionTerms>`, `parseInspectionSite(raw: unknown): InspectionParse<InspectionSite>`, `parseInspectionWindow(raw: unknown, today: string): InspectionParse<InspectionWindow>`, `inspectionSiteMissing(m): boolean`, `rankOffers<T>(offers: readonly T[]): T[]`, `nextInspectionActor(o): InspectionActor | null`.

- [ ] **Step 1: Write the failing test**

Create `packages/shared/src/inspections.test.ts`:

```ts
import {
  inspectionSiteMissing, isIsoDate, nextInspectionActor, parseInspectionGoods, parseInspectionSite, parseInspectionTerms,
  parseInspectionWindow, rankOffers,
} from './inspections';

const goods = { quantity: '500', unit: 't', packing: 'bags', packingDetail: '50 kg jute bags' };

describe('inspection terms the buyer sets on a milestone', () => {
  it('keeps the scopes once each, the criteria trimmed, and the quantity and packing to inspect', () => {
    const r = parseInspectionTerms({
      scopes: ['quantity', 'lab', 'quantity'],
      criteria: [{ name: ' Moisture ', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', limit: '≥ 47', unit: 'lbs' }],
      goods,
    });
    expect(r).toEqual({
      ok: true,
      value: {
        scopes: ['quantity', 'lab'],
        criteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', target: '', limit: '≥ 47', unit: 'lbs' }],
        goods,
      },
    });
  });

  it.each([
    [{ scopes: [], goods }, /at least one/],
    [{ scopes: ['taste'], goods }, /unknown inspection scope/],
    [{ scopes: ['lab'], criteria: [{ name: '', limit: '1' }], goods }, /needs a name/],
    [{ scopes: ['lab'], criteria: [{ name: 'Ash' }], goods }, /target or a limit/],
    [{ scopes: ['lab'], criteria: [{ name: 'Ash', limit: '1' }, { name: 'ash', limit: '2' }], goods }, /twice/],
    [{ scopes: ['lab'] }, /quantity/],
    [null, /object/],
  ])('refuses %j', (raw, why) => {
    const r = parseInspectionTerms(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });
});

describe('the quantity and packing the buyer states', () => {
  it('takes a quantity above zero, a known unit and packing, and an optional packing detail', () => {
    expect(parseInspectionGoods({ quantity: ' 12.5 ', unit: 'containers', packing: 'containers' }))
      .toEqual({ ok: true, value: { quantity: '12.5', unit: 'containers', packing: 'containers', packingDetail: '' } });
    expect(parseInspectionGoods({ quantity: 20, unit: 'bags', packing: 'bulk', packingDetail: ' loose ' }))
      .toEqual({ ok: true, value: { quantity: '20', unit: 'bags', packing: 'bulk', packingDetail: 'loose' } });
  });

  it.each([
    [{ ...goods, quantity: '0' }, /quantity/],
    [{ ...goods, quantity: '-3' }, /quantity/],
    [{ ...goods, quantity: 'lots' }, /quantity/],
    [{ ...goods, unit: 'kg' }, /unit/],
    [{ ...goods, packing: 'crates' }, /packing/],
    [{ ...goods, packingDetail: 'x'.repeat(201) }, /packing detail/],
    [undefined, /quantity/],
  ])('refuses %j', (raw, why) => {
    const r = parseInspectionGoods(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });
});

describe('the inspection site and window the seller gives', () => {
  const site = { country: 'sn', city: 'Dakar', siteType: 'port', address: 'Môle 8', contactName: 'A. Diop', contactPhone: '+221 77 000 00 00' };

  it('accepts a full site and upper-cases the country', () => {
    expect(parseInspectionSite(site)).toEqual({ ok: true, value: { ...site, country: 'SN' } });
  });

  it.each([
    [{ ...site, country: 'Senegal' }, /alpha-2/],
    [{ ...site, siteType: 'ship' }, /site type/],
    [{ ...site, city: ' ' }, /city/],
    [{ ...site, contactPhone: 'call me' }, /phone/],
  ])('refuses %j', (raw, why) => {
    const r = parseInspectionSite(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(why);
  });

  it('takes a window of real dates that starts today or later and ends after it starts', () => {
    expect(parseInspectionWindow({ from: '2026-12-01', to: '2026-12-05' }, '2026-11-16'))
      .toEqual({ ok: true, value: { from: '2026-12-01', to: '2026-12-05' } });
    expect(parseInspectionWindow({ from: '2026-12-05', to: '2026-12-01' }, '2026-11-16').ok).toBe(false);
    expect(parseInspectionWindow({ from: '2026-11-15', to: '2026-12-01' }, '2026-11-16').ok).toBe(false);
    expect(parseInspectionWindow({ from: '2026-02-30', to: '2026-03-01' }, '2026-01-01').ok).toBe(false);
  });

  it('reads ISO dates only', () => {
    expect(isIsoDate('2026-02-28')).toBe(true);
    expect(isIsoDate('2026-02-29')).toBe(false);
    expect(isIsoDate('28/02/2026')).toBe(false);
    expect(isIsoDate(20260228)).toBe(false);
  });

  it('says a site is missing only on an inspected milestone without site or window', () => {
    expect(inspectionSiteMissing({ inspectionRequired: false })).toBe(false);
    expect(inspectionSiteMissing({ inspectionRequired: true, inspectionSite: site, inspectionWindow: null })).toBe(true);
    expect(inspectionSiteMissing({ inspectionRequired: true, inspectionSite: null, inspectionWindow: { from: 'a', to: 'b' } })).toBe(true);
    expect(inspectionSiteMissing({ inspectionRequired: true, inspectionSite: site, inspectionWindow: { from: 'a', to: 'b' } })).toBe(false);
  });
});

describe('offers and who acts next', () => {
  it('ranks offers by price, then by the earliest proposed date, undated last', () => {
    const ranked = rankOffers([
      { id: 'a', price: '500.00', proposedDate: '2026-12-01' },
      { id: 'b', price: '450.00', proposedDate: null },
      { id: 'c', price: '450.00', proposedDate: '2026-12-03' },
    ]);
    expect(ranked.map((o) => o.id)).toEqual(['c', 'b', 'a']);
  });

  it.each([
    ['REQUESTED', null, null, 'OPERATOR'],
    ['QUOTING', null, null, 'OPERATOR'],
    ['QUOTED', null, null, 'BUYER'],
    ['ACCEPTED', null, null, 'OPERATOR'],
    ['SCHEDULED', null, null, 'OPERATOR'],
    ['REPORTED', 'PASS', null, null],
    ['REPORTED', 'CONDITIONAL', null, 'BUYER'],
    ['REPORTED', 'CONDITIONAL', '2026-12-10T10:00:00Z', null],
    ['REPORTED', 'FAIL', null, 'BUYER'],
    ['CLOSED', 'PASS', null, null],
    ['CANCELLED', null, null, null],
  ] as const)('%s %s (accepted with reserve: %s) waits on %s', (status, verdict, conditionalAcceptedAt, who) => {
    expect(nextInspectionActor({ status, verdict, conditionalAcceptedAt })).toBe(who);
  });

  it('keeps a cancelled order waiting on SettlX until a refund it owes the buyer is paid', () => {
    const cancelled = { status: 'CANCELLED' as const, verdict: null };
    expect(nextInspectionActor({ ...cancelled, refundDue: '300.00', refundPaidAt: null })).toBe('OPERATOR');
    expect(nextInspectionActor({ ...cancelled, refundDue: '300.00', refundPaidAt: '2026-12-01T10:00:00Z' })).toBeNull();
    expect(nextInspectionActor({ ...cancelled, refundDue: null })).toBeNull();
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd packages/shared && npx jest src/inspections.test.ts`
Expected: FAIL with "Cannot find module './inspections'".

- [ ] **Step 3: Write the implementation**

Create `packages/shared/src/inspections.ts`:

```ts
/**
 * Inspections ordered through Outspection: the terms a buyer attaches to a
 * milestone, the site a seller names for it, and the few rules the
 * deal-engine and the app must read the same way, so a form never accepts
 * what the server then refuses (docs/superpowers/specs/2026-11-16-inspections-outspection-design.md).
 */

export const INSPECTION_SCOPES = ['quantity', 'sampling', 'lab', 'loading', 'documents', 'condition', 'arrival'] as const;
export type InspectionScope = (typeof INSPECTION_SCOPES)[number];

export const INSPECTION_SITE_TYPES = ['port', 'warehouse', 'factory', 'yard'] as const;
export type InspectionSiteType = (typeof INSPECTION_SITE_TYPES)[number];

export const INSPECTION_ORDER_STATUSES = [
  'REQUESTED', 'QUOTING', 'QUOTED', 'ACCEPTED', 'SCHEDULED', 'REPORTED', 'CLOSED', 'CANCELLED',
] as const;
export type InspectionOrderStatus = (typeof INSPECTION_ORDER_STATUSES)[number];
/** An order in one of these is over: only then may a new order be opened on its milestone. */
export const INSPECTION_ORDER_ENDED: readonly InspectionOrderStatus[] = ['CLOSED', 'CANCELLED'];

export const INSPECTION_VERDICTS = ['PASS', 'CONDITIONAL', 'FAIL'] as const;
export type InspectionVerdict = (typeof INSPECTION_VERDICTS)[number];

export type InspectionOfferStatus = 'OPEN' | 'ACCEPTED' | 'DECLINED' | 'EXPIRED';

export const INSPECTION_FILE_KINDS = ['REPORT_PDF', 'PHOTO', 'LAB_CERT', 'OTHER'] as const;
export type InspectionFileKind = (typeof INSPECTION_FILE_KINDS)[number];

export const INSPECTION_QUANTITY_UNITS = ['t', 'bags', 'containers', 'units'] as const;
export type InspectionQuantityUnit = (typeof INSPECTION_QUANTITY_UNITS)[number];

export const INSPECTION_PACKING_TYPES = ['bulk', 'bags', 'containers'] as const;
export type InspectionPackingType = (typeof INSPECTION_PACKING_TYPES)[number];

export interface InspectionCriterion { name: string; target: string; limit: string; unit: string }
/** What is to be inspected: Outspection's request form asks for the total quantity, its unit and the packing. */
export interface InspectionGoods {
  quantity: string; unit: InspectionQuantityUnit; packing: InspectionPackingType; packingDetail: string;
}
export interface InspectionTerms { scopes: InspectionScope[]; criteria: InspectionCriterion[]; goods: InspectionGoods }
export interface InspectionSite {
  country: string; city: string; siteType: InspectionSiteType; address: string; contactName: string; contactPhone: string;
}
export interface InspectionWindow { from: string; to: string }

export type InspectionParse<T> = { ok: true; value: T } | { ok: false; error: string };

/** Who an order waits on. The seller never does: their part (the site) is a deal term, before any order. */
export type InspectionActor = 'OPERATOR' | 'BUYER';

const MAX_CRITERIA = 20;

/** Trimmed text of at most `max` characters; null when not text or too long. */
function text(v: unknown, max = 200): string | null {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  return s.length <= max ? s : null;
}

export function isIsoDate(s: unknown): s is string {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  // Round-tripping rejects dates Date would silently roll over (2026-02-30 is March 2nd).
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

export function parseInspectionTerms(raw: unknown): InspectionParse<InspectionTerms> {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'inspection terms must be an object' };
  const r = raw as { scopes?: unknown; criteria?: unknown };
  if (!Array.isArray(r.scopes) || r.scopes.length === 0) return { ok: false, error: 'pick at least one inspection scope' };
  const scopes: InspectionScope[] = [];
  for (const s of r.scopes) {
    if (!(INSPECTION_SCOPES as readonly unknown[]).includes(s)) {
      return { ok: false, error: `unknown inspection scope ${JSON.stringify(s)}` };
    }
    if (!scopes.includes(s as InspectionScope)) scopes.push(s as InspectionScope);
  }
  const given = r.criteria ?? [];
  if (!Array.isArray(given)) return { ok: false, error: 'criteria must be a list' };
  if (given.length > MAX_CRITERIA) return { ok: false, error: `at most ${MAX_CRITERIA} criteria` };
  const criteria: InspectionCriterion[] = [];
  for (const c of given) {
    const o = (c ?? {}) as Record<string, unknown>;
    const name = text(o.name);
    if (!name) return { ok: false, error: 'every criterion needs a name' };
    const target = text(o.target ?? '');
    const limit = text(o.limit ?? '');
    const unit = text(o.unit ?? '', 20);
    if (target === null || limit === null || unit === null) return { ok: false, error: `criterion "${name}" has a field that is too long` };
    if (!target && !limit) return { ok: false, error: `criterion "${name}" needs a target or a limit` };
    // Results are recorded against the criterion's name, so two of one name could not be told apart.
    if (criteria.some((x) => x.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, error: `criterion "${name}" is listed twice` };
    }
    criteria.push({ name, target, limit, unit });
  }
  const goods = parseInspectionGoods((raw as { goods?: unknown }).goods);
  if (!goods.ok) return goods;
  return { ok: true, value: { scopes, criteria, goods: goods.value } };
}

/** The quantity and packing to inspect. Part of the terms the seller accepts, so checked as strictly as they are. */
export function parseInspectionGoods(raw: unknown): InspectionParse<InspectionGoods> {
  const g = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const quantity = typeof g.quantity === 'string' ? g.quantity.trim() : typeof g.quantity === 'number' ? String(g.quantity) : '';
  if (!/^\d{1,12}(\.\d{1,3})?$/.test(quantity) || Number(quantity) <= 0) {
    return { ok: false, error: 'enter the quantity to inspect, a number above zero' };
  }
  if (!(INSPECTION_QUANTITY_UNITS as readonly unknown[]).includes(g.unit)) {
    return { ok: false, error: 'the quantity unit is t, bags, containers or units' };
  }
  if (!(INSPECTION_PACKING_TYPES as readonly unknown[]).includes(g.packing)) {
    return { ok: false, error: 'the packing is bulk, bags or containers' };
  }
  const packingDetail = text(g.packingDetail ?? '');
  if (packingDetail === null) return { ok: false, error: 'the packing detail is at most 200 characters' };
  return {
    ok: true,
    value: { quantity, unit: g.unit as InspectionQuantityUnit, packing: g.packing as InspectionPackingType, packingDetail },
  };
}

export function parseInspectionSite(raw: unknown): InspectionParse<InspectionSite> {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'the inspection site is missing' };
  const r = raw as Record<string, unknown>;
  const country = typeof r.country === 'string' ? r.country.trim().toUpperCase() : '';
  if (!/^[A-Z]{2}$/.test(country)) return { ok: false, error: 'the site country is an ISO-3166 alpha-2 code' };
  if (!(INSPECTION_SITE_TYPES as readonly unknown[]).includes(r.siteType)) {
    return { ok: false, error: 'the site type is port, warehouse, factory or yard' };
  }
  const city = text(r.city);
  const address = text(r.address, 300);
  const contactName = text(r.contactName);
  const contactPhone = text(r.contactPhone, 30);
  if (!city) return { ok: false, error: 'enter the city' };
  if (!address) return { ok: false, error: 'enter the address' };
  if (!contactName) return { ok: false, error: 'enter who to contact on site' };
  if (!contactPhone || !/^\+?[0-9 ().-]{5,29}$/.test(contactPhone)) return { ok: false, error: "enter the on-site contact's phone number" };
  return { ok: true, value: { country, city, siteType: r.siteType as InspectionSiteType, address, contactName, contactPhone } };
}

/** The dates the goods can be inspected. `today` is passed in so the rule is testable and the same on both sides. */
export function parseInspectionWindow(raw: unknown, today: string): InspectionParse<InspectionWindow> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const from = r.from;
  const to = r.to;
  if (!isIsoDate(from) || !isIsoDate(to)) return { ok: false, error: 'the window is two dates (YYYY-MM-DD)' };
  if (from > to) return { ok: false, error: 'the window ends before it starts' };
  if (from < today) return { ok: false, error: 'the window cannot start in the past' };
  return { ok: true, value: { from, to } };
}

/** An inspected milestone the seller cannot accept yet: its site or its window is still missing. */
export function inspectionSiteMissing(m: { inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown }): boolean {
  return m.inspectionRequired === true && (!m.inspectionSite || !m.inspectionWindow);
}

/** The order the buyer sees offers in: cheapest first, then the earliest proposed date, undated last. */
export function rankOffers<T extends { price: string; proposedDate: string | null }>(offers: readonly T[]): T[] {
  return [...offers].sort((a, b) => Number(a.price) - Number(b.price)
    || (a.proposedDate ?? '9999-12-31').localeCompare(b.proposedDate ?? '9999-12-31'));
}

export function nextInspectionActor(o: {
  status: InspectionOrderStatus; verdict: InspectionVerdict | null; conditionalAcceptedAt?: unknown;
  /** What a cancellation after acceptance left owing the buyer, and when SettlX paid it back. */
  refundDue?: string | null; refundPaidAt?: unknown;
}): InspectionActor | null {
  switch (o.status) {
    case 'CANCELLED':
      return o.refundDue && Number(o.refundDue) > 0 && !o.refundPaidAt ? 'OPERATOR' : null;
    case 'REQUESTED': case 'QUOTING': case 'ACCEPTED': case 'SCHEDULED':
      return 'OPERATOR';
    case 'QUOTED':
      return 'BUYER';
    case 'REPORTED':
      // A pass needs nobody: the release signers act as on any milestone.
      if (o.verdict === 'FAIL') return 'BUYER';
      if (o.verdict === 'CONDITIONAL' && !o.conditionalAcceptedAt) return 'BUYER';
      return null;
    default:
      return null;
  }
}
```

Append to `packages/shared/src/index.ts`:

```ts
export * from './inspections';
```

- [ ] **Step 4: Run test to verify it passes, then rebuild the package**

Run: `cd packages/shared && npx jest src/inspections.test.ts`
Expected: PASS (all tests).
Run: `cd packages/shared && npx tsc -b`
Expected: exits 0, `dist/inspections.js` and `dist/inspections.d.ts` exist.

- [ ] **Step 5: Commit**

```bash
git add packages/shared/src/inspections.ts packages/shared/src/inspections.test.ts packages/shared/src/index.ts
git commit -m "The shared package reads a milestone's inspection terms, with the quantity, unit and packing to inspect, the seller's inspection site and window, ranks inspection offers by price then date, and says whom an inspection order waits on, a cancelled one included while it owes the buyer a refund, so the engine and the app apply one rule"
```

---

### Task 2: A charge slot per inspection order

A milestone can be inspected more than once (a re-inspection after a fail, or a new order after a cancellation), and the escrow accepts each nonce once per deal. Today the charge nonce is `1000 + seq`, so a second charge on one milestone could never execute. Each order gets a charge slot `0..8`; slot 0 keeps today's nonce and signature name.

**Files:**
- Modify: `services/deal-engine/src/securex/nonces.ts`
- Modify: `services/deal-engine/src/securex/actions.ts:19-24,52-56,124-128`
- Modify: `services/deal-engine/src/securex/settlement.ts:3,191-201`
- Modify: `services/deal-engine/src/server.ts` (import line 24, `actionName` at ~366)
- Test: `services/deal-engine/src/securex/actions.test.ts`, `services/deal-engine/src/securex/settlement.test.ts`

**Interfaces:**
- Produces: `NONCE.charge(seq: number, slot = 0): bigint` = `1000 + 100*slot + seq`; `MAX_CHARGE_SLOT = 8`; `SecurexAction` charge variant `{ kind: 'charge'; seq: number; slot?: number }`; `parseAction('charge-<seq>-<slot>')` for slot 1..8; `chargeActionName(seq: number, slot = 0): string` (`charge-2`, `charge-2-1`); `SecurexSettlement.charge(deal, seq, slot = 0)`.

- [ ] **Step 1: Write the failing tests**

In `services/deal-engine/src/securex/actions.test.ts`, change the import of `./actions` to also import `chargeActionName` (keep the names it already imports), and change `import { NONCE } from './nonces';` to `import { NONCE, MAX_CHARGE_SLOT } from './nonces';`. Then add inside `describe('the nonce table', ...)`:

```ts
  it('gives each inspection order of a milestone its own charge nonce, clear of every other action', () => {
    const charges = [];
    for (let slot = 0; slot <= MAX_CHARGE_SLOT; slot++) for (const seq of [1, 2, 99]) charges.push(NONCE.charge(seq, slot));
    const others = [NONCE.activate, NONCE.release(1), NONCE.release(99), NONCE.dispute, NONCE.refund,
      NONCE.destroy.BUYER, NONCE.destroy.SELLER, NONCE.destroy.SETTLX];
    const all = [...charges, ...others];
    expect(new Set(all.map(String)).size).toBe(all.length);
    // Slot 0 is today's nonce: charges already signed keep working.
    expect(NONCE.charge(3, 0)).toBe(NONCE.charge(3));
    expect(NONCE.charge(3, 1)).toBe(1103n);
  });
```

and inside `describe('what each party signs', ...)`:

```ts
  it('reads a charge slot after the milestone, and only on a charge', () => {
    expect(parseAction('charge-3-2')).toEqual({ kind: 'charge', seq: 3, slot: 2 });
    expect(parseAction('charge-3-9')).toBeNull();
    expect(parseAction('charge-3-0')).toBeNull();
    expect(parseAction('release-3-2')).toBeNull();
    expect(chargeActionName(3)).toBe('charge-3');
    expect(chargeActionName(3, 2)).toBe('charge-3-2');
  });

  it('charges a later inspection order of a milestone with that order\'s nonce', async () => {
    const p = await payloadFor(env, deal, { kind: 'charge', seq: 3, slot: 1 }, { chargeAmount: 150_000_000n });
    expect(p.value.nonce).toBe(NONCE.charge(3, 1));
  });
```

In `services/deal-engine/src/securex/settlement.test.ts`, add inside `describe('charging the guaranty fund', ...)`:

```ts
  it('charges a re-inspection with its own signature and nonce', async () => {
    const { s, calls, stored } = harness();
    stored['charge-2-1'] = { BUYER: { signature: await sig(buyerKey, { kind: 'charge', seq: 2, slot: 1 }, { chargeAmount: 90_000_000n }), meta: { amount: '90000000' } } };
    await s.charge({ ...deal, escrowContractId: chainDealId(deal.id) }, 2, 1);
    const [, , to, amount, nonce] = calls.find((c) => c[0] === 'chargeBuffer')!;
    expect([to, amount, nonce]).toEqual([platform.address, 90_000_000n, NONCE.charge(2, 1)]);
  });

  it('does not take the first order\'s signature for a re-inspection', async () => {
    const { s, stored } = harness();
    stored['charge-2'] = { BUYER: { signature: await sig(buyerKey, { kind: 'charge', seq: 2 }, { chargeAmount: 150_000_000n }), meta: { amount: '150000000' } } };
    await expect(s.charge({ ...deal, escrowContractId: chainDealId(deal.id) }, 2, 1)).rejects.toThrow(/buyer has not approved/);
  });
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd services/deal-engine && npx jest src/securex/actions.test.ts src/securex/settlement.test.ts`
Expected: FAIL (`MAX_CHARGE_SLOT` and `chargeActionName` are not exported; `NONCE.charge(3, 1)` is 1003n).

- [ ] **Step 3: Implement**

`services/deal-engine/src/securex/nonces.ts` — replace the whole doc comment and object with:

```ts
/**
 * The nonce each action of a SecureX deal is signed with.
 *
 * `DealEscrow` accepts each nonce once per deal, in any order. Fixing the
 * nonce by WHAT is being signed -- rather than handing out the next free
 * number -- lets two parties sign the same message without coordinating: the
 * buyer and the seller each ask for "release milestone 2" and both get
 * nonce 102, whenever they ask.
 *
 * Ranges leave room: a deal has at most 99 milestones before release and
 * charge numbers could meet, far beyond any real schedule. A guaranty-fund
 * charge pays one inspection order, and a milestone can have several (a
 * re-inspection after a fail, a new order after a cancellation), so a charge
 * is numbered by milestone AND by the order's slot: 1000 + 100 * slot + seq.
 * Slot 0 is the nonce charges always had.
 */
export const NONCE = {
  activate: 1n,
  release: (seq: number): bigint => 100n + BigInt(seq),
  dispute: 800n,
  refund: 900n,
  charge: (seq: number, slot = 0): bigint => 1000n + 100n * BigInt(slot) + BigInt(seq),
  // One "share destroyed" attestation per holder once the deal is closed.
  destroy: { BUYER: 701n, SELLER: 702n, SETTLX: 703n },
} as const;

/** The last charge slot: nine inspection orders on one milestone keep every charge nonce below 1900. */
export const MAX_CHARGE_SLOT = 8;
```

`services/deal-engine/src/securex/actions.ts`:

Before:
```ts
  | { kind: 'charge'; seq: number }
```
After:
```ts
  /** `slot`: which inspection order of the milestone this charge pays (securex/nonces.ts). Absent means 0. */
  | { kind: 'charge'; seq: number; slot?: number }
```

Before:
```ts
export function parseAction(raw: string): SecurexAction | null {
  if (raw === 'activate' || raw === 'permit' || raw === 'refund') return { kind: raw };
  const m = /^(release|charge)-(\d{1,2})$/.exec(raw);
  if (!m) return null;
  return { kind: m[1] as 'release' | 'charge', seq: Number(m[2]) };
}
```
After:
```ts
export function parseAction(raw: string): SecurexAction | null {
  if (raw === 'activate' || raw === 'permit' || raw === 'refund') return { kind: raw };
  const m = /^(release|charge)-(\d{1,2})(?:-([1-8]))?$/.exec(raw);
  if (!m) return null;
  if (m[1] === 'release') return m[3] ? null : { kind: 'release', seq: Number(m[2]) };
  return m[3] ? { kind: 'charge', seq: Number(m[2]), slot: Number(m[3]) } : { kind: 'charge', seq: Number(m[2]) };
}

/** The name a charge's signature is kept under: `charge-<seq>` for the first order of a milestone, `charge-<seq>-<slot>` after. */
export function chargeActionName(seq: number, slot = 0): string {
  return slot ? `charge-${seq}-${slot}` : `charge-${seq}`;
}
```

Before:
```ts
      return chargeBufferPayload(env.chainId, env.escrow, id, env.platform, extra.chargeAmount, NONCE.charge(action.seq));
```
After:
```ts
      return chargeBufferPayload(env.chainId, env.escrow, id, env.platform, extra.chargeAmount, NONCE.charge(action.seq, action.slot ?? 0));
```

`services/deal-engine/src/securex/settlement.ts` — import line 3 becomes:

```ts
import { amountsOf, chainDealId, chargeActionName, payloadFor, trancheOf, type SecurexAction, type SecurexEnv } from './actions';
```

Before:
```ts
  /** A milestone's inspection fee, paid from the fund to the SettlX seat. */
  async charge(deal: SettlementDeal, seq: number): Promise<{ txHash: string }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const buyerSig = (await this.d.signatures(deal.id, `charge-${seq}`)).BUYER;
    if (!buyerSig) throw new Error('the buyer has not approved this inspection fee yet');
    const amount = BigInt(buyerSig.meta?.amount ?? 0);
    if (amount <= 0n) throw new Error('the approved charge has no amount');
    const env = await this.d.env();
    const sigs = await this.quorum(deal, { kind: 'charge', seq }, `charge-${seq}`, ['BUYER', 'SETTLX'], { chargeAmount: amount });
    return this.d.sx.chargeBuffer(deal.escrowContractId, env.platform, amount, NONCE.charge(seq), sigs);
  }
```
After:
```ts
  /**
   * A milestone's inspection fee, paid from the fund to the SettlX seat.
   * `slot` is the inspection order's charge slot: each order of a milestone
   * has its own signature and nonce, so a re-inspection can be charged too.
   */
  async charge(deal: SettlementDeal, seq: number, slot = 0): Promise<{ txHash: string }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const name = chargeActionName(seq, slot);
    const buyerSig = (await this.d.signatures(deal.id, name)).BUYER;
    if (!buyerSig) throw new Error('the buyer has not approved this inspection fee yet');
    const amount = BigInt(buyerSig.meta?.amount ?? 0);
    if (amount <= 0n) throw new Error('the approved charge has no amount');
    const env = await this.d.env();
    const sigs = await this.quorum(deal, { kind: 'charge', seq, slot }, name, ['BUYER', 'SETTLX'], { chargeAmount: amount });
    return this.d.sx.chargeBuffer(deal.escrowContractId, env.platform, amount, NONCE.charge(seq, slot), sigs);
  }
```

`services/deal-engine/src/server.ts` — line 24:

Before:
```ts
import { parseAction, payloadFor, displayToBase, type SecurexAction } from './securex/actions';
```
After:
```ts
import { parseAction, payloadFor, displayToBase, chargeActionName, type SecurexAction } from './securex/actions';
```

Before (~line 366):
```ts
function actionName(a: SecurexAction): string {
  return a.kind === 'release' || a.kind === 'charge' ? `${a.kind}-${a.seq}` : a.kind;
}
```
After:
```ts
function actionName(a: SecurexAction): string {
  if (a.kind === 'charge') return chargeActionName(a.seq, a.slot ?? 0);
  return a.kind === 'release' ? `release-${a.seq}` : a.kind;
}
```

- [ ] **Step 4: Run tests and typecheck**

Run: `cd services/deal-engine && npx jest src/securex/actions.test.ts src/securex/settlement.test.ts`
Expected: PASS.
Run: `cd services/deal-engine && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 5: Commit**

```bash
git add services/deal-engine/src/securex/nonces.ts services/deal-engine/src/securex/actions.ts services/deal-engine/src/securex/settlement.ts services/deal-engine/src/securex/actions.test.ts services/deal-engine/src/securex/settlement.test.ts services/deal-engine/src/server.ts
git commit -m "A guaranty-fund charge is numbered by milestone and by inspection order, so a milestone inspected again is charged with its own signature and nonce, while the first order of a milestone keeps the nonce and signature name charges always had"
```

---

### Task 2a: The escrow takes a buyer-signed top-up of the guaranty fund (chain repo)

Investigated 2026-11-16: `DealEscrow` fixes `buffer` at `create`, and the only function that pulls money in is `fund` (`Created` → `Funded`, `total + buffer` in one `transferFrom`). Nothing adds to a live deal's buffer, so an inspection offer above what is left could never be paid. This adds the smallest function that can, in `D:\Sermium\private blockchain`.

Invariants it keeps (each has a test below):
- It only ever adds to `buffer`. `total`, `released`, `fee`, `deadline`, the parties and the content are untouched: the price can neither grow nor be paid out of a top-up, and `bufferSpent <= buffer` still holds.
- The escrow's balance for the deal stays `(total - released) + (buffer - bufferSpent)`: the top-up adds the same amount to both sides.
- The money comes from `d.buyer` only, through the buyer's own allowance, AND the buyer signs `TopUpBuffer(dealId, amount, nonce)`: the allowance alone could be spent into another deal of the same address.
- Live deals only (`Active`, `Disputed`), as `chargeBuffer`. Each nonce once.
- What is not spent goes back to the buyer at settlement or refund (`_returnBuffer`), unchanged.
- `chargeBuffer` still needs the buyer among two signers and stays bounded by `buffer - bufferSpent`; `release` still cannot reach the buffer.
- The new event carries the deal id only, like every other event (the privacy suite's rule).

A deployed `DealEscrow` cannot gain a function: Task 18 redeploys it on the devnet with `scripts/upgrade-escrow.ts`, which orphans every deal on the old escrow (accepted: devnet data is disposable).

**Files (chain repo `D:\Sermium\private blockchain`):**
- Modify: `contracts/DealEscrow.sol` (struct comment ~31-34; typehash after `CHARGE_BUFFER_TYPEHASH` ~64; event after `BufferCharged` ~202; `topUpBuffer` after `chargeBuffer` ~445)
- Modify: `src/eip712.ts` (after `CHARGE_BUFFER_TYPES`)
- Modify: `packages/core/src/index.ts` (export)
- Test: `test/DealEscrow.buffer.test.ts`

**Interfaces:**
- Produces: `function topUpBuffer(bytes32 dealId, uint256 amount, uint256 nonce, bytes sig)`, `event BufferToppedUp(bytes32 indexed dealId)`, EIP-712 struct `TopUpBuffer(bytes32 dealId,uint256 amount,uint256 nonce)`; `TOP_UP_BUFFER_TYPES` exported from `src/eip712.ts` and `@securex/core`.

- [ ] **Step 1: Write the failing tests**

In `test/DealEscrow.buffer.test.ts`, before:
```ts
import { RELEASE_TYPES, CHARGE_BUFFER_TYPES } from "../src/eip712";
```
After:
```ts
import { RELEASE_TYPES, CHARGE_BUFFER_TYPES, REFUND_TYPES, DISPUTE_TYPES, TOP_UP_BUFFER_TYPES } from "../src/eip712";
```

Before:
```ts
  describe("what is left over", () => {
```
After (insert the block above it):
```ts
  describe("topping the fund up", () => {
    const inspector = ethers.getAddress(ethers.zeroPadValue("0xbeef03", 20));

    /** The buyer's top-up, signed by `signer` for `forDeal`, sent for `dealId`. */
    const topUp = async (amount: bigint, nonce = 7n, signer = f.buyer, forDeal = dealId) => {
      const sig = await signer.signTypedData(d, TOP_UP_BUFFER_TYPES, { dealId: forDeal, amount, nonce });
      return f.escrow.topUpBuffer(dealId, amount, nonce, sig);
    };

    it("adds to the buffer what it pulls from the buyer, and nothing to the price", async () => {
      await fund();
      await activate();
      const extra = 250_000n;
      await f.token.connect(f.buyer).approve(escrowAddr, extra);
      const before = await f.token.balanceOf(f.buyer.address);
      await expect(topUp(extra)).to.emit(f.escrow, "BufferToppedUp").withArgs(dealId);
      expect(before - (await f.token.balanceOf(f.buyer.address))).to.equal(extra);
      const deal = await f.escrow.getDeal(dealId);
      expect(deal.buffer).to.equal(BUFFER + extra);
      expect(deal.total).to.equal(TOTAL);
      expect(deal.released).to.equal(0n);
      expect(deal.fee).to.equal(FEE);
      expect(deal.bufferSpent).to.equal(FEE);
      expect(await f.token.balanceOf(escrowAddr)).to.equal(TOTAL + BUFFER - FEE + extra);
    });

    it("lets a cost the fund could not cover be paid once it is topped up", async () => {
      await fund();
      await activate();
      const cost = BUFFER - FEE + 1n;
      const m = { dealId, to: inspector, amount: cost, nonce: 5n };
      const sigs = [
        await f.buyer.signTypedData(d, CHARGE_BUFFER_TYPES, m),
        await f.seller.signTypedData(d, CHARGE_BUFFER_TYPES, m),
      ];
      await expect(f.escrow.chargeBuffer(dealId, inspector, cost, 5n, sigs)).to.be.revertedWith("exceeds buffer");
      await f.token.connect(f.buyer).approve(escrowAddr, 1n);
      await topUp(1n);
      await expect(f.escrow.chargeBuffer(dealId, inspector, cost, 5n, sigs)).to.emit(f.escrow, "BufferCharged");
      expect(await f.token.balanceOf(inspector)).to.equal(cost);
    });

    it("pays the seller the price exactly and returns an unspent top-up to the buyer at settlement", async () => {
      await fund();
      await activate();
      await f.token.connect(f.buyer).approve(escrowAddr, 300n);
      await topUp(300n);
      const buyerBefore = await f.token.balanceOf(f.buyer.address);
      const sellerBefore = await f.token.balanceOf(f.seller.address);
      await releaseAll();
      expect((await f.token.balanceOf(f.seller.address)) - sellerBefore).to.equal(TOTAL);
      expect((await f.token.balanceOf(f.buyer.address)) - buyerBefore).to.equal(BUFFER - FEE + 300n);
      expect(await f.token.balanceOf(escrowAddr)).to.equal(0n);
    });

    it("returns it on a refund too", async () => {
      await fund();
      await activate();
      await f.token.connect(f.buyer).approve(escrowAddr, 300n);
      await topUp(300n);
      const before = await f.token.balanceOf(f.buyer.address);
      const m = { dealId, nonce: 9n };
      await f.escrow.refund(dealId, 9n, [
        await f.buyer.signTypedData(d, REFUND_TYPES, m),
        await f.seller.signTypedData(d, REFUND_TYPES, m),
      ]);
      expect((await f.token.balanceOf(f.buyer.address)) - before).to.equal(TOTAL + BUFFER - FEE + 300n);
      expect(await f.token.balanceOf(escrowAddr)).to.equal(0n);
    });

    it("is the buyer's alone to sign", async () => {
      await fund();
      await activate();
      await f.token.connect(f.buyer).approve(escrowAddr, 1n);
      await expect(topUp(1n, 7n, f.seller)).to.be.revertedWith("buyer must authorise");
      await expect(topUp(1n, 7n, f.platform)).to.be.revertedWith("buyer must authorise");
    });

    it("binds the signature to its deal and its amount", async () => {
      await fund();
      await activate();
      await f.token.connect(f.buyer).approve(escrowAddr, 10n);
      const forOne = await f.buyer.signTypedData(d, TOP_UP_BUFFER_TYPES, { dealId, amount: 1n, nonce: 7n });
      await expect(f.escrow.topUpBuffer(dealId, 10n, 7n, forOne)).to.be.revertedWith("buyer must authorise");
      await expect(topUp(1n, 7n, f.buyer, ethers.id("another-deal"))).to.be.revertedWith("buyer must authorise");
    });

    it("takes each nonce once", async () => {
      await fund();
      await activate();
      await f.token.connect(f.buyer).approve(escrowAddr, 2n);
      await topUp(1n, 7n);
      await expect(topUp(1n, 7n)).to.be.revertedWith("nonce used");
    });

    it("pulls nothing the buyer did not approve, and leaves the buffer as it was", async () => {
      await fund();
      await activate();
      await expect(topUp(1n)).to.be.reverted;
      expect((await f.escrow.getDeal(dealId)).buffer).to.equal(BUFFER);
    });

    it("takes a top-up on a disputed deal, which still pays its costs", async () => {
      await fund();
      await activate();
      await f.escrow.dispute(dealId, 3n, await f.buyer.signTypedData(d, DISPUTE_TYPES, { dealId, nonce: 3n }));
      await f.token.connect(f.buyer).approve(escrowAddr, 5n);
      await expect(topUp(5n)).to.emit(f.escrow, "BufferToppedUp");
    });

    it("refuses zero, and a deal that is not live", async () => {
      // One unit of allowance is left after funding, so only the state can refuse.
      await f.token.connect(f.buyer).approve(escrowAddr, TOTAL + BUFFER + 1n);
      await expect(topUp(1n)).to.be.revertedWith("bad state");   // Created
      await f.escrow.fund(dealId);
      await expect(topUp(1n)).to.be.revertedWith("bad state");   // Funded
      await activate();
      await expect(topUp(0n)).to.be.revertedWith("zero amount");
      await releaseAll();
      await expect(topUp(1n, 8n)).to.be.revertedWith("bad state"); // Settled
    });
  });

  describe("what is left over", () => {
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd "D:/Sermium/private blockchain" && npx hardhat test test/DealEscrow.buffer.test.ts`
Expected: FAIL to compile the test: `TOP_UP_BUFFER_TYPES` is not exported by `src/eip712.ts` (and `topUpBuffer` is not on the contract).

- [ ] **Step 3: Implement**

`src/eip712.ts`, after the `CHARGE_BUFFER_TYPES` block (the one ending `{ name: "amount", type: "uint256" }, { name: "nonce", type: "uint256" },\n]};` under the ChargeBuffer comment), insert:

```ts
/**
 * The buyer adding to a live deal's guaranty fund. Matches
 * TOP_UP_BUFFER_TYPEHASH in DealEscrow.sol. The buyer alone signs: it is
 * their money, moved into their own fund, and the escrow only ever adds it to
 * the buffer, never to the price.
 */
export const TOP_UP_BUFFER_TYPES = { TopUpBuffer: [
  { name: "dealId", type: "bytes32" }, { name: "amount", type: "uint256" },
  { name: "nonce", type: "uint256" },
]};
```

`packages/core/src/index.ts`, before:
```ts
  CHARGE_BUFFER_TYPES,
} from "../../../src/eip712";
```
After:
```ts
  CHARGE_BUFFER_TYPES, TOP_UP_BUFFER_TYPES,
} from "../../../src/eip712";
```

`contracts/DealEscrow.sol`, the struct comment, before:
```solidity
     * `total` is the goods price. `buffer` is the guaranty fund the buyer
     * posts ON TOP of it — ten per cent, by convention of the application
     * rather than of this contract, which takes whatever it is given.
```
After:
```solidity
     * `total` is the goods price. `buffer` is the guaranty fund the buyer
     * posts ON TOP of it — ten per cent, by convention of the application
     * rather than of this contract, which takes whatever it is given. The
     * buyer alone may add to it while the deal is live (`topUpBuffer`); the
     * price never changes.
```

Before:
```solidity
    bytes32 private constant CHARGE_BUFFER_TYPEHASH =
        keccak256("ChargeBuffer(bytes32 dealId,address to,uint256 amount,uint256 nonce)");
```
After:
```solidity
    bytes32 private constant CHARGE_BUFFER_TYPEHASH =
        keccak256("ChargeBuffer(bytes32 dealId,address to,uint256 amount,uint256 nonce)");
    bytes32 private constant TOP_UP_BUFFER_TYPEHASH =
        keccak256("TopUpBuffer(bytes32 dealId,uint256 amount,uint256 nonce)");
```

Before:
```solidity
    event BufferCharged(bytes32 indexed dealId);
```
After:
```solidity
    event BufferCharged(bytes32 indexed dealId);
    /// The buyer added to the buffer of a live deal. Carries no amount, like the rest.
    event BufferToppedUp(bytes32 indexed dealId);
```

Before:
```solidity
    /**
     * Hand back whatever the buffer did not need. Called once, as a deal
```
After (insert the function above it):
```solidity
    /**
     * The buyer adds to the guaranty fund of a live deal.
     *
     * A cost can outgrow what the buffer has left -- an inspection quoted
     * above it is the case that asked for this -- and without a way to bring
     * more the only exit would be a refund and a new deal. The rules keep
     * every property the buffer already has:
     *
     *   - It only ever ADDS to `buffer`. `total`, `released`, `fee` and the
     *     parties are untouched, so the price can neither grow nor be paid out
     *     of the top-up, and `bufferSpent <= buffer` still holds.
     *   - The money comes from the buyer alone, through the buyer's own
     *     allowance, AND the buyer signs this deal and this amount. The
     *     allowance alone would not do: one left over on an address the buyer
     *     uses for several deals could be pulled into a deal they never meant
     *     to fund.
     *   - Live deals only, as for `chargeBuffer`: before activation no cost can
     *     be charged, and after the deal closes the buffer has gone home.
     *   - What is not spent goes back to the buyer with the rest of the buffer
     *     when the deal settles or is refunded (`_returnBuffer`).
     *
     * No quorum: the buyer moves their own money into their own fund, which
     * no one else is asked to consent to and which can only come back to them.
     */
    function topUpBuffer(bytes32 dealId, uint256 amount, uint256 nonce, bytes calldata sig) external {
        Deal storage d = _deals[dealId];
        require(d.state == State.Active || d.state == State.Disputed, "bad state");
        require(amount > 0, "zero amount");
        _consumeNonce(dealId, nonce);
        bytes32 digest = _hashTypedDataV4(
            keccak256(abi.encode(TOP_UP_BUFFER_TYPEHASH, dealId, amount, nonce))
        );
        require(ECDSA.recover(digest, sig) == d.buyer, "buyer must authorise");

        d.buffer += amount;
        IERC20(d.token).safeTransferFrom(d.buyer, address(this), amount);
        emit BufferToppedUp(dealId);
    }

    /**
     * Hand back whatever the buffer did not need. Called once, as a deal
```

- [ ] **Step 4: Run the tests, the whole suite, the typecheck, and rebuild the core package**

Run: `cd "D:/Sermium/private blockchain" && npx hardhat test test/DealEscrow.buffer.test.ts`
Expected: PASS (34 earlier tests plus the 10 new ones).
Run: `npx hardhat test`
Expected: PASS (the privacy suite included: the new event names no party and no amount).
Run: `npx tsc --noEmit -p .`
Expected: exits 0.
Run: `cd packages/core && npx tsc -b .`
Expected: exits 0; `dist/.../index.d.ts` exports `TOP_UP_BUFFER_TYPES` (SettlX links this `dist`).

- [ ] **Step 5: Commit (chain repo)**

```bash
cd "D:/Sermium/private blockchain"
git add contracts/DealEscrow.sol src/eip712.ts packages/core/src/index.ts test/DealEscrow.buffer.test.ts
git commit -m "The buyer can add to the guaranty fund of a live deal with a TopUpBuffer signature over the deal, the amount and a nonce; the escrow pulls it from the buyer's own allowance, adds it to the buffer only, never to the price, and returns what is not spent with the rest of the buffer"
```

---

### Task 2b: The SecureX client relays a top-up

**Files:**
- Modify: `services/securex/src/typed-data.ts` (after `CHARGE_BUFFER_TYPES`; after `chargeBufferPayload`; `assertMatchesCore`)
- Modify: `services/securex/src/abi.ts` (function and event fragments)
- Modify: `services/securex/src/escrow.ts` (import; `Securex` interface; implementation)
- Modify: `services/securex/src/index.ts` (exports)
- Create: `services/securex/src/top-up.test.ts`

**Interfaces:**
- Consumes: Task 2a struct and function.
- Produces: `TOP_UP_BUFFER_TYPES`, `topUpBufferPayload(chainId, escrow, dealId, amount: bigint, nonce: bigint): TypedPayload`; `Securex.permitAndTopUp(dealId, owner, amount, permitDeadline, permitSignature, nonce, topUpSignature): Promise<{ txHash }>`; `Securex.topUpBufferDigest(dealId, amount, nonce)`; `Securex.nonceUsed(dealId, nonce): Promise<boolean>` (reads the escrow's public `nonceUsed` mapping, which already exists).

- [ ] **Step 1: Write the failing test**

Create `services/securex/src/top-up.test.ts`:

```ts
import { ethers } from 'ethers';
import {
  ACTIVATE_TYPES, CHARGE_BUFFER_TYPES, DESTROY_TYPES, ESCROW_DOMAIN_NAME, ESCROW_DOMAIN_VERSION, REFUND_TYPES, RELEASE_TYPES,
  TOP_UP_BUFFER_TYPES, assertMatchesCore, topUpBufferPayload,
} from './typed-data';

const escrow = ethers.getAddress('0x' + 'ee'.repeat(20));
const dealId = ethers.id('deal');

describe('the top-up a buyer signs', () => {
  it('is the escrow-domain TopUpBuffer struct over the deal, the amount and the nonce', () => {
    const p = topUpBufferPayload(90210n, escrow, dealId, 250_000n, 2000n);
    expect(p.domain).toEqual({ name: 'DealEscrow', version: '1', chainId: 90210n, verifyingContract: escrow });
    expect(p.types).toEqual({ TopUpBuffer: [
      { name: 'dealId', type: 'bytes32' }, { name: 'amount', type: 'uint256' }, { name: 'nonce', type: 'uint256' },
    ] });
    expect(p.value).toEqual({ dealId, amount: 250_000n, nonce: 2000n });
  });

  it('recovers to the wallet that signed it', async () => {
    const buyer = ethers.Wallet.createRandom();
    const p = topUpBufferPayload(90210n, escrow, dealId, 1n, 2000n);
    const sig = await buyer.signTypedData(p.domain, p.types as any, p.value);
    expect(ethers.verifyTypedData(p.domain, p.types as any, p.value, sig)).toBe(buyer.address);
  });
});

describe('the drift check', () => {
  const core = {
    ESCROW_DOMAIN_NAME, ESCROW_DOMAIN_VERSION, ACTIVATE_TYPES, RELEASE_TYPES, REFUND_TYPES, CHARGE_BUFFER_TYPES,
    DESTROY_TYPES, TOP_UP_BUFFER_TYPES,
  };

  it('passes literals that match', () => {
    expect(() => assertMatchesCore(core)).not.toThrow();
  });

  it('refuses a core without the top-up struct, or with another one', () => {
    expect(() => assertMatchesCore({ ...core, TOP_UP_BUFFER_TYPES: undefined })).toThrow(/TopUpBuffer/);
    expect(() => assertMatchesCore({ ...core, TOP_UP_BUFFER_TYPES: { TopUpBuffer: [{ name: 'dealId', type: 'bytes32' }] } }))
      .toThrow(/TopUpBuffer/);
  });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `cd services/securex && npx jest src/top-up.test.ts`
Expected: FAIL (`topUpBufferPayload` and `TOP_UP_BUFFER_TYPES` are not exported).

- [ ] **Step 3: Implement**

`services/securex/src/typed-data.ts` — after the `CHARGE_BUFFER_TYPES` constant, insert:

```ts
/** The buyer adding to a live deal's guaranty fund. The buyer alone signs; the escrow adds it to the buffer only. */
export const TOP_UP_BUFFER_TYPES: TypedTypes = {
  TopUpBuffer: [
    { name: 'dealId', type: 'bytes32' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
};
```

After the `chargeBufferPayload` function, insert:

```ts
export function topUpBufferPayload(
  chainId: bigint | number, escrow: string, dealId: string, amount: bigint, nonce: bigint,
): TypedPayload {
  return { domain: escrowDomain(chainId, escrow), types: TOP_UP_BUFFER_TYPES, value: { dealId, amount, nonce } };
}
```

In `assertMatchesCore`, before:
```ts
  DESTROY_TYPES?: unknown;
}): void {
```
After:
```ts
  DESTROY_TYPES?: unknown;
  TOP_UP_BUFFER_TYPES?: unknown;
}): void {
```
and before:
```ts
  if (!same(core.DESTROY_TYPES, DESTROY_TYPES)) {
    throw new Error(`DestroyShare struct drifted from @securex/core: ${JSON.stringify(core.DESTROY_TYPES)}`);
  }
```
After:
```ts
  if (!same(core.DESTROY_TYPES, DESTROY_TYPES)) {
    throw new Error(`DestroyShare struct drifted from @securex/core: ${JSON.stringify(core.DESTROY_TYPES)}`);
  }
  if (!same(core.TOP_UP_BUFFER_TYPES, TOP_UP_BUFFER_TYPES)) {
    throw new Error(`TopUpBuffer struct drifted from @securex/core: ${JSON.stringify(core.TOP_UP_BUFFER_TYPES)}`);
  }
```

`services/securex/src/abi.ts`, before:
```ts
  'function chargeBuffer(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)',
```
After:
```ts
  'function chargeBuffer(bytes32 dealId, address to, uint256 amount, uint256 nonce, bytes[] sigs)',
  'function topUpBuffer(bytes32 dealId, uint256 amount, uint256 nonce, bytes sig)',
  'function nonceUsed(bytes32 dealId, uint256 nonce) view returns (bool)',
```
Before:
```ts
  'event BufferCharged(bytes32 indexed dealId)',
```
After:
```ts
  'event BufferCharged(bytes32 indexed dealId)',
  'event BufferToppedUp(bytes32 indexed dealId)',
```

`services/securex/src/escrow.ts`, before:
```ts
  activatePayload, releasePayload, refundPayload, chargeBufferPayload, permitPayload, destroyPayload, type TypedPayload,
```
After:
```ts
  activatePayload, releasePayload, refundPayload, chargeBufferPayload, permitPayload, destroyPayload, topUpBufferPayload, type TypedPayload,
```

In the `Securex` interface, before:
```ts
  /** Everything not yet released back to the buyer, and the unspent fund. */
  refundDeal(dealId: string, nonce: bigint, sigs: string[]): Promise<{ txHash: string }>;
```
After:
```ts
  /**
   * Add to a live deal's guaranty fund for a buyer who sends nothing: the
   * platform relays their EIP-2612 permit for exactly `amount`, then
   * `topUpBuffer` with their TopUpBuffer signature. Both are registrar
   * transactions; the buyer only signed.
   */
  permitAndTopUp(
    dealId: string, owner: string, amount: bigint, permitDeadline: bigint, permitSignature: string,
    nonce: bigint, topUpSignature: string,
  ): Promise<{ txHash: string }>;
  /** Everything not yet released back to the buyer, and the unspent fund. */
  refundDeal(dealId: string, nonce: bigint, sigs: string[]): Promise<{ txHash: string }>;
```
Before:
```ts
  chargeBufferDigest(dealId: string, to: string, amount: bigint, nonce: bigint): Promise<TypedPayload>;
```
After:
```ts
  chargeBufferDigest(dealId: string, to: string, amount: bigint, nonce: bigint): Promise<TypedPayload>;
  topUpBufferDigest(dealId: string, amount: bigint, nonce: bigint): Promise<TypedPayload>;
  /** Has the escrow taken this nonce on this deal? What tells a landed step from one that never ran. */
  nonceUsed(dealId: string, nonce: bigint): Promise<boolean>;
```

In the implementation, before:
```ts
    refundDeal: (dealId, nonce, sigs) =>
      send(() => escrow.refund(dealId, nonce, sigs, GAS_CALL) as Promise<ethers.ContractTransactionResponse>),
```
After:
```ts
    permitAndTopUp: async (dealId, owner, amount, permitDeadline, permitSignature, nonce, topUpSignature) => {
      // As permitAndFund: the permit must come from the deal's own buyer
      // address, the one the escrow pulls from.
      const deal = await readDealVia(escrow, dealId);
      if (ethers.getAddress(owner) !== ethers.getAddress(deal.buyer)) {
        throw new Error('the permit must come from the deal\'s buyer address');
      }
      const sig = ethers.Signature.from(permitSignature);
      await send(() =>
        asRegistrar.permit(
          owner, cfg.escrow, amount, permitDeadline, sig.v, sig.r, sig.s, GAS_CALL,
        ) as Promise<ethers.ContractTransactionResponse>,
      );
      return send(() =>
        escrow.topUpBuffer(dealId, amount, nonce, topUpSignature, GAS_CALL) as Promise<ethers.ContractTransactionResponse>,
      );
    },

    refundDeal: (dealId, nonce, sigs) =>
      send(() => escrow.refund(dealId, nonce, sigs, GAS_CALL) as Promise<ethers.ContractTransactionResponse>),
```
Before:
```ts
    chargeBufferDigest: async (dealId, to, amount, nonce) =>
      chargeBufferPayload(await chainId(), cfg.escrow, dealId, to, amount, nonce),
```
After:
```ts
    chargeBufferDigest: async (dealId, to, amount, nonce) =>
      chargeBufferPayload(await chainId(), cfg.escrow, dealId, to, amount, nonce),

    topUpBufferDigest: async (dealId, amount, nonce) =>
      topUpBufferPayload(await chainId(), cfg.escrow, dealId, amount, nonce),

    nonceUsed: async (dealId, nonce) => (await escrow.nonceUsed(dealId, nonce)) as boolean,
```

`services/securex/src/index.ts`, before:
```ts
  chargeBufferPayload,
  permitPayload,
```
After:
```ts
  chargeBufferPayload,
  topUpBufferPayload,
  permitPayload,
```
and before:
```ts
  CHARGE_BUFFER_TYPES,
  PERMIT_TYPES,
```
After:
```ts
  CHARGE_BUFFER_TYPES,
  TOP_UP_BUFFER_TYPES,
  PERMIT_TYPES,
```

- [ ] **Step 4: Run the tests and rebuild**

Run: `cd services/securex && npx jest src/top-up.test.ts test/escrow.int.test.ts`
Expected: PASS (the drift check against the rebuilt `@securex/core` from Task 2a included).
Run: `cd services/securex && npx tsc -b`
Expected: exits 0 (`dist` now carries `permitAndTopUp`, which the deal-engine imports).

- [ ] **Step 5: Commit**

```bash
git add services/securex/src/typed-data.ts services/securex/src/abi.ts services/securex/src/escrow.ts services/securex/src/index.ts services/securex/src/top-up.test.ts
git commit -m "The SecureX client builds the TopUpBuffer message a buyer signs, checks it against the chain repo's definition, reads whether the escrow has taken a nonce, and relays a buyer's permit and top-up so the guaranty fund of a live deal grows with the buyer sending nothing"
```

---

### Task 3: Inspection tables, encryption and erasure

**Files:**
- Create: `services/deal-engine/drizzle/0037_inspection_orders.sql`
- Modify: `services/deal-engine/drizzle/meta/_journal.json` (append entry 37)
- Modify: `services/deal-engine/src/db/schema.ts` (milestones table ~468-485; new tables after `inspectionMissions` ~709)
- Modify: `services/deal-engine/src/crypto/schema-map.ts` (milestones entry; three new entries)
- Modify: `services/deal-engine/src/crypto/schema-map.test.ts`
- Modify: `services/deal-engine/src/deal.repository.ts` (`pgErrorCode` export ~44; `eraseDeal` ~3433)
- Create: `services/deal-engine/src/deal.repository.erase-inspections.test.ts`

**Interfaces:**
- Produces: drizzle tables `schema.inspectionOrders` (with `refundDue`, `refundPaidAt`, `refundRef`), `schema.inspectionOffers`, `schema.inspectionResults` (TS column `limit` maps to SQL `limit_value`; `position` orders results), `schema.inspectionFiles`; milestone columns `inspectionRequired`, `inspectionScopes`, `inspectionCriteria` (encrypted json), `inspectionGoods` (encrypted json), `inspectionSite` (encrypted json), `inspectionWindow`, `inspectionWaivedAt`; `export function pgErrorCode(e: unknown): string | undefined` from `deal.repository.ts`.

- [ ] **Step 1: Write the failing tests**

Append to `services/deal-engine/src/crypto/schema-map.test.ts`:

```ts
describe('inspection content', () => {
  it('encrypts what names the goods, a facility, a person or a result', () => {
    expect(ENCRYPTED_COLUMNS.milestones.json).toEqual(expect.arrayContaining(['inspectionCriteria', 'inspectionGoods', 'inspectionSite']));
    for (const t of ['inspection_offers', 'inspection_results', 'inspection_files']) {
      expect(ENCRYPTED_COLUMNS[t]?.scope).toEqual({ kind: 'deal', column: 'dealId' });
    }
    expect(ENCRYPTED_COLUMNS.inspection_results.text).toEqual(expect.arrayContaining(['criterion', 'measured', 'limit', 'comment']));
    expect(ENCRYPTED_COLUMNS.inspection_orders.text).toEqual(['refundRef']);
  });

  it('seals the reference of a refund SettlX paid, and nothing the queue sorts or compares', async () => {
    const plain = { id: 'o-1', dealId: DEAL_ID, status: 'CANCELLED', refundDue: '300.00', refundRef: 'SEPA-2026-118 FR76 3000' };
    const sealed = await sealRow(keys, 'inspection_orders', plain);
    expect(isEncrypted(sealed.refundRef)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain('FR76');
    expect(sealed.status).toBe('CANCELLED');
    expect(sealed.refundDue).toBe('300.00');
    expect(await openRow(keys, 'inspection_orders', sealed)).toEqual(plain);
  });

  it("seals a milestone's inspection site and leaves its window readable", async () => {
    const site = { country: 'SN', city: 'Dakar', siteType: 'port', address: 'Môle 8', contactName: 'A. Diop', contactPhone: '+221 77 000 00 00' };
    const plain = {
      id: 'm-insp', dealId: DEAL_ID, seq: 1, title: 'Delivery', pct: 100,
      inspectionRequired: true, inspectionScopes: ['quantity'],
      inspectionCriteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }],
      inspectionGoods: { quantity: '500', unit: 't', packing: 'bags', packingDetail: 'jute 50 kg' },
      inspectionSite: site, inspectionWindow: { from: '2026-12-01', to: '2026-12-05' },
    };
    const sealed = await sealRow(keys, 'milestones', plain);
    expect(isEncrypted(sealed.inspectionSite)).toBe(true);
    expect(isEncrypted(sealed.inspectionCriteria)).toBe(true);
    expect(isEncrypted(sealed.inspectionGoods)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain('jute');
    expect(JSON.stringify(sealed)).not.toContain('Dakar');
    expect(JSON.stringify(sealed)).not.toContain('Moisture');
    // Dates both parties see, and that nothing compares in SQL: kept in the clear.
    expect(sealed.inspectionWindow).toEqual(plain.inspectionWindow);
    expect(await openRow(keys, 'milestones', sealed)).toEqual(plain);
  });
});
```

Create `services/deal-engine/src/deal.repository.erase-inspections.test.ts`:

```ts
// eraseDeal takes a deal's inspections with it: the offers, results and
// files before the orders they hang on (foreign keys), and the stored files
// after the rows, as it already does for LC documents. Checked against a
// mocked database, as the other repository tests are (no Postgres-backed
// test exists in this package).

const deleted: string[] = [];
const blobs: string[] = [];
const selectResults: unknown[][] = [];

jest.mock('drizzle-orm', () => {
  const actual = jest.requireActual('drizzle-orm');
  const cond = (op: string) => (...args: unknown[]) => ({ op, args });
  return {
    ...actual,
    eq: cond('eq'), and: cond('and'), or: cond('or'), isNull: cond('isNull'),
    inArray: cond('inArray'), desc: cond('desc'), asc: cond('asc'),
  };
});

jest.mock('./db/client', () => {
  const tableProxy = (table: string) => new Proxy({ __table: table }, {
    get: (t, col) => (col === '__table' ? t.__table : `${table}.${String(col)}`),
  });
  const schema = new Proxy({}, { get: (_t, table) => tableProxy(String(table)) });
  const select = () => {
    const q: any = {
      from: () => q, where: () => q, limit: () => q, orderBy: () => q,
      then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(selectResults.shift() ?? []).then(res, rej),
    };
    return q;
  };
  const tx = {
    delete: (t: { __table: string }) => ({ where: async () => { deleted.push(t.__table); } }),
    update: () => ({ set: () => ({ where: async () => undefined }) }),
    insert: () => ({ values: () => ({ onConflictDoUpdate: async () => undefined }) }),
  };
  return {
    db: {
      select,
      transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx),
      insert: () => ({ values: async () => undefined }),
    },
    schema,
  };
});

jest.mock('./blob-store', () => ({ deleteBlob: async (ref: string) => { blobs.push(ref); return true; } }));

jest.mock('./crypto', () => ({
  ...jest.requireActual('./crypto'),
  keys: () => ({}),
  sealRow: async (_k: unknown, _t: string, row: Record<string, unknown>) => row,
  openRow: async (_k: unknown, _t: string, row: unknown) => row,
}));

import { DealRepository } from './deal.repository';

it("erases a deal's inspections with it: children before orders, stored files after the rows", async () => {
  selectResults.push(
    [{ privacy: 'SECURE' }],                            // the deal's privacy
    [],                                                  // its deposit intents
    [{ ref: 'file:lc-1' }],                              // its LC documents
    [{ ref: 'file:insp-1' }, { ref: 'file:insp-2' }],    // its inspection files
    [],                                                  // the platform log's last event
  );
  await new DealRepository().eraseDeal('11111111-1111-4111-8111-111111111111');
  const at = (t: string) => deleted.indexOf(t);
  expect(at('inspectionOrders')).toBeGreaterThan(-1);
  for (const t of ['inspectionOffers', 'inspectionResults', 'inspectionFiles']) {
    expect(at(t)).toBeGreaterThan(-1);
    expect(at(t)).toBeLessThan(at('inspectionOrders'));
  }
  expect(blobs).toEqual(['file:lc-1', 'file:insp-1', 'file:insp-2']);
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd services/deal-engine && npx jest src/crypto/schema-map.test.ts src/deal.repository.erase-inspections.test.ts`
Expected: FAIL (registry has no inspection entries; `inspectionOrders` never deleted).

- [ ] **Step 3: Write the migration**

Create `services/deal-engine/drizzle/0037_inspection_orders.sql`:

```sql
-- Inspections through Outspection (docs/superpowers/specs/2026-11-16-inspections-outspection-design.md).
-- A milestone says whether it is inspected, what is checked, against which contract criteria and on what quantity and
-- packing (the buyer, while DRAFT), and where and when the goods can be inspected (the seller, until they accept). The
-- criteria, the goods and the site are sealed under the deal's key by the application (crypto/schema-map.ts); the
-- scopes and the window stay readable.
ALTER TABLE milestones ADD COLUMN inspection_required boolean NOT NULL DEFAULT false;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_scopes jsonb NOT NULL DEFAULT '[]';
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_criteria jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_goods jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_site jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_window jsonb;
--> statement-breakpoint
ALTER TABLE milestones ADD COLUMN inspection_waived_at timestamptz;
--> statement-breakpoint
-- One order per inspected milestone at a time, moved by inspections/order-machine.ts. A new order may follow one that
-- is CLOSED or CANCELLED (a re-inspection), never run beside a live one. charge_slot numbers a milestone's orders so
-- each has its own guaranty-fund charge nonce (securex/nonces.ts). refund_due is what a cancellation after acceptance
-- leaves owing the buyer; SettlX pays it outside the escrow and records refund_paid_at and the payment's reference.
CREATE TABLE inspection_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  milestone_seq integer NOT NULL,
  provider text NOT NULL DEFAULT 'manual',
  external_ref text,
  status text NOT NULL DEFAULT 'REQUESTED',
  accepted_offer_id uuid,
  fee_amount numeric(20, 2),
  charge_slot integer NOT NULL,
  charge_tx text,
  scheduled_for date,
  verdict text,
  conditional_accepted_at timestamptz,
  cancellation_fee numeric(20, 2),
  refund_due numeric(20, 2),
  refund_paid_at timestamptz,
  refund_ref text,
  invite_list jsonb NOT NULL DEFAULT '[]',
  reinspection_of uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inspection_orders_slot_unique UNIQUE (deal_id, milestone_seq, charge_slot)
);
--> statement-breakpoint
CREATE UNIQUE INDEX inspection_orders_live_uniq ON inspection_orders (deal_id, milestone_seq)
  WHERE status NOT IN ('CLOSED', 'CANCELLED');
--> statement-breakpoint
CREATE INDEX inspection_orders_status_idx ON inspection_orders (status);
--> statement-breakpoint
-- Each offer an inspection company makes, entered by the operator in the deal's currency.
CREATE TABLE inspection_offers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES inspection_orders(id),
  deal_id uuid NOT NULL,
  company text NOT NULL,
  provider_ref text,
  price numeric(20, 2) NOT NULL,
  currency text NOT NULL,
  includes text,
  excludes text,
  proposed_date date,
  accreditation text,
  rating numeric(3, 2),
  valid_until date,
  status text NOT NULL DEFAULT 'OPEN',
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX inspection_offers_order_idx ON inspection_offers (order_id);
--> statement-breakpoint
-- One row per contract criterion of a published report, in the milestone's criteria order.
CREATE TABLE inspection_results (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES inspection_orders(id),
  deal_id uuid NOT NULL,
  position integer NOT NULL,
  criterion text NOT NULL,
  measured text NOT NULL,
  limit_value text,
  ok boolean NOT NULL,
  comment text,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX inspection_results_order_idx ON inspection_results (order_id);
--> statement-breakpoint
-- The report, photos and certificates, encrypted and stored like LC documents. A revision is a new version; nothing
-- is overwritten, and each file's SHA-256 is anchored in the deal's audit chain (INSPECTION_FILE_ANCHORED).
CREATE TABLE inspection_files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES inspection_orders(id),
  deal_id uuid NOT NULL,
  kind text NOT NULL,
  filename text NOT NULL,
  storage_ref text NOT NULL,
  iv text NOT NULL,
  auth_tag text NOT NULL,
  sha256 text NOT NULL,
  version integer NOT NULL,
  uploaded_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inspection_files_version_unique UNIQUE (order_id, kind, version)
);
--> statement-breakpoint
CREATE INDEX inspection_files_deal_idx ON inspection_files (deal_id);
```

In `services/deal-engine/drizzle/meta/_journal.json`:

Before:
```json
      "tag": "0036_platform_modes_c",
      "breakpoints": true
    }
  ]
```
After:
```json
      "tag": "0036_platform_modes_c",
      "breakpoints": true
    },
    {
      "idx": 37,
      "version": "7",
      "when": 1793523600000,
      "tag": "0037_inspection_orders",
      "breakpoints": true
    }
  ]
```

- [ ] **Step 4: Declare the schema**

In `services/deal-engine/src/db/schema.ts`, inside `milestones`, before:
```ts
  txHash: text('tx_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

export const dealDocuments = pgTable('deal_documents', {
```
After:
```ts
  txHash: text('tx_hash'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  // Inspection terms (inspections/): set by the buyer while DRAFT, the site and
  // window by the seller (or the buyer) until the seller accepts; fixed after.
  inspectionRequired: boolean('inspection_required').notNull().default(false),
  inspectionScopes: jsonb('inspection_scopes').notNull().default([]),
  inspectionCriteria: jsonb('inspection_criteria'),     // sealed: crypto/schema-map.ts
  inspectionGoods: jsonb('inspection_goods'),           // { quantity, unit, packing, packingDetail }, sealed
  inspectionSite: jsonb('inspection_site'),             // sealed: crypto/schema-map.ts
  inspectionWindow: jsonb('inspection_window'),         // { from, to }, ISO dates
  inspectionWaivedAt: timestamp('inspection_waived_at', { withTimezone: true }),
});

export const dealDocuments = pgTable('deal_documents', {
```

After the closing `}));` of `inspectionMissions` (the line after `uniqMilestone: unique('inspection_missions_milestone_key').on(t.milestoneId),`), insert:

```ts

// Inspections ordered through Outspection (drizzle/0037_inspection_orders.sql).
// One live order per inspected milestone; `chargeSlot` gives each order of a
// milestone its own guaranty-fund charge nonce (securex/nonces.ts).
export const inspectionOrders = pgTable('inspection_orders', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  milestoneSeq: integer('milestone_seq').notNull(),
  provider: text('provider').notNull().default('manual'),   // manual | outspection
  externalRef: text('external_ref'),                         // Outspection's request id
  status: text('status').notNull().default('REQUESTED'),
  acceptedOfferId: uuid('accepted_offer_id'),
  feeAmount: numeric('fee_amount', { precision: 20, scale: 2 }),
  chargeSlot: integer('charge_slot').notNull(),
  chargeTx: text('charge_tx'),
  scheduledFor: date('scheduled_for'),
  verdict: text('verdict'),                                  // PASS | CONDITIONAL | FAIL
  conditionalAcceptedAt: timestamp('conditional_accepted_at', { withTimezone: true }),
  cancellationFee: numeric('cancellation_fee', { precision: 20, scale: 2 }),
  // What a cancellation after acceptance leaves owing the buyer, paid back by
  // SettlX outside the escrow (it cannot put money back into the fund).
  refundDue: numeric('refund_due', { precision: 20, scale: 2 }),
  refundPaidAt: timestamp('refund_paid_at', { withTimezone: true }),
  refundRef: text('refund_ref'),                            // the payment's bank reference or transaction
  inviteList: jsonb('invite_list').notNull().default([]),   // API phase: inspectors the buyer invites
  reinspectionOf: uuid('reinspection_of'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  liveUniq: uniqueIndex('inspection_orders_live_uniq').on(t.dealId, t.milestoneSeq)
    .where(sql`status not in ('CLOSED', 'CANCELLED')`),
  slotUniq: unique('inspection_orders_slot_unique').on(t.dealId, t.milestoneSeq, t.chargeSlot),
  byStatus: index('inspection_orders_status_idx').on(t.status),
}));

export const inspectionOffers = pgTable('inspection_offers', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  // Denormalised from the order: it derives the per-deal key, and erasure deletes by it.
  dealId: uuid('deal_id').notNull(),
  company: text('company').notNull(),
  providerRef: text('provider_ref'),
  price: numeric('price', { precision: 20, scale: 2 }).notNull(),
  currency: text('currency').notNull(),
  includes: text('includes'),
  excludes: text('excludes'),
  proposedDate: date('proposed_date'),
  accreditation: text('accreditation'),
  rating: numeric('rating', { precision: 3, scale: 2 }),
  validUntil: date('valid_until'),
  status: text('status').notNull().default('OPEN'),          // OPEN | ACCEPTED | DECLINED | EXPIRED
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byOrder: index('inspection_offers_order_idx').on(t.orderId),
}));

export const inspectionResults = pgTable('inspection_results', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  dealId: uuid('deal_id').notNull(),
  // The criterion's place in the milestone's list: rows written in one
  // transaction share created_at, so it cannot order them.
  position: integer('position').notNull(),
  criterion: text('criterion').notNull(),
  measured: text('measured').notNull(),
  limit: text('limit_value'),
  ok: boolean('ok').notNull(),
  comment: text('comment'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  byOrder: index('inspection_results_order_idx').on(t.orderId),
}));

export const inspectionFiles = pgTable('inspection_files', {
  id: uuid('id').primaryKey().defaultRandom(),
  orderId: uuid('order_id').notNull(),
  dealId: uuid('deal_id').notNull(),
  kind: text('kind').notNull(),                              // REPORT_PDF | PHOTO | LAB_CERT | OTHER
  filename: text('filename').notNull(),
  // `<scheme>:<key>` in the private blob store (blob-store.ts), like LC documents.
  storageRef: text('storage_ref').notNull(),
  iv: text('iv').notNull(),
  authTag: text('auth_tag').notNull(),
  sha256: text('sha256').notNull(),                          // of the plaintext; anchored in the audit chain
  version: integer('version').notNull(),
  uploadedBy: text('uploaded_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  versionUniq: unique('inspection_files_version_unique').on(t.orderId, t.kind, t.version),
  byDeal: index('inspection_files_deal_idx').on(t.dealId),
}));
```

- [ ] **Step 5: Register the encrypted columns**

In `services/deal-engine/src/crypto/schema-map.ts`:

Before:
```ts
  milestones: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    // `claimedBy` is NOT here: it holds 'BUYER' | 'SELLER' | 'INSPECTOR'. See
    // the note on party/enum columns below.
    text: ['title', 'description', 'disputeReason'],
  },
```
After:
```ts
  milestones: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    // `claimedBy` is NOT here: it holds 'BUYER' | 'SELLER' | 'INSPECTOR'. See
    // the note on party/enum columns below.
    text: ['title', 'description', 'disputeReason'],
    // The inspection criteria, quantity and packing are contract terms; the
    // site names a facility, a person and their phone number. The scopes and
    // the window are not here: a short enum list and two dates, which
    // nothing reads in SQL.
    json: ['inspectionCriteria', 'inspectionGoods', 'inspectionSite'],
  },
```

Before:
```ts
  deal_documents: {
```
After (insert the three entries before it):
```ts
  // The order's own fields are structural (status, slot, amounts, dates)
  // except the reference of SettlX's refund payment to the buyer: a bank
  // reference names the buyer's account movements. `externalRef` (the
  // Outspection request id) and `chargeTx` stay clear: an operator reads the
  // one off outspection.com and the other is public on chain.
  inspection_orders: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['refundRef'],
  },
  // What an inspection company offers is commercially sensitive; `price`,
  // `currency`, dates and `status` stay structural (compared and sorted).
  inspection_offers: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['company', 'includes', 'excludes', 'accreditation'],
  },
  // A result says what the goods measured against the contract.
  inspection_results: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['criterion', 'measured', 'limit', 'comment'],
  },
  // As deal_documents: a trade filename carries vessel, commodity and port.
  inspection_files: {
    idColumn: 'id',
    scope: { kind: 'deal', column: 'dealId' },
    text: ['filename'],
  },
  deal_documents: {
```

- [ ] **Step 6: Erase inspections with their deal**

In `services/deal-engine/src/deal.repository.ts`:

Before:
```ts
function pgErrorCode(e: unknown): string | undefined {
```
After:
```ts
export function pgErrorCode(e: unknown): string | undefined {
```

Before:
```ts
    const lcDocs = await db.select({ ref: schema.lcPresentedDocuments.storageRef }).from(schema.lcPresentedDocuments)
      .where(eq(schema.lcPresentedDocuments.dealId, dealId));
```
After:
```ts
    const lcDocs = await db.select({ ref: schema.lcPresentedDocuments.storageRef }).from(schema.lcPresentedDocuments)
      .where(eq(schema.lcPresentedDocuments.dealId, dealId));
    const inspectionFiles = await db.select({ ref: schema.inspectionFiles.storageRef }).from(schema.inspectionFiles)
      .where(eq(schema.inspectionFiles.dealId, dealId));
```

Before:
```ts
      await tx.delete(schema.inspectionMissions).where(eq(schema.inspectionMissions.dealId, dealId));
```
After:
```ts
      await tx.delete(schema.inspectionMissions).where(eq(schema.inspectionMissions.dealId, dealId));
      // An inspection's offers, results and files go before the orders they reference.
      await tx.delete(schema.inspectionOffers).where(eq(schema.inspectionOffers.dealId, dealId));
      await tx.delete(schema.inspectionResults).where(eq(schema.inspectionResults.dealId, dealId));
      await tx.delete(schema.inspectionFiles).where(eq(schema.inspectionFiles.dealId, dealId));
      await tx.delete(schema.inspectionOrders).where(eq(schema.inspectionOrders.dealId, dealId));
```

Before:
```ts
    for (const d of lcDocs) await deleteBlob(d.ref).catch(() => {});
```
After:
```ts
    for (const d of lcDocs) await deleteBlob(d.ref).catch(() => {});
    for (const f of inspectionFiles) await deleteBlob(f.ref).catch(() => {});
```

- [ ] **Step 7: Run the tests and the typecheck**

Run: `cd services/deal-engine && npx jest src/crypto/schema-map.test.ts src/deal.repository.erase-inspections.test.ts src/deal.repository.guards.test.ts`
Expected: PASS (the registry-vs-schema checks included).
Run: `cd services/deal-engine && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 8: Commit**

```bash
git add services/deal-engine/drizzle/0037_inspection_orders.sql services/deal-engine/drizzle/meta/_journal.json services/deal-engine/src/db/schema.ts services/deal-engine/src/crypto/schema-map.ts services/deal-engine/src/crypto/schema-map.test.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/deal.repository.erase-inspections.test.ts
git commit -m "A milestone records whether it is inspected, what is checked, the contract criteria, the quantity and packing to inspect and the inspection site and window, sealed under the deal's key except the scopes and the window; inspection orders, with the refund a cancellation leaves owing and its payment, offers, results and files have their own tables, at most one live order per milestone; and erasing a deal erases its inspections and their stored files; the refund payment's reference is sealed under the deal's key"
```

---

### Task 4: The buyer's inspection terms on each milestone

**Files:**
- Create: `services/deal-engine/src/inspections/types.ts`
- Create: `services/deal-engine/src/inspections/milestone-terms.ts`
- Create: `services/deal-engine/src/inspections/milestone-terms.test.ts`
- Modify: `services/deal-engine/src/deal.repository.ts` (imports; `replaceMilestones` ~2123; new `setInspectionSite` after it)
- Modify: `services/deal-engine/src/server.ts` (`PUT /v1/deals/:id/milestones` ~1649)
- Create: `apps/web/src/inspection-refusal.ts`

**Interfaces:**
- Consumes: Task 1 `parseInspectionTerms`, types; Task 3 milestone columns.
- Produces:
  - `inspections/types.ts`: `ProviderName`, `InspectionOrder`, `InspectionOffer`, `InspectionResult`, `InspectionFileRow`, `MilestoneInspection`, `NewOrder`, `OrderPatch`, `NewOffer`, `NewResult`, `NewFile`, `InspectionStore` (exact shapes below; later tasks rely on them).
  - `inspectionColumns(input: unknown, before?: {...} | null): InspectionParse<MilestoneInspectionColumns>` (columns include `inspectionGoods`); `toMilestoneInspection(row: any): MilestoneInspection` (with `inspectionGoods`).
  - `InspectionOrder.refundDue`, `refundPaidAt`, `refundRef`; `InspectionStore.markRefundPaid(id, at, ref)`.
  - `DealRepository.replaceMilestones(dealId, items: Array<{ seq; title; description?; pct; inspection?: unknown }>)`; `DealRepository.setInspectionSite(dealId: string, seq: number, site: InspectionSite, window: InspectionWindow): Promise<void>` (throws `Error('INSPECTION_TERMS_FROZEN')` or `Error('MILESTONE_NOT_INSPECTED')`).
  - Web `inspectionRefusal(e: any, t): string | null` naming every inspection refusal code.

- [ ] **Step 1: Write the failing test**

Create `services/deal-engine/src/inspections/milestone-terms.test.ts`:

```ts
import { inspectionColumns, toMilestoneInspection } from './milestone-terms';

const site = { country: 'SN', city: 'Dakar', siteType: 'port', address: 'Môle 8', contactName: 'A. Diop', contactPhone: '+221 770000000' };
const window = { from: '2026-12-01', to: '2026-12-05' };
const goods = { quantity: '500', unit: 't', packing: 'bags', packingDetail: '' };

describe('the inspection columns the buyer writes on a milestone', () => {
  it('clears every column of a milestone that is not inspected', () => {
    for (const input of [undefined, null, false]) {
      expect(inspectionColumns(input, { inspectionRequired: true, inspectionSite: site, inspectionWindow: window })).toEqual({
        ok: true,
        value: {
          inspectionRequired: false, inspectionScopes: [], inspectionCriteria: null, inspectionGoods: null,
          inspectionSite: null, inspectionWindow: null,
        },
      });
    }
  });

  it("keeps the seller's site and window when the buyer rewrites a milestone that stays inspected", () => {
    const r = inspectionColumns({ scopes: ['lab'], criteria: [{ name: 'Ash', limit: '≤ 2', unit: '%' }], goods },
      { inspectionRequired: true, inspectionSite: site, inspectionWindow: window });
    expect(r).toEqual({
      ok: true,
      value: {
        inspectionRequired: true, inspectionScopes: ['lab'],
        inspectionCriteria: [{ name: 'Ash', target: '', limit: '≤ 2', unit: '%' }],
        inspectionGoods: goods,
        inspectionSite: site, inspectionWindow: window,
      },
    });
  });

  it('starts a newly inspected milestone without a site', () => {
    const r = inspectionColumns({ scopes: ['quantity'], goods }, { inspectionRequired: false, inspectionSite: null, inspectionWindow: null });
    expect(r.ok && r.value.inspectionSite).toBeNull();
    expect(r.ok && r.value.inspectionWindow).toBeNull();
  });

  it('refuses terms the shared rule refuses, a missing quantity included', () => {
    expect(inspectionColumns({ scopes: [], goods }, null).ok).toBe(false);
    expect(inspectionColumns({ scopes: ['lab'] }, null).ok).toBe(false);
  });
});

describe('a milestone row as the order machine reads it', () => {
  it('takes the inspection fields and nothing else', () => {
    const at = new Date('2026-12-10T10:00:00Z');
    expect(toMilestoneInspection({
      id: 'm1', seq: 2, title: 'Delivery', inspectionRequired: true, inspectionScopes: ['lab'],
      inspectionCriteria: [{ name: 'Ash', target: '', limit: '2', unit: '%' }], inspectionGoods: goods, inspectionWaivedAt: at, pct: 40,
    })).toEqual({
      id: 'm1', seq: 2, title: 'Delivery', inspectionRequired: true, inspectionScopes: ['lab'],
      inspectionCriteria: [{ name: 'Ash', target: '', limit: '2', unit: '%' }], inspectionGoods: goods, inspectionWaivedAt: at,
    });
    expect(toMilestoneInspection({ id: 'm1', seq: 1, title: 'x' })).toEqual({
      id: 'm1', seq: 1, title: 'x', inspectionRequired: false, inspectionScopes: [], inspectionCriteria: null,
      inspectionGoods: null, inspectionWaivedAt: null,
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/deal-engine && npx jest src/inspections/milestone-terms.test.ts`
Expected: FAIL with "Cannot find module './milestone-terms'".

- [ ] **Step 3: Write the types and the terms module**

Create `services/deal-engine/src/inspections/types.ts`:

```ts
import type {
  InspectionCriterion, InspectionFileKind, InspectionGoods, InspectionOfferStatus, InspectionOrderStatus, InspectionScope,
  InspectionVerdict,
} from '@settlx/shared';

/** Who carries an order to the inspection companies (provider.ts). */
export type ProviderName = 'manual' | 'outspection';

export interface InspectionOrder {
  id: string;
  dealId: string;
  milestoneSeq: number;
  provider: ProviderName;
  /** Outspection's request id, entered by the operator. */
  externalRef: string | null;
  status: InspectionOrderStatus;
  acceptedOfferId: string | null;
  /** The accepted offer's price in the deal's currency, two decimals. */
  feeAmount: string | null;
  /** Which order of its milestone this is, from 0: picks the charge nonce (securex/nonces.ts). */
  chargeSlot: number;
  chargeTx: string | null;
  scheduledFor: string | null;
  verdict: InspectionVerdict | null;
  conditionalAcceptedAt: Date | null;
  /** What Outspection kept when an accepted order was cancelled. */
  cancellationFee: string | null;
  /** What that cancellation leaves owing the buyer: the fee charged less what Outspection kept. */
  refundDue: string | null;
  /** When SettlX paid it back, outside the escrow, and the payment's reference. */
  refundPaidAt: Date | null;
  refundRef: string | null;
  inviteList: string[];
  reinspectionOf: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface InspectionOffer {
  id: string;
  orderId: string;
  dealId: string;
  company: string;
  providerRef: string | null;
  price: string;
  currency: string;
  includes: string | null;
  excludes: string | null;
  proposedDate: string | null;
  accreditation: string | null;
  rating: string | null;
  validUntil: string | null;
  status: InspectionOfferStatus;
  createdAt: Date;
}

export interface InspectionResult {
  id: string;
  orderId: string;
  dealId: string;
  criterion: string;
  measured: string;
  limit: string | null;
  ok: boolean;
  comment: string | null;
}

export interface InspectionFileRow {
  id: string;
  orderId: string;
  dealId: string;
  kind: InspectionFileKind;
  filename: string;
  storageRef: string;
  iv: string;
  authTag: string;
  sha256: string;
  version: number;
  uploadedBy: string;
  createdAt: Date;
}

/** A milestone as the order machine and the release gate read it (milestone-terms.ts toMilestoneInspection). */
export interface MilestoneInspection {
  id: string;
  seq: number;
  title: string;
  inspectionRequired: boolean;
  inspectionScopes: InspectionScope[];
  inspectionCriteria: InspectionCriterion[] | null;
  inspectionGoods: InspectionGoods | null;
  inspectionWaivedAt: Date | null;
}

export type NewOrder = Pick<InspectionOrder, 'dealId' | 'milestoneSeq' | 'provider' | 'chargeSlot' | 'reinspectionOf'>;
export type OrderPatch = Partial<Pick<InspectionOrder,
  'status' | 'externalRef' | 'acceptedOfferId' | 'feeAmount' | 'chargeTx' | 'scheduledFor' | 'verdict'
  | 'conditionalAcceptedAt' | 'cancellationFee' | 'refundDue'>>;
export type NewOffer = Omit<InspectionOffer, 'id' | 'status' | 'createdAt'>;
export type NewResult = Omit<InspectionResult, 'id' | 'orderId' | 'dealId'>;
export type NewFile = Omit<InspectionFileRow, 'id' | 'version' | 'createdAt'>;

/**
 * Where orders and their offers, results and files are kept. The drizzle
 * store (store.ts) and the tests' in-memory store keep one contract, so the
 * order machine tested against the one behaves the same against the other.
 */
export interface InspectionStore {
  order(id: string): Promise<InspectionOrder | null>;
  /** A deal's orders, or one milestone's, oldest first (by milestone, then charge slot). */
  ordersOf(dealId: string, seq?: number): Promise<InspectionOrder[]>;
  /** Null when the milestone already has a live order or the slot is taken: the database's unique indexes decide. */
  insertOrder(o: NewOrder): Promise<InspectionOrder | null>;
  /** Moves the order only while its status is one of `from`, so two racing moves cannot both happen; null otherwise. */
  updateOrder(id: string, from: readonly InspectionOrderStatus[], patch: OrderPatch): Promise<InspectionOrder | null>;
  offers(orderId: string): Promise<InspectionOffer[]>;
  insertOffer(o: NewOffer): Promise<InspectionOffer>;
  setOfferStatus(ids: readonly string[], status: InspectionOfferStatus): Promise<void>;
  /** In the milestone's criteria order. */
  results(orderId: string): Promise<InspectionResult[]>;
  /** Replaces the order's results with `rows`, keeping their order. */
  replaceResults(order: InspectionOrder, rows: readonly NewResult[]): Promise<void>;
  files(orderId: string): Promise<InspectionFileRow[]>;
  file(id: string): Promise<InspectionFileRow | null>;
  /** Stores the file as the next version of its kind on the order. Nothing is ever overwritten. */
  insertFile(f: NewFile): Promise<InspectionFileRow>;
  setWaived(dealId: string, seq: number, at: Date): Promise<void>;
  listQueue(statuses: readonly InspectionOrderStatus[]): Promise<InspectionOrder[]>;
  /** Records a refund paid on a CANCELLED order that owes one and is not yet paid; null otherwise, so it is recorded once. */
  markRefundPaid(id: string, at: Date, ref: string): Promise<InspectionOrder | null>;
}
```

Create `services/deal-engine/src/inspections/milestone-terms.ts`:

```ts
import { parseInspectionTerms } from '@settlx/shared';
import type {
  InspectionCriterion, InspectionGoods, InspectionParse, InspectionScope, InspectionSite, InspectionWindow,
} from '@settlx/shared';
import type { MilestoneInspection } from './types';

export interface MilestoneInspectionColumns {
  inspectionRequired: boolean;
  inspectionScopes: InspectionScope[];
  inspectionCriteria: InspectionCriterion[] | null;
  inspectionGoods: InspectionGoods | null;
  inspectionSite: InspectionSite | null;
  inspectionWindow: InspectionWindow | null;
}

const NOT_INSPECTED: MilestoneInspectionColumns = {
  inspectionRequired: false, inspectionScopes: [], inspectionCriteria: null, inspectionGoods: null,
  inspectionSite: null, inspectionWindow: null,
};

/**
 * The inspection columns of a milestone the buyer writes (PUT
 * /v1/deals/:id/milestones replaces them all), from the request's
 * `inspection` (absent, null or false: not inspected) and the row it
 * replaces. The site and window are the seller's: a milestone (same seq)
 * that stays inspected keeps them, so retitling it does not erase them.
 */
export function inspectionColumns(
  input: unknown,
  before?: { inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown } | null,
): InspectionParse<MilestoneInspectionColumns> {
  if (input === undefined || input === null || input === false) return { ok: true, value: { ...NOT_INSPECTED } };
  const terms = parseInspectionTerms(input);
  if (!terms.ok) return terms;
  const keep = before?.inspectionRequired === true;
  return {
    ok: true,
    value: {
      inspectionRequired: true,
      inspectionScopes: terms.value.scopes,
      inspectionCriteria: terms.value.criteria,
      inspectionGoods: terms.value.goods,
      inspectionSite: keep ? ((before?.inspectionSite as InspectionSite | null | undefined) ?? null) : null,
      inspectionWindow: keep ? ((before?.inspectionWindow as InspectionWindow | null | undefined) ?? null) : null,
    },
  };
}

/** A decrypted milestone row (repo.listMilestones, getMilestone) as the order machine and the release gate read it. */
export function toMilestoneInspection(row: any): MilestoneInspection {
  return {
    id: String(row.id),
    seq: Number(row.seq),
    title: String(row.title ?? ''),
    inspectionRequired: row.inspectionRequired === true,
    inspectionScopes: Array.isArray(row.inspectionScopes) ? row.inspectionScopes : [],
    inspectionCriteria: Array.isArray(row.inspectionCriteria) ? row.inspectionCriteria : null,
    inspectionGoods: row.inspectionGoods && typeof row.inspectionGoods === 'object' ? row.inspectionGoods : null,
    inspectionWaivedAt: row.inspectionWaivedAt ?? null,
  };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `cd services/deal-engine && npx jest src/inspections/milestone-terms.test.ts`
Expected: PASS.

- [ ] **Step 5: Write the terms through the repository**

In `services/deal-engine/src/deal.repository.ts`, after the line `import { moneyToBase } from './fiat/amounts';` add:

```ts
import type { InspectionSite, InspectionWindow } from '@settlx/shared';
import { inspectionColumns } from './inspections/milestone-terms';
```

Before:
```ts
  async replaceMilestones(dealId: string, items: Array<{ seq: number; title: string; description?: string; pct: number }>) {
```
After:
```ts
  async replaceMilestones(dealId: string, items: Array<{ seq: number; title: string; description?: string; pct: number; inspection?: unknown }>) {
```

Before:
```ts
    return db.transaction(async (tx) => {
      await tx.delete(schema.milestones).where(eq(schema.milestones.dealId, dealId));
      for (const it of items) {
        await tx.insert(schema.milestones).values(
          (await sealRow(keys(), 'milestones', { dealId, ...it })) as any,
        );
      }
    });
  }
```
After:
```ts
    return db.transaction(async (tx) => {
      // Read before the delete: what the seller entered for an inspected
      // milestone (its site and window) survives the buyer's rewrite.
      const before = await openRows(keys(), 'milestones',
        await tx.select().from(schema.milestones).where(eq(schema.milestones.dealId, dealId)));
      const bySeq = new Map(before.map((m) => [m.seq, m]));
      const rows: Array<Record<string, unknown>> = [];
      for (const { inspection, ...it } of items) {
        const cols = inspectionColumns(inspection, bySeq.get(it.seq));
        if (!cols.ok) throw new Error(`milestone "${it.title}": ${cols.error}`);
        rows.push({ dealId, ...it, ...cols.value });
      }
      await tx.delete(schema.milestones).where(eq(schema.milestones.dealId, dealId));
      for (const row of rows) {
        await tx.insert(schema.milestones).values((await sealRow(keys(), 'milestones', row)) as any);
      }
    });
  }

  /**
   * Where and when a milestone's goods can be inspected, set by the seller
   * (or the buyer) while the deal is DRAFT or PROPOSED. Checked on the locked
   * deal row: sellerAccept locks the same row, so the site cannot change
   * after the acceptance it is a condition of. Throws 'INSPECTION_TERMS_FROZEN'
   * or 'MILESTONE_NOT_INSPECTED'.
   */
  async setInspectionSite(dealId: string, seq: number, site: InspectionSite, window: InspectionWindow): Promise<void> {
    await db.transaction(async (tx) => {
      const [deal] = await tx.select({ state: schema.deals.state }).from(schema.deals)
        .where(eq(schema.deals.id, dealId)).for('update');
      if (!deal || (deal.state !== 'DRAFT' && deal.state !== 'PROPOSED')) throw new Error('INSPECTION_TERMS_FROZEN');
      const [m] = await tx.select({ id: schema.milestones.id, inspectionRequired: schema.milestones.inspectionRequired })
        .from(schema.milestones)
        .where(and(eq(schema.milestones.dealId, dealId), eq(schema.milestones.seq, seq))).limit(1);
      if (!m?.inspectionRequired) throw new Error('MILESTONE_NOT_INSPECTED');
      // Sealed against the row's own id: the site is bound to this milestone.
      const sealed = await sealRow(keys(), 'milestones', { id: m.id, dealId, inspectionSite: site });
      await tx.update(schema.milestones)
        .set({ inspectionSite: sealed.inspectionSite, inspectionWindow: window, updatedAt: new Date() })
        .where(eq(schema.milestones.id, m.id));
    });
  }
```

- [ ] **Step 6: Accept inspection terms on the milestones route, SecureX deals only**

In `services/deal-engine/src/server.ts`, before:
```ts
  const items = ((req.body as any)?.milestones ?? []) as Array<{ seq: number; title: string; description?: string; pct: number }>;
  try { await repo.replaceMilestones(id, items); }
```
After:
```ts
  const items = ((req.body as any)?.milestones ?? []) as Array<{ seq: number; title: string; description?: string; pct: number; inspection?: unknown }>;
  // An inspection's fee is a SecureX guaranty-fund charge (inspections/routes.ts): a deal settling elsewhere has none to pay it with.
  if (items.some((it) => it.inspection) && chainOf(deal) !== 'securex') {
    return reply.code(409).send({ error: 'inspections are available on deals that settle on SecureX only', code: 'INSPECTION_NEEDS_SECUREX' });
  }
  try { await repo.replaceMilestones(id, items); }
```

- [ ] **Step 7: Give the app every inspection refusal code**

`error-code-coverage.test.ts` requires each code the server sends to appear in the web source. Create `apps/web/src/inspection-refusal.ts` naming every code the inspection work sends (later tasks send the rest; their words arrive in Task 12):

```ts
/**
 * Plain words for a refusal of an inspection step, or null when the error is
 * not one of these and its own message should be shown. Each code here is one
 * the inspection routes, the release gate or the order machine sends
 * (services/deal-engine/src/inspections/), so the app answers every one.
 */
const INSPECTION_CODES = [
  'INSPECTION_NEEDS_SECUREX',
  'INSPECTION_SITE_REQUIRED',
  'INSPECTION_TERMS_FROZEN',
  'OFFER_EXPIRED',
  'FUND_SHORT',
  'INSPECTION_WRONG_STATUS',
  'INSPECTION_CHARGE_FAILED',
  'INSPECTION_REOPEN_REFUSED',
  'INSPECTION_OUTSTANDING',
  'INSPECTION_CONDITIONAL_OPEN',
  'INSPECTION_FAILED',
] as const;

export function inspectionRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.body?.code;
  if (!(INSPECTION_CODES as readonly string[]).includes(code)) return null;
  // FUND_SHORT and INSPECTION_CHARGE_FAILED carry the figures or the cause in the server's sentence.
  return t(`inspections.refusal.${code}`, { detail: e?.body?.error ?? '' });
}
```

- [ ] **Step 8: Run tests and typechecks**

Run: `cd services/deal-engine && npx jest src/inspections/milestone-terms.test.ts src/error-code-coverage.test.ts src/crypto/schema-map.test.ts`
Expected: PASS (`INSPECTION_NEEDS_SECUREX` is found in the web source).
Run: `cd services/deal-engine && npx tsc --noEmit`, then `cd apps/web && npx tsc -b`
Expected: both exit 0.

- [ ] **Step 9: Commit**

```bash
git add services/deal-engine/src/inspections/types.ts services/deal-engine/src/inspections/milestone-terms.ts services/deal-engine/src/inspections/milestone-terms.test.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/server.ts apps/web/src/inspection-refusal.ts
git commit -m "The buyer can mark a milestone of a SecureX deal for inspection with its scopes, contract criteria, and the quantity and packing to inspect; rewriting the milestones keeps the site and window the seller entered for a milestone still inspected, the site can be set only while the deal is a draft or proposed, and the app knows every inspection refusal code"
```

---

### Task 5: Provider, refusals and the release gate

**Files:**
- Create: `services/deal-engine/src/inspections/refusals.ts`
- Create: `services/deal-engine/src/inspections/provider.ts`
- Create: `services/deal-engine/src/inspections/provider.test.ts`
- Create: `services/deal-engine/src/inspections/release-gate.ts`
- Create: `services/deal-engine/src/inspections/release-gate.test.ts`
- Modify: `services/deal-engine/src/error-code-coverage.test.ts` (`LITERAL_CODE_SOURCES` and its comment)

**Interfaces:**
- Consumes: Task 1 `inspectionSiteMissing`, types; Task 4 `types.ts`.
- Produces:
  - `class InspectionRefused extends Error { status: number; code: string | undefined }`, constructed with `{ status, code?, message }`.
  - `interface InspectionProvider { name; submit(order); cancel(order) }`, `manualProvider`, `DEFAULT_PROVIDER: ProviderName`, `providerFor(name): InspectionProvider`.
  - `GateRefusal { status: 409; code: string; error: string }`, `decidingOrder(orders)`, `inspectionReleaseRefusal(milestone, orders): GateRefusal | null`, `siteRefusal(milestones): GateRefusal | null`.

- [ ] **Step 1: Write the failing tests**

Create `services/deal-engine/src/inspections/provider.test.ts`:

```ts
import { DEFAULT_PROVIDER, manualProvider, providerFor } from './provider';

describe('who carries an order to the inspection companies', () => {
  it('is the operator, by hand, until Outspection offers an API', async () => {
    expect(DEFAULT_PROVIDER).toBe('manual');
    expect(providerFor('manual')).toBe(manualProvider);
    // Nothing leaves the platform: the order waits in the operator queue.
    await expect(manualProvider.submit({} as any)).resolves.toBeUndefined();
    await expect(manualProvider.cancel({} as any)).resolves.toBeUndefined();
  });

  it('refuses the Outspection provider while it is not built', () => {
    expect(() => providerFor('outspection')).toThrow(/not built yet/);
  });
});
```

Create `services/deal-engine/src/inspections/release-gate.test.ts`:

```ts
import { decidingOrder, inspectionReleaseRefusal, siteRefusal } from './release-gate';

const inspected = { inspectionRequired: true, inspectionWaivedAt: null };
const order = (status: string, verdict: string | null = null, conditionalAcceptedAt: Date | null = null) =>
  ({ status, verdict, conditionalAcceptedAt }) as any;

describe('the release gate of an inspected milestone', () => {
  it('lets a milestone without inspection through', () => {
    expect(inspectionReleaseRefusal({ inspectionRequired: false, inspectionWaivedAt: null }, [])).toBeNull();
  });

  it('lets a waived inspection through, whatever its order says', () => {
    expect(inspectionReleaseRefusal({ inspectionRequired: true, inspectionWaivedAt: new Date() }, [order('REPORTED', 'FAIL')])).toBeNull();
  });

  it('holds a milestone with no order, or one not reported', () => {
    expect(inspectionReleaseRefusal(inspected, [])?.code).toBe('INSPECTION_OUTSTANDING');
    expect(inspectionReleaseRefusal(inspected, [order('SCHEDULED')])?.code).toBe('INSPECTION_OUTSTANDING');
  });

  it('lets a pass through, reported or closed', () => {
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'PASS')])).toBeNull();
    expect(inspectionReleaseRefusal(inspected, [order('CLOSED', 'PASS')])).toBeNull();
  });

  it('holds a conditional result until the buyer accepts it with reserve', () => {
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'CONDITIONAL')])?.code).toBe('INSPECTION_CONDITIONAL_OPEN');
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'CONDITIONAL', new Date())])).toBeNull();
  });

  it('holds a fail', () => {
    expect(inspectionReleaseRefusal(inspected, [order('REPORTED', 'FAIL')])?.code).toBe('INSPECTION_FAILED');
  });

  it('is decided by the latest order not cancelled: a re-inspection replaces a fail', () => {
    expect(inspectionReleaseRefusal(inspected, [order('CLOSED', 'FAIL'), order('REPORTED', 'PASS')])).toBeNull();
    expect(inspectionReleaseRefusal(inspected, [order('CLOSED', 'FAIL'), order('QUOTED')])?.code).toBe('INSPECTION_OUTSTANDING');
    expect(decidingOrder([order('REPORTED', 'FAIL'), order('CANCELLED')])?.verdict).toBe('FAIL');
    expect(decidingOrder([order('CANCELLED')])).toBeNull();
  });
});

describe("the seller's accept", () => {
  it('waits for a site and a window on every inspected milestone', () => {
    const site = { country: 'SN' };
    const window = { from: '2026-12-01', to: '2026-12-02' };
    expect(siteRefusal([{ inspectionRequired: false }])).toBeNull();
    expect(siteRefusal([{ inspectionRequired: true, inspectionSite: site, inspectionWindow: window }])).toBeNull();
    expect(siteRefusal([{ inspectionRequired: true, inspectionSite: site, inspectionWindow: window }, { inspectionRequired: true }])?.code)
      .toBe('INSPECTION_SITE_REQUIRED');
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd services/deal-engine && npx jest src/inspections/provider.test.ts src/inspections/release-gate.test.ts`
Expected: FAIL with "Cannot find module".

- [ ] **Step 3: Implement**

Create `services/deal-engine/src/inspections/refusals.ts`:

```ts
/**
 * A refusal from the inspection order machine or its routes: the HTTP
 * status, the code when the app answers it in its own words
 * (apps/web/src/inspection-refusal.ts), and the sentence. Refusals only the
 * SettlX operator meets carry no code: the operator reads the sentence.
 */
export class InspectionRefused extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(r: { status: number; code?: string; message: string }) {
    super(r.message);
    this.name = 'InspectionRefused';
    this.status = r.status;
    this.code = r.code;
  }
}
```

Create `services/deal-engine/src/inspections/provider.ts`:

```ts
import type { InspectionOrder, ProviderName } from './types';

/**
 * Who carries an order to the inspection companies. `manual`: nothing is
 * sent anywhere; the order waits in the SettlX operator console and the
 * operator posts it on outspection.com by hand. `outspection` (later): their
 * API. Either way what comes back (offers, status, the report) goes through
 * the order machine, so the buyer's and seller's screens do not change.
 */
export interface InspectionProvider {
  readonly name: ProviderName;
  submit(order: InspectionOrder): Promise<void>;
  cancel(order: InspectionOrder): Promise<void>;
}

export const manualProvider: InspectionProvider = {
  name: 'manual',
  // The operator queue is the submission: GET /v1/inspections/queue lists the order.
  async submit() {},
  // The operator withdraws the request on outspection.com by hand.
  async cancel() {},
};

/** The provider new orders get: manual until Outspection offers an API. */
export const DEFAULT_PROVIDER: ProviderName = 'manual';

export function providerFor(name: ProviderName): InspectionProvider {
  if (name === 'manual') return manualProvider;
  throw new Error(`the ${name} provider is not built yet: orders use the manual provider`);
}
```

Create `services/deal-engine/src/inspections/release-gate.ts`:

```ts
import { inspectionSiteMissing } from '@settlx/shared';
import type { InspectionOrderStatus, InspectionVerdict } from '@settlx/shared';

/**
 * The platform's rules on an inspected milestone. The gate lives here and
 * not in the escrow contract on purpose: the inspection protects the buyer,
 * who can always waive it (INSPECTION_WAIVED), so it is a refusal to build or
 * take a release signature, not a lock the buyer could not open.
 */

export interface GateRefusal { status: 409; code: string; error: string }

export interface GateOrder {
  status: InspectionOrderStatus;
  verdict: InspectionVerdict | null;
  conditionalAcceptedAt: Date | string | null;
}

/** The order that decides a milestone: its latest one not cancelled (orders oldest first, as InspectionStore.ordersOf gives them). */
export function decidingOrder<T extends GateOrder>(orders: readonly T[]): T | null {
  for (let i = orders.length - 1; i >= 0; i--) if (orders[i].status !== 'CANCELLED') return orders[i];
  return null;
}

/** Null when the milestone may be released as far as its inspection goes; otherwise why not. */
export function inspectionReleaseRefusal(
  m: { inspectionRequired: boolean; inspectionWaivedAt: Date | string | null },
  orders: readonly GateOrder[],
): GateRefusal | null {
  if (!m.inspectionRequired || m.inspectionWaivedAt) return null;
  const o = decidingOrder(orders);
  if (o?.verdict === 'PASS') return null;
  if (o?.verdict === 'CONDITIONAL') {
    return o.conditionalAcceptedAt ? null : {
      status: 409, code: 'INSPECTION_CONDITIONAL_OPEN',
      error: 'the inspection result is conditional: the buyer accepts it with reserve or disputes it before this milestone is released',
    };
  }
  if (o?.verdict === 'FAIL') {
    return {
      status: 409, code: 'INSPECTION_FAILED',
      error: 'this milestone failed its inspection: it cannot be released unless the buyer waives the inspection or a new inspection passes',
    };
  }
  return {
    status: 409, code: 'INSPECTION_OUTSTANDING',
    error: 'this milestone waits for its inspection result before it can be released',
  };
}

/** The seller's accept, refused while an inspected milestone has no site or window: the site is a deal term. */
export function siteRefusal(
  milestones: ReadonlyArray<{ inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown }>,
): GateRefusal | null {
  if (!milestones.some((m) => inspectionSiteMissing(m))) return null;
  return {
    status: 409, code: 'INSPECTION_SITE_REQUIRED',
    error: 'enter the inspection site and window for each inspected milestone before accepting',
  };
}
```

In `services/deal-engine/src/error-code-coverage.test.ts`, before:
```ts
 * Codes reach the wire two ways: written as `code: 'X'` (server.ts, and any
 * helper module that writes a reply or a refusal: modes-guards.ts, deal-cancel.ts, fiat/desk.ts), or passed through from the platform
```
After:
```ts
 * Codes reach the wire two ways: written as `code: 'X'` (server.ts, and any
 * helper module that writes a reply or a refusal: modes-guards.ts, deal-cancel.ts, fiat/desk.ts, inspections/), or passed through from the platform
```
Before:
```ts
const LITERAL_CODE_SOURCES = [SERVER, join(__dirname, 'modes-guards.ts'), join(__dirname, 'deal-cancel.ts'), join(__dirname, 'fiat', 'desk.ts')];
```
After:
```ts
const LITERAL_CODE_SOURCES = [
  SERVER, join(__dirname, 'modes-guards.ts'), join(__dirname, 'deal-cancel.ts'), join(__dirname, 'fiat', 'desk.ts'),
  join(__dirname, 'inspections', 'release-gate.ts'),
];
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd services/deal-engine && npx jest src/inspections/provider.test.ts src/inspections/release-gate.test.ts src/error-code-coverage.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/deal-engine/src/inspections/refusals.ts services/deal-engine/src/inspections/provider.ts services/deal-engine/src/inspections/provider.test.ts services/deal-engine/src/inspections/release-gate.ts services/deal-engine/src/inspections/release-gate.test.ts services/deal-engine/src/error-code-coverage.test.ts
git commit -m "An inspected milestone may be released only after a pass, a conditional result the buyer accepted with reserve, or the buyer's waiver, as its latest order not cancelled says; the seller's accept waits for every inspected milestone's site and window; and new orders go to a manual provider that leaves them in the operator queue"
```

---

### Task 6: Order machine, from the request to the scheduled inspection

**Files:**
- Create: `services/deal-engine/src/inspections/order-machine.ts`
- Create: `services/deal-engine/src/inspections/order-machine.test.ts`
- Modify: `services/deal-engine/src/error-code-coverage.test.ts` (`LITERAL_CODE_SOURCES`)

**Interfaces:**
- Consumes: Task 1 `isIsoDate`; Task 2 `MAX_CHARGE_SLOT`; Task 4 `types.ts`; Task 5 `InspectionRefused`, `DEFAULT_PROVIDER`, `providerFor`.
- Produces:
  - `interface MachineCtx { store: InspectionStore; audit(dealId, actor, eventType, payload): Promise<void>; now(): Date }`
  - `interface FundPort { decimals: number; remaining(): Promise<bigint>; charge(seq: number, slot: number): Promise<{ txHash: string }> }`
  - `requestOrders(ctx, dealId, milestones: readonly MilestoneInspection[], actor): Promise<InspectionOrder[]>`
  - `markQuoting(ctx, orderId, externalRef: string, actor): Promise<InspectionOrder>`
  - `addOffer(ctx, orderId, input: Record<string, unknown>, dealCurrency: string, actor): Promise<InspectionOffer>`
  - `currentOffers(ctx, orderId): Promise<InspectionOffer[]>` (marks offers past `validUntil` EXPIRED)
  - `acceptOffer(ctx, orderId, offerId, fund: FundPort, actor): Promise<InspectionOrder>`
  - `schedule(ctx, orderId, date: string, actor): Promise<InspectionOrder>`
  - Audit events: `INSPECTION_REQUESTED`, `INSPECTION_QUOTING`, `INSPECTION_QUOTED`, `INSPECTION_ACCEPTED`, `INSPECTION_CHARGE_FAILED`, `INSPECTION_SCHEDULED`.

- [ ] **Step 1: Write the failing test**

Create `services/deal-engine/src/inspections/order-machine.test.ts`:

```ts
import {
  acceptOffer, addOffer, currentOffers, markQuoting, requestOrders, schedule,
  type FundPort, type MachineCtx,
} from './order-machine';
import { InspectionRefused } from './refusals';
import type {
  InspectionFileRow, InspectionOffer, InspectionOrder, InspectionResult, InspectionStore, MilestoneInspection,
} from './types';

/**
 * The store contract (types.ts) kept in memory: the unique indexes and the
 * compare-and-set on status that the drizzle store gets from Postgres.
 * Copies go in and out, so the machine cannot change a row behind its back.
 */
function memoryStore() {
  const orders: InspectionOrder[] = [];
  const offers: InspectionOffer[] = [];
  const results: InspectionResult[] = [];
  const files: InspectionFileRow[] = [];
  const waived: Array<{ dealId: string; seq: number; at: Date }> = [];
  let n = 0;
  const id = (p: string) => `${p}-${++n}`;
  const live = (o: InspectionOrder) => o.status !== 'CLOSED' && o.status !== 'CANCELLED';
  const store: InspectionStore = {
    async order(i) { const o = orders.find((x) => x.id === i); return o ? { ...o } : null; },
    async ordersOf(dealId, seq) {
      return orders.filter((o) => o.dealId === dealId && (seq === undefined || o.milestoneSeq === seq)).map((o) => ({ ...o }));
    },
    async insertOrder(o) {
      const clash = orders.some((x) => x.dealId === o.dealId && x.milestoneSeq === o.milestoneSeq
        && (live(x) || x.chargeSlot === o.chargeSlot));
      if (clash) return null;
      const now = new Date();
      const row: InspectionOrder = {
        ...o, id: id('order'), externalRef: null, status: 'REQUESTED', acceptedOfferId: null, feeAmount: null, chargeTx: null,
        scheduledFor: null, verdict: null, conditionalAcceptedAt: null, cancellationFee: null,
        refundDue: null, refundPaidAt: null, refundRef: null, inviteList: [],
        createdAt: now, updatedAt: now,
      };
      orders.push(row);
      return { ...row };
    },
    async updateOrder(i, from, patch) {
      const o = orders.find((x) => x.id === i);
      if (!o || !from.includes(o.status)) return null;
      Object.assign(o, patch, { updatedAt: new Date() });
      return { ...o };
    },
    async offers(orderId) { return offers.filter((x) => x.orderId === orderId).map((x) => ({ ...x })); },
    async insertOffer(o) {
      const row: InspectionOffer = { ...o, id: id('offer'), status: 'OPEN', createdAt: new Date() };
      offers.push(row);
      return { ...row };
    },
    async setOfferStatus(ids, status) { for (const x of offers) if (ids.includes(x.id)) x.status = status; },
    async results(orderId) { return results.filter((r) => r.orderId === orderId); },
    async replaceResults(order, rows) {
      for (let i = results.length - 1; i >= 0; i--) if (results[i].orderId === order.id) results.splice(i, 1);
      for (const r of rows) results.push({ ...r, id: id('result'), orderId: order.id, dealId: order.dealId });
    },
    async files(orderId) { return files.filter((f) => f.orderId === orderId); },
    async file(fileId) { return files.find((f) => f.id === fileId) ?? null; },
    async insertFile(f) {
      const version = files.filter((x) => x.orderId === f.orderId && x.kind === f.kind).length + 1;
      const row: InspectionFileRow = { ...f, id: id('file'), version, createdAt: new Date() };
      files.push(row);
      return row;
    },
    async setWaived(dealId, seq, at) { waived.push({ dealId, seq, at }); },
    async listQueue(statuses) { return orders.filter((o) => statuses.includes(o.status)).map((o) => ({ ...o })); },
    async markRefundPaid(i, at, ref) {
      const o = orders.find((x) => x.id === i);
      if (!o || o.status !== 'CANCELLED' || !o.refundDue || o.refundPaidAt) return null;
      Object.assign(o, { refundPaidAt: at, refundRef: ref, updatedAt: new Date() });
      return { ...o };
    },
  };
  return { store, orders, offers, results, files, waived };
}

const DEAL = 'deal-1';
const NOW = new Date('2026-11-20T10:00:00Z');

function harness() {
  const mem = memoryStore();
  const events: Array<{ dealId: string; actor: string; eventType: string; payload: any }> = [];
  const ctx: MachineCtx = {
    store: mem.store,
    audit: async (dealId, actor, eventType, payload) => { events.push({ dealId, actor, eventType, payload }); },
    now: () => NOW,
  };
  return { ...mem, ctx, events, types: () => events.map((e) => e.eventType) };
}
type Harness = ReturnType<typeof harness>;

const milestone = (over: Partial<MilestoneInspection> = {}): MilestoneInspection => ({
  id: 'm-2', seq: 2, title: 'Delivery', inspectionRequired: true, inspectionScopes: ['quantity', 'lab'],
  inspectionCriteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', target: '', limit: '≥ 47', unit: 'lbs' }],
  inspectionGoods: { quantity: '500', unit: 't', packing: 'bags', packingDetail: '' },
  inspectionWaivedAt: null, ...over,
});

function fund(remaining = 1_000_000_000n) {
  const charge = jest.fn(async (_seq: number, _slot: number) => ({ txHash: '0xcharge' }));
  const port: FundPort = { decimals: 6, remaining: async () => remaining, charge };
  return { port, charge };
}

const OFFER = { company: 'Inspecta SA', price: '450.00', currency: 'USDC', proposedDate: '2026-12-02', validUntil: '2026-11-30' };

/** An order with its offers in: REQUESTED, posted (QUOTING), QUOTED by the first offer. */
async function quoted(h: Harness, offers: Array<Record<string, unknown>> = [OFFER]) {
  const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
  await markQuoting(h.ctx, order.id, 'OUT-1234', 'op');
  const made: InspectionOffer[] = [];
  for (const o of offers) made.push(await addOffer(h.ctx, order.id, o, 'USDC', 'op'));
  return { order, offers: made };
}

async function refusal(p: Promise<unknown>): Promise<InspectionRefused> {
  try { await p; } catch (e) { if (e instanceof InspectionRefused) return e; throw e; }
  throw new Error('expected a refusal');
}

describe('opening orders at validation', () => {
  it('opens one REQUESTED order per inspected milestone not waived, and only once', async () => {
    const h = harness();
    const ms = [milestone(), milestone({ id: 'm-1', seq: 1, inspectionRequired: false }), milestone({ id: 'm-3', seq: 3, inspectionWaivedAt: NOW })];
    const created = await requestOrders(h.ctx, DEAL, ms, 'system');
    expect(created.map((o) => [o.milestoneSeq, o.status, o.chargeSlot, o.provider])).toEqual([[2, 'REQUESTED', 0, 'manual']]);
    expect(h.types()).toEqual(['INSPECTION_REQUESTED']);
    expect(await requestOrders(h.ctx, DEAL, ms, 'system')).toEqual([]);
    expect(h.orders).toHaveLength(1);
  });
});

describe('quotes', () => {
  it('takes the request reference, then offers, the first moving the order to QUOTED', async () => {
    const h = harness();
    const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    expect((await markQuoting(h.ctx, order.id, ' OUT-1234 ', 'op')).status).toBe('QUOTING');
    expect(h.orders[0].externalRef).toBe('OUT-1234');
    await addOffer(h.ctx, order.id, OFFER, 'USDC', 'op');
    expect(h.orders[0].status).toBe('QUOTED');
    await addOffer(h.ctx, order.id, { ...OFFER, company: 'Survey Ltd', price: '380' }, 'USDC', 'op');
    expect(h.offers.map((o) => o.status)).toEqual(['OPEN', 'OPEN']);
    expect(h.types()).toEqual(['INSPECTION_REQUESTED', 'INSPECTION_QUOTING', 'INSPECTION_QUOTED', 'INSPECTION_QUOTED']);
  });

  it('takes no offer before the request is posted', async () => {
    const h = harness();
    const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    expect((await refusal(addOffer(h.ctx, order.id, OFFER, 'USDC', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
  });

  it("refuses an offer in another currency than the deal's, or without a sane price or rating", async () => {
    const h = harness();
    const { order } = await quoted(h, []);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, currency: 'EUR' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, price: '-3' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, price: '0' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, rating: '7' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(addOffer(h.ctx, order.id, { ...OFFER, validUntil: '30/11/2026' }, 'USDC', 'op'))).status).toBe(400);
    expect((await refusal(markQuoting(h.ctx, order.id, '  ', 'op'))).status).toBe(400);
  });

  it('marks an offer past its validity EXPIRED when the offers are read', async () => {
    const h = harness();
    const { order } = await quoted(h, [OFFER, { ...OFFER, company: 'Late Co', validUntil: '2026-11-19' }]);
    const offers = await currentOffers(h.ctx, order.id);
    expect(offers.map((o) => [o.company, o.status])).toEqual([['Inspecta SA', 'OPEN'], ['Late Co', 'EXPIRED']]);
    expect(h.offers[1].status).toBe('EXPIRED');
  });
});

describe('the buyer accepting an offer', () => {
  it("charges the fund the accepted price in the order's slot and declines the other offers", async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [OFFER, { ...OFFER, company: 'Survey Ltd', price: '520.00' }]);
    const f = fund();
    const done = await acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1');
    expect(f.charge).toHaveBeenCalledTimes(1);
    expect(f.charge).toHaveBeenCalledWith(2, 0);
    expect(done).toMatchObject({ status: 'ACCEPTED', acceptedOfferId: offers[0].id, feeAmount: '450.00', chargeTx: '0xcharge' });
    expect(h.offers.map((o) => o.status)).toEqual(['ACCEPTED', 'DECLINED']);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_ACCEPTED', actor: 'buyer-1', payload: { fee: '450.00', chargeTx: '0xcharge' } });
  });

  it('refuses an expired offer without charging', async () => {
    const h = harness();
    const { order, offers } = await quoted(h, [{ ...OFFER, validUntil: '2026-11-19' }]);
    const f = fund();
    expect((await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'))).code).toBe('OFFER_EXPIRED');
    expect(f.charge).not.toHaveBeenCalled();
    expect(h.orders[0].status).toBe('QUOTED');
  });

  it('refuses a price above what is left in the fund without charging', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund(449_999_999n);
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r.code).toBe('FUND_SHORT');
    expect(r.message).toMatch(/449\.999999/);
    expect(f.charge).not.toHaveBeenCalled();
  });

  it('charges once when two acceptances race', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    const settled = await Promise.allSettled([
      acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'),
      acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'),
    ]);
    expect(settled.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(f.charge).toHaveBeenCalledTimes(1);
  });

  it('hands the order back when the charge fails, and says so', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    const f = fund();
    f.charge.mockRejectedValueOnce(new Error('exceeds buffer'));
    const r = await refusal(acceptOffer(h.ctx, order.id, offers[0].id, f.port, 'buyer-1'));
    expect(r.code).toBe('INSPECTION_CHARGE_FAILED');
    expect(h.orders[0]).toMatchObject({ status: 'QUOTED', acceptedOfferId: null, feeAmount: null });
    expect(h.offers[0].status).toBe('OPEN');
    expect(h.types()).toContain('INSPECTION_CHARGE_FAILED');
  });

  it('is refused on an order not QUOTED', async () => {
    const h = harness();
    const [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    expect((await refusal(acceptOffer(h.ctx, order.id, 'offer-x', fund().port, 'buyer-1'))).code).toBe('INSPECTION_WRONG_STATUS');
  });
});

describe('scheduling', () => {
  it('records the date once the fee is paid, and may move it', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    expect((await refusal(schedule(h.ctx, order.id, '2026-12-02', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    expect((await refusal(schedule(h.ctx, order.id, '2026-02-30', 'op'))).status).toBe(400);
    expect(await schedule(h.ctx, order.id, '2026-12-02', 'op')).toMatchObject({ status: 'SCHEDULED', scheduledFor: '2026-12-02' });
    expect((await schedule(h.ctx, order.id, '2026-12-03', 'op')).scheduledFor).toBe('2026-12-03');
    expect(h.types().filter((t) => t === 'INSPECTION_SCHEDULED')).toHaveLength(2);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `cd services/deal-engine && npx jest src/inspections/order-machine.test.ts`
Expected: FAIL with "Cannot find module './order-machine'".

- [ ] **Step 3: Write the machine's first half**

Create `services/deal-engine/src/inspections/order-machine.ts`:

```ts
import { ethers } from 'ethers';
import { isIsoDate } from '@settlx/shared';
import type { InspectionOrderStatus } from '@settlx/shared';
import { MAX_CHARGE_SLOT } from '../securex/nonces';
import { InspectionRefused } from './refusals';
import { DEFAULT_PROVIDER, providerFor } from './provider';
import type { InspectionOffer, InspectionOrder, InspectionStore, MilestoneInspection, NewOffer, OrderPatch } from './types';

/**
 * The inspection order state machine: the only code that changes an order's
 * status, one function per transition
 * (docs/superpowers/specs/2026-11-16-inspections-outspection-design.md).
 *
 *   REQUESTED -> QUOTING -> QUOTED -> ACCEPTED -> SCHEDULED -> REPORTED -> CLOSED
 *   any status before REPORTED -> CANCELLED
 *
 * The operator console's routes call it now; an Outspection webhook handler
 * will call the same functions. Each transition writes an audit event on the
 * deal's chain, and each status move is a compare-and-set on the stored
 * status (InspectionStore.updateOrder): two racing requests cannot both move
 * an order, so in particular the fund is charged for one acceptance only.
 */

export interface MachineCtx {
  store: InspectionStore;
  /** Appends to the deal's hash-chained audit log (repo.recordAudit). */
  audit: (dealId: string, actor: string, eventType: string, payload: Record<string, unknown>) => Promise<void>;
  now: () => Date;
}

/** The buyer's guaranty fund, which pays the accepted offer. */
export interface FundPort {
  /** The fund token's decimals: an offer's price becomes base units with them. */
  decimals: number;
  /** What is left in the fund, in base units (on SecureX: buffer less bufferSpent, read from the escrow). */
  remaining: () => Promise<bigint>;
  /**
   * Pays the fee the buyer signed for (kept as charge-<seq>[-<slot>]) from the
   * fund. The escrow takes each charge nonce once, so a retry after a lost
   * confirmation cannot pay twice.
   */
  charge: (seq: number, slot: number) => Promise<{ txHash: string }>;
}

const MONEY_RE = /^\d{1,14}(\.\d{1,2})?$/;

const bad = (message: string) => new InspectionRefused({ status: 400, message });

function wrongStatus(o: InspectionOrder, doing: string): never {
  throw new InspectionRefused({
    status: 409, code: 'INSPECTION_WRONG_STATUS', message: `the inspection order is ${o.status}: it cannot ${doing} now`,
  });
}

async function orderOr404(ctx: MachineCtx, id: string): Promise<InspectionOrder> {
  const o = await ctx.store.order(id);
  if (!o) throw new InspectionRefused({ status: 404, message: 'inspection order not found' });
  return o;
}

/** Moves `o` from the status it was read in, when that status allows it; refused if it moved meanwhile. */
async function move(
  ctx: MachineCtx, o: InspectionOrder, allowed: readonly InspectionOrderStatus[], patch: OrderPatch, doing: string,
): Promise<InspectionOrder> {
  if (!allowed.includes(o.status)) wrongStatus(o, doing);
  const next = await ctx.store.updateOrder(o.id, [o.status], patch);
  if (!next) wrongStatus((await ctx.store.order(o.id)) ?? o, doing);
  return next;
}

/** A new REQUESTED order on a milestone in its next charge slot, handed to its provider. */
async function insertOrder(
  ctx: MachineCtx, dealId: string, m: MilestoneInspection, actor: string, reinspectionOf: string | null,
): Promise<InspectionOrder> {
  const slot = (await ctx.store.ordersOf(dealId, m.seq)).length;
  if (slot > MAX_CHARGE_SLOT) {
    throw new InspectionRefused({ status: 409, message: `milestone ${m.seq} has had ${slot} inspection orders, the most one milestone can be charged for` });
  }
  const o = await ctx.store.insertOrder({ dealId, milestoneSeq: m.seq, provider: DEFAULT_PROVIDER, chargeSlot: slot, reinspectionOf });
  if (!o) throw new InspectionRefused({ status: 409, message: `milestone ${m.seq} already has an inspection order in progress` });
  await ctx.audit(dealId, actor, 'INSPECTION_REQUESTED', { orderId: o.id, seq: m.seq, provider: o.provider, reinspectionOf });
  await providerFor(o.provider).submit(o);
  return o;
}

/**
 * At validation: one order per inspected milestone not waived. A milestone
 * with any order already is skipped, so running this again creates nothing twice.
 */
export async function requestOrders(
  ctx: MachineCtx, dealId: string, milestones: readonly MilestoneInspection[], actor: string,
): Promise<InspectionOrder[]> {
  const created: InspectionOrder[] = [];
  for (const m of milestones) {
    if (!m.inspectionRequired || m.inspectionWaivedAt) continue;
    if ((await ctx.store.ordersOf(dealId, m.seq)).length > 0) continue;
    created.push(await insertOrder(ctx, dealId, m, actor, null));
  }
  return created;
}

/** The operator posted the request on outspection.com: its reference, which may be corrected while quotes come in. */
export async function markQuoting(ctx: MachineCtx, orderId: string, externalRef: string, actor: string): Promise<InspectionOrder> {
  const ref = externalRef.trim();
  if (!ref || ref.length > 100) throw bad("enter Outspection's request reference");
  const o = await orderOr404(ctx, orderId);
  const next = await move(ctx, o, ['REQUESTED', 'QUOTING', 'QUOTED'],
    { status: o.status === 'REQUESTED' ? 'QUOTING' : o.status, externalRef: ref }, 'take a request reference');
  await ctx.audit(o.dealId, actor, 'INSPECTION_QUOTING', { orderId, externalRef: ref });
  return next;
}

function optText(v: unknown, max: number, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (typeof v !== 'string' || v.trim().length > max) throw bad(`${field} is text of at most ${max} characters`);
  return v.trim() || null;
}

function optDate(v: unknown, field: string): string | null {
  if (v === undefined || v === null || v === '') return null;
  if (!isIsoDate(v)) throw bad(`${field} is a date (YYYY-MM-DD)`);
  return v;
}

/** An offer as the operator entered it, checked field by field: the body comes straight from the console. */
function validOffer(input: Record<string, unknown>, dealCurrency: string): Omit<NewOffer, 'orderId' | 'dealId'> {
  const company = optText(input.company, 120, 'company');
  if (!company) throw bad('enter the inspection company');
  const price = typeof input.price === 'string' ? input.price.trim() : '';
  if (!MONEY_RE.test(price) || Number(price) <= 0) throw bad('the price is an amount above zero with at most two decimals');
  const currency = typeof input.currency === 'string' ? input.currency.trim().toUpperCase() : '';
  // One currency per deal: the fee is charged from the fund in it, so an offer in another is converted before it is entered.
  if (currency !== dealCurrency.toUpperCase()) throw bad(`enter the price in ${dealCurrency}, the deal's currency: convert the offer first`);
  const rating = optText(input.rating, 4, 'rating');
  if (rating !== null && (!/^\d(\.\d{1,2})?$/.test(rating) || Number(rating) > 5)) throw bad('the rating is between 0 and 5');
  return {
    company, price, currency, rating,
    providerRef: optText(input.providerRef, 100, 'providerRef'),
    includes: optText(input.includes, 1000, 'includes'),
    excludes: optText(input.excludes, 1000, 'excludes'),
    accreditation: optText(input.accreditation, 200, 'accreditation'),
    proposedDate: optDate(input.proposedDate, 'proposedDate'),
    validUntil: optDate(input.validUntil, 'validUntil'),
  };
}

/** An offer received; the first moves the order to QUOTED, which is when the buyer can choose. */
export async function addOffer(
  ctx: MachineCtx, orderId: string, input: Record<string, unknown>, dealCurrency: string, actor: string,
): Promise<InspectionOffer> {
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'QUOTING' && o.status !== 'QUOTED') wrongStatus(o, 'take offers');
  const offer = await ctx.store.insertOffer({ ...validOffer(input, dealCurrency), orderId: o.id, dealId: o.dealId });
  // Null when a racing offer already moved it: QUOTED either way.
  if (o.status === 'QUOTING') await ctx.store.updateOrder(o.id, ['QUOTING'], { status: 'QUOTED' });
  await ctx.audit(o.dealId, actor, 'INSPECTION_QUOTED', {
    orderId, offerId: offer.id, company: offer.company, price: offer.price, currency: offer.currency, validUntil: offer.validUntil,
  });
  return offer;
}

/** The order's offers, those past their validity marked EXPIRED first: an offer is good through its validUntil date. */
export async function currentOffers(ctx: MachineCtx, orderId: string): Promise<InspectionOffer[]> {
  const offers = await ctx.store.offers(orderId);
  const today = ctx.now().toISOString().slice(0, 10);
  const stale = offers.filter((x) => x.status === 'OPEN' && x.validUntil !== null && x.validUntil < today).map((x) => x.id);
  if (stale.length) await ctx.store.setOfferStatus(stale, 'EXPIRED');
  return offers.map((x) => (stale.includes(x.id) ? { ...x, status: 'EXPIRED' as const } : x));
}

/**
 * The buyer accepts an offer. Accepting is signing the fee: the route has
 * already checked and kept the buyer's signature over a charge of exactly
 * this price, and the fund is charged here, at once.
 */
export async function acceptOffer(
  ctx: MachineCtx, orderId: string, offerId: string, fund: FundPort, actor: string,
): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'QUOTED') wrongStatus(o, 'accept an offer');
  const offer = (await currentOffers(ctx, orderId)).find((x) => x.id === offerId);
  if (!offer) throw new InspectionRefused({ status: 404, message: 'offer not found on this order' });
  if (offer.status === 'EXPIRED') {
    throw new InspectionRefused({ status: 409, code: 'OFFER_EXPIRED', message: `this offer was valid until ${offer.validUntil}: ask for a new one` });
  }
  if (offer.status !== 'OPEN') {
    throw new InspectionRefused({ status: 409, code: 'INSPECTION_WRONG_STATUS', message: `this offer is ${offer.status}` });
  }
  const price = ethers.parseUnits(offer.price, fund.decimals);
  const left = await fund.remaining();
  if (price > left) {
    throw new InspectionRefused({
      status: 409, code: 'FUND_SHORT',
      message: `the guaranty fund holds ${ethers.formatUnits(left, fund.decimals)} and this offer costs ${offer.price} ${offer.currency}: top the fund up first`,
    });
  }
  // Claimed before the charge, so a racing acceptance is refused here and the fund is charged once.
  const claimed = await move(ctx, o, ['QUOTED'], { status: 'ACCEPTED', acceptedOfferId: offer.id, feeAmount: offer.price }, 'accept an offer');
  let txHash: string;
  try {
    ({ txHash } = await fund.charge(o.milestoneSeq, o.chargeSlot));
  } catch (e) {
    // Handed back so the buyer can accept again. A charge whose confirmation
    // was lost cannot land twice: the retry reuses the same nonce.
    await ctx.store.updateOrder(o.id, ['ACCEPTED'], { status: 'QUOTED', acceptedOfferId: null, feeAmount: null });
    await ctx.audit(o.dealId, actor, 'INSPECTION_CHARGE_FAILED', { orderId, offerId, error: (e as Error).message });
    throw new InspectionRefused({
      status: 502, code: 'INSPECTION_CHARGE_FAILED', message: `the fee could not be charged to the guaranty fund: ${(e as Error).message}`,
    });
  }
  await ctx.store.setOfferStatus([offer.id], 'ACCEPTED');
  const others = (await ctx.store.offers(orderId)).filter((x) => x.id !== offer.id && x.status === 'OPEN').map((x) => x.id);
  if (others.length) await ctx.store.setOfferStatus(others, 'DECLINED');
  const done = (await ctx.store.updateOrder(o.id, ['ACCEPTED'], { chargeTx: txHash })) ?? { ...claimed, chargeTx: txHash };
  await ctx.audit(o.dealId, actor, 'INSPECTION_ACCEPTED', {
    orderId, offerId, company: offer.company, fee: offer.price, currency: offer.currency, chargeTx: txHash, chargeSlot: o.chargeSlot,
  });
  return done;
}

/** The operator paid Outspection and has the inspection date; it can be moved while the order is SCHEDULED. */
export async function schedule(ctx: MachineCtx, orderId: string, date: string, actor: string): Promise<InspectionOrder> {
  if (!isIsoDate(date)) throw bad('the inspection date is a date (YYYY-MM-DD)');
  const o = await orderOr404(ctx, orderId);
  const next = await move(ctx, o, ['ACCEPTED', 'SCHEDULED'], { status: 'SCHEDULED', scheduledFor: date }, 'be scheduled');
  await ctx.audit(o.dealId, actor, 'INSPECTION_SCHEDULED', { orderId, scheduledFor: date, rescheduled: o.status === 'SCHEDULED' });
  return next;
}
```

Add the machine to the codes the coverage test reads. In `services/deal-engine/src/error-code-coverage.test.ts`, before:
```ts
  join(__dirname, 'inspections', 'release-gate.ts'),
];
```
After:
```ts
  join(__dirname, 'inspections', 'release-gate.ts'), join(__dirname, 'inspections', 'order-machine.ts'),
];
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd services/deal-engine && npx jest src/inspections/order-machine.test.ts src/error-code-coverage.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/deal-engine/src/inspections/order-machine.ts services/deal-engine/src/inspections/order-machine.test.ts services/deal-engine/src/error-code-coverage.test.ts
git commit -m "An inspection order is requested once per inspected milestone at validation, takes Outspection's reference and offers in the deal's currency, and is accepted by the buyer only for an open offer within its validity whose price the guaranty fund still holds; the fund is charged that price once, a failed charge hands the order back, and the operator records the inspection date"
```

---

### Task 7: Order machine, from the report to closing, cancelling, re-inspecting and waiving

**Files:**
- Modify: `services/deal-engine/src/inspections/order-machine.ts` (imports; append functions)
- Modify: `services/deal-engine/src/inspections/order-machine.test.ts` (imports; append tests)

**Interfaces:**
- Consumes: Task 6.
- Produces:
  - `FILE_STATUSES: readonly InspectionOrderStatus[]` (`ACCEPTED`, `SCHEDULED`, `REPORTED`)
  - `interface FileInput { kind; filename; storageRef; iv; authTag; sha256; uploadedBy }`
  - `addFile(ctx, orderId, f: FileInput, actor): Promise<InspectionFileRow>`
  - `interface ReportInput { verdict: string; results: readonly unknown[] }`; `publishReport(ctx, orderId, criteria: readonly InspectionCriterion[], input: ReportInput, actor): Promise<InspectionOrder>`
  - `acceptWithReserve(ctx, orderId, actor, note?: string): Promise<InspectionOrder>`
  - `type CloseReason = 'RELEASED' | 'REINSPECTION' | 'OPERATOR'`; `closeOrder(ctx, orderId, actor, reason): Promise<InspectionOrder>`
  - `cancelOrder(ctx, orderId, actor, cancellationFee: string | null): Promise<InspectionOrder>` (sets `refundDue` when a fee was charged and Outspection kept less)
  - `recordRefundPaid(ctx, orderId, reference: string, actor): Promise<InspectionOrder>`
  - `reopen(ctx, dealId, m: MilestoneInspection, actor): Promise<InspectionOrder>`
  - `waive(ctx, dealId, m: MilestoneInspection, actor): Promise<void>`
  - Audit events: `INSPECTION_FILE_ANCHORED`, `INSPECTION_REPORTED`, `INSPECTION_CONDITIONAL_ACCEPTED`, `INSPECTION_CLOSED`, `INSPECTION_CANCELLED`, `INSPECTION_REFUND_PAID`, `INSPECTION_WAIVED`.

- [ ] **Step 1: Write the failing tests**

In `services/deal-engine/src/inspections/order-machine.test.ts`, replace the first import:

Before:
```ts
import {
  acceptOffer, addOffer, currentOffers, markQuoting, requestOrders, schedule,
  type FundPort, type MachineCtx,
} from './order-machine';
```
After:
```ts
import {
  acceptOffer, acceptWithReserve, addFile, addOffer, cancelOrder, closeOrder, currentOffers, markQuoting, publishReport,
  recordRefundPaid, reopen, requestOrders, schedule, waive,
  type FundPort, type MachineCtx,
} from './order-machine';
```

Append to the end of the file:

```ts
const SHA = 'a'.repeat(64);
const file = (kind: string, sha256 = SHA) => ({
  kind: kind as 'REPORT_PDF', filename: `${kind}.pdf`, storageRef: `file:${kind}`, iv: 'iv', authTag: 'tag', sha256, uploadedBy: 'op',
});
const CRITERIA = milestone().inspectionCriteria!;
const RESULTS = [
  { criterion: 'Moisture', measured: '9.1 %', ok: true },
  { criterion: 'KOR', measured: '46.5 lbs', ok: false, comment: 'just under' },
];

/** An order accepted and scheduled, ready for its report. */
async function scheduled(h: Harness) {
  const { order, offers } = await quoted(h);
  await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
  await schedule(h.ctx, order.id, '2026-12-02', 'op');
  return order;
}

async function reported(h: Harness, verdict: string) {
  const order = await scheduled(h);
  await addFile(h.ctx, order.id, file('REPORT_PDF'), 'op');
  await publishReport(h.ctx, order.id, CRITERIA, { verdict, results: RESULTS }, 'op');
  return order;
}

describe('files', () => {
  it("anchors each file's SHA-256 in the audit log and versions a revised report", async () => {
    const h = harness();
    const order = await scheduled(h);
    const v1 = await addFile(h.ctx, order.id, file('REPORT_PDF', 'b'.repeat(64)), 'op');
    const v2 = await addFile(h.ctx, order.id, file('REPORT_PDF', 'c'.repeat(64)), 'op');
    const photo = await addFile(h.ctx, order.id, file('PHOTO'), 'op');
    expect([v1.version, v2.version, photo.version]).toEqual([1, 2, 1]);
    const anchored = h.events.filter((e) => e.eventType === 'INSPECTION_FILE_ANCHORED')
      .map((e) => [e.payload.kind, e.payload.version, e.payload.sha256]);
    expect(anchored).toEqual([['REPORT_PDF', 1, 'b'.repeat(64)], ['REPORT_PDF', 2, 'c'.repeat(64)], ['PHOTO', 1, SHA]]);
    expect(h.files).toHaveLength(3);
  });

  it('takes no file before an offer is accepted, and none without a SHA-256', async () => {
    const h = harness();
    const { order } = await quoted(h);
    expect((await refusal(addFile(h.ctx, order.id, file('PHOTO'), 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    expect((await refusal(addFile(h.ctx, order.id, file('PHOTO', 'nope'), 'op'))).status).toBe(400);
  });
});

describe('the report', () => {
  it('needs the report PDF and one result per criterion, then publishes the verdict', async () => {
    const h = harness();
    const order = await scheduled(h);
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA, { verdict: 'PASS', results: RESULTS }, 'op'))).status).toBe(409);
    await addFile(h.ctx, order.id, file('REPORT_PDF'), 'op');
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA, { verdict: 'PASS', results: RESULTS.slice(0, 1) }, 'op'))).message).toMatch(/KOR/);
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA,
      { verdict: 'PASS', results: [...RESULTS, { criterion: 'Colour', measured: 'red', ok: true }] }, 'op'))).message).toMatch(/Colour/);
    expect((await refusal(publishReport(h.ctx, order.id, CRITERIA, { verdict: 'MAYBE', results: RESULTS }, 'op'))).status).toBe(400);
    const done = await publishReport(h.ctx, order.id, CRITERIA, { verdict: 'CONDITIONAL', results: RESULTS }, 'op');
    expect(done).toMatchObject({ status: 'REPORTED', verdict: 'CONDITIONAL' });
    expect(h.results.map((r) => [r.criterion, r.measured, r.limit, r.ok, r.comment])).toEqual([
      ['Moisture', '9.1 %', '≤ 10 %', true, null],
      ['KOR', '46.5 lbs', '≥ 47 lbs', false, 'just under'],
    ]);
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_REPORTED', payload: { verdict: 'CONDITIONAL', report: { sha256: SHA } } });
  });

  it('lets the buyer accept a conditional result with reserve, once, and never a pass', async () => {
    const h = harness();
    const order = await reported(h, 'CONDITIONAL');
    expect((await acceptWithReserve(h.ctx, order.id, 'buyer-1', 'price cut agreed')).conditionalAcceptedAt).toEqual(NOW);
    expect(h.events.find((e) => e.eventType === 'INSPECTION_CONDITIONAL_ACCEPTED')?.payload).toEqual({ orderId: order.id, reserve: 'price cut agreed' });
    expect((await refusal(acceptWithReserve(h.ctx, order.id, 'buyer-1'))).code).toBe('INSPECTION_WRONG_STATUS');
    const h2 = harness();
    const passed = await reported(h2, 'PASS');
    expect((await refusal(acceptWithReserve(h2.ctx, passed.id, 'buyer-1'))).code).toBe('INSPECTION_WRONG_STATUS');
  });

  it('closes a reported order, once', async () => {
    const h = harness();
    const order = await reported(h, 'PASS');
    expect((await closeOrder(h.ctx, order.id, 'system', 'RELEASED')).status).toBe('CLOSED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CLOSED', payload: { reason: 'RELEASED', verdict: 'PASS' } });
    expect((await refusal(closeOrder(h.ctx, order.id, 'system', 'RELEASED'))).code).toBe('INSPECTION_WRONG_STATUS');
  });
});

describe('cancelling', () => {
  it('is free before an offer is accepted, and declines the open offers', async () => {
    const h = harness();
    const { order } = await quoted(h);
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '20.00'))).status).toBe(400);
    expect(await cancelOrder(h.ctx, order.id, 'op', null)).toMatchObject({ status: 'CANCELLED', cancellationFee: null });
    expect(h.offers[0].status).toBe('DECLINED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_CANCELLED', payload: { from: 'QUOTED', refundDue: null } });
  });

  it('after acceptance takes the fee Outspection kept, never more than was charged, and says what is owed back', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', null))).status).toBe(400);
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '500.00'))).status).toBe(400);
    await cancelOrder(h.ctx, order.id, 'op', '150.00');
    expect(h.orders[0]).toMatchObject({ status: 'CANCELLED', cancellationFee: '150.00', refundDue: '300.00', refundPaidAt: null });
    expect(h.events.at(-1)).toMatchObject({
      eventType: 'INSPECTION_CANCELLED', payload: { feeCharged: '450.00', cancellationFee: '150.00', refundDue: '300.00' },
    });
  });

  it('is refused once the report is published', async () => {
    const h = harness();
    const order = await reported(h, 'PASS');
    expect((await refusal(cancelOrder(h.ctx, order.id, 'op', '0'))).code).toBe('INSPECTION_WRONG_STATUS');
  });
});

describe('the refund SettlX owes after a cancellation', () => {
  async function cancelledAfterAcceptance(h: Harness, kept = '150.00') {
    const { order, offers } = await quoted(h);
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    await cancelOrder(h.ctx, order.id, 'op', kept);
    return order;
  }

  it('is recorded paid once, with its reference, and audited', async () => {
    const h = harness();
    const order = await cancelledAfterAcceptance(h);
    const paid = await recordRefundPaid(h.ctx, order.id, ' SEPA-2026-118 ', 'op');
    expect(paid).toMatchObject({ refundPaidAt: NOW, refundRef: 'SEPA-2026-118' });
    expect(h.events.at(-1)).toMatchObject({
      eventType: 'INSPECTION_REFUND_PAID', payload: { orderId: order.id, amount: '300.00', reference: 'SEPA-2026-118' },
    });
    expect((await refusal(recordRefundPaid(h.ctx, order.id, 'again', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
  });

  it('is refused on an order that owes nothing, and without a reference', async () => {
    const h = harness();
    const order = await cancelledAfterAcceptance(h, '450.00');
    expect(h.orders[0].refundDue).toBeNull();
    expect((await refusal(recordRefundPaid(h.ctx, order.id, 'X', 'op'))).code).toBe('INSPECTION_WRONG_STATUS');
    const h2 = harness();
    const o2 = await cancelledAfterAcceptance(h2);
    expect((await refusal(recordRefundPaid(h2.ctx, o2.id, '  ', 'op'))).status).toBe(400);
  });
});

describe('a new inspection on the same milestone', () => {
  it('follows a fail: the failed order closes and the new one takes the next charge slot', async () => {
    const h = harness();
    const order = await reported(h, 'FAIL');
    const next = await reopen(h.ctx, DEAL, milestone(), 'buyer-1');
    expect(h.orders[0].status).toBe('CLOSED');
    expect(next).toMatchObject({ status: 'REQUESTED', chargeSlot: 1, reinspectionOf: order.id });
  });

  it('follows a cancellation, and is refused while an order runs or after a pass', async () => {
    const h = harness();
    const { order } = await quoted(h);
    expect((await refusal(reopen(h.ctx, DEAL, milestone(), 'buyer-1'))).code).toBe('INSPECTION_REOPEN_REFUSED');
    await cancelOrder(h.ctx, order.id, 'op', null);
    expect((await reopen(h.ctx, DEAL, milestone(), 'buyer-1')).chargeSlot).toBe(1);
    const h2 = harness();
    await reported(h2, 'PASS');
    expect((await refusal(reopen(h2.ctx, DEAL, milestone(), 'buyer-1'))).code).toBe('INSPECTION_REOPEN_REFUSED');
  });

  it('opens the first order of a milestone that has none', async () => {
    const h = harness();
    expect((await reopen(h.ctx, DEAL, milestone(), 'settlx-op')).chargeSlot).toBe(0);
  });

  it('is refused when another order got in first', async () => {
    const h = harness();
    const { order } = await quoted(h);
    await cancelOrder(h.ctx, order.id, 'op', null);
    h.ctx.store.insertOrder = async () => null;
    expect((await refusal(reopen(h.ctx, DEAL, milestone(), 'buyer-1'))).message).toMatch(/already has an inspection order/);
  });

  it('stops at nine orders on one milestone, the charge slots there are', async () => {
    const h = harness();
    let [order] = await requestOrders(h.ctx, DEAL, [milestone()], 'system');
    for (let slot = 1; slot <= 8; slot++) {
      await cancelOrder(h.ctx, order.id, 'op', null);
      order = await reopen(h.ctx, DEAL, milestone(), 'buyer-1');
      expect(order.chargeSlot).toBe(slot);
    }
    await cancelOrder(h.ctx, order.id, 'op', null);
    expect((await refusal(reopen(h.ctx, DEAL, milestone(), 'buyer-1'))).message).toMatch(/9 inspection orders/);
  });
});

describe('the buyer waiving the inspection', () => {
  it('records the waiver and cancels an order nothing was paid for', async () => {
    const h = harness();
    const { order } = await quoted(h);
    await waive(h.ctx, DEAL, milestone(), 'buyer-1');
    expect(h.waived).toEqual([{ dealId: DEAL, seq: 2, at: NOW }]);
    expect(h.orders[0].status).toBe('CANCELLED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_WAIVED', payload: { seq: 2, cancelledOrder: order.id } });
  });

  it('leaves an order already paid for running', async () => {
    const h = harness();
    const { order, offers } = await quoted(h);
    await acceptOffer(h.ctx, order.id, offers[0].id, fund().port, 'buyer-1');
    await waive(h.ctx, DEAL, milestone(), 'buyer-1');
    expect(h.orders[0].status).toBe('ACCEPTED');
    expect(h.events.at(-1)).toMatchObject({ eventType: 'INSPECTION_WAIVED', payload: { cancelledOrder: null } });
  });

  it('does nothing twice, and refuses a milestone without inspection', async () => {
    const h = harness();
    await waive(h.ctx, DEAL, milestone({ inspectionWaivedAt: NOW }), 'buyer-1');
    expect(h.events).toEqual([]);
    expect((await refusal(waive(h.ctx, DEAL, milestone({ inspectionRequired: false }), 'buyer-1'))).status).toBe(409);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd services/deal-engine && npx jest src/inspections/order-machine.test.ts`
Expected: FAIL (`addFile`, `publishReport` and the rest are not exported).

- [ ] **Step 3: Write the machine's second half**

In `services/deal-engine/src/inspections/order-machine.ts`, replace the imports:

Before:
```ts
import { isIsoDate } from '@settlx/shared';
import type { InspectionOrderStatus } from '@settlx/shared';
import { MAX_CHARGE_SLOT } from '../securex/nonces';
import { InspectionRefused } from './refusals';
import { DEFAULT_PROVIDER, providerFor } from './provider';
import type { InspectionOffer, InspectionOrder, InspectionStore, MilestoneInspection, NewOffer, OrderPatch } from './types';
```
After:
```ts
import { INSPECTION_FILE_KINDS, INSPECTION_ORDER_ENDED, INSPECTION_VERDICTS, isIsoDate } from '@settlx/shared';
import type { InspectionCriterion, InspectionFileKind, InspectionOrderStatus, InspectionVerdict } from '@settlx/shared';
import { MAX_CHARGE_SLOT } from '../securex/nonces';
import { InspectionRefused } from './refusals';
import { DEFAULT_PROVIDER, providerFor } from './provider';
import type {
  InspectionFileRow, InspectionOffer, InspectionOrder, InspectionStore, MilestoneInspection, NewOffer, NewResult, OrderPatch,
} from './types';
```

Append to the end of the file:

```ts
/** An order takes files once an offer is accepted, and after its report: a revised report is a new version. */
export const FILE_STATUSES: readonly InspectionOrderStatus[] = ['ACCEPTED', 'SCHEDULED', 'REPORTED'];

export interface FileInput {
  kind: InspectionFileKind;
  filename: string;
  storageRef: string;
  iv: string;
  authTag: string;
  sha256: string;
  uploadedBy: string;
}

/** A stored file of the order, its SHA-256 anchored in the deal's audit chain so the report can be checked later. */
export async function addFile(ctx: MachineCtx, orderId: string, f: FileInput, actor: string): Promise<InspectionFileRow> {
  if (!(INSPECTION_FILE_KINDS as readonly string[]).includes(f.kind)) throw bad('the file kind is REPORT_PDF, PHOTO, LAB_CERT or OTHER');
  if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw bad('the file has no SHA-256');
  const o = await orderOr404(ctx, orderId);
  if (!FILE_STATUSES.includes(o.status)) wrongStatus(o, 'take files');
  const row = await ctx.store.insertFile({ ...f, orderId: o.id, dealId: o.dealId });
  await ctx.audit(o.dealId, actor, 'INSPECTION_FILE_ANCHORED', {
    orderId, fileId: row.id, kind: row.kind, version: row.version, sha256: row.sha256,
  });
  return row;
}

export interface ReportInput { verdict: string; results: readonly unknown[] }

/** The results as rows in the milestone's criteria order: exactly one per criterion, nothing else. */
function reportRows(criteria: readonly InspectionCriterion[], given: readonly unknown[]): NewResult[] {
  const byName = new Map<string, { measured: string; ok: boolean; comment: string | null }>();
  for (const raw of given) {
    const r = (raw ?? {}) as Record<string, unknown>;
    const name = typeof r.criterion === 'string' ? r.criterion.trim() : '';
    if (!criteria.some((c) => c.name === name)) throw bad(`"${name}" is not one of this milestone's criteria`);
    if (byName.has(name)) throw bad(`"${name}" has two results`);
    const measured = typeof r.measured === 'string' ? r.measured.trim() : '';
    if (!measured || measured.length > 200) throw bad(`enter what was measured for "${name}"`);
    if (typeof r.ok !== 'boolean') throw bad(`say whether "${name}" is within its limit`);
    byName.set(name, { measured, ok: r.ok, comment: optText(r.comment, 1000, 'comment') });
  }
  return criteria.map((c) => {
    const r = byName.get(c.name);
    if (!r) throw bad(`"${c.name}" has no result`);
    const bound = [c.target && `target ${c.target}`, c.limit].filter(Boolean).join(', ');
    return { criterion: c.name, measured: r.measured, limit: bound ? `${bound}${c.unit ? ` ${c.unit}` : ''}` : null, ok: r.ok, comment: r.comment };
  });
}

/** The operator publishes Outspection's report: a result per contract criterion and the overall verdict. Both parties see it at once. */
export async function publishReport(
  ctx: MachineCtx, orderId: string, criteria: readonly InspectionCriterion[], input: ReportInput, actor: string,
): Promise<InspectionOrder> {
  if (!(INSPECTION_VERDICTS as readonly string[]).includes(input.verdict)) throw bad('the verdict is PASS, CONDITIONAL or FAIL');
  const verdict = input.verdict as InspectionVerdict;
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'SCHEDULED') wrongStatus(o, 'publish a report');
  const reports = (await ctx.store.files(orderId)).filter((f) => f.kind === 'REPORT_PDF');
  if (reports.length === 0) throw new InspectionRefused({ status: 409, message: 'upload the report PDF before publishing' });
  const rows = reportRows(criteria, input.results);
  await ctx.store.replaceResults(o, rows);
  const next = await move(ctx, o, ['SCHEDULED'], { status: 'REPORTED', verdict }, 'publish a report');
  const latest = reports.reduce((a, b) => (b.version > a.version ? b : a));
  await ctx.audit(o.dealId, actor, 'INSPECTION_REPORTED', {
    orderId, verdict,
    report: { fileId: latest.id, version: latest.version, sha256: latest.sha256 },
    results: rows.map((r) => ({ criterion: r.criterion, ok: r.ok })),
  });
  return next;
}

/** On a conditional result, the buyer lets the milestone be released with a reserve (release-gate.ts). */
export async function acceptWithReserve(ctx: MachineCtx, orderId: string, actor: string, note = ''): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  if (o.status !== 'REPORTED' || o.verdict !== 'CONDITIONAL' || o.conditionalAcceptedAt) {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_WRONG_STATUS', message: 'only a conditional result not yet accepted can be accepted with reserve',
    });
  }
  const next = await move(ctx, o, ['REPORTED'], { conditionalAcceptedAt: ctx.now() }, 'be accepted with reserve');
  await ctx.audit(o.dealId, actor, 'INSPECTION_CONDITIONAL_ACCEPTED', { orderId, reserve: note });
  return next;
}

/** Why an order closed: its milestone was released, a re-inspection replaced it, or the operator closed it (a dispute or a refund settled it). */
export type CloseReason = 'RELEASED' | 'REINSPECTION' | 'OPERATOR';

export async function closeOrder(ctx: MachineCtx, orderId: string, actor: string, reason: CloseReason): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  const next = await move(ctx, o, ['REPORTED'], { status: 'CLOSED' }, 'be closed');
  await ctx.audit(o.dealId, actor, 'INSPECTION_CLOSED', { orderId, reason, verdict: o.verdict });
  return next;
}

const CANCELLABLE: readonly InspectionOrderStatus[] = ['REQUESTED', 'QUOTING', 'QUOTED', 'ACCEPTED', 'SCHEDULED'];
const cents = (s: string): bigint => ethers.parseUnits(s, 2);
const centsText = (v: bigint): string => `${v / 100n}.${(v % 100n).toString().padStart(2, '0')}`;

/**
 * Any order before its report can be cancelled. Free before the buyer
 * accepts an offer. After, the whole fee was charged at acceptance and
 * Outspection's cancellation terms decide what it keeps: the operator enters
 * that, and the rest is owed back to the buyer. The escrow cannot put money
 * back into the fund, so the order records it as refundDue and SettlX pays it
 * by an operator payment (recordRefundPaid).
 */
export async function cancelOrder(ctx: MachineCtx, orderId: string, actor: string, cancellationFee: string | null): Promise<InspectionOrder> {
  const o = await orderOr404(ctx, orderId);
  if (!CANCELLABLE.includes(o.status)) wrongStatus(o, 'be cancelled');
  const charged = o.status === 'ACCEPTED' || o.status === 'SCHEDULED';
  let kept: string | null = null;
  if (charged) {
    if (cancellationFee === null || !MONEY_RE.test(cancellationFee)) throw bad('enter what Outspection kept for the cancellation (0 if nothing)');
    if (cents(cancellationFee) > cents(o.feeAmount ?? '0')) throw bad(`the cancellation fee cannot be more than the ${o.feeAmount} charged`);
    kept = cancellationFee;
  } else if (cancellationFee !== null && cancellationFee !== '' && Number(cancellationFee) !== 0) {
    throw bad('cancelling before an offer is accepted is free');
  }
  const owed = charged ? cents(o.feeAmount ?? '0') - cents(kept ?? '0') : 0n;
  const refundDue = owed > 0n ? centsText(owed) : null;
  const next = await move(ctx, o, CANCELLABLE, { status: 'CANCELLED', cancellationFee: kept, refundDue }, 'be cancelled');
  const open = (await ctx.store.offers(orderId)).filter((x) => x.status === 'OPEN').map((x) => x.id);
  if (open.length) await ctx.store.setOfferStatus(open, 'DECLINED');
  await providerFor(o.provider).cancel(next);
  await ctx.audit(o.dealId, actor, 'INSPECTION_CANCELLED', {
    orderId, from: o.status,
    feeCharged: charged ? o.feeAmount : null,
    cancellationFee: kept,
    refundDue,
  });
  return next;
}

/**
 * SettlX paid the buyer back what a cancellation after acceptance left owing
 * (refundDue), by an operator payment outside the escrow, which cannot put
 * money back into the fund. The operator records the payment's reference
 * (a bank reference or a transaction hash), once.
 */
export async function recordRefundPaid(ctx: MachineCtx, orderId: string, reference: string, actor: string): Promise<InspectionOrder> {
  const ref = reference.trim();
  if (!ref || ref.length > 200) throw bad('enter the reference of the payment to the buyer');
  const o = await orderOr404(ctx, orderId);
  const owed = o.status === 'CANCELLED' && o.refundDue !== null && cents(o.refundDue) > 0n;
  if (!owed || o.refundPaidAt) {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_WRONG_STATUS',
      message: o.refundPaidAt ? 'this refund is already recorded as paid' : 'this order owes the buyer nothing',
    });
  }
  const next = await ctx.store.markRefundPaid(o.id, ctx.now(), ref);
  if (!next) throw new InspectionRefused({ status: 409, code: 'INSPECTION_WRONG_STATUS', message: 'this refund is already recorded as paid' });
  await ctx.audit(o.dealId, actor, 'INSPECTION_REFUND_PAID', { orderId, amount: o.refundDue, reference: ref });
  return next;
}

/**
 * A new order on a milestone whose last order failed (the result is
 * contested, or the goods were replaced) or was cancelled, or that has none
 * (its order could not be opened at validation). Same flow, next charge slot.
 */
export async function reopen(ctx: MachineCtx, dealId: string, m: MilestoneInspection, actor: string): Promise<InspectionOrder> {
  if (!m.inspectionRequired) throw new InspectionRefused({ status: 409, message: 'this milestone has no inspection' });
  if (m.inspectionWaivedAt) throw new InspectionRefused({ status: 409, message: 'the buyer waived this inspection' });
  const orders = await ctx.store.ordersOf(dealId, m.seq);
  const last = orders[orders.length - 1] ?? null;
  const failed = last !== null && last.verdict === 'FAIL' && (last.status === 'REPORTED' || last.status === 'CLOSED');
  if (last && !failed && last.status !== 'CANCELLED') {
    throw new InspectionRefused({
      status: 409, code: 'INSPECTION_REOPEN_REFUSED', message: 'a new inspection can be ordered only after a failed or cancelled one',
    });
  }
  if (last && failed && last.status === 'REPORTED') await closeOrder(ctx, last.id, actor, 'REINSPECTION');
  return insertOrder(ctx, dealId, m, actor, last?.id ?? null);
}

/** Nothing is committed before an offer is accepted, so a waiver cancels such an order; one already paid for runs on, its report published. */
const UNCOMMITTED: readonly InspectionOrderStatus[] = ['REQUESTED', 'QUOTING', 'QUOTED'];

/** The buyer gives up the inspection on a milestone: an explicit, audited waiver that opens the release gate. */
export async function waive(ctx: MachineCtx, dealId: string, m: MilestoneInspection, actor: string): Promise<void> {
  if (!m.inspectionRequired) throw new InspectionRefused({ status: 409, message: 'this milestone has no inspection to waive' });
  if (m.inspectionWaivedAt) return;
  await ctx.store.setWaived(dealId, m.seq, ctx.now());
  const live = (await ctx.store.ordersOf(dealId, m.seq)).find((o) => !INSPECTION_ORDER_ENDED.includes(o.status));
  let cancelled: string | null = null;
  if (live && UNCOMMITTED.includes(live.status)) {
    await cancelOrder(ctx, live.id, actor, null);
    cancelled = live.id;
  }
  await ctx.audit(dealId, actor, 'INSPECTION_WAIVED', { seq: m.seq, cancelledOrder: cancelled });
}
```

- [ ] **Step 4: Run tests and typecheck**

Run: `cd services/deal-engine && npx jest src/inspections/order-machine.test.ts src/error-code-coverage.test.ts`
Expected: PASS (both halves of the machine).
Run: `cd services/deal-engine && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 5: Commit**

```bash
git add services/deal-engine/src/inspections/order-machine.ts services/deal-engine/src/inspections/order-machine.test.ts
git commit -m "An inspection order takes files once an offer is accepted, each a new version with its SHA-256 anchored in the deal's audit log, publishes a report only with its PDF and one result per contract criterion, lets the buyer accept a conditional result with reserve, closes, cancels for free before acceptance or with the fee Outspection kept after it, recording what is owed back to the buyer and, once, SettlX's payment of it, can be followed by a new order after a fail or a cancellation, and gives way to the buyer's audited waiver"
```

---

### Task 8: The drizzle inspection store

There is no Postgres-backed test in this package (see `deal.repository.guards.test.ts`); the store implements the contract the machine tests exercise in memory (Tasks 6 and 7), the typecheck holds it to the interface, and the devnet run (Task 18) exercises it against Postgres.

**Files:**
- Create: `services/deal-engine/src/inspections/store.ts`

**Interfaces:**
- Consumes: Task 3 tables and `pgErrorCode`; Task 4 `InspectionStore`.
- Produces: `export const inspectionStore: InspectionStore`.

- [ ] **Step 1: Write the store**

Create `services/deal-engine/src/inspections/store.ts`:

```ts
import { and, asc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { InspectionFileKind, InspectionOfferStatus, InspectionOrderStatus, InspectionVerdict } from '@settlx/shared';
import { db, schema } from '../db/client';
import { keys, sealRow, openRow, openRows } from '../crypto';
import { pgErrorCode } from '../deal.repository';
import type { InspectionFileRow, InspectionOffer, InspectionOrder, InspectionStore, ProviderName } from './types';

/**
 * InspectionStore on Postgres. The live-order and charge-slot unique indexes
 * (drizzle/0037_inspection_orders.sql) make insertOrder refuse a second live
 * order, and updateOrder's WHERE on the status is the compare-and-set the
 * order machine relies on. Offers, results and files are sealed under the
 * deal's key (crypto/schema-map.ts) on the way in and opened on the way out.
 */

function toOrder(r: typeof schema.inspectionOrders.$inferSelect): InspectionOrder {
  return {
    id: r.id, dealId: r.dealId, milestoneSeq: r.milestoneSeq, provider: r.provider as ProviderName,
    externalRef: r.externalRef, status: r.status as InspectionOrderStatus, acceptedOfferId: r.acceptedOfferId,
    feeAmount: r.feeAmount, chargeSlot: r.chargeSlot, chargeTx: r.chargeTx, scheduledFor: r.scheduledFor,
    verdict: r.verdict as InspectionVerdict | null, conditionalAcceptedAt: r.conditionalAcceptedAt,
    cancellationFee: r.cancellationFee, refundDue: r.refundDue, refundPaidAt: r.refundPaidAt, refundRef: r.refundRef,
    inviteList: (r.inviteList as string[] | null) ?? [], reinspectionOf: r.reinspectionOf,
    createdAt: r.createdAt, updatedAt: r.updatedAt,
  };
}

function toOffer(r: any): InspectionOffer {
  return {
    id: r.id, orderId: r.orderId, dealId: r.dealId, company: r.company, providerRef: r.providerRef, price: r.price,
    currency: r.currency, includes: r.includes, excludes: r.excludes, proposedDate: r.proposedDate,
    accreditation: r.accreditation, rating: r.rating, validUntil: r.validUntil, status: r.status as InspectionOfferStatus,
    createdAt: r.createdAt,
  };
}

function toFile(r: any): InspectionFileRow {
  return {
    id: r.id, orderId: r.orderId, dealId: r.dealId, kind: r.kind as InspectionFileKind, filename: r.filename,
    storageRef: r.storageRef, iv: r.iv, authTag: r.authTag, sha256: r.sha256, version: r.version,
    uploadedBy: r.uploadedBy, createdAt: r.createdAt,
  };
}

const T = schema.inspectionOrders;

/** Order rows opened: the refund payment's reference is sealed under the deal's key (crypto/schema-map.ts). */
async function opened(rows: Array<typeof schema.inspectionOrders.$inferSelect>): Promise<InspectionOrder[]> {
  return (await openRows(keys(), 'inspection_orders', rows)).map(toOrder);
}

export const inspectionStore: InspectionStore = {
  async order(id) {
    const [r] = await db.select().from(T).where(eq(T.id, id)).limit(1);
    return r ? (await opened([r]))[0] : null;
  },

  async ordersOf(dealId, seq) {
    const rows = await db.select().from(T)
      .where(seq === undefined ? eq(T.dealId, dealId) : and(eq(T.dealId, dealId), eq(T.milestoneSeq, seq)))
      .orderBy(asc(T.milestoneSeq), asc(T.chargeSlot));
    return opened(rows);
  },

  async insertOrder(o) {
    try {
      const [r] = await db.insert(T).values({
        dealId: o.dealId, milestoneSeq: o.milestoneSeq, provider: o.provider, chargeSlot: o.chargeSlot, reinspectionOf: o.reinspectionOf,
      }).returning();
      return (await opened([r]))[0];
    } catch (e) {
      // A live order on the milestone already, or a racing insert took the slot.
      if (pgErrorCode(e) === '23505') return null;
      throw e;
    }
  },

  async updateOrder(id, from, patch) {
    const [r] = await db.update(T).set({ ...patch, updatedAt: new Date() })
      .where(and(eq(T.id, id), inArray(T.status, [...from])))
      .returning();
    return r ? (await opened([r]))[0] : null;
  },

  async offers(orderId) {
    const rows = await db.select().from(schema.inspectionOffers)
      .where(eq(schema.inspectionOffers.orderId, orderId)).orderBy(asc(schema.inspectionOffers.createdAt));
    return (await openRows(keys(), 'inspection_offers', rows)).map(toOffer);
  },

  async insertOffer(o) {
    const sealed = await sealRow(keys(), 'inspection_offers', {
      dealId: o.dealId, company: o.company, includes: o.includes, excludes: o.excludes, accreditation: o.accreditation,
    });
    const [r] = await db.insert(schema.inspectionOffers).values({
      id: sealed.id, orderId: o.orderId, dealId: o.dealId,
      company: sealed.company, includes: sealed.includes, excludes: sealed.excludes, accreditation: sealed.accreditation,
      providerRef: o.providerRef, price: o.price, currency: o.currency, proposedDate: o.proposedDate,
      rating: o.rating, validUntil: o.validUntil,
    }).returning();
    return toOffer(await openRow(keys(), 'inspection_offers', r));
  },

  async setOfferStatus(ids, status) {
    if (ids.length === 0) return;
    await db.update(schema.inspectionOffers).set({ status }).where(inArray(schema.inspectionOffers.id, [...ids]));
  },

  async results(orderId) {
    const rows = await db.select().from(schema.inspectionResults)
      .where(eq(schema.inspectionResults.orderId, orderId)).orderBy(asc(schema.inspectionResults.position));
    return (await openRows(keys(), 'inspection_results', rows)).map((r) => ({
      id: r.id, orderId: r.orderId, dealId: r.dealId, criterion: r.criterion, measured: r.measured,
      limit: r.limit, ok: r.ok, comment: r.comment,
    }));
  },

  async replaceResults(order, rows) {
    await db.transaction(async (tx) => {
      await tx.delete(schema.inspectionResults).where(eq(schema.inspectionResults.orderId, order.id));
      for (const [position, row] of rows.entries()) {
        const sealed = await sealRow(keys(), 'inspection_results', {
          dealId: order.dealId, criterion: row.criterion, measured: row.measured, limit: row.limit, comment: row.comment,
        });
        await tx.insert(schema.inspectionResults).values({
          id: sealed.id, orderId: order.id, dealId: order.dealId, position,
          criterion: sealed.criterion, measured: sealed.measured, limit: sealed.limit, ok: row.ok, comment: sealed.comment,
        });
      }
    });
  },

  async files(orderId) {
    const rows = await db.select().from(schema.inspectionFiles)
      .where(eq(schema.inspectionFiles.orderId, orderId)).orderBy(asc(schema.inspectionFiles.createdAt));
    return (await openRows(keys(), 'inspection_files', rows)).map(toFile);
  },

  async file(id) {
    const [r] = await db.select().from(schema.inspectionFiles).where(eq(schema.inspectionFiles.id, id)).limit(1);
    return r ? toFile(await openRow(keys(), 'inspection_files', r)) : null;
  },

  async insertFile(f) {
    // The next version of its kind on the order. The unique (order, kind,
    // version) turns two racing uploads into a retry, never a shared number.
    for (let attempt = 0; ; attempt++) {
      const [{ next }] = await db.select({ next: sql<number>`coalesce(max(${schema.inspectionFiles.version}), 0)::int + 1` })
        .from(schema.inspectionFiles)
        .where(and(eq(schema.inspectionFiles.orderId, f.orderId), eq(schema.inspectionFiles.kind, f.kind)));
      const sealed = await sealRow(keys(), 'inspection_files', { dealId: f.dealId, filename: f.filename });
      try {
        const [r] = await db.insert(schema.inspectionFiles).values({
          id: sealed.id, orderId: f.orderId, dealId: f.dealId, kind: f.kind, filename: sealed.filename,
          storageRef: f.storageRef, iv: f.iv, authTag: f.authTag, sha256: f.sha256, version: next, uploadedBy: f.uploadedBy,
        }).returning();
        return toFile(await openRow(keys(), 'inspection_files', r));
      } catch (e) {
        if (pgErrorCode(e) !== '23505' || attempt >= 2) throw e;
      }
    }
  },

  async setWaived(dealId, seq, at) {
    await db.update(schema.milestones).set({ inspectionWaivedAt: at, updatedAt: new Date() })
      .where(and(eq(schema.milestones.dealId, dealId), eq(schema.milestones.seq, seq)));
  },

  async listQueue(statuses) {
    const rows = await db.select().from(T).where(inArray(T.status, [...statuses])).orderBy(asc(T.createdAt));
    return opened(rows);
  },

  async markRefundPaid(id, at, ref) {
    const [cur] = await db.select({ dealId: T.dealId }).from(T).where(eq(T.id, id)).limit(1);
    if (!cur) return null;
    // Sealed against the row's own id and deal, as every other confidential column.
    const sealed = await sealRow(keys(), 'inspection_orders', { id, dealId: cur.dealId, refundRef: ref });
    // The WHERE is the guard: two operators recording the same payment cannot both succeed.
    const [r] = await db.update(T).set({ refundPaidAt: at, refundRef: sealed.refundRef, updatedAt: new Date() })
      .where(and(eq(T.id, id), eq(T.status, 'CANCELLED'), isNotNull(T.refundDue), isNull(T.refundPaidAt)))
      .returning();
    return r ? (await opened([r]))[0] : null;
  },
};
```

- [ ] **Step 2: Typecheck**

Run: `cd services/deal-engine && npx tsc --noEmit`
Expected: exits 0.

- [ ] **Step 3: Run the inspection tests again**

Run: `cd services/deal-engine && npx jest src/inspections`
Expected: PASS (nothing imports the store in tests; this confirms the module graph still loads).

- [ ] **Step 4: Commit**

```bash
git add services/deal-engine/src/inspections/store.ts
git commit -m "Inspection orders, offers, results and files are kept in Postgres, a second live order on a milestone and a second move from one status refused by the database, offers, results and file names sealed under the deal's key, and each file stored as the next version of its kind"
```

---

### Task 9: The Outspection request summary and the parties' inbox

**Files:**
- Create: `services/deal-engine/src/inspections/summary.ts`
- Create: `services/deal-engine/src/inspections/summary.test.ts`
- Create: `services/deal-engine/src/inspections/inbox.ts`
- Create: `services/deal-engine/src/inspections/inbox.test.ts`

**Interfaces:**
- Consumes: Task 1 types and `inspectionSiteMissing`; Task 4 `InspectionOrder`.
- Produces:
  - `NOT_HELD: string`, `quoteDeadline(today: string, window: InspectionWindow | null): string`, `criterionLine(c): string`, `outspectionRequest(i: SummaryInput): { fields: Array<{ label: string; value: string }>; text: string }` with `SummaryInput { deal: {...}; milestone: { seq; title; description; scopes; criteria; goods; site; window }; today }`.
  - `type InboxKind = 'SITE_MISSING' | 'OFFERS_READY' | 'REPORT_PUBLISHED'`, `InboxItem { dealId; reference; seq; kind; orderId; verdict }`, `InboxDeal`, `inboxItems(userId: string, deals: InboxDeal[]): InboxItem[]`.

- [ ] **Step 1: Write the failing tests**

Create `services/deal-engine/src/inspections/summary.test.ts`:

```ts
import type { InspectionScope } from '@settlx/shared';
import { NOT_HELD, outspectionRequest, quoteDeadline } from './summary';

const input = {
  deal: {
    reference: 'SX-2026-0042', productType: 'AGRI', assetDescription: '500 t raw cashew nuts, W320', hsCode: '080131',
    incoterm: 'FOB', originCountry: 'CI', destinationCountry: 'VN',
  },
  milestone: {
    seq: 2, title: 'Loading at Abidjan', description: 'Second shipment',
    scopes: ['quantity', 'lab', 'loading'] as InspectionScope[],
    criteria: [{ name: 'Moisture', target: '', limit: '≤ 10', unit: '%' }, { name: 'KOR', target: '', limit: '≥ 47', unit: 'lbs' }],
    goods: { quantity: '500', unit: 't' as const, packing: 'bags' as const, packingDetail: '50 kg jute bags' },
    site: { country: 'CI', city: 'Abidjan', siteType: 'warehouse' as const, address: 'Zone portuaire, Mag. 12', contactName: 'K. Kouassi', contactPhone: '+225 07 00 00 00' },
    window: { from: '2026-12-10', to: '2026-12-14' },
  },
  today: '2026-11-20',
};

describe("the request laid out as Outspection's form", () => {
  it('gives the fields in the form\'s order', () => {
    expect(outspectionRequest(input).fields.map((f) => f.label)).toEqual([
      'Title', 'Product category', 'Total quantity and unit', 'Packing', 'Description',
      'What the inspector should look out for', 'Reporting format', 'Job type', 'Quote deadline',
      'Site', 'Window', 'Site contact',
    ]);
  });

  it('fills each from the deal and the milestone, the quantity and packing the buyer stated included', () => {
    const v = Object.fromEntries(outspectionRequest(input).fields.map((f) => [f.label, f.value]));
    expect(v.Title).toBe('SX-2026-0042 · milestone 2: Loading at Abidjan');
    expect(v['Product category']).toBe('Agricultural products (HS 080131)');
    expect(v['Total quantity and unit']).toBe('500 t');
    expect(v.Packing).toBe('Bags (50 kg jute bags)');
    expect(v.Description).toBe('500 t raw cashew nuts, W320. Second shipment. Incoterm FOB. From CI to VN');
    expect(v['What the inspector should look out for']).toBe('Moisture: limit ≤ 10 %; KOR: limit ≥ 47 lbs');
    expect(v['Reporting format']).toBe('PDF report with photos and the laboratory certificate, with a result for each criterion above');
    expect(v['Job type']).toBe('Quantity check, Laboratory analysis, Loading supervision');
    expect(v['Quote deadline']).toBe('2026-12-07');
    expect(v.Site).toBe('Warehouse, Zone portuaire, Mag. 12, Abidjan, CI');
    expect(v.Window).toBe('2026-12-10 to 2026-12-14');
    expect(v['Site contact']).toBe('K. Kouassi, +225 07 00 00 00');
  });

  it('names the packing alone without a detail, and says so when a milestone holds no quantity', () => {
    const plain = outspectionRequest({ ...input, milestone: { ...input.milestone, goods: { ...input.milestone.goods, packing: 'bulk', packingDetail: '' } } });
    expect(plain.fields.find((f) => f.label === 'Packing')?.value).toBe('Bulk');
    const none = outspectionRequest({ ...input, milestone: { ...input.milestone, goods: null } });
    expect(none.fields.find((f) => f.label === 'Total quantity and unit')?.value).toBe(NOT_HELD);
    expect(none.fields.find((f) => f.label === 'Packing')?.value).toBe(NOT_HELD);
  });

  it('copies as one field a line', () => {
    const r = outspectionRequest(input);
    expect(r.text.split('\n')).toHaveLength(r.fields.length);
    expect(r.text.split('\n')[0]).toBe('Title: SX-2026-0042 · milestone 2: Loading at Abidjan');
  });

  it('asks for quotes three days before the window opens, never before tomorrow', () => {
    expect(quoteDeadline('2026-11-20', { from: '2026-12-10', to: '2026-12-14' })).toBe('2026-12-07');
    expect(quoteDeadline('2026-11-20', { from: '2026-11-22', to: '2026-11-25' })).toBe('2026-11-21');
    expect(quoteDeadline('2026-11-20', null)).toBe('2026-11-21');
  });
});
```

Create `services/deal-engine/src/inspections/inbox.test.ts`:

```ts
import { inboxItems, type InboxDeal } from './inbox';

const site = { country: 'SN' };
const window = { from: '2026-12-01', to: '2026-12-02' };

const deals: InboxDeal[] = [
  {
    id: 'd1', reference: 'SX-1', state: 'PROPOSED', buyerId: 'b1', sellerId: 's1', orders: [],
    milestones: [
      { seq: 1, inspectionRequired: true, inspectionSite: null, inspectionWindow: null },
      { seq: 2, inspectionRequired: false },
      { seq: 3, inspectionRequired: true, inspectionSite: site, inspectionWindow: window },
    ],
  },
  {
    id: 'd2', reference: 'SX-2', state: 'ACTIVE', buyerId: 'b1', sellerId: 's1', milestones: [],
    orders: [
      { id: 'o1', milestoneSeq: 1, status: 'QUOTED', verdict: null },
      { id: 'o2', milestoneSeq: 2, status: 'REPORTED', verdict: 'FAIL' },
      { id: 'o3', milestoneSeq: 3, status: 'SCHEDULED', verdict: null },
    ],
  },
];

describe('what waits on a buyer or a seller', () => {
  it("gives the seller the sites still to enter and the reports published", () => {
    expect(inboxItems('s1', deals)).toEqual([
      { dealId: 'd1', reference: 'SX-1', seq: 1, kind: 'SITE_MISSING', orderId: null, verdict: null },
      { dealId: 'd2', reference: 'SX-2', seq: 2, kind: 'REPORT_PUBLISHED', orderId: 'o2', verdict: 'FAIL' },
    ]);
  });

  it('gives the buyer the offers to choose and the reports published', () => {
    expect(inboxItems('b1', deals)).toEqual([
      { dealId: 'd2', reference: 'SX-2', seq: 1, kind: 'OFFERS_READY', orderId: 'o1', verdict: null },
      { dealId: 'd2', reference: 'SX-2', seq: 2, kind: 'REPORT_PUBLISHED', orderId: 'o2', verdict: 'FAIL' },
    ]);
  });

  it('gives nobody else anything, and no site to enter once the deal is agreed', () => {
    expect(inboxItems('x', deals)).toEqual([]);
    expect(inboxItems('s1', [{ ...deals[0], state: 'ACCEPTED' }])).toEqual([]);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd services/deal-engine && npx jest src/inspections/summary.test.ts src/inspections/inbox.test.ts`
Expected: FAIL with "Cannot find module".

- [ ] **Step 3: Implement**

Create `services/deal-engine/src/inspections/summary.ts`:

```ts
import type {
  InspectionCriterion, InspectionGoods, InspectionPackingType, InspectionQuantityUnit, InspectionScope, InspectionSite,
  InspectionWindow,
} from '@settlx/shared';

/** For a field a milestone does not hold (one written before it was asked for): the operator takes it from the contract. */
export const NOT_HELD = 'not held by SettlX: take it from the contract';

// Same codes as deals.product_type.
const PRODUCT: Record<string, string> = {
  AGRI: 'Agricultural products', METALS: 'Metals', MACHINERY: 'Machinery', TEXTILE: 'Textiles',
  CHEMICALS: 'Chemicals', ENERGY: 'Energy', OTHER: 'Other goods',
};
const JOB: Record<InspectionScope, string> = {
  quantity: 'Quantity check', sampling: 'Sampling', lab: 'Laboratory analysis', loading: 'Loading supervision',
  documents: 'Document check', condition: 'Condition and quality check', arrival: 'Arrival inspection',
};
const SITE: Record<string, string> = { port: 'Port', warehouse: 'Warehouse', factory: 'Factory', yard: 'Yard' };
const UNIT: Record<InspectionQuantityUnit, string> = { t: 't', bags: 'bags', containers: 'containers', units: 'units' };
const PACKING: Record<InspectionPackingType, string> = { bulk: 'Bulk', bags: 'Bags', containers: 'Containers' };

export interface SummaryInput {
  deal: {
    reference: string; productType: string | null; assetDescription: string | null; hsCode: string | null;
    incoterm: string | null; originCountry: string | null; destinationCountry: string | null;
  };
  milestone: {
    seq: number; title: string; description: string | null; scopes: InspectionScope[]; criteria: InspectionCriterion[];
    goods: InspectionGoods | null; site: InspectionSite | null; window: InspectionWindow | null;
  };
  today: string;
}

export interface SummaryField { label: string; value: string }

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** When quotes are due: three days before the goods can first be inspected, so an offer can still be chosen and paid; never before tomorrow. */
export function quoteDeadline(today: string, window: InspectionWindow | null): string {
  const tomorrow = addDays(today, 1);
  if (!window) return tomorrow;
  const wanted = addDays(window.from, -3);
  return wanted > tomorrow ? wanted : tomorrow;
}

export function criterionLine(c: InspectionCriterion): string {
  const bound = [c.target && `target ${c.target}`, c.limit && `limit ${c.limit}`].filter(Boolean).join(', ');
  return `${c.name}: ${bound}${c.unit ? ` ${c.unit}` : ''}`;
}

/**
 * The request as Outspection's form asks for it, field by field in its
 * order -- title, product category, total quantity and unit, packing,
 * description, what the inspector should look out for, reporting format, job
 * type, quote deadline, then the site and the window -- so the operator
 * copies each value across. `text` is the same, one field a line.
 */
export function outspectionRequest(i: SummaryInput): { fields: SummaryField[]; text: string } {
  const { deal, milestone: m } = i;
  const description = [
    deal.assetDescription, m.description, deal.incoterm && `Incoterm ${deal.incoterm}`,
    deal.originCountry && deal.destinationCountry && `From ${deal.originCountry} to ${deal.destinationCountry}`,
  ].filter(Boolean).join('. ');
  const fields: SummaryField[] = [
    { label: 'Title', value: `${deal.reference} · milestone ${m.seq}: ${m.title}` },
    { label: 'Product category', value: `${PRODUCT[deal.productType ?? ''] ?? PRODUCT.OTHER}${deal.hsCode ? ` (HS ${deal.hsCode})` : ''}` },
    { label: 'Total quantity and unit', value: m.goods ? `${m.goods.quantity} ${UNIT[m.goods.unit]}` : NOT_HELD },
    { label: 'Packing', value: m.goods ? `${PACKING[m.goods.packing]}${m.goods.packingDetail ? ` (${m.goods.packingDetail})` : ''}` : NOT_HELD },
    { label: 'Description', value: description || NOT_HELD },
    { label: 'What the inspector should look out for', value: m.criteria.length ? m.criteria.map(criterionLine).join('; ') : 'No contract criteria listed' },
    { label: 'Reporting format', value: `PDF report with photos${m.scopes.includes('lab') ? ' and the laboratory certificate' : ''}, with a result for each criterion above` },
    { label: 'Job type', value: m.scopes.map((s) => JOB[s]).join(', ') },
    { label: 'Quote deadline', value: quoteDeadline(i.today, m.window) },
    { label: 'Site', value: m.site ? `${SITE[m.site.siteType] ?? m.site.siteType}, ${m.site.address}, ${m.site.city}, ${m.site.country}` : NOT_HELD },
    { label: 'Window', value: m.window ? `${m.window.from} to ${m.window.to}` : NOT_HELD },
    { label: 'Site contact', value: m.site ? `${m.site.contactName}, ${m.site.contactPhone}` : NOT_HELD },
  ];
  return { fields, text: fields.map((f) => `${f.label}: ${f.value}`).join('\n') };
}
```

Create `services/deal-engine/src/inspections/inbox.ts`:

```ts
import { inspectionSiteMissing } from '@settlx/shared';
import type { InspectionVerdict } from '@settlx/shared';
import type { InspectionOrder } from './types';

export type InboxKind = 'SITE_MISSING' | 'OFFERS_READY' | 'REPORT_PUBLISHED';

export interface InboxItem {
  dealId: string;
  reference: string;
  seq: number;
  kind: InboxKind;
  orderId: string | null;
  verdict: InspectionVerdict | null;
}

export interface InboxDeal {
  id: string;
  reference: string;
  state: string;
  buyerId: string | null;
  sellerId: string | null;
  milestones: Array<{ seq: number; inspectionRequired?: boolean | null; inspectionSite?: unknown; inspectionWindow?: unknown }>;
  orders: Array<Pick<InspectionOrder, 'id' | 'milestoneSeq' | 'status' | 'verdict'>>;
}

/**
 * What waits on one buyer or seller across their deals. The app has no push
 * channel (no e-mail, no websocket: screens poll), so this list, read by the
 * deals screen, is how an inspection step reaches whoever acts next: the
 * seller enters a missing site while the deal is negotiated, the buyer
 * chooses among offers, and both read a published report until it closes.
 */
export function inboxItems(userId: string, deals: readonly InboxDeal[]): InboxItem[] {
  const out: InboxItem[] = [];
  for (const d of deals) {
    const party = d.buyerId === userId ? 'BUYER' : d.sellerId === userId ? 'SELLER' : null;
    if (!party) continue;
    if (party === 'SELLER' && (d.state === 'DRAFT' || d.state === 'PROPOSED')) {
      for (const m of d.milestones) {
        if (inspectionSiteMissing(m)) out.push({ dealId: d.id, reference: d.reference, seq: m.seq, kind: 'SITE_MISSING', orderId: null, verdict: null });
      }
    }
    for (const o of d.orders) {
      if (o.status === 'QUOTED' && party === 'BUYER') {
        out.push({ dealId: d.id, reference: d.reference, seq: o.milestoneSeq, kind: 'OFFERS_READY', orderId: o.id, verdict: null });
      }
      if (o.status === 'REPORTED') {
        out.push({ dealId: d.id, reference: d.reference, seq: o.milestoneSeq, kind: 'REPORT_PUBLISHED', orderId: o.id, verdict: o.verdict });
      }
    }
  }
  return out;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd services/deal-engine && npx jest src/inspections/summary.test.ts src/inspections/inbox.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add services/deal-engine/src/inspections/summary.ts services/deal-engine/src/inspections/summary.test.ts services/deal-engine/src/inspections/inbox.ts services/deal-engine/src/inspections/inbox.test.ts
git commit -m "An inspection order reads as Outspection's request form, field by field in its order, with the quantity and packing the buyer stated and quotes due three days before the window opens; and each buyer and seller has a list of the inspection steps waiting on them"
```

---

### Task 10: Inspection routes and the fee path

The parties' routes go through `loadDealForCaller` and are refused to anyone not buyer or seller of the deal, except SettlX operators. The operator console's routes use `requireSettlx`, not `requireOperator`: `requireOperator` also admits a partner bank's operators (Banque Delubac, read-only), who have no part in inspections.

There is no route-level test harness in this package (no test builds a Fastify app); the routes are thin over the tested modules (machine, gate, summary, inbox), the coverage test reads their refusal codes, the typecheck holds them to those modules, and the devnet run (Task 18) exercises every one.

**Files:**
- Create: `services/deal-engine/src/inspections/routes.ts`
- Modify: `services/deal-engine/src/server.ts` (imports ~25 and ~86; `inspectionCtx` after `orch`; `chargeAmountFor` ~371; `gateSecurexApproval` ~410; two helpers before `approverActor`; the sign route's charge amount ~6970; route registration above the CONTROLLERS banner ~4652)
- Modify: `services/deal-engine/src/error-code-coverage.test.ts` (`LITERAL_CODE_SOURCES`)

**Interfaces:**
- Consumes: Tasks 1-9.
- Produces (HTTP):
  - Parties: `GET /v1/deals/:id/inspections` → `{ currency, milestones: [{ seq, title, state, scopes, criteria, site, window, waivedAt, siteMissing }], orders: [order + { nextActor, offers (ranked), results, files (no storage fields) }] }`; `PUT /v1/deals/:id/milestones/:seq/inspection-site` `{ site, window }`; `GET /v1/deals/:id/inspections/orders/:oid/offers/:offerId/sign` → `{ payload, address }`; `POST .../offers/:offerId/accept` `{ signature }`; `POST /v1/deals/:id/inspections/orders/:oid/accept-with-reserve` `{ note }`; `POST /v1/deals/:id/milestones/:seq/inspection/waive`; `POST /v1/deals/:id/milestones/:seq/inspection/reopen` (buyer or SettlX); `GET /v1/inspections/files/:fileId`; `GET /v1/inspections/inbox`.
  - SettlX operators: `GET /v1/inspections/queue[?all=1]`; `GET /v1/inspections/orders/:oid` → `{ order, deal: { id, reference, state, currency }, milestone, summary: { fields, text } }`; `POST /v1/inspections/orders/:oid/quoting` `{ externalRef }`; `.../offers` (offer fields); `.../schedule` `{ date }`; `.../files?kind=` (multipart); `.../report` `{ verdict, results }`; `.../cancel` `{ cancellationFee }`; `.../close`; `.../refund-paid` `{ reference }`. The queue also lists cancelled orders whose refund is not yet paid. Milestone views carry `goods`.
  - `server.ts`: `inspectionCtx: MachineCtx`, `chargeSignPayload(deal, userId, action, amount)`, `inspectionFund(deal): Promise<FundPort>`, `gateSecurexApproval(..., extra?: { chargeAmount?: bigint })`, `chargeAmountFor(dealId, seq, slot, decimals)`.

- [ ] **Step 1: Write the routes module**

Create `services/deal-engine/src/inspections/routes.ts`:

```ts
import type { FastifyInstance } from 'fastify';
import { ethers } from 'ethers';
import {
  INSPECTION_FILE_KINDS, INSPECTION_ORDER_ENDED, INSPECTION_ORDER_STATUSES, inspectionSiteMissing, nextInspectionActor,
  parseInspectionSite, parseInspectionWindow, rankOffers,
} from '@settlx/shared';
import type { InspectionFileKind } from '@settlx/shared';
import type { DealRepository } from '../deal.repository';
import type { SecurexAction } from '../securex/actions';
import { encryptDocument, decryptDocument } from '../doc-crypto';
import { putBlob, getBlob } from '../blob-store';
import { UUID_RE } from '../modes-guards';
import { InspectionRefused } from './refusals';
import * as machine from './order-machine';
import type { FundPort, MachineCtx } from './order-machine';
import { inboxItems, type InboxDeal } from './inbox';
import { outspectionRequest } from './summary';
import { toMilestoneInspection } from './milestone-terms';
import type { InspectionOrder, InspectionStore } from './types';

type Guard = (req: any, reply: any) => Promise<any>;

/** What the routes take from server.ts: its guards and the SecureX helpers that live there. */
export interface InspectionRouteDeps {
  repo: DealRepository;
  store: InspectionStore;
  ctx: MachineCtx;
  requireAuth: Guard;
  /** SettlX operators only: requireOperator would also admit a partner bank's read-only operators. */
  requireSettlx: Guard;
  loadDealForCaller: (req: any, reply: any, dealId: string) => Promise<any | null>;
  gateSecurexApproval: (reply: any, deal: any, approver: string, action: SecurexAction, body: any, extra?: { chargeAmount?: bigint }) => Promise<boolean>;
  chargeSignPayload: (deal: any, userId: string, action: SecurexAction, amount: bigint)
    => Promise<{ payload: unknown; address: string } | { refusal: { status: number; code: string; error: string } }>;
  fund: (deal: any) => Promise<FundPort>;
  isSecurex: (deal: any) => boolean;
  contentDisposition: (disposition: 'attachment' | 'inline', filename: string) => string;
}

const today = () => new Date().toISOString().slice(0, 10);
const actorOf = (u: any): string => String(u.userId ?? u.sub);
const isSettlx = (u: any): boolean => u?.role === 'OPERATOR' && u?.institution === 'SETTLX';

function partyOf(u: any, deal: any): 'BUYER' | 'SELLER' | null {
  if (u?.role !== 'CUSTOMER' || !u.userId) return null;
  if (u.userId === deal.buyerId) return 'BUYER';
  if (u.userId === deal.sellerId) return 'SELLER';
  return null;
}

/** The currency every offer is entered in: a fiat deal's own, otherwise the token the deal is funded in. */
export function dealCurrency(deal: { rail?: string | null; currency?: string | null; fundingCurrency: string }): string {
  return deal.rail === 'FIAT' && deal.currency ? deal.currency : deal.fundingCurrency;
}

/** The SecureX charge an order's fee is: its milestone, in its charge slot (securex/nonces.ts). */
function chargeAction(o: InspectionOrder): SecurexAction {
  return o.chargeSlot ? { kind: 'charge', seq: o.milestoneSeq, slot: o.chargeSlot } : { kind: 'charge', seq: o.milestoneSeq };
}

/** A typed payload carries uint256 values: JSON has no bigint, and a Number would lose precision. */
const plainJson = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x)));

function sendRefusal(reply: any, e: unknown) {
  if (e instanceof InspectionRefused) return reply.code(e.status).send({ error: e.message, ...(e.code ? { code: e.code } : {}) });
  throw e;
}

function milestoneView(m: any) {
  return {
    seq: m.seq, title: m.title, state: m.state,
    scopes: m.inspectionScopes ?? [], criteria: m.inspectionCriteria ?? [], goods: m.inspectionGoods ?? null,
    site: m.inspectionSite ?? null, window: m.inspectionWindow ?? null, waivedAt: m.inspectionWaivedAt ?? null,
    siteMissing: inspectionSiteMissing(m),
  };
}

const frozen = (reply: any) => reply.code(409).send({
  error: 'the inspection terms are part of the deal: they are fixed once the seller has accepted', code: 'INSPECTION_TERMS_FROZEN',
});
const needsSecurex = (reply: any) => reply.code(409).send({
  error: 'inspections are available on deals that settle on SecureX only', code: 'INSPECTION_NEEDS_SECUREX',
});
const notFound = (reply: any, what = 'not_found') => reply.code(404).send({ error: what });

export function registerInspectionRoutes(app: FastifyInstance, d: InspectionRouteDeps): void {
  /** An order as both screens show it: who acts next, its offers ranked, its results, its files without their storage fields. */
  const orderView = async (order: InspectionOrder) => {
    const [offers, results, files] = await Promise.all([
      machine.currentOffers(d.ctx, order.id), d.store.results(order.id), d.store.files(order.id),
    ]);
    return {
      ...order,
      nextActor: nextInspectionActor(order),
      offers: rankOffers(offers),
      results,
      // A file is read through GET /v1/inspections/files/:fileId; where it is stored and its key material stay here.
      files: files.map(({ storageRef: _s, iv: _i, authTag: _a, ...f }) => f),
    };
  };

  /** The deal, if the caller may read its inspections: one of its parties, or a SettlX operator. Answers 404 otherwise. */
  const readableDeal = async (req: any, reply: any, dealId: string) => {
    if (!UUID_RE.test(String(dealId))) { notFound(reply); return null; }
    const deal = await d.loadDealForCaller(req, reply, dealId);
    if (!deal) return null;
    if (!partyOf(req.user, deal) && !isSettlx(req.user)) { notFound(reply); return null; }
    return deal;
  };

  /** One of this deal's orders. */
  const orderOfDeal = async (reply: any, dealId: string, orderId: string) => {
    const order = UUID_RE.test(String(orderId)) ? await d.store.order(orderId) : null;
    if (!order || order.dealId !== dealId) { notFound(reply, 'inspection order not found'); return null; }
    return order;
  };

  /** The deal and the order an offer step names, for the deal's buyer, on a SecureX deal; null once it has answered. */
  const buyerOffer = async (req: any, reply: any) => {
    const { id, oid, offerId } = req.params as any;
    const deal = await readableDeal(req, reply, id);
    if (!deal) return null;
    if (partyOf(req.user, deal) !== 'BUYER') { reply.code(403).send({ error: 'only the buyer accepts an inspection offer' }); return null; }
    if (!d.isSecurex(deal)) { needsSecurex(reply); return null; }
    const order = await orderOfDeal(reply, deal.id, oid);
    if (!order) return null;
    const offer = (await machine.currentOffers(d.ctx, order.id)).find((x) => x.id === offerId);
    if (!offer) { notFound(reply, 'offer not found on this order'); return null; }
    return { deal, order, offer };
  };

  // ---- the parties ---------------------------------------------------------

  app.get('/v1/deals/:id/inspections', { preHandler: d.requireAuth }, async (req, reply) => {
    const deal = await readableDeal(req, reply, (req.params as any).id);
    if (!deal) return;
    const ms = (await d.repo.listMilestones(deal.id)).filter((m: any) => m.inspectionRequired);
    const orders = await d.store.ordersOf(deal.id);
    return reply.send({ currency: dealCurrency(deal), milestones: ms.map(milestoneView), orders: await Promise.all(orders.map(orderView)) });
  });

  // The seller names where and when the goods can be inspected while the deal is negotiated; the buyer may correct it too.
  app.put('/v1/deals/:id/milestones/:seq/inspection-site', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id, seq } = req.params as any;
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    const party = partyOf(u, deal);
    if (!party) return reply.code(403).send({ error: 'only the buyer or the seller of this deal sets the inspection site' });
    if (deal.state !== 'DRAFT' && deal.state !== 'PROPOSED') return frozen(reply);
    const body = (req.body as any) ?? {};
    const site = parseInspectionSite(body.site);
    if (!site.ok) return reply.code(400).send({ error: site.error });
    const window = parseInspectionWindow(body.window, today());
    if (!window.ok) return reply.code(400).send({ error: window.error });
    try {
      await d.repo.setInspectionSite(deal.id, Number(seq), site.value, window.value);
    } catch (e: any) {
      if (e?.message === 'INSPECTION_TERMS_FROZEN') return frozen(reply);
      if (e?.message === 'MILESTONE_NOT_INSPECTED') return reply.code(409).send({ error: 'this milestone has no inspection' });
      throw e;
    }
    // The address and the contact stay out of the log: they are in the sealed milestone row.
    await d.repo.recordAudit(deal.id, actorOf(u), 'INSPECTION_SITE_SET', {
      seq: Number(seq), by: party, siteType: site.value.siteType, country: site.value.country, window: window.value,
    });
    return reply.send(milestoneView(await d.repo.getMilestone(deal.id, Number(seq))));
  });

  // The exact message the buyer signs to accept an offer: a guaranty-fund charge of its price, in the order's charge slot.
  app.get('/v1/deals/:id/inspections/orders/:oid/offers/:offerId/sign', { preHandler: d.requireAuth }, async (req, reply) => {
    const found = await buyerOffer(req, reply);
    if (!found) return;
    const fund = await d.fund(found.deal);
    const r = await d.chargeSignPayload(found.deal, (req as any).user.userId, chargeAction(found.order),
      ethers.parseUnits(found.offer.price, fund.decimals));
    if ('refusal' in r) return reply.code(r.refusal.status).send({ error: r.refusal.error, code: r.refusal.code });
    return reply.send(plainJson({ payload: r.payload, address: r.address }));
  });

  // Accepting is signing the fee: the signature is checked and kept, then the order machine charges the fund.
  app.post('/v1/deals/:id/inspections/orders/:oid/offers/:offerId/accept', { preHandler: d.requireAuth }, async (req, reply) => {
    const found = await buyerOffer(req, reply);
    if (!found) return;
    const fund = await d.fund(found.deal);
    const amount = ethers.parseUnits(found.offer.price, fund.decimals);
    if (!(await d.gateSecurexApproval(reply, found.deal, 'BUYER', chargeAction(found.order), (req.body as any) ?? {}, { chargeAmount: amount }))) return;
    try {
      const order = await machine.acceptOffer(d.ctx, found.order.id, found.offer.id, fund, actorOf((req as any).user));
      return reply.send(await orderView(order));
    } catch (e) { return sendRefusal(reply, e); }
  });

  app.post('/v1/deals/:id/inspections/orders/:oid/accept-with-reserve', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id, oid } = req.params as any;
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer accepts a conditional result' });
    const order = await orderOfDeal(reply, deal.id, oid);
    if (!order) return;
    const raw = (req.body as any)?.note;
    const note = typeof raw === 'string' ? raw.trim().slice(0, 1000) : '';
    try { return reply.send(await orderView(await machine.acceptWithReserve(d.ctx, order.id, actorOf(u), note))); }
    catch (e) { return sendRefusal(reply, e); }
  });

  // Once the deal is agreed. Before that, the buyer simply unticks the inspection on the milestone.
  app.post('/v1/deals/:id/milestones/:seq/inspection/waive', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id, seq } = req.params as any;
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    if (partyOf(u, deal) !== 'BUYER') return reply.code(403).send({ error: 'only the buyer waives an inspection' });
    if (deal.state !== 'ACCEPTED' && deal.state !== 'ACTIVE') {
      return reply.code(409).send({ error: 'an inspection is waived once the deal is agreed; before that, untick it on the milestone' });
    }
    const m = await d.repo.getMilestone(deal.id, Number(seq));
    if (!m) return notFound(reply, 'milestone not found');
    if (m.state === 'RELEASED') return reply.code(409).send({ error: 'this milestone is already released' });
    try {
      await machine.waive(d.ctx, deal.id, toMilestoneInspection(m), actorOf(u));
      return reply.send({ ok: true });
    } catch (e) { return sendRefusal(reply, e); }
  });

  // A new order after a fail or a cancellation; SettlX also uses it to open an order validation could not.
  app.post('/v1/deals/:id/milestones/:seq/inspection/reopen', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    const { id, seq } = req.params as any;
    const deal = await readableDeal(req, reply, id);
    if (!deal) return;
    if (partyOf(u, deal) !== 'BUYER' && !isSettlx(u)) return reply.code(403).send({ error: 'the buyer or SettlX orders a new inspection' });
    if (deal.state !== 'ACTIVE') return reply.code(409).send({ error: 'inspections are ordered while the deal is active' });
    const m = await d.repo.getMilestone(deal.id, Number(seq));
    if (!m) return notFound(reply, 'milestone not found');
    try { return reply.send(await orderView(await machine.reopen(d.ctx, deal.id, toMilestoneInspection(m), actorOf(u)))); }
    catch (e) { return sendRefusal(reply, e); }
  });

  app.get('/v1/inspections/files/:fileId', { preHandler: d.requireAuth }, async (req, reply) => {
    const { fileId } = req.params as any;
    const file = UUID_RE.test(String(fileId)) ? await d.store.file(fileId) : null;
    if (!file) return notFound(reply);
    if (!(await readableDeal(req, reply, file.dealId))) return;
    let plaintext: Buffer;
    try { plaintext = decryptDocument(await getBlob(file.storageRef), file.iv, file.authTag); }
    catch { return reply.code(502).send({ error: 'decryption/integrity check failed' }); }
    reply.header('Content-Type', 'application/octet-stream');
    reply.header('Cache-Control', 'no-store');
    reply.header('Content-Disposition', d.contentDisposition('attachment', file.filename));
    return reply.send(plaintext);
  });

  // What waits on the caller across their deals (inbox.ts): the app polls it, having no push channel.
  app.get('/v1/inspections/inbox', { preHandler: d.requireAuth }, async (req, reply) => {
    const u = (req as any).user;
    if (u.role !== 'CUSTOMER' || !u.userId || (u.party !== 'BUYER' && u.party !== 'SELLER')) return reply.send([]);
    const page = await d.repo.list(u.party === 'BUYER' ? { buyerId: u.userId, limit: 200 } : { sellerId: u.userId, limit: 200 });
    const deals: InboxDeal[] = [];
    for (const deal of page.items as any[]) {
      if (deal.state !== 'DRAFT' && deal.state !== 'PROPOSED' && deal.state !== 'ACTIVE') continue;
      deals.push({
        id: deal.id, reference: deal.reference, state: deal.state, buyerId: deal.buyerId, sellerId: deal.sellerId,
        milestones: deal.state === 'ACTIVE' ? [] : await d.repo.listMilestones(deal.id),
        orders: deal.state === 'ACTIVE' ? await d.store.ordersOf(deal.id) : [],
      });
    }
    return reply.send(inboxItems(u.userId, deals));
  });

  // ---- the SettlX operator console ------------------------------------------

  app.get('/v1/inspections/queue', { preHandler: d.requireSettlx }, async (req, reply) => {
    const all = (req.query as any)?.all === '1';
    const statuses = all ? INSPECTION_ORDER_STATUSES : INSPECTION_ORDER_STATUSES.filter((s) => !INSPECTION_ORDER_ENDED.includes(s));
    const deals = new Map<string, any>();
    const rows = [];
    // A cancelled order that still owes the buyer a refund stays in the queue until SettlX records paying it.
    const openRefunds = all ? [] : (await d.store.listQueue(['CANCELLED'])).filter((o) => nextInspectionActor(o) === 'OPERATOR');
    for (const o of [...(await d.store.listQueue(statuses)), ...openRefunds]) {
      if (!deals.has(o.dealId)) deals.set(o.dealId, await d.repo.get(o.dealId));
      const m = await d.repo.getMilestone(o.dealId, o.milestoneSeq);
      rows.push({
        ...o, nextActor: nextInspectionActor(o),
        dealReference: deals.get(o.dealId)?.reference ?? o.dealId.slice(0, 8), milestoneTitle: m?.title ?? '',
      });
    }
    return reply.send(rows);
  });

  app.get('/v1/inspections/orders/:oid', { preHandler: d.requireSettlx }, async (req, reply) => {
    const { oid } = req.params as any;
    const order = UUID_RE.test(String(oid)) ? await d.store.order(oid) : null;
    if (!order) return notFound(reply, 'inspection order not found');
    const deal = await d.repo.get(order.dealId);
    const m = await d.repo.getMilestone(order.dealId, order.milestoneSeq);
    if (!deal || !m) return notFound(reply, "the order's deal or milestone is gone");
    const mv = milestoneView(m);
    return reply.send({
      order: await orderView(order),
      deal: { id: deal.id, reference: deal.reference, state: deal.state, currency: dealCurrency(deal) },
      milestone: mv,
      summary: outspectionRequest({
        deal: {
          reference: deal.reference, productType: deal.productType ?? null, assetDescription: deal.assetDescription ?? null,
          hsCode: deal.hsCode ?? null, incoterm: deal.incoterm ?? null,
          originCountry: deal.originCountry ?? null, destinationCountry: deal.destinationCountry ?? null,
        },
        milestone: {
          seq: m.seq, title: m.title, description: m.description ?? null, scopes: mv.scopes, criteria: mv.criteria,
          goods: mv.goods, site: mv.site, window: mv.window,
        },
        today: today(),
      }),
    });
  });

  /** An operator step on an order: load it and its deal, run the machine, answer with the order as the console shows it. */
  const operatorStep = (path: string, step: (order: InspectionOrder, body: any, actor: string, deal: any) => Promise<unknown>) =>
    app.post(path, { preHandler: d.requireSettlx }, async (req, reply) => {
      const { oid } = req.params as any;
      const order = UUID_RE.test(String(oid)) ? await d.store.order(oid) : null;
      if (!order) return notFound(reply, 'inspection order not found');
      const deal = await d.repo.get(order.dealId);
      try { await step(order, (req.body as any) ?? {}, actorOf((req as any).user), deal); }
      catch (e) { return sendRefusal(reply, e); }
      return reply.send(await orderView((await d.store.order(order.id))!));
    });

  operatorStep('/v1/inspections/orders/:oid/quoting', (o, b, actor) =>
    machine.markQuoting(d.ctx, o.id, String(b.externalRef ?? ''), actor));
  operatorStep('/v1/inspections/orders/:oid/offers', (o, b, actor, deal) =>
    machine.addOffer(d.ctx, o.id, b, dealCurrency(deal), actor));
  operatorStep('/v1/inspections/orders/:oid/schedule', (o, b, actor) =>
    machine.schedule(d.ctx, o.id, String(b.date ?? ''), actor));
  operatorStep('/v1/inspections/orders/:oid/report', async (o, b, actor) => {
    const m = await d.repo.getMilestone(o.dealId, o.milestoneSeq);
    if (!m) throw new InspectionRefused({ status: 404, message: "the order's milestone is gone" });
    return machine.publishReport(d.ctx, o.id, toMilestoneInspection(m).inspectionCriteria ?? [],
      { verdict: String(b.verdict ?? ''), results: Array.isArray(b.results) ? b.results : [] }, actor);
  });
  operatorStep('/v1/inspections/orders/:oid/cancel', (o, b, actor) =>
    machine.cancelOrder(d.ctx, o.id, actor, b.cancellationFee === undefined || b.cancellationFee === null || b.cancellationFee === ''
      ? null : String(b.cancellationFee)));
  operatorStep('/v1/inspections/orders/:oid/close', (o, _b, actor) =>
    machine.closeOrder(d.ctx, o.id, actor, 'OPERATOR'));
  // SettlX paid the buyer back what a cancellation after acceptance left owing, outside the escrow.
  operatorStep('/v1/inspections/orders/:oid/refund-paid', (o, b, actor) =>
    machine.recordRefundPaid(d.ctx, o.id, String(b.reference ?? ''), actor));

  // The report, photos and certificates: encrypted and stored like LC documents, each a new version, anchored by the machine.
  app.post('/v1/inspections/orders/:oid/files', { preHandler: d.requireSettlx }, async (req, reply) => {
    const { oid } = req.params as any;
    const order = UUID_RE.test(String(oid)) ? await d.store.order(oid) : null;
    if (!order) return notFound(reply, 'inspection order not found');
    const kind = String((req.query as any)?.kind ?? '') as InspectionFileKind;
    if (!(INSPECTION_FILE_KINDS as readonly string[]).includes(kind)) {
      return reply.code(400).send({ error: 'kind is REPORT_PDF, PHOTO, LAB_CERT or OTHER' });
    }
    // Checked before anything is stored, so a refused upload leaves no blob behind.
    if (!machine.FILE_STATUSES.includes(order.status)) {
      return reply.code(409).send({ error: `the order is ${order.status}: files are added once an offer is accepted`, code: 'INSPECTION_WRONG_STATUS' });
    }
    const file = await (req as any).file();
    if (!file) return reply.code(400).send({ error: 'no file' });
    const blob = encryptDocument(await file.toBuffer());
    const storageRef = await putBlob(blob.ciphertext);
    const actor = actorOf((req as any).user);
    try {
      const row = await machine.addFile(d.ctx, order.id, {
        kind, filename: String(file.filename ?? 'file'), storageRef, iv: blob.iv, authTag: blob.authTag, sha256: blob.sha256, uploadedBy: actor,
      }, actor);
      const { storageRef: _s, iv: _i, authTag: _a, ...shown } = row;
      return reply.code(201).send(shown);
    } catch (e) { return sendRefusal(reply, e); }
  });
}
```

- [ ] **Step 2: Wire it into server.ts and route the fee through the order**

In `services/deal-engine/src/server.ts`:

Before (line 25):
```ts
import { securexEnv, securexClient, dealToken, dealKeyLookup } from './securex/runtime';
```
After:
```ts
import { securexEnv, securexClient, dealToken, dealKeyLookup, securexSettlement } from './securex/runtime';
```

Before (end of the import block):
```ts
  contactsVisibleTo, parseSeenAt, verifyBlockedByKyc,
} from './modes-guards';
```
After:
```ts
  contactsVisibleTo, parseSeenAt, verifyBlockedByKyc,
} from './modes-guards';
import { registerInspectionRoutes } from './inspections/routes';
import { inspectionStore } from './inspections/store';
import * as inspections from './inspections/order-machine';
import type { FundPort } from './inspections/order-machine';
```

Before:
```ts
const repo = new DealRepository();
const orch = new ReleaseOrchestrator(repo);
```
After:
```ts
const repo = new DealRepository();
const orch = new ReleaseOrchestrator(repo);
/** What the inspection order machine works with (inspections/order-machine.ts): its store, the deal's audit chain, the clock. */
const inspectionCtx: inspections.MachineCtx = {
  store: inspectionStore,
  audit: (dealId, actor, eventType, payload) => repo.recordAudit(dealId, actor, eventType, payload),
  now: () => new Date(),
};
```

Before:
```ts
/** A guaranty-fund charge's amount: the inspection fee on that milestone, in base units. */
async function chargeAmountFor(dealId: string, seq: number, decimals: number): Promise<bigint | null> {
  const m = await repo.getMilestone(dealId, seq);
  if (!m) return null;
  const mission = await ctrl.missionForMilestone(m.id);
  if (!mission) return null;
  return displayToBase(String(mission.feeAmount ?? '150'), decimals);
}
```
After:
```ts
/**
 * A guaranty-fund charge's amount: the accepted fee of the inspection order
 * holding that charge slot on the milestone, in base units. Null before an
 * offer is accepted: there is nothing to charge yet.
 */
async function chargeAmountFor(dealId: string, seq: number, slot: number, decimals: number): Promise<bigint | null> {
  const order = (await inspectionStore.ordersOf(dealId, seq)).find((o) => o.chargeSlot === slot);
  return order?.feeAmount ? displayToBase(order.feeAmount, decimals) : null;
}
```

Before:
```ts
async function gateSecurexApproval(
  reply: any, deal: any, approver: string, action: SecurexAction,
  body: { signature?: unknown; permitDeadline?: unknown },
): Promise<boolean> {
  if (chainOf(deal) !== 'securex') return true;
  // Checked against the deal's own token: a fiat deal's permit is in its currency's mirror.
  const token = await dealToken(repo, deal);
  let chargeAmount: bigint | undefined;
  if (action.kind === 'charge') {
    const env = await securexEnv(token);
    chargeAmount = (await chargeAmountFor(deal.id, action.seq, env.decimals)) ?? undefined;
```
After:
```ts
async function gateSecurexApproval(
  reply: any, deal: any, approver: string, action: SecurexAction,
  body: { signature?: unknown; permitDeadline?: unknown },
  // A charge signed as an offer is accepted names its own amount (inspections/routes.ts); otherwise the order's fee is read.
  extra: { chargeAmount?: bigint } = {},
): Promise<boolean> {
  if (chainOf(deal) !== 'securex') return true;
  // Checked against the deal's own token: a fiat deal's permit is in its currency's mirror.
  const token = await dealToken(repo, deal);
  let chargeAmount: bigint | undefined = extra.chargeAmount;
  if (action.kind === 'charge' && !chargeAmount) {
    const env = await securexEnv(token);
    chargeAmount = (await chargeAmountFor(deal.id, action.seq, action.slot ?? 0, env.decimals)) ?? undefined;
```

Before:
```ts
function approverActor(p: any): string {
```
After (insert the two helpers above it):
```ts
/**
 * The message a buyer signs to let an inspection fee of `amount` be charged
 * to the guaranty fund (inspections/routes.ts): built from the deal as
 * stored, exactly as gateSecurexApproval rebuilds it to check the signature.
 */
async function chargeSignPayload(deal: any, userId: string, action: SecurexAction, amount: bigint) {
  const own = await dealKeyAddress(userId, deal.id);
  if (!own) return { refusal: { status: 409, code: 'DEAL_KEY_REQUIRED', error: 'register your key for this deal first' } };
  const { env } = await dealChain(deal);
  const d = await approvalDeal(deal);
  const [buyer, seller] = await Promise.all([
    deal.buyerId ? dealKeyAddress(deal.buyerId, deal.id) : null,
    deal.sellerId ? dealKeyAddress(deal.sellerId, deal.id) : null,
  ]);
  return { payload: await payloadFor(env, { ...d, buyer, seller }, action, { chargeAmount: amount }), address: own };
}

/** The guaranty fund an inspection fee is charged from (inspections/order-machine.ts FundPort): what is left in it on chain, and the charge. */
async function inspectionFund(deal: any): Promise<FundPort> {
  const { sx, env, token } = await dealChain(deal);
  return {
    decimals: env.decimals,
    // The escrow refuses a charge beyond this too (DealEscrow.chargeBuffer: "exceeds buffer"); reading it first lets the buyer be told before signing anything.
    remaining: async () => {
      const onChain = await sx.readDeal(deal.escrowContractId);
      return onChain.buffer - onChain.bufferSpent;
    },
    charge: (seq, slot) => securexSettlement(repo, token).charge(deal, seq, slot),
  };
}

function approverActor(p: any): string {
```

In the sign route (`app.get('/v1/deals/:id/securex/sign/:action'`), before:
```ts
  if (action.kind === 'charge') {
    chargeAmount = (await chargeAmountFor(id, action.seq, env.decimals)) ?? undefined;
```
After:
```ts
  if (action.kind === 'charge') {
    chargeAmount = (await chargeAmountFor(id, action.seq, action.slot ?? 0, env.decimals)) ?? undefined;
```

Register the routes. Before:
```ts
// ===========================================================================
// CONTROLLERS — physical inspection missions ("contrôleurs")
// ===========================================================================
```
After:
```ts
// ===========================================================================
// INSPECTIONS — ordered through Outspection (inspections/routes.ts)
// ===========================================================================

registerInspectionRoutes(app, {
  repo, store: inspectionStore, ctx: inspectionCtx,
  requireAuth, requireSettlx, loadDealForCaller, gateSecurexApproval, chargeSignPayload,
  fund: inspectionFund,
  isSecurex: (deal) => chainOf(deal) === 'securex',
  contentDisposition,
});

// ===========================================================================
// CONTROLLERS — physical inspection missions ("contrôleurs")
// ===========================================================================
```

In `services/deal-engine/src/error-code-coverage.test.ts`, before:
```ts
  join(__dirname, 'inspections', 'release-gate.ts'), join(__dirname, 'inspections', 'order-machine.ts'),
];
```
After:
```ts
  join(__dirname, 'inspections', 'release-gate.ts'), join(__dirname, 'inspections', 'order-machine.ts'),
  join(__dirname, 'inspections', 'routes.ts'),
];
```

- [ ] **Step 3: Typecheck and run the tests that read these files**

Run: `cd services/deal-engine && npx tsc --noEmit`
Expected: exits 0.
Run: `cd services/deal-engine && npx jest src/error-code-coverage.test.ts src/step-up-client-coverage.test.ts src/inspections src/securex`
Expected: PASS (`INSPECTION_TERMS_FROZEN`, `INSPECTION_NEEDS_SECUREX`, `INSPECTION_WRONG_STATUS` in routes.ts are all in `apps/web/src/inspection-refusal.ts`).

- [ ] **Step 4: Commit**

```bash
git add services/deal-engine/src/inspections/routes.ts services/deal-engine/src/server.ts services/deal-engine/src/error-code-coverage.test.ts
git commit -m "The buyer and seller read their deal's inspections, the seller sets the inspection site while the deal is negotiated, the buyer accepts an offer by signing a guaranty-fund charge of its price that is paid at once, accepts a conditional result with reserve, waives or reorders an inspection, and both download its files; SettlX operators alone work the order queue, with Outspection's request ready to copy, offers, the inspection date, files, results, cancellation and the refunds SettlX owes buyers after a cancellation"
```

---

### Task 11: Orders at validation, the accept and release gates, and the retired inspector flow

**Files:**
- Modify: `services/deal-engine/src/server.ts`
- Modify: `services/deal-engine/src/error-code-coverage.test.ts` (`MESSAGE_IS_ENOUGH`)

**Interfaces:**
- Consumes: Tasks 5, 6, 7, 10.
- Produces: `finalizeActivation(dealId): Promise<{ state: string; inspectionOrders: number }>`; finalise cosign replies `inspectionOrders` instead of `controllerId`; `inspectionBlocksRelease(reply, dealId, seq): Promise<boolean>`; `closeInspectionOnRelease(dealId, seq)`; 410 `INSPECTOR_FLOW_RETIRED` on the retired routes.

- [ ] **Step 1: Imports**

In `services/deal-engine/src/server.ts`, before:
```ts
import type { FundPort } from './inspections/order-machine';
```
After:
```ts
import type { FundPort } from './inspections/order-machine';
import { inspectionReleaseRefusal, siteRefusal } from './inspections/release-gate';
import { toMilestoneInspection } from './inspections/milestone-terms';
```

- [ ] **Step 2: Milestones are read by the deal's parties only**

Before:
```ts
app.get('/v1/deals/:id/milestones', { preHandler: requireAuth }, async (req) => {
  const { id } = req.params as any;
  return repo.listMilestones(id);
});
```
After:
```ts
// The deal's parties (and inspectors of its existing missions) only: a milestone carries its inspection site, a facility and a contact's phone number.
app.get('/v1/deals/:id/milestones', { preHandler: requireAuth }, async (req, reply) => {
  const { id } = req.params as any;
  if (!(await loadDealForCaller(req, reply, id))) return;
  return repo.listMilestones(id);
});
```

- [ ] **Step 3: The seller accepts only with every inspection site given**

In `app.post('/v1/deals/:id/accept'`, before:
```ts
  if (acceptRefusedInState(deal.state)) return reply.code(409).send({ error: 'deal not in PROPOSED state' });
```
After:
```ts
  if (acceptRefusedInState(deal.state)) return reply.code(409).send({ error: 'deal not in PROPOSED state' });
  // The inspection site is a deal term: the seller names it for each inspected milestone before agreeing.
  const noSite = siteRefusal(await repo.listMilestones(id));
  if (noSite) return reply.code(noSite.status).send({ error: noSite.error, code: noSite.code });
```

- [ ] **Step 4: Validation opens the inspection orders instead of assigning an inspector**

Before:
```ts
/**
 * State-transition half of activation: assumes the escrow is already funded
 * (by whichever path got it there — automatic mint or a confirmed bank wire)
 * and flips the deal to ACTIVE, then auto-assigns a field inspector.
 */
async function finalizeActivation(dealId: string): Promise<{ state: string; controllerId?: string }> {
  await repo.updateContext(dealId, { escrowFunded: true, fullyFunded: true });
  await repo.markActivated(dealId);
  await repo.apply(dealId, 'FINALISE', 'settlx+delubac');

  // Auto-assign a field inspector to the delivery (last) milestone — best effort.
  let controllerId: string | undefined;
  try {
    const ms = await repo.listMilestones(dealId);
    if (ms.length > 0) {
      const r = await assignController(dealId, ms[ms.length - 1].seq);
      controllerId = r.controllerId;
    }
  } catch (e: any) {
    app.log.warn({ dealId, err: e?.message }, 'inspector auto-assign skipped');
  }

  const deal = await repo.get(dealId);
  return { state: deal!.state, controllerId };
}
```
After:
```ts
/**
 * State-transition half of activation: assumes the escrow is already funded
 * (by whichever path got it there — automatic mint or a confirmed bank wire)
 * and flips the deal to ACTIVE, then opens an inspection order for each
 * inspected milestone (inspections/order-machine.ts requestOrders): the deal
 * is validated, so the operator can ask Outspection for quotes.
 */
async function finalizeActivation(dealId: string): Promise<{ state: string; inspectionOrders: number }> {
  await repo.updateContext(dealId, { escrowFunded: true, fullyFunded: true });
  await repo.markActivated(dealId);
  await repo.apply(dealId, 'FINALISE', 'settlx+delubac');

  // Best effort: the deal is active either way. A milestone left without an
  // order shows on its inspection card, and SettlX opens it from there
  // (POST /v1/deals/:id/milestones/:seq/inspection/reopen).
  let inspectionOrders = 0;
  try {
    const ms = (await repo.listMilestones(dealId)).map(toMilestoneInspection);
    inspectionOrders = (await inspections.requestOrders(inspectionCtx, dealId, ms, 'system')).length;
  } catch (e: any) {
    app.log.warn({ dealId, err: e?.message }, 'inspection orders not opened at activation');
  }

  const deal = await repo.get(dealId);
  return { state: deal!.state, inspectionOrders };
}
```

Before:
```ts
async function activateDeal(dealId: string): Promise<{ state: string; controllerId?: string; fundTxHash?: string }> {
```
After:
```ts
async function activateDeal(dealId: string): Promise<{ state: string; inspectionOrders: number; fundTxHash?: string }> {
```

Before:
```ts
  const { state, controllerId, fundTxHash } = await activateDeal(id);
  await repo.markProposalExecuted(id, 'FINALISE', fundTxHash ?? '');
  return reply.send({ status: 'EXECUTED', state, escrowContractId: contractId, controllerId });
```
After:
```ts
  const { state, inspectionOrders, fundTxHash } = await activateDeal(id);
  await repo.markProposalExecuted(id, 'FINALISE', fundTxHash ?? '');
  return reply.send({ status: 'EXECUTED', state, escrowContractId: contractId, inspectionOrders });
```

- [ ] **Step 5: The release gate**

Directly after the `inspectionFund` function added in Task 10 (before `function approverActor`), insert:

```ts
/** 409 when a milestone's inspection has not cleared it for release (inspections/release-gate.ts). True when it has answered. */
async function inspectionBlocksRelease(reply: any, dealId: string, seq: number): Promise<boolean> {
  const m = await repo.getMilestone(dealId, seq);
  if (!m) return false;
  const refusal = inspectionReleaseRefusal(toMilestoneInspection(m), await inspectionStore.ordersOf(dealId, seq));
  if (!refusal) return false;
  reply.code(refusal.status).send({ error: refusal.error, code: refusal.code });
  return true;
}

/** A released milestone's reported inspection is over: its order closes. Best effort: the release has happened. */
async function closeInspectionOnRelease(dealId: string, seq: number): Promise<void> {
  for (const o of (await inspectionStore.ordersOf(dealId, seq)).filter((x) => x.status === 'REPORTED')) {
    await inspections.closeOrder(inspectionCtx, o.id, 'system', 'RELEASED')
      .catch((e: any) => app.log.warn({ dealId, orderId: o.id, err: e?.message }, 'inspection order not closed after release'));
  }
}
```

In the sign route, before:
```ts
  const action = parseAction(String(raw));
  if (!action) return reply.code(400).send({ error: `unknown step ${raw}` });
```
After:
```ts
  const action = parseAction(String(raw));
  if (!action) return reply.code(400).send({ error: `unknown step ${raw}` });
  // Nothing is signed for a release the milestone's inspection has not cleared.
  if (action.kind === 'release' && await inspectionBlocksRelease(reply, id, action.seq)) return;
```

In `app.post('/v1/deals/:id/milestones/:seq/release/propose'`, before:
```ts
  if (m.state !== 'ACCEPTED' && m.state !== 'DISPUTED') {
    return reply.code(409).send({ error: `milestone is ${m.state}, must be ACCEPTED or DISPUTED` });
  }
  const dealForApproval = await repo.get(id);
```
After:
```ts
  if (m.state !== 'ACCEPTED' && m.state !== 'DISPUTED') {
    return reply.code(409).send({ error: `milestone is ${m.state}, must be ACCEPTED or DISPUTED` });
  }
  if (await inspectionBlocksRelease(reply, id, m.seq)) return;
  const dealForApproval = await repo.get(id);
```

In `app.post('/v1/deals/:id/milestones/:seq/release/cosign'`, before:
```ts
  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });

  const dealForApproval = await repo.get(id);
```
After:
```ts
  const m = await repo.getMilestone(id, Number(seq));
  if (!m) return reply.code(404).send({ error: 'milestone not found' });
  if (await inspectionBlocksRelease(reply, id, m.seq)) return;

  const dealForApproval = await repo.get(id);
```

Further down the same handler, before:
```ts
  await repo.setMilestoneState(m.id, { state: 'RELEASED', txHash, releasedAt: new Date() });
  await repo.markMilestoneProposalExecuted(id, m.id, txHash);
```
After:
```ts
  await repo.setMilestoneState(m.id, { state: 'RELEASED', txHash, releasedAt: new Date() });
  await repo.markMilestoneProposalExecuted(id, m.id, txHash);
  await closeInspectionOnRelease(id, m.seq);
```

- [ ] **Step 6: Retire the in-house inspector flow**

The seller alone claims a milestone. Before:
```ts
// seller (or assigned inspector) claims a milestone as delivered
```
After:
```ts
// the seller claims a milestone as delivered (the in-house inspector who could too is retired)
```
Before:
```ts
  const isSeller = u.role === 'CUSTOMER' && u.party === 'SELLER' && u.userId === deal.sellerId;
  const isInspector = u.role === 'CUSTOMER' && u.party === 'INSPECTOR' && u.userId === deal.inspectorId;
  if (!isSeller && !isInspector) {
    return reply.code(403).send({ error: 'only the seller or assigned inspector can claim' });
  }
```
After:
```ts
  const isSeller = u.role === 'CUSTOMER' && u.party === 'SELLER' && u.userId === deal.sellerId;
  if (!isSeller) {
    return reply.code(403).send({ error: 'only the seller can claim a milestone as delivered' });
  }
```

No more inspector accounts. Before:
```ts
app.post('/v1/admin/people', { preHandler: requireSettlx }, async (req, reply) => {
  const b = (req.body as any) ?? {};
  if (!['BUYER', 'SELLER', 'INSPECTOR'].includes(b.party)) {
    return reply.code(400).send({ error: 'party must be BUYER, SELLER or INSPECTOR' });
  }
```
After:
```ts
app.post('/v1/admin/people', { preHandler: requireSettlx }, async (req, reply) => {
  const b = (req.body as any) ?? {};
  // No inspector accounts any more: inspections are ordered through Outspection.
  if (!['BUYER', 'SELLER'].includes(b.party)) {
    return reply.code(400).send({ error: 'party must be BUYER or SELLER' });
  }
```
Before:
```ts
// CSV columns: email,name,party,country,homePorts,zones,productTypes,missionFee
// (the last four are optional; homePorts/zones/missionFee only apply to
// party=INSPECTOR, productTypes applies to both INSPECTOR and SELLER; list
// columns are pipe-separated, e.g. "SNDKR|INNML").
```
After:
```ts
// CSV columns: email,name,party,country,productTypes (the last two optional;
// productTypes applies to a SELLER and is pipe-separated, e.g. "AGRI|TEXTILE").
// party is BUYER or SELLER: inspector accounts are no longer created.
```
Before:
```ts
      if (!['BUYER', 'SELLER', 'INSPECTOR'].includes(party)) throw new Error('party must be BUYER, SELLER or INSPECTOR');
```
After:
```ts
      if (!['BUYER', 'SELLER'].includes(party)) throw new Error('party must be BUYER or SELLER');
```

Remove the mission-moving routes, keeping the read-only ones (`/v1/controllers/me`, `/v1/missions/mine`, `/v1/deals/:id/missions`, `/v1/missions/:mid/photos/:photoId`) so existing rows stay readable:

1. Replace the banner, before:
```ts
// ===========================================================================
// CONTROLLERS — physical inspection missions ("contrôleurs")
// ===========================================================================
```
After:
```ts
// ===========================================================================
// CONTROLLERS — the retired in-house inspection missions: existing ones stay readable
// ===========================================================================
```
2. Delete everything from the line `/** Pick the best-ranked controller for a deal and open a mission on a milestone. */` through the `});` that closes `app.get('/v1/deals/:id/controllers/ranking', ...)` (the line just above `// Controller: my profile (rating, trust, ports, fee).`). In its place write:
```ts
// The in-house inspector flow is retired: inspections are ordered through
// Outspection (inspections/routes.ts). Existing missions stay readable below;
// nothing assigns, accepts, reports or pays one any more, and the buyer's
// charge for a mission went with it: an inspection fee is now charged when
// the buyer accepts an offer.
for (const [method, url] of [
  ['POST', '/v1/deals/:id/milestones/:seq/mission/assign'],
  ['GET', '/v1/deals/:id/controllers/ranking'],
  ['POST', '/v1/missions/:mid/decline'],
  ['POST', '/v1/missions/:mid/accept'],
  ['POST', '/v1/missions/:mid/photos'],
  ['POST', '/v1/missions/:mid/submit'],
  ['POST', '/v1/deals/:id/securex/charges/:seq'],
] as const) {
  app.route({
    method, url, preHandler: requireAuth,
    handler: async (_req, reply) => reply.code(410).send({
      error: 'inspections are ordered through Outspection now: the in-house inspector flow is closed',
      code: 'INSPECTOR_FLOW_RETIRED',
    }),
  });
}
```
3. Delete from the line `// Controller declines a mission -> auto-reassign to the next best candidate.` through the `});` that closes `app.post('/v1/missions/:mid/photos', ...)` (the line just above `app.get('/v1/missions/:mid/photos/:photoId'`).
4. Delete from the line `// Submit the control report: checklist must be fully positive + at least one photo.` through the `});` that closes `app.post('/v1/missions/:mid/submit', ...)` (the line just above the `// SIGNING KEYS (PKI registration)` banner).
5. Delete the doc comment that starts `/**\n * The buyer agrees to pay a milestone's inspection fee out of their guaranty` and the whole `app.post('/v1/deals/:id/securex/charges/:seq', ...)` handler through its closing `});` (the line just above `/** 503 with the reason, rather than a crash, when SecureX is not configured. */`).

In `services/deal-engine/src/error-code-coverage.test.ts`, before:
```ts
  RESERVES_PASS_RUNNING:
```
After:
```ts
  INSPECTOR_FLOW_RETIRED:
    'A 410 on the retired in-house inspector routes. The app no longer calls them '
    + '(inspections are ordered through Outspection), so reaching this is a bug report, not a flow.',
  RESERVES_PASS_RUNNING:
```

- [ ] **Step 7: Check that each retired route is registered once, and nothing calls the removed function**

Run: `cd services/deal-engine && grep -n "assignController\|'/v1/missions/:mid/submit'\|'/v1/deals/:id/securex/charges/:seq'\|'/v1/missions/:mid/decline'" src/server.ts`
Expected: only the lines of the retired-routes list (Fastify refuses a route registered twice at start-up, which no unit test would catch).

- [ ] **Step 8: Typecheck and run the whole engine suite**

Run: `cd services/deal-engine && npx tsc --noEmit`
Expected: exits 0.
Run: `cd services/deal-engine && npx jest`
Expected: PASS, including `error-code-coverage.test.ts` (`INSPECTION_SITE_REQUIRED`, `INSPECTION_OUTSTANDING`, `INSPECTION_CONDITIONAL_OPEN`, `INSPECTION_FAILED` come from `release-gate.ts`; `INSPECTOR_FLOW_RETIRED` is message-only) and `step-up-client-coverage.test.ts` (no step-up route was removed).

- [ ] **Step 9: Commit**

```bash
git add services/deal-engine/src/server.ts services/deal-engine/src/error-code-coverage.test.ts
git commit -m "A validated deal opens an inspection order for each inspected milestone instead of assigning an inspector; the seller cannot accept while an inspected milestone lacks its site and window; a milestone's release is neither signed, proposed nor cosigned until its inspection clears it, and its order closes when it is released; milestones are read by the deal's parties only; and the in-house inspector routes answer 410, no inspector account can be created and only the seller claims a milestone, while existing missions stay readable"
```

---

### Task 11a: The buyer tops up the guaranty fund (deal-engine)

The engine side of Task 2a. The buyer signs, with the deal's key, the token permit for exactly the amount and `TopUpBuffer`; the server checks both, records the top-up (its number picks the nonce), brings the buyer's deal address up to the amount the way funding does, and relays both.

A top-up lands at most once. A relay whose outcome is unknown (an error after `permitAndTopUp` was called: a lost confirmation, a timeout) leaves the row `UNCONFIRMED`, never `FAILED`; only one `SIGNED` or `UNCONFIRMED` top-up may exist per deal (a partial unique index), so the buyer cannot start another while it is pending. Retrying it reuses the same row, number and escrow nonce, and the stored signatures while the permit is still good: the settlement first asks the escrow whether that nonce was taken (`nonceUsed`) and, if so, records the top-up `DONE` without moving any money; if not, it relays again with the same nonce, so the escrow's nonce-once rule lets at most one of the two land. Only a top-up that failed before anything was relayed (the deal address short on a public deal, the account short) is `FAILED`, and only then may a new top-up take a new number. Where the money comes from, in order: what the deal address already holds; on a secure deal, the buyer's SecureX account (debited once per top-up, kind `DEAL_TOPUP`); on a deployment with no accounts, devnet test money (refused off the devnet by the Issuer, as for funding). A public deal is topped up only from what its deal address holds: a new deposit cannot be opened for it, because the deposit route serves the funding shortfall only and the public payout pass collects a buyer's deal address once the deal is funded (see the notes at the end).

**Files:**
- Create: `services/deal-engine/drizzle/0038_fund_top_ups.sql`; modify `drizzle/meta/_journal.json`
- Modify: `services/deal-engine/src/db/schema.ts` (new table after `inspectionFiles`; `accountEntries.kind` comment)
- Modify: `services/deal-engine/src/securex/nonces.ts`
- Create: `services/deal-engine/src/securex/top-up.ts`, `services/deal-engine/src/securex/top-up.test.ts`
- Modify: `services/deal-engine/src/securex/settlement.ts` (+ `settlement.test.ts`)
- Modify: `services/deal-engine/src/securex/runtime.ts` (`fundFromAccount` takes a reference)
- Modify: `services/deal-engine/src/accounts/ledger.ts` (`DEAL_TOPUP`)
- Modify: `services/deal-engine/src/deal.repository.ts` (three methods; `eraseDeal`) and `src/deal.repository.erase-inspections.test.ts`
- Modify: `services/deal-engine/src/server.ts` (imports; three routes before the `/** 503 with the reason, rather than a crash, when SecureX is not configured. */` comment)
- Modify: `services/deal-engine/src/accounts/sweep.ts` (+ `sweep.test.ts`): a buyer's deal address is not collected while a top-up of its deal is pending
- Create: `apps/web/src/fund-refusal.ts`

**Interfaces:**
- Consumes: Task 2b `permitAndTopUp`, `topUpBufferPayload`; Task 3 `pgErrorCode`.
- Produces:
  - `NONCE.topUp(n)` = `2000 + n`, `MAX_TOP_UP_SEQ = 998`.
  - `parseTopUpAmount(raw, decimals, cap): { ok: true; value: bigint } | { ok: false; error }`, `permitDeadlineOk(deadline, nowSecs)`, `TOP_UP_PERMIT_SECS`, `topUpPayloads(env, dealRowId, buyer, amount, seq, permitDeadline): Promise<{ permit; topUp }>`, `topUpSignedBy(payloads, { permit, topUp }, buyer): boolean`.
  - `SecurexSettlement.topUp(deal, { seq, amount, permitDeadline, permitSignature, topUpSignature }): Promise<{ txHash: string | null; source: 'DEAL_ADDRESS' | 'ACCOUNT' | 'TEST_MONEY' | 'ALREADY_LANDED' }>`; `SettlementDeps.fundFromAccount(deal, buyerAddress, missing, ref?)`.
  - `DealRepository.hasPendingTopUp(dealId)`, `fundTopUps(dealId)`, `insertFundTopUp({ dealId, seq, amountBase, permitDeadline, permitSignature, topUpSignature })` (null when the number is taken or one is pending), `claimFundTopUpRetry(id, sigs)`, `setFundTopUpResult(id, { status: DONE | UNCONFIRMED | FAILED, txHash?, source?, error? })`.
  - `topUpSlot(rows, askedSeq, amount): { kind: 'new'; seq } | { kind: 'retry'; row } | { kind: 'refused'; code; error }`; `TopUpRelayError` (thrown by `SecurexSettlement.topUp` when the relay itself failed: outcome unknown).
  - HTTP: `GET /v1/deals/:id/securex/top-ups` → `{ left, topUps }`; `GET /v1/deals/:id/securex/top-ups/sign?amount=` (buyer) → `{ seq, amount, permitDeadline, permit, topUp }`; `POST /v1/deals/:id/securex/top-ups` `{ amount, seq, permitDeadline, permitSignature, topUpSignature }` → `{ txHash, seq, left }`. Codes `TOPUP_FUNDS_MISSING`, `TOPUP_STALE`, `TOPUP_PENDING`, `TOPUP_UNCONFIRMED`; audit `FUND_TOPPED_UP`. The list's `amount` is in the token's units (from `amountBase`).
  - Web `fundRefusal(e, t): string | null`.

- [ ] **Step 1: Write the failing tests**

Create `services/deal-engine/src/securex/top-up.test.ts`:

```ts
import { ethers } from 'ethers';
import { MAX_CHARGE_SLOT, MAX_TOP_UP_SEQ, NONCE } from './nonces';
import { parseTopUpAmount, permitDeadlineOk, topUpPayloads, topUpSignedBy, topUpSlot } from './top-up';
import { chainDealId, type SecurexEnv } from './actions';

const escrow = ethers.getAddress('0x' + 'ee'.repeat(20));
const env: SecurexEnv = {
  chainId: 90210n, escrow, decimals: 6, platform: ethers.getAddress('0x' + 'ab'.repeat(20)),
  permitPayload: async (owner, value, deadline) => ({
    domain: { name: 'USDCs', version: '1', chainId: 90210n, verifyingContract: ethers.getAddress('0x' + 'cc'.repeat(20)) },
    types: { Permit: [
      { name: 'owner', type: 'address' }, { name: 'spender', type: 'address' }, { name: 'value', type: 'uint256' },
      { name: 'nonce', type: 'uint256' }, { name: 'deadline', type: 'uint256' },
    ] },
    value: { owner, spender: escrow, value, nonce: 0n, deadline },
  }),
};
const dealRowId = '6d9c2b0e-1c5e-4b8a-9f4e-2f7b5a1d3c90';

describe('the top-up nonce', () => {
  it('is clear of every other action of a deal', () => {
    const others = [NONCE.activate, NONCE.dispute, NONCE.refund, NONCE.destroy.BUYER, NONCE.destroy.SELLER, NONCE.destroy.SETTLX,
      NONCE.release(1), NONCE.release(99), NONCE.charge(99, MAX_CHARGE_SLOT)];
    const topUps = [0, 1, MAX_TOP_UP_SEQ].map((n) => NONCE.topUp(n));
    expect(Math.max(...others.map(Number))).toBeLessThan(Number(NONCE.topUp(0)));
    expect(new Set([...others, ...topUps].map(String)).size).toBe(others.length + topUps.length);
    expect(NONCE.topUp(MAX_TOP_UP_SEQ)).toBeLessThan(3000n);
  });
});

describe('the amount', () => {
  const cap = 1_000_000_000n;
  it("reads a decimal in the token's units", () => {
    expect(parseTopUpAmount('12.5', 6, cap)).toEqual({ ok: true, value: 12_500_000n });
    expect(parseTopUpAmount(3, 6, cap)).toEqual({ ok: true, value: 3_000_000n });
  });
  it.each(['0', '-1', 'ten', '1.1234567', '1000.000001', ''])('refuses %p', (raw) => {
    expect(parseTopUpAmount(raw, 6, cap).ok).toBe(false);
  });
});

describe('the permit deadline', () => {
  it('is between two minutes and two hours away', () => {
    expect(permitDeadlineOk(1000 + 3600, 1000)).toBe(true);
    expect(permitDeadlineOk(1000 + 60, 1000)).toBe(false);
    expect(permitDeadlineOk(1000 + 3 * 3600, 1000)).toBe(false);
    expect(permitDeadlineOk(1000.5 + 3600, 1000)).toBe(false);
  });
});

describe('the two messages', () => {
  const buyer = ethers.Wallet.createRandom();

  it("bind the deal, the amount and the top-up's nonce", async () => {
    const p = await topUpPayloads(env, dealRowId, buyer.address, 5_000_000n, 3, 9_999n);
    expect(p.topUp.value).toEqual({ dealId: chainDealId(dealRowId), amount: 5_000_000n, nonce: NONCE.topUp(3) });
    expect(p.permit.value).toMatchObject({ owner: buyer.address, value: 5_000_000n, deadline: 9_999n });
  });

  it('are taken only when the buyer signed both, for this amount', async () => {
    const p = await topUpPayloads(env, dealRowId, buyer.address, 5_000_000n, 0, 9_999n);
    const permit = await buyer.signTypedData(p.permit.domain, p.permit.types as any, p.permit.value);
    const topUp = await buyer.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value);
    expect(topUpSignedBy(p, { permit, topUp }, buyer.address)).toBe(true);
    const other = await topUpPayloads(env, dealRowId, buyer.address, 6_000_000n, 0, 9_999n);
    expect(topUpSignedBy(other, { permit, topUp }, buyer.address)).toBe(false);
    const stranger = ethers.Wallet.createRandom();
    const strangers = await stranger.signTypedData(p.topUp.domain, p.topUp.types as any, p.topUp.value);
    expect(topUpSignedBy(p, { permit, topUp: strangers }, buyer.address)).toBe(false);
    expect(topUpSignedBy(p, { permit, topUp: undefined }, buyer.address)).toBe(false);
  });

  it('refuse a top-up number past the nonce range', async () => {
    await expect(topUpPayloads(env, dealRowId, buyer.address, 1n, MAX_TOP_UP_SEQ + 1, 9_999n)).rejects.toThrow(/out of range/);
  });
});

describe('which number a top-up takes', () => {
  const row = (seq: number, status: string, amountBase = '50000000') => ({ id: `t${seq}`, seq, status, amountBase });

  it('takes the next number when nothing is pending, failed and done top-ups included', () => {
    expect(topUpSlot([row(0, 'DONE'), row(1, 'FAILED')], null, 7n)).toEqual({ kind: 'new', seq: 2 });
    expect(topUpSlot([], 0, 7n)).toEqual({ kind: 'new', seq: 0 });
    expect(topUpSlot([row(0, 'DONE')], 0, 7n)).toMatchObject({ kind: 'refused', code: 'TOPUP_STALE' });
  });

  it('retries an unconfirmed top-up under its own number, for its own amount only', () => {
    const pending = row(1, 'UNCONFIRMED');
    expect(topUpSlot([row(0, 'DONE'), pending], null, 50_000_000n)).toEqual({ kind: 'retry', row: pending });
    expect(topUpSlot([row(0, 'DONE'), pending], 1, 50_000_000n)).toEqual({ kind: 'retry', row: pending });
    expect(topUpSlot([row(0, 'DONE'), pending], null, 60_000_000n)).toMatchObject({ kind: 'refused', code: 'TOPUP_PENDING' });
    expect(topUpSlot([row(0, 'DONE'), pending], 2, 50_000_000n)).toMatchObject({ kind: 'refused', code: 'TOPUP_STALE' });
  });

  it('refuses any top-up while one is being relayed', () => {
    expect(topUpSlot([row(0, 'SIGNED')], 0, 50_000_000n)).toMatchObject({ kind: 'refused', code: 'TOPUP_PENDING' });
  });
});
```

In `services/deal-engine/src/securex/settlement.test.ts`:

Before:
```ts
import { SecurexSettlement, type SettlementDeps, type SettlementDeal } from './settlement';
```
After:
```ts
import { DepositPendingError, SecurexSettlement, TopUpRelayError, type SettlementDeps, type SettlementDeal } from './settlement';
```

Before:
```ts
    chargeBuffer: async (...a: any[]) => { calls.push(['chargeBuffer', ...a]); return { txHash: '0xb' }; },
```
After:
```ts
    chargeBuffer: async (...a: any[]) => { calls.push(['chargeBuffer', ...a]); return { txHash: '0xb' }; },
    permitAndTopUp: async (...a: any[]) => { calls.push(['permitAndTopUp', ...a]); return { txHash: '0xt' }; },
    nonceUsed: async () => false,
```

Before:
```ts
describe('refunding and closing', () => {
```
After (insert above it):
```ts
describe('topping the fund up', () => {
  const t = { seq: 2, amount: 50_000_000n, permitDeadline: 9_999n, permitSignature: '0xp', topUpSignature: '0xs' };
  const live = { ...deal, escrowContractId: chainDealId(deal.id) };

  it('relays the permit and the top-up, paid from what the deal address holds', async () => {
    const { s, calls } = harness({}, 'Active', 60_000_000n);
    expect(await s.topUp(live, t)).toEqual({ txHash: '0xt', source: 'DEAL_ADDRESS' });
    const [, dealId, owner, amount, deadline, permitSig, nonce, sig] = calls.find((c) => c[0] === 'permitAndTopUp')!;
    expect([dealId, owner, amount, deadline, permitSig, nonce, sig])
      .toEqual([live.escrowContractId, buyerKey.address, 50_000_000n, 9_999n, '0xp', NONCE.topUp(2), '0xs']);
    expect(calls.some((c) => c[0] === 'devnetIssue')).toBe(false);
  });

  it("brings what is missing from the buyer's account on a secure deal, under the top-up's own reference", async () => {
    const fromAccount = jest.fn(async () => undefined);
    const { s } = harness({ fundFromAccount: fromAccount }, 'Active', 10_000_000n);
    expect((await s.topUp(live, t)).source).toBe('ACCOUNT');
    expect(fromAccount).toHaveBeenCalledWith(live, buyerKey.address, 40_000_000n, `topup:${deal.id}:2`);
  });

  it('uses test money on the devnet when there are no accounts', async () => {
    const { s, calls } = harness({}, 'Active', 0n);
    expect((await s.topUp(live, t)).source).toBe('TEST_MONEY');
    const [, to, amount] = calls.find((c) => c[0] === 'devnetIssue')!;
    expect([to, amount]).toEqual([buyerKey.address, 50_000_000n]);
  });

  it('tops a public deal up only from what its deal address holds', async () => {
    const { s, calls } = harness({}, 'Active', 10_000_000n);
    await expect(s.topUp({ ...live, privacy: 'PUBLIC' }, t)).rejects.toBeInstanceOf(DepositPendingError);
    expect(calls.some((c) => c[0] === 'permitAndTopUp')).toBe(false);
  });

  // The confirmation of the first relay is lost: the escrow may or may not have
  // taken it. The retry asks the escrow, and relays again only under the SAME
  // nonce, so the nonce-once rule lets at most one of the two land.
  it('retries a top-up whose confirmation was lost under the same nonce', async () => {
    const { s, calls } = harness({}, 'Active', 60_000_000n);
    const sx = (s as any).d.sx;
    sx.permitAndTopUp = async (...a: any[]) => { calls.push(['permitAndTopUp', ...a]); throw new Error('no receipt within 40s'); };
    await expect(s.topUp(live, t)).rejects.toBeInstanceOf(TopUpRelayError);
    sx.permitAndTopUp = async (...a: any[]) => { calls.push(['permitAndTopUp', ...a]); return { txHash: '0xt2' }; };
    expect(await s.topUp(live, t)).toEqual({ txHash: '0xt2', source: 'DEAL_ADDRESS' });
    const nonces = calls.filter((c) => c[0] === 'permitAndTopUp').map((c) => c[6]);
    expect(nonces).toEqual([NONCE.topUp(2), NONCE.topUp(2)]);
  });

  it('moves nothing and relays nothing when the escrow already took the nonce', async () => {
    const fromAccount = jest.fn(async () => undefined);
    const { s, calls } = harness({ fundFromAccount: fromAccount }, 'Active', 0n);
    (s as any).d.sx.nonceUsed = async (_d: string, nonce: bigint) => nonce === NONCE.topUp(2);
    expect(await s.topUp(live, t)).toEqual({ txHash: null, source: 'ALREADY_LANDED' });
    expect(fromAccount).not.toHaveBeenCalled();
    expect(calls.some((c) => c[0] === 'permitAndTopUp' || c[0] === 'devnetIssue')).toBe(false);
  });

  it('says a failure before anything was relayed is not a relay error', async () => {
    const { s } = harness({}, 'Active', 0n);
    await expect(s.topUp({ ...live, privacy: 'PUBLIC' }, t)).rejects.not.toBeInstanceOf(TopUpRelayError);
  });
});

describe('refunding and closing', () => {
```

In `services/deal-engine/src/accounts/sweep.test.ts`, before:
```ts
const audits: Array<{ type: string; payload: any }> = [];
const publicRefs = new Set<string>();
```
After:
```ts
const audits: Array<{ type: string; payload: any }> = [];
const publicRefs = new Set<string>();
const pendingTopUps = new Set<string>();
```
Before:
```ts
    recordAudit: async (_d: string, _a: string, type: string, payload: unknown) => { audits.push({ type, payload }); },
  } as any;
```
After:
```ts
    recordAudit: async (_d: string, _a: string, type: string, payload: unknown) => { audits.push({ type, payload }); },
    hasPendingTopUp: async (dealId: string) => pendingTopUps.has(dealId),
  } as any;
```
Before:
```ts
beforeEach(() => { collected.length = 0; credits.length = 0; transfers.clear(); balances.clear(); audits.length = 0; publicRefs.clear(); });
```
After:
```ts
beforeEach(() => { collected.length = 0; credits.length = 0; transfers.clear(); balances.clear(); audits.length = 0; publicRefs.clear(); pendingTopUps.clear(); });
```
Before:
```ts
  it('never sweeps a key that belongs to neither party of the deal', async () => {
```
After (insert above it):
```ts
  // The money on the address is the top-up's: collected now, a retry under the
  // same debit reference would not debit again and SettlX would pay it.
  it("leaves a buyer's deal address alone while a top-up of the deal is pending, and sweeps it after", async () => {
    balances.set('0xSecureBuyer', 500n);
    pendingTopUps.add('sec');
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer')]), 6, () => {});
    expect(collected).toEqual([]);
    pendingTopUps.clear();
    await accountsTick(repo([key('sec', 'SECURE', '0xSecureBuyer', 'u-buyer')]), 6, () => {});
    expect(collected).toEqual([{ from: '0xSecureBuyer', amount: 500n }]);
  });

  it('never sweeps a key that belongs to neither party of the deal', async () => {
```

In `services/deal-engine/src/deal.repository.erase-inspections.test.ts`, before:
```ts
  expect(blobs).toEqual(['file:lc-1', 'file:insp-1', 'file:insp-2']);
});
```
After:
```ts
  expect(blobs).toEqual(['file:lc-1', 'file:insp-1', 'file:insp-2']);
  // Its guaranty-fund top-ups are its history too.
  expect(deleted).toContain('fundTopUps');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `cd services/deal-engine && npx jest src/securex/top-up.test.ts src/securex/settlement.test.ts src/deal.repository.erase-inspections.test.ts src/accounts/sweep.test.ts`
Expected: FAIL (`./top-up` missing, `NONCE.topUp` and `s.topUp` undefined, `fundTopUps` never deleted, the buyer's address collected while a top-up is pending).

- [ ] **Step 3: Nonces, the top-up module and the settlement**

`services/deal-engine/src/securex/nonces.ts`, before:
```ts
  // One "share destroyed" attestation per holder once the deal is closed.
  destroy: { BUYER: 701n, SELLER: 702n, SETTLX: 703n },
} as const;
```
After:
```ts
  // One "share destroyed" attestation per holder once the deal is closed.
  destroy: { BUYER: 701n, SELLER: 702n, SETTLX: 703n },
  // The buyer's top-ups of the guaranty fund, numbered from 0 per deal
  // (securex/top-up.ts): above every charge, which stop at 1899.
  topUp: (n: number): bigint => 2000n + BigInt(n),
} as const;
```
and at the end of the file:
```ts

/** The last top-up number: top-up nonces stay below 3000. */
export const MAX_TOP_UP_SEQ = 998;
```

Create `services/deal-engine/src/securex/top-up.ts`:

```ts
import { ethers } from 'ethers';
import { topUpBufferPayload, type TypedPayload } from '@settlx/securex';
import { chainDealId, type SecurexEnv } from './actions';
import { MAX_TOP_UP_SEQ, NONCE } from './nonces';
import { verifyPartySignature } from './seats';

/**
 * A buyer adding to a live SecureX deal's guaranty fund
 * (DealEscrow.topUpBuffer), so a cost above what the fund has left -- an
 * inspection offer, typically -- can still be paid. The buyer signs two
 * messages with the deal's key: the token permit for exactly the amount,
 * which lets the escrow pull it, and TopUpBuffer, which binds this deal,
 * this amount and this top-up's nonce. Both are built here, from the deal as
 * stored, and checked here before anything is relayed.
 */

export type TopUpAmount = { ok: true; value: bigint } | { ok: false; error: string };

/** An amount in the fund's token: above zero and at most `cap`, the deal's price -- more is a slip of the finger, not a fund. */
export function parseTopUpAmount(raw: unknown, decimals: number, cap: bigint): TopUpAmount {
  const s = typeof raw === 'string' ? raw.trim() : typeof raw === 'number' ? String(raw) : '';
  if (!/^\d{1,14}(\.\d{1,6})?$/.test(s)) return { ok: false, error: 'the amount is a number with at most six decimals' };
  let v: bigint;
  try { v = ethers.parseUnits(s, decimals); } catch { return { ok: false, error: `the amount has more decimals than the token's ${decimals}` }; }
  if (v <= 0n) return { ok: false, error: 'the amount must be more than zero' };
  if (v > cap) return { ok: false, error: `a top-up is at most the deal's price, ${ethers.formatUnits(cap, decimals)}` };
  return { ok: true, value: v };
}

/** How long the permit handed out for signing runs: the relay uses it at once. */
export const TOP_UP_PERMIT_SECS = 3600;

/** A permit good long enough to be relayed, and not for long after (as the funding permit, securex/approvals.ts). */
export function permitDeadlineOk(deadline: number, nowSecs: number): boolean {
  return Number.isInteger(deadline) && deadline >= nowSecs + 120 && deadline <= nowSecs + 2 * 3600;
}

export interface TopUpPayloads { permit: TypedPayload; topUp: TypedPayload }

/** The two messages; the same function builds them to sign and to check, so both sides hash the same bytes. */
export async function topUpPayloads(
  env: SecurexEnv, dealRowId: string, buyer: string, amount: bigint, seq: number, permitDeadline: bigint,
): Promise<TopUpPayloads> {
  if (!Number.isInteger(seq) || seq < 0 || seq > MAX_TOP_UP_SEQ) throw new Error(`top-up ${seq} is out of range`);
  return {
    permit: await env.permitPayload(buyer, amount, permitDeadline),
    topUp: topUpBufferPayload(env.chainId, env.escrow, chainDealId(dealRowId), amount, NONCE.topUp(seq)),
  };
}

export interface TopUpRow { id: string; seq: number; status: string; amountBase: string }
export type TopUpSlot =
  | { kind: 'new'; seq: number }
  | { kind: 'retry'; row: TopUpRow }
  | { kind: 'refused'; code: 'TOPUP_PENDING' | 'TOPUP_STALE'; error: string };

/**
 * Which number a top-up takes. A pending top-up (SIGNED: being relayed;
 * UNCONFIRMED: relayed, outcome unknown) is the only one the buyer may send:
 * an UNCONFIRMED one is retried under its own number and nonce, for its own
 * amount, so it lands at most once. With nothing pending the next number is
 * the count of earlier top-ups: a DONE or proven-FAILED one keeps its number.
 * `askedSeq` is the number the buyer signed for, null when only asking.
 */
export function topUpSlot(rows: readonly TopUpRow[], askedSeq: number | null, amount: bigint): TopUpSlot {
  const pending = rows.find((r) => r.status === 'SIGNED' || r.status === 'UNCONFIRMED');
  if (pending) {
    if (pending.status === 'SIGNED') {
      return { kind: 'refused', code: 'TOPUP_PENDING', error: 'a top-up of this deal is being sent now: wait for it' };
    }
    if (BigInt(pending.amountBase) !== amount) {
      return { kind: 'refused', code: 'TOPUP_PENDING', error: 'a top-up of this deal is waiting for its confirmation: retry that one, for its amount, first' };
    }
    if (askedSeq !== null && askedSeq !== pending.seq) {
      return { kind: 'refused', code: 'TOPUP_STALE', error: 'this top-up was signed for another number: sign again' };
    }
    return { kind: 'retry', row: pending };
  }
  const seq = rows.length;
  if (askedSeq !== null && askedSeq !== seq) return { kind: 'refused', code: 'TOPUP_STALE', error: 'another top-up came first: sign again' };
  return { kind: 'new', seq };
}

/** Both messages signed by the buyer's deal key: a wrong one is refused now rather than reverting on chain later. */
export function topUpSignedBy(p: TopUpPayloads, sigs: { permit: unknown; topUp: unknown }, buyer: string): boolean {
  return typeof sigs.permit === 'string' && typeof sigs.topUp === 'string'
    && verifyPartySignature(p.permit, sigs.permit, buyer) && verifyPartySignature(p.topUp, sigs.topUp, buyer);
}
```

`services/deal-engine/src/securex/settlement.ts`:

Before:
```ts
  sx: Pick<Securex, 'createDeal' | 'permitAndFund' | 'activateDeal' | 'releaseTo' | 'chargeBuffer' | 'refundDeal' | 'readDeal' | 'devnetIssue' | 'tokenBalance'>;
```
After:
```ts
  sx: Pick<Securex, 'createDeal' | 'permitAndFund' | 'activateDeal' | 'releaseTo' | 'chargeBuffer' | 'permitAndTopUp' | 'nonceUsed' | 'refundDeal' | 'readDeal' | 'devnetIssue' | 'tokenBalance'>;
```

Before:
```ts
  /**
   * Fund the buyer's deal address from their SecureX account: debit the
   * account once for this deal, then pay `missing` from the platform's hot
   * wallet. Throws AccountShortError when the account cannot cover it. When
   * set, it is the only way a secure deal is topped up: no test money ever
   * goes straight to its deal address. Never called for a public deal, which
   * waits for its own deposit (DepositPendingError).
   */
  fundFromAccount?: (deal: SettlementDeal, buyerAddress: string, missing: bigint) => Promise<void>;
```
After:
```ts
  /**
   * Fund the buyer's deal address from their SecureX account: debit the
   * account once per `ref` (the deal for its funding, a top-up's own
   * reference for a guaranty-fund top-up), then pay `missing` from the
   * platform's hot wallet. Throws AccountShortError when the account cannot
   * cover it. When set, it is the only way a secure deal's address is brought
   * up: no test money ever goes straight to it. Never called for a public
   * deal, which waits for its own deposit (DepositPendingError).
   */
  fundFromAccount?: (deal: SettlementDeal, buyerAddress: string, missing: bigint, ref?: string) => Promise<void>;
```

Before:
```ts
export class SecurexSettlement {
  constructor(private readonly d: SettlementDeps) {}
```
After:
```ts
/** A top-up's relay failed after it was handed to the chain: whether it landed is unknown until the escrow's nonce is read. */
export class TopUpRelayError extends Error {
  readonly relayError: unknown;
  constructor(relayError: unknown) {
    super(`the top-up was sent but not confirmed: ${(relayError as Error)?.message ?? String(relayError)}`);
    this.name = 'TopUpRelayError';
    this.relayError = relayError;
  }
}

export class SecurexSettlement {
  constructor(private readonly d: SettlementDeps) {}
```

Before:
```ts
  async refund(deal: SettlementDeal, approvers: string[]): Promise<{ txHash: string; refunded: string }> {
```
After (insert the method above it):
```ts
  /**
   * Add to a live deal's guaranty fund, on the buyer's two signatures for
   * top-up `seq` (securex/top-up.ts). The buyer's deal address pays, brought
   * up to the amount as funding brings it: from the buyer's SecureX account on
   * a secure deal, with test money on a deployment without accounts (the
   * devnet). A public deal pays only from what its deal address already holds.
   *
   * Safe to call again for the same `seq` after a relay whose outcome is
   * unknown: if the escrow took the nonce the top-up landed and nothing more
   * moves; if not, it is relayed under the same nonce, so at most one lands.
   * The account debit and the test money are keyed by `seq` too.
   */
  async topUp(deal: SettlementDeal, t: {
    seq: number; amount: bigint; permitDeadline: bigint; permitSignature: string; topUpSignature: string;
  }): Promise<{ txHash: string | null; source: 'DEAL_ADDRESS' | 'ACCOUNT' | 'TEST_MONEY' | 'ALREADY_LANDED' }> {
    if (!deal.escrowContractId) throw new Error('escrow not provisioned');
    const nonce = NONCE.topUp(t.seq);
    if (await this.d.sx.nonceUsed(deal.escrowContractId, nonce)) return { txHash: null, source: 'ALREADY_LANDED' };
    const { buyer } = await this.parties(deal);
    if (!buyer) throw new Error('the buyer has not registered a key for this deal');
    const env = await this.d.env();
    const have = await this.d.sx.tokenBalance(buyer);
    let source: 'DEAL_ADDRESS' | 'ACCOUNT' | 'TEST_MONEY' = 'DEAL_ADDRESS';
    if (have < t.amount) {
      const missing = t.amount - have;
      if (!accountMayFund(deal)) throw new DepositPendingError(missing, env.decimals);
      if (this.d.fundFromAccount) {
        await this.d.fundFromAccount(deal, buyer, missing, `topup:${deal.id}:${t.seq}`);
        source = 'ACCOUNT';
      } else {
        if (await this.d.depositOpened?.(deal.id)) throw new DepositPendingError(missing, env.decimals);
        await this.d.sx.devnetIssue(buyer, missing, ethers.id(`settlx-test-topup:${deal.id}:${t.seq}`));
        source = 'TEST_MONEY';
      }
    }
    try {
      const { txHash } = await this.d.sx.permitAndTopUp(
        deal.escrowContractId, buyer, t.amount, t.permitDeadline, t.permitSignature, nonce, t.topUpSignature,
      );
      return { txHash, source };
    } catch (e) {
      // Sent, or perhaps sent: the escrow may have taken it. Never "failed" --
      // the caller keeps the top-up pending and retries it under this nonce.
      throw new TopUpRelayError(e);
    }
  }

  async refund(deal: SettlementDeal, approvers: string[]): Promise<{ txHash: string; refunded: string }> {
```

`services/deal-engine/src/securex/runtime.ts`, before:
```ts
    fundFromAccount: !token && hotWallet() ? async (deal, buyerAddress, missing) => {
      const hw = hotWallet()!;
      const env = await securexEnv();
      if (!deal.buyerId) throw new Error('the deal has no buyer');
      // Debited once per deal (the ref is the deal); a retry after a crash
      // finds the debit done and only completes the transfer.
      await debit({ userId: deal.buyerId, kind: 'DEAL_FUND', amount: ethers.formatUnits(missing, env.decimals), ref: deal.id, dealId: deal.id });
```
After:
```ts
    fundFromAccount: !token && hotWallet() ? async (deal, buyerAddress, missing, ref = deal.id) => {
      const hw = hotWallet()!;
      const env = await securexEnv();
      if (!deal.buyerId) throw new Error('the deal has no buyer');
      // Debited once per reference -- the deal for its funding, the top-up's
      // own for a guaranty-fund top-up -- so a retry after a crash finds the
      // debit done and only completes the transfer.
      await debit({
        userId: deal.buyerId, kind: ref === deal.id ? 'DEAL_FUND' : 'DEAL_TOPUP',
        amount: ethers.formatUnits(missing, env.decimals), ref, dealId: deal.id,
      });
```

`services/deal-engine/src/accounts/ledger.ts`, before:
```ts
export type EntryKind = 'DEPOSIT' | 'DEAL_FUND' | 'DEAL_RETURN' | 'WITHDRAW' | 'WITHDRAW_REVERSED' | 'DEVNET_TOPUP';
```
After:
```ts
export type EntryKind = 'DEPOSIT' | 'DEAL_FUND' | 'DEAL_TOPUP' | 'DEAL_RETURN' | 'WITHDRAW' | 'WITHDRAW_REVERSED' | 'DEVNET_TOPUP';
```

- [ ] **Step 4: Run the tests to verify they pass (except the erase test, which needs the table)**

Run: `cd services/deal-engine && npx jest src/securex/top-up.test.ts src/securex/settlement.test.ts src/securex/actions.test.ts`
Expected: PASS.

- [ ] **Step 5: The table, the repository and the routes**

Create `services/deal-engine/drizzle/0038_fund_top_ups.sql`:

```sql
-- A buyer adding to a live SecureX deal's guaranty fund (securex/top-up.ts, DealEscrow.topUpBuffer). One row per
-- top-up: its seq picks the TopUpBuffer nonce (2000 + seq), kept across retries so the escrow's nonce-once rule lets it
-- land at most once. SIGNED while relaying; DONE; UNCONFIRMED when the relay's outcome is unknown (retried under the
-- same seq); FAILED only when nothing was relayed. At most one SIGNED or UNCONFIRMED per deal. The signatures are kept
-- for a retry while the permit is still good; they are on chain once relayed, so nothing here is sealed.
CREATE TABLE fund_top_ups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  seq integer NOT NULL,
  amount_base text NOT NULL,
  status text NOT NULL DEFAULT 'SIGNED',
  source text,
  permit_deadline bigint NOT NULL,
  permit_signature text NOT NULL,
  top_up_signature text NOT NULL,
  tx_hash text,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fund_top_ups_deal_seq_unique UNIQUE (deal_id, seq)
);
--> statement-breakpoint
CREATE UNIQUE INDEX fund_top_ups_pending_uniq ON fund_top_ups (deal_id) WHERE status IN ('SIGNED', 'UNCONFIRMED');
```

In `services/deal-engine/drizzle/meta/_journal.json`, before:
```json
      "tag": "0037_inspection_orders",
      "breakpoints": true
    }
  ]
```
After:
```json
      "tag": "0037_inspection_orders",
      "breakpoints": true
    },
    {
      "idx": 38,
      "version": "7",
      "when": 1793610000000,
      "tag": "0038_fund_top_ups",
      "breakpoints": true
    }
  ]
```

In `services/deal-engine/src/db/schema.ts`, add `bigint` to the `drizzle-orm/pg-core` import on line 1, then after the closing `}));` of `inspectionFiles`, insert:

```ts

// A buyer adding to a live SecureX deal's guaranty fund (securex/top-up.ts).
// `seq` picks the TopUpBuffer nonce (securex/nonces.ts NONCE.topUp) and is
// kept across retries, so a top-up lands at most once (drizzle/0038).
export const fundTopUps = pgTable('fund_top_ups', {
  id: uuid('id').primaryKey().defaultRandom(),
  dealId: uuid('deal_id').notNull(),
  seq: integer('seq').notNull(),
  amountBase: text('amount_base').notNull(),               // the token's base units
  status: text('status').notNull().default('SIGNED'),       // SIGNED | DONE | UNCONFIRMED | FAILED
  source: text('source'),                                    // DEAL_ADDRESS | ACCOUNT | TEST_MONEY | ALREADY_LANDED
  permitDeadline: bigint('permit_deadline', { mode: 'number' }).notNull(),
  permitSignature: text('permit_signature').notNull(),
  topUpSignature: text('top_up_signature').notNull(),
  txHash: text('tx_hash'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
}, (t) => ({
  seqUniq: unique('fund_top_ups_deal_seq_unique').on(t.dealId, t.seq),
  onePending: uniqueIndex('fund_top_ups_pending_uniq').on(t.dealId).where(sql`status in ('SIGNED', 'UNCONFIRMED')`),
}));
```

and before:
```ts
  /** DEPOSIT, DEAL_FUND, DEAL_RETURN, WITHDRAW, WITHDRAW_REVERSED, DEVNET_TOPUP. */
```
After:
```ts
  /** DEPOSIT, DEAL_FUND, DEAL_TOPUP, DEAL_RETURN, WITHDRAW, WITHDRAW_REVERSED, DEVNET_TOPUP. */
```

In `services/deal-engine/src/deal.repository.ts`, before:
```ts
  /** The signatures given for one step of a deal, by party. */
```
After (insert the three methods above it):
```ts
  /** A deal's guaranty-fund top-ups, oldest first (securex/top-up.ts): their count is the next top-up's number. */
  async fundTopUps(dealId: string) {
    return db.select().from(schema.fundTopUps).where(eq(schema.fundTopUps.dealId, dealId)).orderBy(asc(schema.fundTopUps.seq));
  }

  /** Null when another top-up took this number first, or one is already pending: the unique indexes decide. */
  async insertFundTopUp(i: {
    dealId: string; seq: number; amountBase: string; permitDeadline: number; permitSignature: string; topUpSignature: string;
  }) {
    try {
      const [row] = await db.insert(schema.fundTopUps).values(i).returning();
      return row;
    } catch (e) {
      if (pgErrorCode(e) === '23505') return null;
      throw e;
    }
  }

  /**
   * Claim an UNCONFIRMED top-up for a retry, under the same number and nonce,
   * with the signatures the retry carries. Null when another retry claimed it
   * first: two retries never relay at once.
   */
  async claimFundTopUpRetry(id: string, sigs: { permitDeadline: number; permitSignature: string; topUpSignature: string }) {
    const [row] = await db.update(schema.fundTopUps).set({ ...sigs, status: 'SIGNED', error: null, updatedAt: new Date() })
      .where(and(eq(schema.fundTopUps.id, id), eq(schema.fundTopUps.status, 'UNCONFIRMED')))
      .returning();
    return row ?? null;
  }

  /** A top-up of this deal is being sent or awaits its retry: the account sweep leaves the buyer's address alone (accounts/sweep.ts). */
  async hasPendingTopUp(dealId: string): Promise<boolean> {
    const [row] = await db.select({ id: schema.fundTopUps.id }).from(schema.fundTopUps)
      .where(and(eq(schema.fundTopUps.dealId, dealId), inArray(schema.fundTopUps.status, ['SIGNED', 'UNCONFIRMED']))).limit(1);
    return !!row;
  }

  async setFundTopUpResult(id: string, r: {
    status: 'DONE' | 'UNCONFIRMED' | 'FAILED'; txHash?: string | null; source?: string; error?: string;
  }) {
    await db.update(schema.fundTopUps).set({
      status: r.status, txHash: r.txHash ?? null, source: r.source ?? null, error: r.error ?? null, updatedAt: new Date(),
    }).where(eq(schema.fundTopUps.id, id));
  }

  /** The signatures given for one step of a deal, by party. */
```

In `eraseDeal`, before:
```ts
      await tx.delete(schema.inspectionOrders).where(eq(schema.inspectionOrders.dealId, dealId));
```
After:
```ts
      await tx.delete(schema.inspectionOrders).where(eq(schema.inspectionOrders.dealId, dealId));
      await tx.delete(schema.fundTopUps).where(eq(schema.fundTopUps.dealId, dealId));
```

In `services/deal-engine/src/accounts/sweep.ts`, before:
```ts
      const mayCollect = !isBuyer || cancelled || (onChain !== null && onChain !== 'Created' && onChain !== 'None');
```
After:
```ts
      // A top-up being sent, or awaiting its retry, owns what the buyer's address holds (securex/top-up.ts):
      // collected now, the retry would bring it again under the same debit reference and SettlX would pay it.
      // Asked right before collecting, so the window is as small as the sweep can make it.
      const toppingUp = isBuyer && await repo.hasPendingTopUp(k.deal_id);
      const mayCollect = !toppingUp && (!isBuyer || cancelled || (onChain !== null && onChain !== 'Created' && onChain !== 'None'));
```
and in its header comment, before:
```ts
 * A buyer's deal address is only collected from once the escrow has pulled
 * what it needs (or the deal was cancelled before): before that, what is
 * there is the funding the platform just sent. A seller's address only ever
```
After:
```ts
 * A buyer's deal address is only collected from once the escrow has pulled
 * what it needs (or the deal was cancelled before): before that, what is
 * there is the funding the platform just sent. The same holds while a
 * guaranty-fund top-up of the deal is being sent or awaits its retry. A seller's address only ever
```

Create `apps/web/src/fund-refusal.ts`:

```ts
/**
 * Plain words for a refusal of a guaranty-fund top-up, or null when the error
 * is not one of these and its own message should be shown. The deal-engine's
 * top-up routes (server.ts, /v1/deals/:id/securex/top-ups) send each code here.
 */
const FUND_CODES = ['TOPUP_FUNDS_MISSING', 'TOPUP_STALE', 'TOPUP_PENDING', 'TOPUP_UNCONFIRMED'] as const;

export function fundRefusal(e: any, t: (key: string, options?: any) => string): string | null {
  const code = e?.body?.code;
  if (!(FUND_CODES as readonly string[]).includes(code)) return null;
  return t(`topUp.refusal.${code}`, { detail: e?.body?.error ?? '' });
}
```

In `services/deal-engine/src/server.ts`, before:
```ts
import { registerInspectionRoutes } from './inspections/routes';
```
After:
```ts
import { registerInspectionRoutes } from './inspections/routes';
import { DepositPendingError, TopUpRelayError } from './securex/settlement';
import { MAX_TOP_UP_SEQ } from './securex/nonces';
import { TOP_UP_PERMIT_SECS, parseTopUpAmount, permitDeadlineOk, topUpPayloads, topUpSignedBy, topUpSlot } from './securex/top-up';
```

Before:
```ts
/** 503 with the reason, rather than a crash, when SecureX is not configured. */
```
After (insert the routes above it):
```ts
// ===========================================================================
// GUARANTY-FUND TOP-UP: the buyer adds to a live SecureX deal's fund
// (securex/top-up.ts, DealEscrow.topUpBuffer)
// ===========================================================================

/** The deal a top-up names, for its buyer, on SecureX, while its escrow is live; null once it has answered. */
async function topUpDeal(req: any, reply: any): Promise<any | null> {
  const u = req.user;
  const deal = await loadDealForCaller(req, reply, (req.params as any).id);
  if (!deal) return null;
  if (chainOf(deal) !== 'securex' || !deal.escrowContractId) {
    reply.code(404).send({ error: 'this deal does not settle on SecureX' });
    return null;
  }
  if (u.role !== 'CUSTOMER' || u.userId !== deal.buyerId) {
    reply.code(403).send({ error: 'only the buyer adds to their guaranty fund' });
    return null;
  }
  if (deal.state !== 'ACTIVE' && deal.state !== 'DISPUTED') {
    reply.code(409).send({ error: 'the guaranty fund is topped up while the deal is active' });
    return null;
  }
  return deal;
}

/** What is left in a deal's fund, as the escrow says, in the token's units; null when it cannot be read. */
async function fundLeft(deal: any): Promise<string | null> {
  try {
    const { sx, env } = await dealChain(deal);
    const onChain = await sx.readDeal(deal.escrowContractId);
    return ethers.formatUnits(onChain.buffer - onChain.bufferSpent, env.decimals);
  } catch (e: any) {
    app.log.warn({ dealId: deal.id, err: e?.message }, 'could not read the guaranty fund');
    return null;
  }
}

app.get('/v1/deals/:id/securex/top-ups', { preHandler: requireAuth }, async (req, reply) => {
  const deal = await loadDealForCaller(req, reply, (req.params as any).id);
  if (!deal) return;
  if (chainOf(deal) !== 'securex' || !deal.escrowContractId) return reply.send({ left: null, topUps: [] });
  const { env } = await dealChain(deal);
  // The signatures stay on the server: the list says what was added, when, and how it stands.
  const topUps = (await repo.fundTopUps(deal.id)).map((r) => ({
    id: r.id, seq: r.seq, amount: ethers.formatUnits(BigInt(r.amountBase), env.decimals), status: r.status,
    source: r.source, txHash: r.txHash, createdAt: r.createdAt,
  }));
  return reply.send({ left: await fundLeft(deal), topUps });
});

// The two messages the buyer signs for a top-up of `amount`, numbered after the deal's earlier top-ups.
app.get('/v1/deals/:id/securex/top-ups/sign', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const deal = await topUpDeal(req, reply);
  if (!deal) return;
  const own = await dealKeyAddress(u.userId, deal.id);
  if (!own) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  const { env } = await dealChain(deal);
  const amount = parseTopUpAmount((req.query as any)?.amount, env.decimals, displayToBase(String(deal.totalAmount), env.decimals));
  if (!amount.ok) return reply.code(400).send({ error: amount.error });
  // A pending, unconfirmed top-up is signed again under its own number: only that one can be sent now.
  const slot = topUpSlot(await repo.fundTopUps(deal.id), null, amount.value);
  if (slot.kind === 'refused') return reply.code(409).send({ error: slot.error, code: slot.code });
  const seq = slot.kind === 'new' ? slot.seq : slot.row.seq;
  if (seq > MAX_TOP_UP_SEQ) return reply.code(409).send({ error: 'this deal has had as many top-ups as it can take' });
  const permitDeadline = BigInt(Math.floor(Date.now() / 1000) + TOP_UP_PERMIT_SECS);
  const p = await topUpPayloads(env, deal.id, own, amount.value, seq, permitDeadline);
  return reply.send(JSON.parse(JSON.stringify(
    {
      seq, retry: slot.kind === 'retry', amount: ethers.formatUnits(amount.value, env.decimals), permitDeadline,
      permit: p.permit, topUp: p.topUp,
    },
    (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
  )));
});

app.post('/v1/deals/:id/securex/top-ups', { preHandler: requireAuth }, async (req, reply) => {
  const u = (req as any).user;
  const deal = await topUpDeal(req, reply);
  if (!deal) return;
  const b = (req.body as any) ?? {};
  const own = await dealKeyAddress(u.userId, deal.id);
  if (!own) return reply.code(409).send({ error: 'register your key for this deal first', code: 'DEAL_KEY_REQUIRED' });
  const { env, token } = await dealChain(deal);
  const amount = parseTopUpAmount(b.amount, env.decimals, displayToBase(String(deal.totalAmount), env.decimals));
  if (!amount.ok) return reply.code(400).send({ error: amount.error });
  // A new top-up takes the next number; an unconfirmed one is retried under ITS number and
  // nonce, never a new one, so the escrow's nonce-once rule lets it land at most once.
  const askedSeq = Number(b.seq);
  if (!Number.isInteger(askedSeq)) return reply.code(400).send({ error: 'say which top-up number you signed for' });
  const slot = topUpSlot(await repo.fundTopUps(deal.id), askedSeq, amount.value);
  if (slot.kind === 'refused') return reply.code(409).send({ error: slot.error, code: slot.code });
  const seq = slot.kind === 'new' ? slot.seq : slot.row.seq;
  if (seq > MAX_TOP_UP_SEQ) return reply.code(409).send({ error: 'this deal has had as many top-ups as it can take' });
  // A retry may carry no signatures: the stored ones serve while their permit is still good.
  const stored = slot.kind === 'retry' && !b.permitSignature ? slot.row as any : null;
  const sigs = stored
    ? { permitDeadline: Number(stored.permitDeadline), permitSignature: stored.permitSignature, topUpSignature: stored.topUpSignature }
    : { permitDeadline: Number(b.permitDeadline), permitSignature: b.permitSignature, topUpSignature: b.topUpSignature };
  if (!permitDeadlineOk(sigs.permitDeadline, Math.floor(Date.now() / 1000))) {
    return reply.code(400).send({ error: 'the top-up permit has expired or runs too long; sign it again', code: 'SIGNATURE_INVALID' });
  }
  const payloads = await topUpPayloads(env, deal.id, own, amount.value, seq, BigInt(sigs.permitDeadline));
  if (!topUpSignedBy(payloads, { permit: sigs.permitSignature, topUp: sigs.topUpSignature }, own)) {
    return reply.code(400).send({ error: 'those signatures are not from your key for this deal, or not for this top-up', code: 'SIGNATURE_INVALID' });
  }
  const row = slot.kind === 'new'
    ? await repo.insertFundTopUp({ dealId: deal.id, seq, amountBase: amount.value.toString(), ...sigs })
    : await repo.claimFundTopUpRetry(slot.row.id, sigs);
  if (!row) return reply.code(409).send({ error: 'another top-up of this deal is being sent now: wait for it', code: 'TOPUP_PENDING' });
  const shown = ethers.formatUnits(amount.value, env.decimals);
  try {
    const r = await securexSettlement(repo, token).topUp(deal, {
      seq, amount: amount.value, permitDeadline: BigInt(sigs.permitDeadline),
      permitSignature: sigs.permitSignature, topUpSignature: sigs.topUpSignature,
    });
    await repo.setFundTopUpResult(row.id, { status: 'DONE', txHash: r.txHash, source: r.source });
    await repo.recordAudit(deal.id, u.userId, 'FUND_TOPPED_UP', {
      seq, amount: shown, source: r.source, txHash: r.txHash, retried: slot.kind === 'retry',
    });
    return reply.code(201).send({ txHash: r.txHash, seq, left: await fundLeft(deal) });
  } catch (e: any) {
    if (e instanceof TopUpRelayError) {
      // Not FAILED: it may yet land. It stays the deal's one pending top-up until a retry settles it.
      await repo.setFundTopUpResult(row.id, { status: 'UNCONFIRMED', error: e.message });
      return reply.code(502).send({
        error: 'the top-up was sent but not confirmed; it can land only once: retry it, and it will be settled under the same number',
        code: 'TOPUP_UNCONFIRMED',
      });
    }
    // Nothing was relayed: proven failed, so the next top-up may take a new number.
    await repo.setFundTopUpResult(row.id, { status: 'FAILED', error: String(e?.message ?? e) });
    if (e instanceof DepositPendingError) {
      return reply.code(409).send({
        error: `your deal address holds ${ethers.formatUnits(amount.value - e.shortfall, env.decimals)} of the ${ethers.formatUnits(amount.value, env.decimals)} to add`,
        code: 'TOPUP_FUNDS_MISSING',
      });
    }
    if (e instanceof AccountShortError) return reply.code(409).send({ error: e.message, code: 'ACCOUNT_SHORT' });
    throw e;
  }
});

/** 503 with the reason, rather than a crash, when SecureX is not configured. */
```

(`DepositPendingError` exposes `readonly shortfall: bigint`, checked 2026-11-16 at `securex/settlement.ts:57-62`.)

- [ ] **Step 6: Run everything the change touches, and the whole engine suite**

Run: `cd services/deal-engine && npx tsc --noEmit`
Expected: exits 0.
Run: `cd services/deal-engine && npx jest`
Expected: PASS, including the erase test (`fundTopUps` deleted) and `error-code-coverage.test.ts` (`TOPUP_FUNDS_MISSING`, `TOPUP_STALE`, `TOPUP_PENDING` and `TOPUP_UNCONFIRMED` are in `apps/web/src/fund-refusal.ts`, the last two written in `top-up.ts` as a type and in `server.ts` as literals; `DEAL_KEY_REQUIRED`, `SIGNATURE_INVALID`, `ACCOUNT_SHORT` were already handled).
Run: `cd apps/web && npx tsc -b`
Expected: exits 0.

- [ ] **Step 7: Commit**

```bash
git add services/deal-engine/drizzle/0038_fund_top_ups.sql services/deal-engine/drizzle/meta/_journal.json services/deal-engine/src/db/schema.ts services/deal-engine/src/securex/nonces.ts services/deal-engine/src/securex/top-up.ts services/deal-engine/src/securex/top-up.test.ts services/deal-engine/src/securex/settlement.ts services/deal-engine/src/securex/settlement.test.ts services/deal-engine/src/securex/runtime.ts services/deal-engine/src/accounts/ledger.ts services/deal-engine/src/deal.repository.ts services/deal-engine/src/deal.repository.erase-inspections.test.ts services/deal-engine/src/accounts/sweep.ts services/deal-engine/src/accounts/sweep.test.ts services/deal-engine/src/server.ts apps/web/src/fund-refusal.ts
git commit -m "The buyer of a live SecureX deal can add to its guaranty fund by signing a permit for the amount and a TopUpBuffer message with the deal's key; the server checks both, gives each top-up a number and nonce it keeps across retries, allows one pending top-up per deal and settles an unconfirmed one by asking the escrow whether its nonce was taken, so a top-up lands at most once, brings the deal address up from the buyer's account on a secure deal or with test money on the devnet, relays both, records the top-up and audits it, and says what is left in the fund"
```

---

### Task 12: The app's words for inspections, in all five languages

The app has no test runner: every web task is verified by `npx tsc -b`, the production build, and the devnet run (Task 18). This task puts every string the inspection screens use in place first, so the screens that follow only reference keys that exist.

**Files:**
- Modify: `apps/web/src/locales/en.json`, `fr.json`, `zh.json`, `uk.json`, `ru.json`

**Interfaces:**
- Produces: the `inspections` namespace (keys used by Tasks 14-17 and by `inspection-refusal.ts`, the quantity and packing, refund and `topUpFund` keys included; the `topUp` namespace comes with Task 15a), `nav.inspections` (replacing `nav.control`, which nothing will use after Task 17), and an `admin.csvHint` without inspector columns.

- [ ] **Step 1: Rename the nav key and correct the CSV hint**

In each locale, line 10 holds `nav.control`; replace that line:

| File | Before | After |
|---|---|---|
| `en.json` | `    "control": "Inspections",` | `    "inspections": "Inspection orders",` |
| `fr.json` | `    "control": "Contrôles",` | `    "inspections": "Commandes d’inspection",` |
| `zh.json` | `    "control": "检验",` | `    "inspections": "检验订单",` |
| `uk.json` | `    "control": "Інспекції",` | `    "inspections": "Замовлення інспекцій",` |
| `ru.json` | `    "control": "Инспекции",` | `    "inspections": "Заказы инспекций",` |

Replace the `admin.csvHint` value (the line starting `    "csvHint": `) in each locale:

- en: `    "csvHint": "Columns: email,name,party,country,productTypes — party is BUYER or SELLER; productTypes is pipe-separated (e.g. AGRI|TEXTILE) and only used for a seller.",`
- fr: `    "csvHint": "Colonnes : email,name,party,country,productTypes — party vaut BUYER ou SELLER ; productTypes est séparé par | (ex. AGRI|TEXTILE) et utilisé seulement pour un vendeur.",`
- zh: `    "csvHint": "列：email,name,party,country,productTypes — party 为 BUYER 或 SELLER；productTypes 以竖线分隔（例如 AGRI|TEXTILE），仅用于卖方。",`
- uk: `    "csvHint": "Стовпці: email,name,party,country,productTypes — party: BUYER або SELLER; productTypes розділені символом | (напр. AGRI|TEXTILE) і використовуються лише для продавця.",`
- ru: `    "csvHint": "Столбцы: email,name,party,country,productTypes — party: BUYER или SELLER; productTypes разделены символом | (напр. AGRI|TEXTILE) и используются только для продавца.",`

- [ ] **Step 2: Add the `inspections` namespace**

Each file ends with the two lines `  }` (closing `bankDesk`) and `}`. Replace those two lines with `  },` followed by the block below and a final `}`.

`en.json`:

```json
  "inspections": {
    "title": "Inspections",
    "toggle": "Inspection",
    "toggleHint": "An inspection company checks the goods; this milestone is released only once the result allows it.",
    "scopesLabel": "What is checked",
    "scope": { "quantity": "Quantity", "sampling": "Sampling", "lab": "Laboratory analysis", "loading": "Loading supervision", "documents": "Documents", "condition": "Condition and quality", "arrival": "Arrival" },
    "criteriaLabel": "Contract criteria",
    "criteriaHint": "For example: Moisture, limit ≤ 10, unit %.",
    "criterionName": "Criterion",
    "criterionTarget": "Target",
    "criterionLimit": "Limit",
    "criterionUnit": "Unit",
    "addCriterion": "Add a criterion",
    "termsInvalid": "Enter the quantity, pick at least one thing to check, and give each criterion a name and a target or a limit.",
    "inspected": "Inspected",
    "quantity": "Quantity",
    "unit": "Unit",
    "units": { "t": "t", "bags": "bags", "containers": "containers", "units": "units" },
    "packing": "Packing",
    "packingTypes": { "bulk": "Bulk", "bags": "Bags", "containers": "Containers" },
    "packingDetail": "Packing detail (optional)",
    "goodsLine": "{{quantity}} {{unit}} · {{packing}}",
    "noCriteria": "No contract criteria listed.",
    "siteHint": "Where and when the goods can be inspected. The seller gives this before accepting the deal.",
    "country": "Country",
    "city": "City",
    "siteType": "Site type",
    "siteTypes": { "port": "Port", "warehouse": "Warehouse", "factory": "Factory", "yard": "Yard" },
    "address": "Address",
    "contactName": "Contact on site",
    "contactPhone": "Contact phone",
    "windowFrom": "Inspectable from",
    "windowTo": "Inspectable until",
    "saveSite": "Save the inspection site",
    "siteSaved": "Inspection site saved.",
    "siteIncomplete": "Fill in every field; the window cannot start in the past.",
    "siteMissing": "No inspection site yet.",
    "siteMissingAccept": "Enter the inspection site and window for each inspected milestone before accepting.",
    "goToSites": "Enter the inspection sites",
    "siteLine": "{{siteType}} · {{address}}, {{city}}, {{country}}",
    "windowLine": "Inspectable from {{from}} to {{to}}",
    "contactLine": "Contact: {{name}}, {{phone}}",
    "milestoneLine": "Milestone {{seq}}: {{title}}",
    "status": { "REQUESTED": "Requested", "QUOTING": "Quotes requested", "QUOTED": "Offers received", "ACCEPTED": "Offer accepted", "SCHEDULED": "Scheduled", "REPORTED": "Report published", "CLOSED": "Closed", "CANCELLED": "Cancelled" },
    "verdict": { "PASS": "Pass", "CONDITIONAL": "Conditional", "FAIL": "Fail" },
    "offerStatus": { "OPEN": "Open", "ACCEPTED": "Accepted", "DECLINED": "Declined", "EXPIRED": "Expired" },
    "notOrderedYet": "The inspection is ordered once the deal is validated.",
    "createOrder": "Open the inspection order",
    "offers": "Offers",
    "noOffers": "No offers yet: SettlX is collecting quotes from inspection companies.",
    "proposedDate": "Proposed date",
    "accreditation": "Accreditation",
    "rating": "Rating",
    "validUntil": "Valid until",
    "includes": "Includes",
    "excludes": "Excludes",
    "acceptAndSign": "Accept and sign fee",
    "feeCharged": "Fee of {{fee}} {{currency}} charged to the guaranty fund.",
    "scheduledFor": "Inspection on {{date}}.",
    "results": "Results",
    "measured": "Measured",
    "limit": "Limit",
    "within": "Within limit",
    "outside": "Out of limit",
    "comment": "Comment",
    "files": "Files",
    "fileKind": { "REPORT_PDF": "Report", "PHOTO": "Photo", "LAB_CERT": "Lab certificate", "OTHER": "Other" },
    "fileVersion": "{{kind}} v{{version}}",
    "download": "Download",
    "pass": "The goods passed: this milestone can be released.",
    "conditionalPrompt": "The result is conditional. Accept it with reserve to let this milestone be released, or dispute it.",
    "reserveNote": "Your reserve (optional)",
    "acceptWithReserve": "Accept with reserve",
    "conditionalAccepted": "Accepted with reserve on {{date}}.",
    "dispute": "Dispute",
    "disputeReason": "Why you dispute the result",
    "disputeNeedsClaim": "You can dispute once the seller has claimed this milestone as delivered.",
    "failPrompt": "The goods failed the inspection: this milestone cannot be released. Dispute it, ask for a refund, or order a new inspection.",
    "reopen": "Order a new inspection",
    "waive": "Waive inspection",
    "waiveTitle": "Waive the inspection on milestone {{seq}}?",
    "waiveBody": "This milestone can then be released without an inspection result. This cannot be undone.",
    "waived": "Inspection waived by the buyer on {{date}}.",
    "cancelledNote": "This order was cancelled.",
    "refundDue": "Refund due to the buyer: {{amount}} {{currency}}, paid back by SettlX.",
    "refundPaid": "{{amount}} {{currency}} refunded by SettlX on {{date}} (ref. {{reference}}).",
    "topUpFund": "Top up the guaranty fund",
    "inboxTitle": "Inspections waiting for you",
    "inbox": {
      "SITE_MISSING": "{{reference}}: enter the inspection site for milestone {{seq}}",
      "OFFERS_READY": "{{reference}}: inspection offers to choose for milestone {{seq}}",
      "REPORT_PUBLISHED": "{{reference}}: inspection report published for milestone {{seq}}"
    },
    "refusal": {
      "INSPECTION_NEEDS_SECUREX": "Inspections are available on deals that settle on SecureX only.",
      "INSPECTION_SITE_REQUIRED": "Enter the inspection site and window for each inspected milestone before accepting.",
      "INSPECTION_TERMS_FROZEN": "The deal has been accepted: its inspection terms can no longer change.",
      "OFFER_EXPIRED": "This offer has expired. SettlX will ask the company for a new one.",
      "FUND_SHORT": "The guaranty fund does not hold enough for this offer: top it up, then accept again. {{detail}}",
      "INSPECTION_WRONG_STATUS": "This inspection has moved on meanwhile. Reload the page and try again.",
      "INSPECTION_CHARGE_FAILED": "The fee could not be charged to the guaranty fund; nothing was accepted. {{detail}}",
      "INSPECTION_REOPEN_REFUSED": "A new inspection can be ordered only after a failed or cancelled one.",
      "INSPECTION_OUTSTANDING": "This milestone waits for its inspection result before it can be released.",
      "INSPECTION_CONDITIONAL_OPEN": "The inspection result is conditional: the buyer accepts it with reserve or disputes it before this milestone is released.",
      "INSPECTION_FAILED": "This milestone failed its inspection and cannot be released. Dispute it, refund, or order a new inspection; the buyer may also waive it."
    },
    "console": {
      "title": "Inspection orders",
      "subtitle": "Orders carried to outspection.com by hand until Outspection offers an API.",
      "empty": "No inspection orders.",
      "showEnded": "Show closed and cancelled orders",
      "deal": "Deal",
      "openDeal": "Open the deal",
      "milestone": "Milestone",
      "status": "Status",
      "next": "Next",
      "updated": "Updated",
      "actor": { "OPERATOR": "SettlX", "BUYER": "Buyer" },
      "back": "Back to the queue",
      "summary": "Request for Outspection",
      "copy": "Copy the request",
      "externalRef": "Outspection request reference",
      "saveRef": "Save reference",
      "addOffer": "Add an offer",
      "company": "Company",
      "providerRef": "Outspection offer reference",
      "price": "Price ({{currency}})",
      "rating": "Rating (0–5)",
      "saveOffer": "Save the offer",
      "scheduleDate": "Inspection date",
      "markScheduled": "Paid / scheduled",
      "fileKind": "File type",
      "upload": "Upload",
      "verdict": "Overall verdict",
      "publish": "Publish report",
      "close": "Close the order",
      "cancel": "Cancel the order",
      "cancelTitle": "Cancel this inspection order?",
      "cancelBody": "Free before the buyer accepts an offer. After, enter what Outspection kept under its cancellation terms.",
      "cancellationFee": "Cancellation fee kept ({{currency}})",
      "refundDue": "Charged {{fee}} {{currency}}, cancellation fee {{kept}}: {{due}} {{currency}} is owed back to the buyer.",
      "refundTitle": "Refund owed to the buyer",
      "refundReference": "Payment reference (bank reference or transaction)",
      "markRefundPaid": "Mark the refund paid",
      "refundPaidLine": "Paid on {{date}}, ref. {{reference}}",
      "saved": "Saved."
    }
  }
```

`fr.json`:

```json
  "inspections": {
    "title": "Inspections",
    "toggle": "Inspection",
    "toggleHint": "Une société d’inspection contrôle la marchandise ; ce jalon n’est libéré que si le résultat le permet.",
    "scopesLabel": "Ce qui est contrôlé",
    "scope": { "quantity": "Quantité", "sampling": "Échantillonnage", "lab": "Analyse en laboratoire", "loading": "Supervision du chargement", "documents": "Documents", "condition": "État et qualité", "arrival": "Arrivée" },
    "criteriaLabel": "Critères du contrat",
    "criteriaHint": "Par exemple : Humidité, limite ≤ 10, unité %.",
    "criterionName": "Critère",
    "criterionTarget": "Cible",
    "criterionLimit": "Limite",
    "criterionUnit": "Unité",
    "addCriterion": "Ajouter un critère",
    "termsInvalid": "Indiquez la quantité, choisissez au moins un contrôle, et donnez à chaque critère un nom et une cible ou une limite.",
    "inspected": "Inspecté",
    "quantity": "Quantité",
    "unit": "Unité",
    "units": { "t": "t", "bags": "sacs", "containers": "conteneurs", "units": "unités" },
    "packing": "Conditionnement",
    "packingTypes": { "bulk": "Vrac", "bags": "Sacs", "containers": "Conteneurs" },
    "packingDetail": "Précision sur le conditionnement (facultatif)",
    "goodsLine": "{{quantity}} {{unit}} · {{packing}}",
    "noCriteria": "Aucun critère contractuel.",
    "siteHint": "Où et quand la marchandise peut être inspectée. Le vendeur l’indique avant d’accepter l’opération.",
    "country": "Pays",
    "city": "Ville",
    "siteType": "Type de site",
    "siteTypes": { "port": "Port", "warehouse": "Entrepôt", "factory": "Usine", "yard": "Parc" },
    "address": "Adresse",
    "contactName": "Contact sur place",
    "contactPhone": "Téléphone du contact",
    "windowFrom": "Inspectable à partir du",
    "windowTo": "Inspectable jusqu’au",
    "saveSite": "Enregistrer le site d’inspection",
    "siteSaved": "Site d’inspection enregistré.",
    "siteIncomplete": "Remplissez chaque champ ; la période ne peut pas commencer dans le passé.",
    "siteMissing": "Pas encore de site d’inspection.",
    "siteMissingAccept": "Indiquez le site et la période d’inspection de chaque jalon inspecté avant d’accepter.",
    "goToSites": "Indiquer les sites d’inspection",
    "siteLine": "{{siteType}} · {{address}}, {{city}}, {{country}}",
    "windowLine": "Inspectable du {{from}} au {{to}}",
    "contactLine": "Contact : {{name}}, {{phone}}",
    "milestoneLine": "Jalon {{seq}} : {{title}}",
    "status": { "REQUESTED": "Demandée", "QUOTING": "Devis demandés", "QUOTED": "Offres reçues", "ACCEPTED": "Offre acceptée", "SCHEDULED": "Planifiée", "REPORTED": "Rapport publié", "CLOSED": "Clôturée", "CANCELLED": "Annulée" },
    "verdict": { "PASS": "Conforme", "CONDITIONAL": "Sous réserve", "FAIL": "Non conforme" },
    "offerStatus": { "OPEN": "Ouverte", "ACCEPTED": "Acceptée", "DECLINED": "Déclinée", "EXPIRED": "Expirée" },
    "notOrderedYet": "L’inspection est commandée dès que l’opération est validée.",
    "createOrder": "Ouvrir la commande d’inspection",
    "offers": "Offres",
    "noOffers": "Pas encore d’offre : SettlX recueille les devis des sociétés d’inspection.",
    "proposedDate": "Date proposée",
    "accreditation": "Accréditation",
    "rating": "Note",
    "validUntil": "Valable jusqu’au",
    "includes": "Comprend",
    "excludes": "Exclut",
    "acceptAndSign": "Accepter et signer les frais",
    "feeCharged": "Frais de {{fee}} {{currency}} prélevés sur le fonds de garantie.",
    "scheduledFor": "Inspection le {{date}}.",
    "results": "Résultats",
    "measured": "Mesuré",
    "limit": "Limite",
    "within": "Dans la limite",
    "outside": "Hors limite",
    "comment": "Commentaire",
    "files": "Fichiers",
    "fileKind": { "REPORT_PDF": "Rapport", "PHOTO": "Photo", "LAB_CERT": "Certificat de laboratoire", "OTHER": "Autre" },
    "fileVersion": "{{kind}} v{{version}}",
    "download": "Télécharger",
    "pass": "La marchandise est conforme : ce jalon peut être libéré.",
    "conditionalPrompt": "Le résultat est sous réserve. Acceptez-le avec réserve pour que ce jalon puisse être libéré, ou contestez-le.",
    "reserveNote": "Votre réserve (facultatif)",
    "acceptWithReserve": "Accepter avec réserve",
    "conditionalAccepted": "Accepté avec réserve le {{date}}.",
    "dispute": "Contester",
    "disputeReason": "Pourquoi vous contestez le résultat",
    "disputeNeedsClaim": "Vous pourrez contester une fois que le vendeur aura déclaré ce jalon livré.",
    "failPrompt": "La marchandise n’est pas conforme : ce jalon ne peut pas être libéré. Contestez-le, demandez un remboursement ou commandez une nouvelle inspection.",
    "reopen": "Commander une nouvelle inspection",
    "waive": "Renoncer à l’inspection",
    "waiveTitle": "Renoncer à l’inspection du jalon {{seq}} ?",
    "waiveBody": "Ce jalon pourra alors être libéré sans résultat d’inspection. C’est définitif.",
    "waived": "Inspection abandonnée par l’acheteur le {{date}}.",
    "cancelledNote": "Cette commande a été annulée.",
    "refundDue": "Remboursement dû à l’acheteur : {{amount}} {{currency}}, versé par SettlX.",
    "refundPaid": "{{amount}} {{currency}} remboursés par SettlX le {{date}} (réf. {{reference}}).",
    "topUpFund": "Compléter le fonds de garantie",
    "inboxTitle": "Inspections en attente de votre part",
    "inbox": {
      "SITE_MISSING": "{{reference}} : indiquez le site d’inspection du jalon {{seq}}",
      "OFFERS_READY": "{{reference}} : offres d’inspection à choisir pour le jalon {{seq}}",
      "REPORT_PUBLISHED": "{{reference}} : rapport d’inspection publié pour le jalon {{seq}}"
    },
    "refusal": {
      "INSPECTION_NEEDS_SECUREX": "Les inspections ne sont proposées que sur les opérations réglées sur SecureX.",
      "INSPECTION_SITE_REQUIRED": "Indiquez le site et la période d’inspection de chaque jalon inspecté avant d’accepter.",
      "INSPECTION_TERMS_FROZEN": "L’opération est acceptée : ses conditions d’inspection ne peuvent plus changer.",
      "OFFER_EXPIRED": "Cette offre a expiré. SettlX demandera une nouvelle offre à la société.",
      "FUND_SHORT": "Le fonds de garantie ne suffit pas pour cette offre : complétez-le, puis acceptez à nouveau. {{detail}}",
      "INSPECTION_WRONG_STATUS": "Cette inspection a avancé entre-temps. Rechargez la page et réessayez.",
      "INSPECTION_CHARGE_FAILED": "Les frais n’ont pas pu être prélevés sur le fonds de garantie ; rien n’a été accepté. {{detail}}",
      "INSPECTION_REOPEN_REFUSED": "Une nouvelle inspection ne peut être commandée qu’après une inspection non conforme ou annulée.",
      "INSPECTION_OUTSTANDING": "Ce jalon attend le résultat de son inspection avant de pouvoir être libéré.",
      "INSPECTION_CONDITIONAL_OPEN": "Le résultat d’inspection est sous réserve : l’acheteur l’accepte avec réserve ou le conteste avant que ce jalon soit libéré.",
      "INSPECTION_FAILED": "Ce jalon n’a pas passé son inspection et ne peut pas être libéré. Contestez, remboursez ou commandez une nouvelle inspection ; l’acheteur peut aussi y renoncer."
    },
    "console": {
      "title": "Commandes d’inspection",
      "subtitle": "Commandes portées à la main sur outspection.com, en attendant une API d’Outspection.",
      "empty": "Aucune commande d’inspection.",
      "showEnded": "Afficher les commandes clôturées et annulées",
      "deal": "Opération",
      "openDeal": "Ouvrir l’opération",
      "milestone": "Jalon",
      "status": "Statut",
      "next": "À qui",
      "updated": "Mise à jour",
      "actor": { "OPERATOR": "SettlX", "BUYER": "Acheteur" },
      "back": "Retour à la file",
      "summary": "Demande pour Outspection",
      "copy": "Copier la demande",
      "externalRef": "Référence de la demande Outspection",
      "saveRef": "Enregistrer la référence",
      "addOffer": "Ajouter une offre",
      "company": "Société",
      "providerRef": "Référence de l’offre Outspection",
      "price": "Prix ({{currency}})",
      "rating": "Note (0–5)",
      "saveOffer": "Enregistrer l’offre",
      "scheduleDate": "Date de l’inspection",
      "markScheduled": "Payée / planifiée",
      "fileKind": "Type de fichier",
      "upload": "Téléverser",
      "verdict": "Verdict global",
      "publish": "Publier le rapport",
      "close": "Clôturer la commande",
      "cancel": "Annuler la commande",
      "cancelTitle": "Annuler cette commande d’inspection ?",
      "cancelBody": "Gratuit avant que l’acheteur accepte une offre. Après, indiquez ce qu’Outspection a retenu selon ses conditions d’annulation.",
      "cancellationFee": "Frais d’annulation retenus ({{currency}})",
      "refundDue": "Prélevé {{fee}} {{currency}}, frais d’annulation {{kept}} : {{due}} {{currency}} sont dus à l’acheteur.",
      "refundTitle": "Remboursement dû à l’acheteur",
      "refundReference": "Référence du paiement (référence bancaire ou transaction)",
      "markRefundPaid": "Marquer le remboursement payé",
      "refundPaidLine": "Payé le {{date}}, réf. {{reference}}",
      "saved": "Enregistré."
    }
  }
```

`zh.json`:

```json
  "inspections": {
    "title": "检验",
    "toggle": "检验",
    "toggleHint": "由检验公司检查货物；只有检验结果允许时才释放该里程碑。",
    "scopesLabel": "检验内容",
    "scope": { "quantity": "数量", "sampling": "取样", "lab": "实验室分析", "loading": "装货监督", "documents": "单据", "condition": "状况与质量", "arrival": "到货检验" },
    "criteriaLabel": "合同指标",
    "criteriaHint": "例如：水分，限值 ≤ 10，单位 %。",
    "criterionName": "指标",
    "criterionTarget": "目标值",
    "criterionLimit": "限值",
    "criterionUnit": "单位",
    "addCriterion": "添加指标",
    "termsInvalid": "请填写数量，至少选择一项检验内容，并为每个指标填写名称以及目标值或限值。",
    "inspected": "需检验",
    "quantity": "数量",
    "unit": "单位",
    "units": { "t": "吨", "bags": "袋", "containers": "集装箱", "units": "件" },
    "packing": "包装",
    "packingTypes": { "bulk": "散装", "bags": "袋装", "containers": "集装箱" },
    "packingDetail": "包装说明（可选）",
    "goodsLine": "{{quantity}} {{unit}} · {{packing}}",
    "noCriteria": "未列出合同指标。",
    "siteHint": "货物可被检验的地点和时间。卖方在接受交易前填写。",
    "country": "国家",
    "city": "城市",
    "siteType": "场所类型",
    "siteTypes": { "port": "港口", "warehouse": "仓库", "factory": "工厂", "yard": "堆场" },
    "address": "地址",
    "contactName": "现场联系人",
    "contactPhone": "联系电话",
    "windowFrom": "可检验开始日期",
    "windowTo": "可检验截止日期",
    "saveSite": "保存检验地点",
    "siteSaved": "检验地点已保存。",
    "siteIncomplete": "请填写所有字段；时间段不能早于今天。",
    "siteMissing": "尚未填写检验地点。",
    "siteMissingAccept": "接受前，请为每个需检验的里程碑填写检验地点和时间段。",
    "goToSites": "填写检验地点",
    "siteLine": "{{siteType}} · {{address}}, {{city}}, {{country}}",
    "windowLine": "可检验时间：{{from}} 至 {{to}}",
    "contactLine": "联系人：{{name}}，{{phone}}",
    "milestoneLine": "里程碑 {{seq}}：{{title}}",
    "status": { "REQUESTED": "已申请", "QUOTING": "询价中", "QUOTED": "已收到报价", "ACCEPTED": "已接受报价", "SCHEDULED": "已排期", "REPORTED": "报告已发布", "CLOSED": "已关闭", "CANCELLED": "已取消" },
    "verdict": { "PASS": "合格", "CONDITIONAL": "有条件", "FAIL": "不合格" },
    "offerStatus": { "OPEN": "有效", "ACCEPTED": "已接受", "DECLINED": "已拒绝", "EXPIRED": "已过期" },
    "notOrderedYet": "交易确认后即下检验订单。",
    "createOrder": "开立检验订单",
    "offers": "报价",
    "noOffers": "暂无报价：SettlX 正在向检验公司询价。",
    "proposedDate": "建议日期",
    "accreditation": "资质认证",
    "rating": "评分",
    "validUntil": "有效期至",
    "includes": "包含",
    "excludes": "不包含",
    "acceptAndSign": "接受并签署费用",
    "feeCharged": "已从担保金中扣除 {{fee}} {{currency}} 的费用。",
    "scheduledFor": "检验日期：{{date}}。",
    "results": "结果",
    "measured": "实测值",
    "limit": "限值",
    "within": "在限值内",
    "outside": "超出限值",
    "comment": "备注",
    "files": "文件",
    "fileKind": { "REPORT_PDF": "报告", "PHOTO": "照片", "LAB_CERT": "实验室证书", "OTHER": "其他" },
    "fileVersion": "{{kind}} v{{version}}",
    "download": "下载",
    "pass": "货物合格：该里程碑可以释放。",
    "conditionalPrompt": "检验结果为有条件。附保留意见接受即可释放该里程碑，或提出争议。",
    "reserveNote": "您的保留意见（可选）",
    "acceptWithReserve": "附保留意见接受",
    "conditionalAccepted": "已于 {{date}} 附保留意见接受。",
    "dispute": "提出争议",
    "disputeReason": "您对结果提出争议的理由",
    "disputeNeedsClaim": "卖方声明该里程碑已交付后，您才能提出争议。",
    "failPrompt": "货物未通过检验：该里程碑不能释放。请提出争议、申请退款或重新下检验订单。",
    "reopen": "重新下检验订单",
    "waive": "放弃检验",
    "waiveTitle": "放弃里程碑 {{seq}} 的检验？",
    "waiveBody": "之后该里程碑无需检验结果即可释放。此操作不可撤销。",
    "waived": "买方已于 {{date}} 放弃检验。",
    "cancelledNote": "该订单已取消。",
    "refundDue": "应退还买方：{{amount}} {{currency}}，由 SettlX 支付。",
    "refundPaid": "SettlX 已于 {{date}} 退还 {{amount}} {{currency}}（编号 {{reference}}）。",
    "topUpFund": "追加担保金",
    "inboxTitle": "待您处理的检验",
    "inbox": {
      "SITE_MISSING": "{{reference}}：请填写里程碑 {{seq}} 的检验地点",
      "OFFERS_READY": "{{reference}}：里程碑 {{seq}} 有检验报价待选择",
      "REPORT_PUBLISHED": "{{reference}}：里程碑 {{seq}} 的检验报告已发布"
    },
    "refusal": {
      "INSPECTION_NEEDS_SECUREX": "检验仅适用于在 SecureX 上结算的交易。",
      "INSPECTION_SITE_REQUIRED": "接受前，请为每个需检验的里程碑填写检验地点和时间段。",
      "INSPECTION_TERMS_FROZEN": "交易已被接受：其检验条款不能再更改。",
      "OFFER_EXPIRED": "该报价已过期。SettlX 将向该公司索取新报价。",
      "FUND_SHORT": "担保金不足以支付该报价：请先追加担保金，然后再次接受。{{detail}}",
      "INSPECTION_WRONG_STATUS": "该检验已有新进展。请刷新页面后重试。",
      "INSPECTION_CHARGE_FAILED": "无法从担保金中扣费；未接受任何报价。{{detail}}",
      "INSPECTION_REOPEN_REFUSED": "只有在检验不合格或已取消后才能重新下检验订单。",
      "INSPECTION_OUTSTANDING": "该里程碑需等待检验结果后才能释放。",
      "INSPECTION_CONDITIONAL_OPEN": "检验结果为有条件：买方需附保留意见接受或提出争议后，该里程碑才能释放。",
      "INSPECTION_FAILED": "该里程碑未通过检验，不能释放。请提出争议、退款或重新检验；买方也可以放弃检验。"
    },
    "console": {
      "title": "检验订单",
      "subtitle": "在 Outspection 提供 API 之前，订单由人工提交至 outspection.com。",
      "empty": "暂无检验订单。",
      "showEnded": "显示已关闭和已取消的订单",
      "deal": "交易",
      "openDeal": "打开交易",
      "milestone": "里程碑",
      "status": "状态",
      "next": "待处理方",
      "updated": "更新时间",
      "actor": { "OPERATOR": "SettlX", "BUYER": "买方" },
      "back": "返回队列",
      "summary": "Outspection 申请内容",
      "copy": "复制申请",
      "externalRef": "Outspection 申请编号",
      "saveRef": "保存编号",
      "addOffer": "添加报价",
      "company": "公司",
      "providerRef": "Outspection 报价编号",
      "price": "价格（{{currency}}）",
      "rating": "评分（0–5）",
      "saveOffer": "保存报价",
      "scheduleDate": "检验日期",
      "markScheduled": "已付款 / 已排期",
      "fileKind": "文件类型",
      "upload": "上传",
      "verdict": "总体结论",
      "publish": "发布报告",
      "close": "关闭订单",
      "cancel": "取消订单",
      "cancelTitle": "取消该检验订单？",
      "cancelBody": "买方接受报价前取消免费。之后，请填写 Outspection 按其取消条款保留的金额。",
      "cancellationFee": "保留的取消费（{{currency}}）",
      "refundDue": "已扣 {{fee}} {{currency}}，取消费 {{kept}}：应退还买方 {{due}} {{currency}}。",
      "refundTitle": "应退还买方的款项",
      "refundReference": "付款编号（银行编号或交易哈希）",
      "markRefundPaid": "标记为已退款",
      "refundPaidLine": "已于 {{date}} 支付，编号 {{reference}}",
      "saved": "已保存。"
    }
  }
```

`uk.json`:

```json
  "inspections": {
    "title": "Інспекції",
    "toggle": "Інспекція",
    "toggleHint": "Інспекційна компанія перевіряє товар; цей етап вивільняється лише тоді, коли це дозволяє результат.",
    "scopesLabel": "Що перевіряється",
    "scope": { "quantity": "Кількість", "sampling": "Відбір проб", "lab": "Лабораторний аналіз", "loading": "Нагляд за завантаженням", "documents": "Документи", "condition": "Стан і якість", "arrival": "Прибуття" },
    "criteriaLabel": "Критерії контракту",
    "criteriaHint": "Наприклад: Вологість, межа ≤ 10, одиниця %.",
    "criterionName": "Критерій",
    "criterionTarget": "Ціль",
    "criterionLimit": "Межа",
    "criterionUnit": "Одиниця",
    "addCriterion": "Додати критерій",
    "termsInvalid": "Вкажіть кількість, оберіть принаймні одну перевірку та вкажіть для кожного критерію назву і ціль або межу.",
    "inspected": "З інспекцією",
    "quantity": "Кількість",
    "unit": "Одиниця",
    "units": { "t": "т", "bags": "мішки", "containers": "контейнери", "units": "одиниці" },
    "packing": "Пакування",
    "packingTypes": { "bulk": "Навалом", "bags": "Мішки", "containers": "Контейнери" },
    "packingDetail": "Деталі пакування (необов’язково)",
    "goodsLine": "{{quantity}} {{unit}} · {{packing}}",
    "noCriteria": "Критеріїв контракту не вказано.",
    "siteHint": "Де і коли товар можна оглянути. Продавець вказує це перед прийняттям угоди.",
    "country": "Країна",
    "city": "Місто",
    "siteType": "Тип об’єкта",
    "siteTypes": { "port": "Порт", "warehouse": "Склад", "factory": "Завод", "yard": "Майданчик" },
    "address": "Адреса",
    "contactName": "Контактна особа на місці",
    "contactPhone": "Телефон контакту",
    "windowFrom": "Можна оглянути з",
    "windowTo": "Можна оглянути до",
    "saveSite": "Зберегти місце інспекції",
    "siteSaved": "Місце інспекції збережено.",
    "siteIncomplete": "Заповніть усі поля; період не може починатися в минулому.",
    "siteMissing": "Місце інспекції ще не вказано.",
    "siteMissingAccept": "Перед прийняттям вкажіть місце і період інспекції для кожного етапу з інспекцією.",
    "goToSites": "Вказати місця інспекції",
    "siteLine": "{{siteType}} · {{address}}, {{city}}, {{country}}",
    "windowLine": "Можна оглянути з {{from}} до {{to}}",
    "contactLine": "Контакт: {{name}}, {{phone}}",
    "milestoneLine": "Етап {{seq}}: {{title}}",
    "status": { "REQUESTED": "Запитано", "QUOTING": "Запит пропозицій", "QUOTED": "Пропозиції отримано", "ACCEPTED": "Пропозицію прийнято", "SCHEDULED": "Заплановано", "REPORTED": "Звіт опубліковано", "CLOSED": "Закрито", "CANCELLED": "Скасовано" },
    "verdict": { "PASS": "Відповідає", "CONDITIONAL": "Умовно", "FAIL": "Не відповідає" },
    "offerStatus": { "OPEN": "Відкрита", "ACCEPTED": "Прийнята", "DECLINED": "Відхилена", "EXPIRED": "Прострочена" },
    "notOrderedYet": "Інспекцію буде замовлено після затвердження угоди.",
    "createOrder": "Відкрити замовлення інспекції",
    "offers": "Пропозиції",
    "noOffers": "Пропозицій ще немає: SettlX збирає пропозиції від інспекційних компаній.",
    "proposedDate": "Запропонована дата",
    "accreditation": "Акредитація",
    "rating": "Рейтинг",
    "validUntil": "Дійсна до",
    "includes": "Включає",
    "excludes": "Не включає",
    "acceptAndSign": "Прийняти й підписати оплату",
    "feeCharged": "Плату {{fee}} {{currency}} списано з гарантійного фонду.",
    "scheduledFor": "Інспекція {{date}}.",
    "results": "Результати",
    "measured": "Виміряно",
    "limit": "Межа",
    "within": "У межах",
    "outside": "Поза межами",
    "comment": "Коментар",
    "files": "Файли",
    "fileKind": { "REPORT_PDF": "Звіт", "PHOTO": "Фото", "LAB_CERT": "Лабораторний сертифікат", "OTHER": "Інше" },
    "fileVersion": "{{kind}} v{{version}}",
    "download": "Завантажити",
    "pass": "Товар відповідає: цей етап можна вивільнити.",
    "conditionalPrompt": "Результат умовний. Прийміть його із застереженням, щоб етап можна було вивільнити, або оскаржте.",
    "reserveNote": "Ваше застереження (необов’язково)",
    "acceptWithReserve": "Прийняти із застереженням",
    "conditionalAccepted": "Прийнято із застереженням {{date}}.",
    "dispute": "Оскаржити",
    "disputeReason": "Чому ви оскаржуєте результат",
    "disputeNeedsClaim": "Оскаржити можна після того, як продавець заявить етап виконаним.",
    "failPrompt": "Товар не пройшов інспекцію: цей етап не можна вивільнити. Оскаржте його, попросіть повернення коштів або замовте нову інспекцію.",
    "reopen": "Замовити нову інспекцію",
    "waive": "Відмовитися від інспекції",
    "waiveTitle": "Відмовитися від інспекції етапу {{seq}}?",
    "waiveBody": "Після цього етап можна буде вивільнити без результату інспекції. Це остаточно.",
    "waived": "Покупець відмовився від інспекції {{date}}.",
    "cancelledNote": "Це замовлення скасовано.",
    "refundDue": "Покупцеві належить повернення: {{amount}} {{currency}}, яке сплачує SettlX.",
    "refundPaid": "SettlX повернув {{amount}} {{currency}} {{date}} (реф. {{reference}}).",
    "topUpFund": "Поповнити гарантійний фонд",
    "inboxTitle": "Інспекції, що чекають на вас",
    "inbox": {
      "SITE_MISSING": "{{reference}}: вкажіть місце інспекції для етапу {{seq}}",
      "OFFERS_READY": "{{reference}}: оберіть пропозицію інспекції для етапу {{seq}}",
      "REPORT_PUBLISHED": "{{reference}}: опубліковано звіт інспекції для етапу {{seq}}"
    },
    "refusal": {
      "INSPECTION_NEEDS_SECUREX": "Інспекції доступні лише для угод із розрахунком у SecureX.",
      "INSPECTION_SITE_REQUIRED": "Перед прийняттям вкажіть місце і період інспекції для кожного етапу з інспекцією.",
      "INSPECTION_TERMS_FROZEN": "Угоду прийнято: її умови інспекції більше не змінюються.",
      "OFFER_EXPIRED": "Термін дії пропозиції минув. SettlX попросить компанію про нову.",
      "FUND_SHORT": "Гарантійного фонду не вистачає для цієї пропозиції: поповніть його, а потім прийміть знову. {{detail}}",
      "INSPECTION_WRONG_STATUS": "Ця інспекція тим часом просунулася. Оновіть сторінку й спробуйте ще раз.",
      "INSPECTION_CHARGE_FAILED": "Не вдалося списати плату з гарантійного фонду; нічого не прийнято. {{detail}}",
      "INSPECTION_REOPEN_REFUSED": "Нову інспекцію можна замовити лише після невдалої або скасованої.",
      "INSPECTION_OUTSTANDING": "Цей етап чекає на результат інспекції, перш ніж його можна буде вивільнити.",
      "INSPECTION_CONDITIONAL_OPEN": "Результат інспекції умовний: покупець приймає його із застереженням або оскаржує, перш ніж етап буде вивільнено.",
      "INSPECTION_FAILED": "Цей етап не пройшов інспекцію і не може бути вивільнений. Оскаржте, поверніть кошти або замовте нову інспекцію; покупець також може від неї відмовитися."
    },
    "console": {
      "title": "Замовлення інспекцій",
      "subtitle": "Замовлення вручну передаються на outspection.com, доки Outspection не надасть API.",
      "empty": "Замовлень інспекцій немає.",
      "showEnded": "Показати закриті та скасовані замовлення",
      "deal": "Угода",
      "openDeal": "Відкрити угоду",
      "milestone": "Етап",
      "status": "Статус",
      "next": "Наступний крок",
      "updated": "Оновлено",
      "actor": { "OPERATOR": "SettlX", "BUYER": "Покупець" },
      "back": "Назад до черги",
      "summary": "Запит для Outspection",
      "copy": "Скопіювати запит",
      "externalRef": "Номер запиту Outspection",
      "saveRef": "Зберегти номер",
      "addOffer": "Додати пропозицію",
      "company": "Компанія",
      "providerRef": "Номер пропозиції Outspection",
      "price": "Ціна ({{currency}})",
      "rating": "Рейтинг (0–5)",
      "saveOffer": "Зберегти пропозицію",
      "scheduleDate": "Дата інспекції",
      "markScheduled": "Оплачено / заплановано",
      "fileKind": "Тип файлу",
      "upload": "Надіслати файл",
      "verdict": "Загальний висновок",
      "publish": "Опублікувати звіт",
      "close": "Закрити замовлення",
      "cancel": "Скасувати замовлення",
      "cancelTitle": "Скасувати це замовлення інспекції?",
      "cancelBody": "Безкоштовно, доки покупець не прийняв пропозицію. Після цього вкажіть, що Outspection утримав за своїми умовами скасування.",
      "cancellationFee": "Утримана плата за скасування ({{currency}})",
      "refundDue": "Списано {{fee}} {{currency}}, плата за скасування {{kept}}: покупцеві належить {{due}} {{currency}}.",
      "refundTitle": "Повернення, що належить покупцеві",
      "refundReference": "Референс платежу (банківський референс або транзакція)",
      "markRefundPaid": "Позначити повернення сплаченим",
      "refundPaidLine": "Сплачено {{date}}, реф. {{reference}}",
      "saved": "Збережено."
    }
  }
```

`ru.json`:

```json
  "inspections": {
    "title": "Инспекции",
    "toggle": "Инспекция",
    "toggleHint": "Инспекционная компания проверяет товар; этот этап освобождается, только если результат это позволяет.",
    "scopesLabel": "Что проверяется",
    "scope": { "quantity": "Количество", "sampling": "Отбор проб", "lab": "Лабораторный анализ", "loading": "Надзор за погрузкой", "documents": "Документы", "condition": "Состояние и качество", "arrival": "Прибытие" },
    "criteriaLabel": "Критерии контракта",
    "criteriaHint": "Например: Влажность, предел ≤ 10, единица %.",
    "criterionName": "Критерий",
    "criterionTarget": "Цель",
    "criterionLimit": "Предел",
    "criterionUnit": "Единица",
    "addCriterion": "Добавить критерий",
    "termsInvalid": "Укажите количество, выберите хотя бы одну проверку и укажите для каждого критерия название и цель или предел.",
    "inspected": "С инспекцией",
    "quantity": "Количество",
    "unit": "Единица",
    "units": { "t": "т", "bags": "мешки", "containers": "контейнеры", "units": "единицы" },
    "packing": "Упаковка",
    "packingTypes": { "bulk": "Навалом", "bags": "Мешки", "containers": "Контейнеры" },
    "packingDetail": "Детали упаковки (необязательно)",
    "goodsLine": "{{quantity}} {{unit}} · {{packing}}",
    "noCriteria": "Критерии контракта не указаны.",
    "siteHint": "Где и когда можно осмотреть товар. Продавец указывает это до принятия сделки.",
    "country": "Страна",
    "city": "Город",
    "siteType": "Тип объекта",
    "siteTypes": { "port": "Порт", "warehouse": "Склад", "factory": "Завод", "yard": "Площадка" },
    "address": "Адрес",
    "contactName": "Контактное лицо на месте",
    "contactPhone": "Телефон контакта",
    "windowFrom": "Осмотр возможен с",
    "windowTo": "Осмотр возможен до",
    "saveSite": "Сохранить место инспекции",
    "siteSaved": "Место инспекции сохранено.",
    "siteIncomplete": "Заполните все поля; период не может начинаться в прошлом.",
    "siteMissing": "Место инспекции ещё не указано.",
    "siteMissingAccept": "Перед принятием укажите место и период инспекции для каждого этапа с инспекцией.",
    "goToSites": "Указать места инспекции",
    "siteLine": "{{siteType}} · {{address}}, {{city}}, {{country}}",
    "windowLine": "Осмотр возможен с {{from}} по {{to}}",
    "contactLine": "Контакт: {{name}}, {{phone}}",
    "milestoneLine": "Этап {{seq}}: {{title}}",
    "status": { "REQUESTED": "Запрошена", "QUOTING": "Запрос предложений", "QUOTED": "Предложения получены", "ACCEPTED": "Предложение принято", "SCHEDULED": "Запланирована", "REPORTED": "Отчёт опубликован", "CLOSED": "Закрыта", "CANCELLED": "Отменена" },
    "verdict": { "PASS": "Соответствует", "CONDITIONAL": "Условно", "FAIL": "Не соответствует" },
    "offerStatus": { "OPEN": "Открыто", "ACCEPTED": "Принято", "DECLINED": "Отклонено", "EXPIRED": "Истекло" },
    "notOrderedYet": "Инспекция заказывается после утверждения сделки.",
    "createOrder": "Открыть заказ инспекции",
    "offers": "Предложения",
    "noOffers": "Предложений пока нет: SettlX собирает предложения инспекционных компаний.",
    "proposedDate": "Предлагаемая дата",
    "accreditation": "Аккредитация",
    "rating": "Рейтинг",
    "validUntil": "Действует до",
    "includes": "Включает",
    "excludes": "Не включает",
    "acceptAndSign": "Принять и подписать оплату",
    "feeCharged": "Плата {{fee}} {{currency}} списана из гарантийного фонда.",
    "scheduledFor": "Инспекция {{date}}.",
    "results": "Результаты",
    "measured": "Измерено",
    "limit": "Предел",
    "within": "В пределах",
    "outside": "Вне пределов",
    "comment": "Комментарий",
    "files": "Файлы",
    "fileKind": { "REPORT_PDF": "Отчёт", "PHOTO": "Фото", "LAB_CERT": "Лабораторный сертификат", "OTHER": "Другое" },
    "fileVersion": "{{kind}} v{{version}}",
    "download": "Скачать",
    "pass": "Товар соответствует: этот этап можно освободить.",
    "conditionalPrompt": "Результат условный. Примите его с оговоркой, чтобы этап можно было освободить, или оспорьте его.",
    "reserveNote": "Ваша оговорка (необязательно)",
    "acceptWithReserve": "Принять с оговоркой",
    "conditionalAccepted": "Принято с оговоркой {{date}}.",
    "dispute": "Оспорить",
    "disputeReason": "Почему вы оспариваете результат",
    "disputeNeedsClaim": "Оспорить можно после того, как продавец заявит этап выполненным.",
    "failPrompt": "Товар не прошёл инспекцию: этот этап нельзя освободить. Оспорьте его, запросите возврат средств или закажите новую инспекцию.",
    "reopen": "Заказать новую инспекцию",
    "waive": "Отказаться от инспекции",
    "waiveTitle": "Отказаться от инспекции этапа {{seq}}?",
    "waiveBody": "После этого этап можно будет освободить без результата инспекции. Это необратимо.",
    "waived": "Покупатель отказался от инспекции {{date}}.",
    "cancelledNote": "Этот заказ отменён.",
    "refundDue": "Покупателю причитается возврат: {{amount}} {{currency}}, его выплачивает SettlX.",
    "refundPaid": "SettlX вернул {{amount}} {{currency}} {{date}} (реф. {{reference}}).",
    "topUpFund": "Пополнить гарантийный фонд",
    "inboxTitle": "Инспекции, ожидающие вас",
    "inbox": {
      "SITE_MISSING": "{{reference}}: укажите место инспекции для этапа {{seq}}",
      "OFFERS_READY": "{{reference}}: выберите предложение инспекции для этапа {{seq}}",
      "REPORT_PUBLISHED": "{{reference}}: опубликован отчёт инспекции для этапа {{seq}}"
    },
    "refusal": {
      "INSPECTION_NEEDS_SECUREX": "Инспекции доступны только для сделок с расчётом в SecureX.",
      "INSPECTION_SITE_REQUIRED": "Перед принятием укажите место и период инспекции для каждого этапа с инспекцией.",
      "INSPECTION_TERMS_FROZEN": "Сделка принята: её условия инспекции больше не меняются.",
      "OFFER_EXPIRED": "Срок действия предложения истёк. SettlX запросит у компании новое.",
      "FUND_SHORT": "Гарантийного фонда недостаточно для этого предложения: пополните его, затем примите снова. {{detail}}",
      "INSPECTION_WRONG_STATUS": "Эта инспекция тем временем продвинулась. Обновите страницу и повторите попытку.",
      "INSPECTION_CHARGE_FAILED": "Не удалось списать плату из гарантийного фонда; ничего не принято. {{detail}}",
      "INSPECTION_REOPEN_REFUSED": "Новую инспекцию можно заказать только после неудачной или отменённой.",
      "INSPECTION_OUTSTANDING": "Этот этап ждёт результата инспекции, прежде чем его можно будет освободить.",
      "INSPECTION_CONDITIONAL_OPEN": "Результат инспекции условный: покупатель принимает его с оговоркой или оспаривает, прежде чем этап будет освобождён.",
      "INSPECTION_FAILED": "Этот этап не прошёл инспекцию и не может быть освобождён. Оспорьте, верните средства или закажите новую инспекцию; покупатель также может от неё отказаться."
    },
    "console": {
      "title": "Заказы инспекций",
      "subtitle": "Заказы передаются на outspection.com вручную, пока у Outspection нет API.",
      "empty": "Заказов инспекций нет.",
      "showEnded": "Показать закрытые и отменённые заказы",
      "deal": "Сделка",
      "openDeal": "Открыть сделку",
      "milestone": "Этап",
      "status": "Статус",
      "next": "Следующий шаг",
      "updated": "Обновлено",
      "actor": { "OPERATOR": "SettlX", "BUYER": "Покупатель" },
      "back": "Назад к очереди",
      "summary": "Запрос для Outspection",
      "copy": "Скопировать запрос",
      "externalRef": "Номер запроса Outspection",
      "saveRef": "Сохранить номер",
      "addOffer": "Добавить предложение",
      "company": "Компания",
      "providerRef": "Номер предложения Outspection",
      "price": "Цена ({{currency}})",
      "rating": "Рейтинг (0–5)",
      "saveOffer": "Сохранить предложение",
      "scheduleDate": "Дата инспекции",
      "markScheduled": "Оплачено / запланировано",
      "fileKind": "Тип файла",
      "upload": "Загрузить",
      "verdict": "Общий вывод",
      "publish": "Опубликовать отчёт",
      "close": "Закрыть заказ",
      "cancel": "Отменить заказ",
      "cancelTitle": "Отменить этот заказ инспекции?",
      "cancelBody": "Бесплатно, пока покупатель не принял предложение. После этого укажите, что Outspection удержал по своим условиям отмены.",
      "cancellationFee": "Удержанная плата за отмену ({{currency}})",
      "refundDue": "Списано {{fee}} {{currency}}, плата за отмену {{kept}}: покупателю причитается {{due}} {{currency}}.",
      "refundTitle": "Возврат, причитающийся покупателю",
      "refundReference": "Референс платежа (банковский референс или транзакция)",
      "markRefundPaid": "Отметить возврат выплаченным",
      "refundPaidLine": "Выплачено {{date}}, реф. {{reference}}",
      "saved": "Сохранено."
    }
  }
```

- [ ] **Step 3: Check the files parse and the five languages have the same keys**

Run from `apps/web`:

```bash
node -e "const f=(o,p='')=>Object.entries(o).flatMap(([k,v])=>v&&typeof v==='object'?f(v,p+k+'.'):[p+k]);const en=new Set(f(require('./src/locales/en.json')));for(const l of ['fr','zh','uk','ru']){const s=new Set(f(require('./src/locales/'+l+'.json')));const miss=[...en].filter(k=>(k.startsWith('inspections.')||k==='nav.inspections')&&!s.has(k));console.log(l,miss.length?miss:'ok')}"
```
Expected: `fr ok`, `zh ok`, `uk ok`, `ru ok` (a JSON syntax error throws instead).
Run: `cd apps/web && npx tsc -b`
Expected: exits 0 (the JSON is imported by `i18n.ts`).

- [ ] **Step 4: Commit**

```bash
git add apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "The app has words for inspections in English, French, Chinese, Ukrainian and Russian, the quantity and packing to inspect, the refund owed after a cancellation and the way to top up the fund when an offer costs more than it holds included, names the operator's screen inspection orders, and no longer tells an operator importing people about inspector columns"
```

---

### Task 13: The app's inspection client and the fee signature

**Files:**
- Modify: `apps/web/src/api.ts` (shared type import line 2; types after `Milestone` ~838; `setMilestones` ~1190; methods after `milestoneProposal` ~1370)
- Modify: `apps/web/src/securex-sign.ts` (new `signOfferFee` after `signSecurexStep`)

**Interfaces:**
- Consumes: Task 10 HTTP routes; Task 1 types.
- Produces (web): `InspectionOrderCore` carries `refundDue`, `refundPaidAt`, `refundRef`; `InspectionMilestoneView` carries `goods`; types `InspectionOfferView`, `InspectionResultView`, `InspectionFileView`, `InspectionOrderCore`, `InspectionOrderView`, `InspectionMilestoneView`, `DealInspections`, `InspectionInboxItem`, `InspectionQueueRow`, `InspectionOrderDetail`, `InspectionOfferInput`; `api.dealInspections`, `setInspectionSite`, `inspectionOfferSignPayload`, `acceptInspectionOffer`, `acceptInspectionWithReserve`, `waiveInspection`, `reopenInspection`, `inspectionFile`, `inspectionInbox`, `inspectionQueue`, `inspectionOrder`, `markInspectionQuoting`, `addInspectionOffer`, `scheduleInspection`, `uploadInspectionFile`, `publishInspectionReport`, `cancelInspection`, `closeInspection`, `markInspectionRefundPaid`; `api.setMilestones` takes `inspection?: InspectionTerms | null`; `signOfferFee(dealId, orderId, offerId): Promise<string>`.

- [ ] **Step 1: Types and methods**

In `apps/web/src/api.ts`, before:
```ts
import type { EvmNetwork } from '@settlx/shared';
```
After:
```ts
import type {
  EvmNetwork, InspectionCriterion, InspectionFileKind, InspectionGoods, InspectionOfferStatus, InspectionOrderStatus,
  InspectionScope, InspectionSite, InspectionTerms, InspectionVerdict, InspectionWindow,
} from '@settlx/shared';
```

Before:
```ts
export interface Milestone {
  id: string; seq: number; title: string; description?: string;
  pct: number; state: string; trancheAmount?: string; txHash?: string;
  disputeReason?: string | null; disputedAt?: string | null; releasedAt?: string | null;
}
```
After:
```ts
export interface Milestone {
  id: string; seq: number; title: string; description?: string;
  pct: number; state: string; trancheAmount?: string; txHash?: string;
  disputeReason?: string | null; disputedAt?: string | null; releasedAt?: string | null;
}

// ---- Inspections ordered through Outspection (services/deal-engine/src/inspections/routes.ts)
export interface InspectionOfferView {
  id: string; orderId: string; company: string; providerRef: string | null; price: string; currency: string;
  includes: string | null; excludes: string | null; proposedDate: string | null; accreditation: string | null;
  rating: string | null; validUntil: string | null; status: InspectionOfferStatus; createdAt: string;
}
export interface InspectionResultView {
  id: string; criterion: string; measured: string; limit: string | null; ok: boolean; comment: string | null;
}
export interface InspectionFileView {
  id: string; kind: InspectionFileKind; filename: string; sha256: string; version: number; uploadedBy: string; createdAt: string;
}
export interface InspectionOrderCore {
  id: string; dealId: string; milestoneSeq: number; provider: 'manual' | 'outspection'; externalRef: string | null;
  status: InspectionOrderStatus; acceptedOfferId: string | null; feeAmount: string | null; chargeSlot: number;
  chargeTx: string | null; scheduledFor: string | null; verdict: InspectionVerdict | null;
  conditionalAcceptedAt: string | null; cancellationFee: string | null; reinspectionOf: string | null;
  /** What a cancellation after acceptance left owing the buyer, and SettlX's payment of it. */
  refundDue: string | null; refundPaidAt: string | null; refundRef: string | null;
  createdAt: string; updatedAt: string;
  /** Whom the order waits on: SettlX's operator or the buyer; null when nobody. */
  nextActor: 'OPERATOR' | 'BUYER' | null;
}
export interface InspectionOrderView extends InspectionOrderCore {
  offers: InspectionOfferView[]; results: InspectionResultView[]; files: InspectionFileView[];
}
export interface InspectionMilestoneView {
  seq: number; title: string; state: string; scopes: InspectionScope[]; criteria: InspectionCriterion[];
  goods: InspectionGoods | null;
  site: InspectionSite | null; window: InspectionWindow | null; waivedAt: string | null; siteMissing: boolean;
}
export interface DealInspections { currency: string; milestones: InspectionMilestoneView[]; orders: InspectionOrderView[] }
export interface InspectionInboxItem {
  dealId: string; reference: string; seq: number; kind: 'SITE_MISSING' | 'OFFERS_READY' | 'REPORT_PUBLISHED';
  orderId: string | null; verdict: InspectionVerdict | null;
}
export interface InspectionQueueRow extends InspectionOrderCore { dealReference: string; milestoneTitle: string }
export interface InspectionOrderDetail {
  order: InspectionOrderView;
  deal: { id: string; reference: string; state: string; currency: string };
  milestone: InspectionMilestoneView;
  summary: { fields: Array<{ label: string; value: string }>; text: string };
}
export interface InspectionOfferInput {
  company: string; price: string; currency: string; providerRef: string | null; proposedDate: string | null;
  validUntil: string | null; accreditation: string | null; rating: string | null; includes: string | null; excludes: string | null;
}
```

Before:
```ts
  setMilestones: (id: string, ms: { seq: number; title: string; pct: number }[]) =>
```
After:
```ts
  setMilestones: (id: string, ms: { seq: number; title: string; pct: number; inspection?: InspectionTerms | null }[]) =>
```

Before:
```ts
  milestoneProposal: (id: string, seq: number) =>
    req<Proposal>('GET', `/v1/deals/${id}/milestones/${seq}/proposal?kind=RELEASE`),
```
After:
```ts
  milestoneProposal: (id: string, seq: number) =>
    req<Proposal>('GET', `/v1/deals/${id}/milestones/${seq}/proposal?kind=RELEASE`),

  // ---- Inspections: the parties' cards (DealDetail) and SettlX's console (Inspections.tsx)
  dealInspections: (dealId: string) => req<DealInspections>('GET', `/v1/deals/${dealId}/inspections`),
  setInspectionSite: (dealId: string, seq: number, site: InspectionSite, window: InspectionWindow) =>
    req<InspectionMilestoneView>('PUT', `/v1/deals/${dealId}/milestones/${seq}/inspection-site`, { site, window }),
  /** The guaranty-fund charge the buyer signs to accept an offer (securex-sign.ts signOfferFee). */
  inspectionOfferSignPayload: (dealId: string, orderId: string, offerId: string) =>
    req<{ payload: { domain: any; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> }; address: string }>(
      'GET', `/v1/deals/${dealId}/inspections/orders/${orderId}/offers/${offerId}/sign`),
  acceptInspectionOffer: (dealId: string, orderId: string, offerId: string, signature: string) =>
    req<InspectionOrderView>('POST', `/v1/deals/${dealId}/inspections/orders/${orderId}/offers/${offerId}/accept`, { signature }),
  acceptInspectionWithReserve: (dealId: string, orderId: string, note: string) =>
    req<InspectionOrderView>('POST', `/v1/deals/${dealId}/inspections/orders/${orderId}/accept-with-reserve`, { note }),
  waiveInspection: (dealId: string, seq: number) =>
    req<{ ok: boolean }>('POST', `/v1/deals/${dealId}/milestones/${seq}/inspection/waive`, {}),
  reopenInspection: (dealId: string, seq: number) =>
    req<InspectionOrderView>('POST', `/v1/deals/${dealId}/milestones/${seq}/inspection/reopen`, {}),
  /** A report, photo or certificate, held in memory as a Blob (see fetchDocument). */
  inspectionFile: (fileId: string): Promise<Blob> => fetchDocument(`/v1/inspections/files/${encodeURIComponent(fileId)}`),
  inspectionInbox: () => req<InspectionInboxItem[]>('GET', '/v1/inspections/inbox'),
  inspectionQueue: (all = false) => req<InspectionQueueRow[]>('GET', `/v1/inspections/queue${all ? '?all=1' : ''}`),
  inspectionOrder: (orderId: string) => req<InspectionOrderDetail>('GET', `/v1/inspections/orders/${orderId}`),
  markInspectionQuoting: (orderId: string, externalRef: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/quoting`, { externalRef }),
  addInspectionOffer: (orderId: string, offer: InspectionOfferInput) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/offers`, offer),
  scheduleInspection: (orderId: string, date: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/schedule`, { date }),
  uploadInspectionFile: (orderId: string, kind: InspectionFileKind, file: File) =>
    uploadFile<InspectionFileView>(`/v1/inspections/orders/${orderId}/files?kind=${kind}`, file),
  publishInspectionReport: (orderId: string, verdict: InspectionVerdict,
    results: Array<{ criterion: string; measured: string; ok: boolean; comment: string | null }>) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/report`, { verdict, results }),
  cancelInspection: (orderId: string, cancellationFee: string | null) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/cancel`, { cancellationFee }),
  closeInspection: (orderId: string) => req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/close`, {}),
  markInspectionRefundPaid: (orderId: string, reference: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/refund-paid`, { reference }),
```

- [ ] **Step 2: The fee signature**

In `apps/web/src/securex-sign.ts`, before:
```ts
  const signature = await signTypedDataForDeal(dealId, domain, types, value);
  return step === 'permit' ? { signature, permitDeadline: Number(value.deadline) } : { signature };
}
```
After:
```ts
  const signature = await signTypedDataForDeal(dealId, domain, types, value);
  return step === 'permit' ? { signature, permitDeadline: Number(value.deadline) } : { signature };
}

/**
 * Accepting an inspection offer: sign the guaranty-fund charge of exactly
 * its price, with this deal's key, in this browser. The server builds the
 * message from the offer as stored and charges the fund on this signature at
 * once, so the buyer never signs a figure they were not shown.
 */
export async function signOfferFee(dealId: string, orderId: string, offerId: string): Promise<string> {
  if (!isUnlocked()) throw new LockedError();
  await ensureReturnPermit(dealId);
  const { payload } = await withDealKey(dealId, () => api.inspectionOfferSignPayload(dealId, orderId, offerId));
  return signTypedDataForDeal(dealId, payload.domain, payload.types, payload.value);
}
```

- [ ] **Step 3: Typecheck**

Run: `cd apps/web && npx tsc -b`
Expected: exits 0.

- [ ] **Step 4: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/securex-sign.ts
git commit -m "The app can read and move inspections through the deal-engine's routes, send a milestone's inspection terms with the milestones, and sign an offer's fee as a guaranty-fund charge with the deal's key"
```

---

### Task 14: The buyer marks milestones for inspection when creating a deal

**Files:**
- Create: `apps/web/src/components/InspectionTermsEditor.tsx`
- Modify: `apps/web/src/components/CreateDealModal.tsx`

**Interfaces:**
- Consumes: Task 1 `INSPECTION_SCOPES`, `parseInspectionTerms`; Task 13 `api.setMilestones`; Task 4 `inspectionRefusal`.
- Produces: `InspectionTermsEditor({ value, onChange })`, `type InspectionDraft = InspectionTerms | null`, `inspectionDraftValid(d): boolean`.

- [ ] **Step 1: The editor**

Create `apps/web/src/components/InspectionTermsEditor.tsx`:

```tsx
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { INSPECTION_PACKING_TYPES, INSPECTION_QUANTITY_UNITS, INSPECTION_SCOPES, parseInspectionTerms } from '@settlx/shared';
import type {
  InspectionCriterion, InspectionGoods, InspectionPackingType, InspectionQuantityUnit, InspectionScope, InspectionTerms,
} from '@settlx/shared';
import { Checkbox } from './Checkbox';
import { SelectModal } from './SelectModal';

/** A milestone's inspection as the buyer drafts it; null when the milestone is not inspected. */
export type InspectionDraft = InspectionTerms | null;

/** The server's own rule (parseInspectionTerms), so the form never sends what the server refuses. */
export function inspectionDraftValid(d: InspectionDraft): boolean {
  return d === null || parseInspectionTerms(d).ok;
}

const EMPTY_CRITERION: InspectionCriterion = { name: '', target: '', limit: '', unit: '' };

/**
 * The Inspection toggle under a milestone, opening the quantity and packing
 * to inspect (Outspection's form asks for both, and they become terms the
 * seller accepts), the scopes and the contract criteria.
 */
export function InspectionTermsEditor({ value, onChange }: { value: InspectionDraft; onChange: (v: InspectionDraft) => void }) {
  const { t } = useTranslation();
  const setScope = (s: InspectionScope, on: boolean) => {
    if (!value) return;
    onChange({ ...value, scopes: on ? [...value.scopes, s] : value.scopes.filter((x) => x !== s) });
  };
  const setCriterion = (i: number, patch: Partial<InspectionCriterion>) => {
    if (!value) return;
    onChange({ ...value, criteria: value.criteria.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  };
  const setGoods = (patch: Partial<InspectionGoods>) => {
    if (!value) return;
    onChange({ ...value, goods: { ...value.goods, ...patch } });
  };
  return (
    <div className="mt-2 pl-9 space-y-3">
      <Checkbox checked={value !== null} label={t('inspections.toggle')} hint={t('inspections.toggleHint')}
        onChange={(on) => onChange(on ? {
          scopes: ['quantity', 'condition'], criteria: [], goods: { quantity: '', unit: 't', packing: 'bulk', packingDetail: '' },
        } : null)} />
      {value && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 items-end">
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.quantity')}</span>
              <input className="field w-full" inputMode="decimal" value={value.goods.quantity}
                onChange={(e) => setGoods({ quantity: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.unit')}</span>
              <SelectModal value={value.goods.unit}
                options={INSPECTION_QUANTITY_UNITS.map((u) => ({ value: u, label: t(`inspections.units.${u}`) }))}
                placeholder={t('inspections.unit')} title={t('inspections.unit')}
                onChange={(v) => setGoods({ unit: v as InspectionQuantityUnit })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.packing')}</span>
              <SelectModal value={value.goods.packing}
                options={INSPECTION_PACKING_TYPES.map((p) => ({ value: p, label: t(`inspections.packingTypes.${p}`) }))}
                placeholder={t('inspections.packing')} title={t('inspections.packing')}
                onChange={(v) => setGoods({ packing: v as InspectionPackingType })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.packingDetail')}</span>
              <input className="field w-full" value={value.goods.packingDetail}
                onChange={(e) => setGoods({ packingDetail: e.target.value })} />
            </label>
          </div>
          <div>
            <span className="label block mb-1.5">{t('inspections.scopesLabel')}</span>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {INSPECTION_SCOPES.map((s) => (
                <Checkbox key={s} checked={value.scopes.includes(s)} onChange={(on) => setScope(s, on)} label={t(`inspections.scope.${s}`)} />
              ))}
            </div>
          </div>
          <div className="space-y-2">
            <span className="label block">{t('inspections.criteriaLabel')}</span>
            {value.criteria.map((c, i) => (
              <div key={i} className="grid grid-cols-[1fr_5rem_5rem_4rem_auto] gap-2 items-center">
                <input className="field" placeholder={t('inspections.criterionName')} value={c.name}
                  onChange={(e) => setCriterion(i, { name: e.target.value })} />
                <input className="field" placeholder={t('inspections.criterionTarget')} value={c.target}
                  onChange={(e) => setCriterion(i, { target: e.target.value })} />
                <input className="field" placeholder={t('inspections.criterionLimit')} value={c.limit}
                  onChange={(e) => setCriterion(i, { limit: e.target.value })} />
                <input className="field" placeholder={t('inspections.criterionUnit')} value={c.unit}
                  onChange={(e) => setCriterion(i, { unit: e.target.value })} />
                <button type="button" className="icon-btn hover:!text-red-400" aria-label={t('common.remove')}
                  onClick={() => onChange({ ...value, criteria: value.criteria.filter((_, j) => j !== i) })}><X size={14} /></button>
              </div>
            ))}
            <p className="text-cream-dim/60 text-xs">{t('inspections.criteriaHint')}</p>
            <button type="button" className="text-gold hover:text-gold-soft text-sm"
              onClick={() => onChange({ ...value, criteria: [...value.criteria, { ...EMPTY_CRITERION }] })}>
              {t('inspections.addCriterion')}
            </button>
          </div>
          {!inspectionDraftValid(value) && <p className="text-red-600 dark:text-red-400 text-xs">{t('inspections.termsInvalid')}</p>}
        </div>
      )}
    </div>
  );
}
```

- [ ] **Step 2: Put it under each milestone of the deal creation form**

In `apps/web/src/components/CreateDealModal.tsx`:

Before:
```ts
import { railLabel } from '../rail-names';
```
After:
```ts
import { railLabel } from '../rail-names';
import { InspectionTermsEditor, inspectionDraftValid } from './InspectionTermsEditor';
import type { InspectionDraft } from './InspectionTermsEditor';
import { inspectionRefusal } from '../inspection-refusal';
```

Before:
```ts
type MilestoneRow = { title: string; pct: number };
```
After:
```ts
type MilestoneRow = { title: string; pct: number; inspection: InspectionDraft };
```

Before:
```ts
  const [milestones, setMilestones] = useState<MilestoneRow[]>([{ title: '', pct: 100 }]);
```
After:
```ts
  // Row 0's inspection is also the single default milestone's when the deal is not split.
  const [milestones, setMilestones] = useState<MilestoneRow[]>([{ title: '', pct: 100, inspection: null }]);
```

Before:
```ts
  const milestonesValid = !customMilestones || (pctOk && pctSharesOk && milestonesNamed);
```
After:
```ts
  const inspectionsValid = (customMilestones ? milestones : milestones.slice(0, 1)).every((m) => inspectionDraftValid(m.inspection));
  const milestonesValid = inspectionsValid && (!customMilestones || (pctOk && pctSharesOk && milestonesNamed));
```

Before:
```ts
  const addMilestone = () => setMilestones((ms) => [...ms, { title: '', pct: 0 }]);
```
After:
```ts
  const addMilestone = () => setMilestones((ms) => [...ms, { title: '', pct: 0, inspection: null }]);
```

Before:
```ts
        setMilestones(fields.milestones.map((m) => ({ title: m.title, pct: m.pct })));
```
After:
```ts
        setMilestones(fields.milestones.map((m) => ({ title: m.title, pct: m.pct, inspection: null })));
```

Before:
```ts
      const finalMilestones = customMilestones
        ? milestones.map((m, i) => ({ seq: i + 1, title: m.title.trim(), pct: Math.round(m.pct) }))
        : [{ seq: 1, title: t('deals.defaultMilestoneTitle'), pct: 100 }];
```
After:
```ts
      const finalMilestones = customMilestones
        ? milestones.map((m, i) => ({ seq: i + 1, title: m.title.trim(), pct: Math.round(m.pct), inspection: m.inspection }))
        : [{ seq: 1, title: t('deals.defaultMilestoneTitle'), pct: 100, inspection: milestones[0].inspection }];
```

Before (in `create`'s catch):
```ts
        setErr(e.message);
        setErrCode(e?.body?.code ?? null);
```
After:
```ts
        setErr(inspectionRefusal(e, t) ?? e.message);
        setErrCode(e?.body?.code ?? null);
```

Before (the custom milestone rows):
```tsx
                    return (
                    <div key={i} className="flex gap-3 items-center">
                      <span className="text-cream-dim text-xs w-6">{i + 1}</span>
                      <input className="field flex-1" placeholder={t('deals.milestonePlaceholder')}
                        value={m.title} onChange={(e) => setMilestone(i, { title: e.target.value })} />
                      <input type="number" min={0} max={100} className={`field w-24 ${shareOk ? '' : '!border-red-500/60'}`} placeholder="%"
                        value={m.pct} onChange={(e) => setMilestone(i, { pct: Number(e.target.value) })} />
                      <button onClick={() => removeMilestone(i)} disabled={milestones.length <= 1}
                        className="icon-btn hover:!text-red-400 disabled:opacity-30" aria-label={t('common.remove')}><X size={14} /></button>
                    </div>
                    );
```
After:
```tsx
                    return (
                    <div key={i}>
                    <div className="flex gap-3 items-center">
                      <span className="text-cream-dim text-xs w-6">{i + 1}</span>
                      <input className="field flex-1" placeholder={t('deals.milestonePlaceholder')}
                        value={m.title} onChange={(e) => setMilestone(i, { title: e.target.value })} />
                      <input type="number" min={0} max={100} className={`field w-24 ${shareOk ? '' : '!border-red-500/60'}`} placeholder="%"
                        value={m.pct} onChange={(e) => setMilestone(i, { pct: Number(e.target.value) })} />
                      <button onClick={() => removeMilestone(i)} disabled={milestones.length <= 1}
                        className="icon-btn hover:!text-red-400 disabled:opacity-30" aria-label={t('common.remove')}><X size={14} /></button>
                    </div>
                    <InspectionTermsEditor value={m.inspection} onChange={(inspection) => setMilestone(i, { inspection })} />
                    </div>
                    );
```

Before:
```tsx
                  <button onClick={addMilestone} type="button" className="text-gold hover:text-gold-soft text-sm">{t('deals.addMilestone')}</button>
                </div>
              )}
```
After:
```tsx
                  <button onClick={addMilestone} type="button" className="text-gold hover:text-gold-soft text-sm">{t('deals.addMilestone')}</button>
                </div>
              )}
              {!customMilestones && (
                <InspectionTermsEditor value={milestones[0].inspection} onChange={(inspection) => setMilestone(0, { inspection })} />
              )}
```

Before (review step):
```tsx
                {(customMilestones ? milestones : [{ title: t('deals.defaultMilestoneTitle'), pct: 100 }]).map((m, i) => (
                  <li key={i} className="flex justify-between">
                    <span className="text-cream-dim">{i + 1}. {m.title || t('deals.reviewNotSet')}</span>
```
After:
```tsx
                {(customMilestones ? milestones : [{ title: t('deals.defaultMilestoneTitle'), pct: 100, inspection: milestones[0].inspection }]).map((m, i) => (
                  <li key={i} className="flex justify-between">
                    <span className="text-cream-dim">{i + 1}. {m.title || t('deals.reviewNotSet')}{m.inspection ? ` · ${t('inspections.inspected')}` : ''}</span>
```

- [ ] **Step 3: Typecheck and build**

Run: `cd apps/web && npx tsc -b`
Expected: exits 0.

- [ ] **Step 4: Commit**

```bash
git add apps/web/src/components/InspectionTermsEditor.tsx apps/web/src/components/CreateDealModal.tsx
git commit -m "Creating a deal, the buyer can tick Inspection under any milestone, the single default one included, state the quantity, unit and packing to inspect, pick what is checked and list the contract criteria, which the form checks by the server's own rule and sends with the milestones; the review step marks the inspected milestones"
```

---

### Task 15: The seller enters the inspection site; the deal page loads inspections

**Files:**
- Create: `apps/web/src/components/InspectionSiteForm.tsx`
- Create: `apps/web/src/components/InspectionsSection.tsx`
- Modify: `apps/web/src/DealDetail.tsx`
- Modify: `apps/web/src/api.ts` (remove `authoriseSecurexCharge`)
- Modify: `apps/web/src/locales/{en,fr,zh,uk,ru}.json` (remove `dealDetail.approveInspectionFee`)

**Interfaces:**
- Consumes: Tasks 12, 13; Task 4 `inspectionRefusal`.
- Produces: `InspectionSiteForm({ dealId, milestone, editable, onSaved })`, `InspectionTermsSummary({ milestone })`, `InspectionSiteSummary({ milestone })`, `InspectionsSection({ deal, data, me, onChanged })`.

- [ ] **Step 1: The site form and the terms summary**

Create `apps/web/src/components/InspectionSiteForm.tsx`:

```tsx
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { INSPECTION_SITE_TYPES, parseInspectionSite, parseInspectionWindow } from '@settlx/shared';
import type { InspectionSite, InspectionSiteType, InspectionWindow } from '@settlx/shared';
import { api, COUNTRIES } from '../api';
import type { InspectionMilestoneView } from '../api';
import { inspectionRefusal } from '../inspection-refusal';
import { useToast } from '../toast';
import { SelectModal } from './SelectModal';
import { Spinner } from './Loading';

const EMPTY_SITE: InspectionSite = { country: '', city: '', siteType: 'port', address: '', contactName: '', contactPhone: '' };
const today = () => new Date().toISOString().slice(0, 10);

/** What the buyer asked to be checked on a milestone: the quantity and packing, the scopes and the contract criteria. */
export function InspectionTermsSummary({ milestone }: { milestone: InspectionMilestoneView }) {
  const { t } = useTranslation();
  const g = milestone.goods;
  return (
    <div className="text-sm space-y-1">
      {g && (
        <div className="text-cream-dim">
          {t('inspections.goodsLine', {
            quantity: g.quantity, unit: t(`inspections.units.${g.unit}`), packing: t(`inspections.packingTypes.${g.packing}`),
          })}{g.packingDetail ? ` (${g.packingDetail})` : ''}
        </div>
      )}
      <div className="text-cream-dim">
        {t('inspections.scopesLabel')}: {milestone.scopes.map((s) => t(`inspections.scope.${s}`)).join(', ')}
      </div>
      {milestone.criteria.length === 0 ? (
        <div className="text-cream-dim/60 text-xs">{t('inspections.noCriteria')}</div>
      ) : (
        <ul className="text-xs text-cream-dim list-disc pl-5">
          {milestone.criteria.map((c) => (
            <li key={c.name}>{c.name}: {[c.target, c.limit].filter(Boolean).join(' / ')} {c.unit}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Where and when the goods can be inspected, once given. */
export function InspectionSiteSummary({ milestone }: { milestone: InspectionMilestoneView }) {
  const { t, i18n } = useTranslation();
  const { site, window } = milestone;
  if (!site || !window) return <p className="text-cream-dim/60 text-xs">{t('inspections.siteMissing')}</p>;
  const country = COUNTRIES.find((c) => c.code === site.country)?.[i18n.language === 'fr' ? 'fr' : 'en'] ?? site.country;
  return (
    <div className="text-xs text-cream-dim space-y-0.5">
      <div>{t('inspections.siteLine', { siteType: t(`inspections.siteTypes.${site.siteType}`), address: site.address, city: site.city, country })}</div>
      <div>{t('inspections.windowLine', { from: window.from, to: window.to })}</div>
      <div>{t('inspections.contactLine', { name: site.contactName, phone: site.contactPhone })}</div>
    </div>
  );
}

/**
 * Where and when a milestone's goods can be inspected, entered by the seller
 * (or the buyer) while the deal is negotiated. The seller cannot accept the
 * deal until every inspected milestone has one (server: INSPECTION_SITE_REQUIRED).
 */
export function InspectionSiteForm({ dealId, milestone, editable, onSaved }: {
  dealId: string; milestone: InspectionMilestoneView; editable: boolean; onSaved: () => Promise<void> | void;
}) {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const [site, setSite] = useState<InspectionSite>(milestone.site ?? EMPTY_SITE);
  const [win, setWin] = useState<InspectionWindow>(milestone.window ?? { from: '', to: '' });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const valid = parseInspectionSite(site).ok && parseInspectionWindow(win, today()).ok;
  const countryOptions = COUNTRIES.map((c) => ({ value: c.code, label: i18n.language === 'fr' ? c.fr : c.en }));
  const typeOptions = INSPECTION_SITE_TYPES.map((s) => ({ value: s, label: t(`inspections.siteTypes.${s}`) }));

  const save = async () => {
    setBusy(true); setErr('');
    try {
      await api.setInspectionSite(dealId, milestone.seq, site, win);
      toast.success(t('inspections.siteSaved'));
      await onSaved();
    } catch (e: any) {
      setErr(inspectionRefusal(e, t) ?? e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-xl border border-ink-600 p-4 space-y-3">
      <div className="text-cream font-medium">{t('inspections.milestoneLine', { seq: milestone.seq, title: milestone.title })}</div>
      <InspectionTermsSummary milestone={milestone} />
      {!editable ? <InspectionSiteSummary milestone={milestone} /> : (
        <>
          <p className="text-cream-dim text-xs">{t('inspections.siteHint')}</p>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.country')}</span>
              <SelectModal value={site.country} options={countryOptions} placeholder={t('inspections.country')} title={t('inspections.country')}
                searchPlaceholder={t('deals.searchCountryPlaceholder')} onChange={(country) => setSite({ ...site, country })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.city')}</span>
              <input className="field w-full" value={site.city} onChange={(e) => setSite({ ...site, city: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.siteType')}</span>
              <SelectModal value={site.siteType} options={typeOptions} placeholder={t('inspections.siteType')} title={t('inspections.siteType')}
                onChange={(v) => setSite({ ...site, siteType: v as InspectionSiteType })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.address')}</span>
              <input className="field w-full" value={site.address} onChange={(e) => setSite({ ...site, address: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.contactName')}</span>
              <input className="field w-full" value={site.contactName} onChange={(e) => setSite({ ...site, contactName: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.contactPhone')}</span>
              <input type="tel" className="field w-full" value={site.contactPhone} onChange={(e) => setSite({ ...site, contactPhone: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.windowFrom')}</span>
              <input type="date" className="field w-full" min={today()} value={win.from} onChange={(e) => setWin({ ...win, from: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.windowTo')}</span>
              <input type="date" className="field w-full" min={win.from || today()} value={win.to} onChange={(e) => setWin({ ...win, to: e.target.value })} />
            </label>
          </div>
          {!valid && <p className="text-cream-dim/70 text-xs">{t('inspections.siteIncomplete')}</p>}
          {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
          <button className="btn-gold text-sm" disabled={busy || !valid} onClick={save}>
            {busy ? <Spinner size={13} /> : t('inspections.saveSite')}
          </button>
        </>
      )}
    </div>
  );
}
```

Create `apps/web/src/components/InspectionsSection.tsx`:

```tsx
import { useTranslation } from 'react-i18next';
import type { Deal, DealInspections } from '../api';
import { InspectionSiteForm, InspectionSiteSummary, InspectionTermsSummary } from './InspectionSiteForm';

/**
 * A deal's inspected milestones. While the deal is negotiated (DRAFT,
 * PROPOSED) each shows its terms and the site form, editable by the buyer and
 * the seller; once agreed, its terms and its site.
 */
export function InspectionsSection({ deal, data, me, onChanged }: {
  deal: Deal; data: DealInspections;
  /** The session's identity on this deal: BUYER, SELLER, or an operator's institution. */
  me?: string;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const negotiating = deal.state === 'DRAFT' || deal.state === 'PROPOSED';
  const party = me === 'BUYER' || me === 'SELLER';
  return (
    <section className="panel p-6 lc-noprint">
      <h3 className="text-lg mb-4">{t('inspections.title')}</h3>
      <div className="space-y-4">
        {data.milestones.map((m) => negotiating ? (
          <InspectionSiteForm key={m.seq} dealId={deal.id} milestone={m} editable={party} onSaved={onChanged} />
        ) : (
          <div key={m.seq} className="rounded-xl border border-ink-600 p-4 space-y-2">
            <div className="text-cream font-medium">{t('inspections.milestoneLine', { seq: m.seq, title: m.title })}</div>
            <InspectionTermsSummary milestone={m} />
            <InspectionSiteSummary milestone={m} />
          </div>
        ))}
      </div>
    </section>
  );
}
```

- [ ] **Step 2: Load inspections on the deal page and hold the seller's Accept**

In `apps/web/src/DealDetail.tsx`:

Before:
```ts
import { ensureReturnPermit, signedBody, securexRefusal, signSecurexStep } from './securex-sign';
```
After:
```ts
import { ensureReturnPermit, signedBody, securexRefusal } from './securex-sign';
```

Before:
```ts
import type { Deal, Milestone, DealDocument, Contact, Mission, GeneratedDocument, OfficialDocType, Amendment, MyProfile } from './api';
```
After:
```ts
import type { Deal, Milestone, DealDocument, Contact, Mission, GeneratedDocument, OfficialDocType, Amendment, MyProfile, DealInspections } from './api';
```

Before:
```ts
import { railLabel } from './rail-names';
```
After:
```ts
import { railLabel } from './rail-names';
import { InspectionsSection } from './components/InspectionsSection';
import { inspectionRefusal } from './inspection-refusal';
```

Before:
```ts
  const [missions, setMissions] = useState<Mission[]>([]);
```
After:
```ts
  const [missions, setMissions] = useState<Mission[]>([]);
  // The deal's inspected milestones and their orders (components/InspectionsSection.tsx).
  const [inspections, setInspections] = useState<DealInspections | null>(null);
```

Before:
```ts
    await api.dealMissions(id).then(setMissions).catch(() => {});
```
After:
```ts
    await api.dealMissions(id).then(setMissions).catch(() => {});
    await api.dealInspections(id).then(setInspections).catch(() => setInspections(null));
```

Before:
```ts
      setLog((l) => [{ label, ok: false, detail: modeRefusal(e, t, 'accept')?.text ?? securexRefusal(e) ?? e.message }, ...l]);
```
After:
```ts
      setLog((l) => [{ label, ok: false, detail: modeRefusal(e, t, 'accept')?.text ?? inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message }, ...l]);
```

Before:
```ts
      if (r) setAcceptRefusal(r); else setAcceptErr(securexRefusal(e) ?? e.message);
```
After:
```ts
      if (r) setAcceptRefusal(r); else setAcceptErr(inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message);
```

Before:
```ts
  const sellerCanRespond = isSeller && state === 'PROPOSED';
```
After:
```ts
  const sellerCanRespond = isSeller && state === 'PROPOSED';
  // The seller accepts only once every inspected milestone has its site and window (server: INSPECTION_SITE_REQUIRED).
  const sitesMissing = !!inspections?.milestones.some((m) => m.siteMissing);
```

Before:
```tsx
                  <button disabled={!!busy} className="btn-gold"
                    onClick={() => deal.privacy === 'PUBLIC' ? openAccept()
```
After:
```tsx
                  <button disabled={!!busy || sitesMissing} className="btn-gold"
                    title={sitesMissing ? t('inspections.siteMissingAccept') : undefined}
                    onClick={() => deal.privacy === 'PUBLIC' ? openAccept()
```

Before:
```tsx
        <div className="mt-5">
          <DealTimeline deal={deal} />
```
After:
```tsx
        {sellerCanRespond && sitesMissing && (
          <div className="mt-3 flex flex-wrap items-center gap-3 text-sm text-cream-dim">
            <span>{t('inspections.siteMissingAccept')}</span>
            <button className="btn text-sm" onClick={() => setActiveTab('milestones')}>{t('inspections.goToSites')}</button>
          </div>
        )}
        <div className="mt-5">
          <DealTimeline deal={deal} />
```

Before:
```tsx
      {/* --- physical control (missions) --- */}
      {missions.length > 0 && (
```
After:
```tsx
      {inspections && inspections.milestones.length > 0 && (
        <InspectionsSection deal={deal} data={inspections} me={me} onChanged={reload} />
      )}

      {/* --- physical control (missions) --- */}
      {missions.length > 0 && (
```

Remove the retired mission fee approval (the server answers 410 on it now). Before:
```tsx
                {/* On SecureX the escrow pays nothing from the buyer's
                    guaranty fund without their signature, so the buyer
                    approves each inspection fee here. */}
                {deal.settlementChain === 'securex' && me === 'BUYER' && m.milestone
                  && m.status !== 'PAID' && m.status !== 'DECLINED' && (
                  <button disabled={!!busy} className="btn text-sm mt-3"
                    onClick={() => run(`approve inspection fee #${m.milestone!.seq}`, async () => {
                      const s = await signSecurexStep(id, `charge-${m.milestone!.seq}`);
                      return api.authoriseSecurexCharge(id, m.milestone!.seq, s.signature);
                    }, (r) => ({ detail: r.paidTxHash ? 'approved · paid' : 'approved', tx: r.paidTxHash }))}>
                    {t('dealDetail.approveInspectionFee', { fee: fmtMoney(m.feeAmount ?? '') })}
                  </button>
                )}

```
After: (nothing; the lines go)

In `apps/web/src/api.ts`, delete:
```ts
  /** The buyer agrees to a milestone's inspection fee being paid from their guaranty fund. */
  authoriseSecurexCharge: (dealId: string, seq: number, signature: string) =>
    req<{ authorised: boolean; paidTxHash?: string }>('POST', `/v1/deals/${dealId}/securex/charges/${seq}`, { signature }),
```

In each locale delete the now unused `dealDetail.approveInspectionFee` line (`en.json`, `fr.json`, `zh.json`: line 536; `uk.json`, `ru.json`: line 540; it is followed by `"finishNow"`, so no comma changes).

- [ ] **Step 3: Typecheck and build**

Run: `cd apps/web && npx tsc -b`
Expected: exits 0 (`signSecurexStep` was used only by the removed button, hence its import went; `fmtMoney` stays used by the milestone amounts).
Run: `cd apps/web && SETTLX_BASE=app pnpm build` (Git Bash; PowerShell: `$env:SETTLX_BASE='app'; pnpm build`)
Expected: build succeeds.

- [ ] **Step 4: Commit**

```bash
git add apps/web/src/components/InspectionSiteForm.tsx apps/web/src/components/InspectionsSection.tsx apps/web/src/DealDetail.tsx apps/web/src/api.ts apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "While a deal is negotiated, its inspected milestones show the quantity, packing and what is checked, and a form where the seller, or the buyer, enters the inspection site, contact and window; the seller's Accept stays disabled until each is given, with a link to the form, and the retired mission fee approval is gone from the deal page"
```

---

### Task 15a: The buyer tops up the guaranty fund from the deal page

**Files:**
- Create: `apps/web/src/components/TopUpPanel.tsx`
- Modify: `apps/web/src/api.ts` (types; three methods; `AccountEntry.kind`)
- Modify: `apps/web/src/securex-sign.ts` (`signTopUp`)
- Modify: `apps/web/src/DealDetail.tsx` (render the panel)
- Modify: `apps/web/src/locales/{en,fr,zh,uk,ru}.json` (`topUp` namespace; `DEAL_TOPUP` account entry)

**Interfaces:**
- Consumes: Task 11a routes and `fundRefusal`; Task 13 client conventions.
- Produces: `TopUpPanel({ dealId, currency, isBuyer, onChanged })` rendered with `id="guaranty-fund"` (Task 16's FUND_SHORT button scrolls to it); `api.fundTopUps`, `api.topUpSignPayload`, `api.topUpFund`; `signTopUp(dealId, amount)`.

- [ ] **Step 1: Client and signature**

In `apps/web/src/api.ts`, before:
```ts
  kind: 'DEPOSIT' | 'DEAL_FUND' | 'DEAL_RETURN' | 'WITHDRAW' | 'WITHDRAW_REVERSED' | 'DEVNET_TOPUP';
```
After:
```ts
  kind: 'DEPOSIT' | 'DEAL_FUND' | 'DEAL_TOPUP' | 'DEAL_RETURN' | 'WITHDRAW' | 'WITHDRAW_REVERSED' | 'DEVNET_TOPUP';
```

After the `InspectionOfferInput` interface (added in Task 13), insert:

```ts

// ---- The guaranty fund of a live SecureX deal, and the buyer's top-ups (server: /v1/deals/:id/securex/top-ups)
export interface FundTopUp {
  id: string; seq: number; amount: string; status: 'SIGNED' | 'DONE' | 'UNCONFIRMED' | 'FAILED';
  source: string | null; txHash: string | null; createdAt: string;
}
export interface FundTopUps { left: string | null; topUps: FundTopUp[] }
type SignablePayload = { domain: any; types: Record<string, Array<{ name: string; type: string }>>; value: Record<string, any> };
export interface TopUpSignPayload {
  seq: number; retry: boolean; amount: string; permitDeadline: string; permit: SignablePayload; topUp: SignablePayload;
}
```

Before:
```ts
  markInspectionRefundPaid: (orderId: string, reference: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/refund-paid`, { reference }),
```
After:
```ts
  markInspectionRefundPaid: (orderId: string, reference: string) =>
    req<InspectionOrderView>('POST', `/v1/inspections/orders/${orderId}/refund-paid`, { reference }),
  // ---- The guaranty fund (components/TopUpPanel.tsx)
  fundTopUps: (dealId: string) => req<FundTopUps>('GET', `/v1/deals/${dealId}/securex/top-ups`),
  topUpSignPayload: (dealId: string, amount: string) =>
    req<TopUpSignPayload>('GET', `/v1/deals/${dealId}/securex/top-ups/sign?amount=${encodeURIComponent(amount)}`),
  topUpFund: (dealId: string, body: { amount: string; seq: number; permitDeadline: number; permitSignature: string; topUpSignature: string }) =>
    req<{ txHash: string; seq: number; left: string | null }>('POST', `/v1/deals/${dealId}/securex/top-ups`, body),
```

In `apps/web/src/securex-sign.ts`, after the `signOfferFee` function (Task 13), insert:

```ts

/**
 * Add to the guaranty fund: sign, with this deal's key, the permit for
 * exactly the amount and the TopUpBuffer message the escrow checks. The
 * server relays both (POST /v1/deals/:id/securex/top-ups); the buyer sends
 * nothing from this browser.
 */
export async function signTopUp(dealId: string, amount: string) {
  if (!isUnlocked()) throw new LockedError();
  // The return permit takes the address's first permit nonce, as for every other step.
  await ensureReturnPermit(dealId);
  const p = await withDealKey(dealId, () => api.topUpSignPayload(dealId, amount));
  const permitSignature = await signTypedDataForDeal(dealId, p.permit.domain, p.permit.types, p.permit.value);
  const topUpSignature = await signTypedDataForDeal(dealId, p.topUp.domain, p.topUp.types, p.topUp.value);
  return { amount: p.amount, seq: p.seq, permitDeadline: Number(p.permitDeadline), permitSignature, topUpSignature };
}
```

- [ ] **Step 2: The panel**

Create `apps/web/src/components/TopUpPanel.tsx`:

```tsx
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { FundTopUps } from '../api';
import { securexRefusal, signTopUp } from '../securex-sign';
import { fundRefusal } from '../fund-refusal';
import { fmtMoney } from '../format';
import { Spinner } from './Loading';
import { StatusPill } from './StatusPill';

/**
 * A live SecureX deal's guaranty fund: what is left in it, and for the buyer
 * a way to add to it (DealEscrow.topUpBuffer), so a cost above what is left
 * -- an inspection offer, typically -- can still be accepted. What the deal
 * does not spend goes back to the buyer when it closes.
 */
export function TopUpPanel({ dealId, currency, isBuyer, onChanged }: {
  dealId: string; currency: string; isBuyer: boolean; onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [data, setData] = useState<FundTopUps | null>(null);
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');
  const load = () => { api.fundTopUps(dealId).then(setData).catch(() => setData(null)); };
  useEffect(() => { load(); }, [dealId]);
  const amountOk = /^\d+(\.\d{1,6})?$/.test(amount.trim()) && Number(amount) > 0;
  // A top-up sent but not confirmed: it is the only one that can be sent, again, for its amount,
  // under its own number (server: it lands at most once).
  const pending = data?.topUps.find((u) => u.status === 'UNCONFIRMED') ?? null;

  const submit = async (value: string) => {
    setBusy(true); setErr(''); setDone('');
    try {
      await api.topUpFund(dealId, await signTopUp(dealId, value));
      setAmount('');
      setDone(t('topUp.done'));
      load();
      await onChanged();
    } catch (e: any) {
      setErr(fundRefusal(e, t) ?? securexRefusal(e) ?? e.message);
      load();
    } finally {
      setBusy(false);
    }
  };

  return (
    <section id="guaranty-fund" className="panel p-6 lc-noprint space-y-3">
      <h3 className="text-lg">{t('topUp.title')}</h3>
      <p className="text-sm">
        {data?.left != null ? t('topUp.left', { amount: fmtMoney(data.left), currency }) : t('topUp.leftUnknown')}
      </p>
      {isBuyer && pending && (
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span>{t('topUp.pending', { amount: fmtMoney(pending.amount), currency })}</span>
          <button className="btn-gold text-sm" disabled={busy} onClick={() => submit(pending.amount)}>
            {busy ? <Spinner size={13} /> : t('topUp.retry')}
          </button>
        </div>
      )}
      {isBuyer && !pending && (
        <>
          <p className="text-cream-dim text-xs">{t('topUp.hint')}</p>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block w-48">
              <span className="label block mb-1.5">{t('topUp.amount', { currency })}</span>
              <input className="field w-full" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
            </label>
            <button className="btn-gold text-sm" disabled={busy || !amountOk} onClick={() => submit(amount.trim())}>
              {busy ? <Spinner size={13} /> : t('topUp.submit')}
            </button>
          </div>
        </>
      )}
      {done && <p className="text-emerald-700 dark:text-emerald-300 text-sm">{done}</p>}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      {data && data.topUps.length > 0 && (
        <div className="space-y-1">
          <span className="label block">{t('topUp.history')}</span>
          <ul className="text-xs text-cream-dim space-y-1">
            {data.topUps.map((u) => (
              <li key={u.id} className="flex flex-wrap items-center gap-2">
                <span>{fmtMoney(u.amount)} {currency}</span>
                <StatusPill label={t(`topUp.status.${u.status}`)} tone={u.status === 'DONE' ? 'emerald' : u.status === 'FAILED' ? 'red' : 'neutral'} />
                <span>{new Date(u.createdAt).toLocaleString()}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
```

- [ ] **Step 3: Show it on the deal page**

In `apps/web/src/DealDetail.tsx`, before:
```ts
import { InspectionsSection } from './components/InspectionsSection';
```
After:
```ts
import { InspectionsSection } from './components/InspectionsSection';
import { TopUpPanel } from './components/TopUpPanel';
```

Before:
```tsx
      {inspections && inspections.milestones.length > 0 && (
        <InspectionsSection deal={deal} data={inspections} me={me} onChanged={reload} />
      )}
```
After:
```tsx
      {deal.settlementChain === 'securex' && (state === 'ACTIVE' || state === 'DISPUTED') && (
        <TopUpPanel dealId={deal.id} currency={deal.rail === 'FIAT' && deal.currency ? deal.currency : deal.fundingCurrency}
          isBuyer={isBuyer} onChanged={reload} />
      )}
      {inspections && inspections.milestones.length > 0 && (
        <InspectionsSection deal={deal} data={inspections} me={me} onChanged={reload} />
      )}
```

- [ ] **Step 4: The words, in five languages**

In each locale, after the `DEAL_FUND` line of the account history's `kind` object, add the `DEAL_TOPUP` line:

| File | Line after which to insert | Line to insert |
|---|---|---|
| `en.json` | `      "DEAL_FUND": "Deal funded",` | `      "DEAL_TOPUP": "Guaranty fund topped up",` |
| `fr.json` | `      "DEAL_FUND": "Deal financé",` | `      "DEAL_TOPUP": "Fonds de garantie complété",` |
| `zh.json` | `      "DEAL_FUND": "交易出资",` | `      "DEAL_TOPUP": "追加担保金",` |
| `uk.json` | `      "DEAL_FUND": "Угоду профінансовано",` | `      "DEAL_TOPUP": "Гарантійний фонд поповнено",` |
| `ru.json` | `      "DEAL_FUND": "Сделка профинансирована",` | `      "DEAL_TOPUP": "Гарантийный фонд пополнен",` |

Each file now ends with the two lines `  }` (closing `inspections`, Task 12) and `}`. Replace them with `  },`, the block below, and a final `}`.

`en.json`:
```json
  "topUp": {
    "title": "Guaranty fund",
    "left": "Left in the fund: {{amount}} {{currency}}",
    "leftUnknown": "What is left in the fund could not be read right now.",
    "hint": "Add to the fund to pay a cost above what is left, an inspection for example. What the deal does not spend comes back to you when it closes.",
    "amount": "Amount ({{currency}})",
    "submit": "Top up",
    "done": "The fund has been topped up.",
    "history": "Top-ups",
    "status": { "SIGNED": "In progress", "DONE": "Added", "UNCONFIRMED": "Not confirmed", "FAILED": "Failed" },
    "pending": "A top-up of {{amount}} {{currency}} was sent but not confirmed. It can land only once: send it again to settle it.",
    "retry": "Send it again",
    "refusal": {
      "TOPUP_FUNDS_MISSING": "Your deal address does not hold this amount. A public deal is topped up only from what its deal address already holds. {{detail}}",
      "TOPUP_STALE": "Another top-up came first: sign again.",
      "TOPUP_PENDING": "Another top-up of this deal is pending: settle that one first. {{detail}}",
      "TOPUP_UNCONFIRMED": "The top-up was sent but not confirmed. It can land only once: send it again to settle it."
    }
  }
```

`fr.json`:
```json
  "topUp": {
    "title": "Fonds de garantie",
    "left": "Reste dans le fonds : {{amount}} {{currency}}",
    "leftUnknown": "Le solde du fonds n’a pas pu être lu pour l’instant.",
    "hint": "Complétez le fonds pour payer un coût supérieur à ce qui reste, une inspection par exemple. Ce que l’opération ne dépense pas vous revient à sa clôture.",
    "amount": "Montant ({{currency}})",
    "submit": "Compléter",
    "done": "Le fonds a été complété.",
    "history": "Compléments",
    "status": { "SIGNED": "En cours", "DONE": "Ajouté", "UNCONFIRMED": "Non confirmé", "FAILED": "Échoué" },
    "pending": "Un complément de {{amount}} {{currency}} a été envoyé sans confirmation. Il ne peut aboutir qu’une fois : renvoyez-le pour le régler.",
    "retry": "Le renvoyer",
    "refusal": {
      "TOPUP_FUNDS_MISSING": "Votre adresse d’opération ne détient pas ce montant. Une opération publique n’est complétée qu’à partir de ce que détient déjà son adresse. {{detail}}",
      "TOPUP_STALE": "Un autre complément est passé avant : signez à nouveau.",
      "TOPUP_PENDING": "Un autre complément de cette opération est en attente : réglez-le d’abord. {{detail}}",
      "TOPUP_UNCONFIRMED": "Le complément a été envoyé sans confirmation. Il ne peut aboutir qu’une fois : renvoyez-le pour le régler."
    }
  }
```

`zh.json`:
```json
  "topUp": {
    "title": "担保金",
    "left": "担保金余额：{{amount}} {{currency}}",
    "leftUnknown": "暂时无法读取担保金余额。",
    "hint": "追加担保金以支付超出余额的费用，例如检验费。交易未用完的部分将在交易结束时退还给您。",
    "amount": "金额（{{currency}}）",
    "submit": "追加",
    "done": "担保金已追加。",
    "history": "追加记录",
    "status": { "SIGNED": "处理中", "DONE": "已追加", "UNCONFIRMED": "未确认", "FAILED": "失败" },
    "pending": "一笔 {{amount}} {{currency}} 的追加已发出但未确认。它只能成功一次：请重新发送以完成它。",
    "retry": "重新发送",
    "refusal": {
      "TOPUP_FUNDS_MISSING": "您的交易地址没有这笔金额。公开交易只能用其交易地址已持有的资金追加。{{detail}}",
      "TOPUP_STALE": "另一笔追加已先完成：请重新签名。",
      "TOPUP_PENDING": "该交易另有一笔追加待处理：请先完成那一笔。{{detail}}",
      "TOPUP_UNCONFIRMED": "追加已发出但未确认。它只能成功一次：请重新发送以完成它。"
    }
  }
```

`uk.json`:
```json
  "topUp": {
    "title": "Гарантійний фонд",
    "left": "Залишок у фонді: {{amount}} {{currency}}",
    "leftUnknown": "Наразі не вдалося прочитати залишок фонду.",
    "hint": "Поповніть фонд, щоб оплатити витрату понад залишок, наприклад інспекцію. Те, що угода не витратить, повернеться вам після її закриття.",
    "amount": "Сума ({{currency}})",
    "submit": "Поповнити",
    "done": "Фонд поповнено.",
    "history": "Поповнення",
    "status": { "SIGNED": "Виконується", "DONE": "Додано", "UNCONFIRMED": "Не підтверджено", "FAILED": "Не вдалося" },
    "pending": "Поповнення на {{amount}} {{currency}} надіслано, але не підтверджено. Воно може пройти лише раз: надішліть його знову, щоб завершити.",
    "retry": "Надіслати знову",
    "refusal": {
      "TOPUP_FUNDS_MISSING": "На адресі вашої угоди немає цієї суми. Публічна угода поповнюється лише з того, що вже є на її адресі. {{detail}}",
      "TOPUP_STALE": "Інше поповнення відбулося раніше: підпишіть ще раз.",
      "TOPUP_PENDING": "Інше поповнення цієї угоди очікує: спершу завершіть його. {{detail}}",
      "TOPUP_UNCONFIRMED": "Поповнення надіслано, але не підтверджено. Воно може пройти лише раз: надішліть його знову, щоб завершити."
    }
  }
```

`ru.json`:
```json
  "topUp": {
    "title": "Гарантийный фонд",
    "left": "Остаток в фонде: {{amount}} {{currency}}",
    "leftUnknown": "Сейчас не удалось прочитать остаток фонда.",
    "hint": "Пополните фонд, чтобы оплатить расход сверх остатка, например инспекцию. То, что сделка не потратит, вернётся вам при её закрытии.",
    "amount": "Сумма ({{currency}})",
    "submit": "Пополнить",
    "done": "Фонд пополнен.",
    "history": "Пополнения",
    "status": { "SIGNED": "Выполняется", "DONE": "Добавлено", "UNCONFIRMED": "Не подтверждено", "FAILED": "Не удалось" },
    "pending": "Пополнение на {{amount}} {{currency}} отправлено, но не подтверждено. Оно может пройти только один раз: отправьте его снова, чтобы завершить.",
    "retry": "Отправить снова",
    "refusal": {
      "TOPUP_FUNDS_MISSING": "На адресе вашей сделки нет этой суммы. Публичная сделка пополняется только из того, что уже есть на её адресе. {{detail}}",
      "TOPUP_STALE": "Другое пополнение прошло раньше: подпишите снова.",
      "TOPUP_PENDING": "Другое пополнение этой сделки ожидает: сначала завершите его. {{detail}}",
      "TOPUP_UNCONFIRMED": "Пополнение отправлено, но не подтверждено. Оно может пройти только один раз: отправьте его снова, чтобы завершить."
    }
  }
```

- [ ] **Step 5: Parity, typecheck, build**

Run from `apps/web`:
```bash
node -e "const f=(o,p='')=>Object.entries(o).flatMap(([k,v])=>v&&typeof v==='object'?f(v,p+k+'.'):[p+k]);const en=new Set(f(require('./src/locales/en.json')));for(const l of ['fr','zh','uk','ru']){const s=new Set(f(require('./src/locales/'+l+'.json')));const miss=[...en].filter(k=>(k.startsWith('topUp.')||k.endsWith('.DEAL_TOPUP'))&&!s.has(k));console.log(l,miss.length?miss:'ok')}"
```
Expected: `fr ok`, `zh ok`, `uk ok`, `ru ok`.
Run: `cd apps/web && npx tsc -b`
Expected: exits 0.
Run: `cd apps/web && SETTLX_BASE=app pnpm build`
Expected: build succeeds.

- [ ] **Step 6: Commit**

```bash
git add apps/web/src/components/TopUpPanel.tsx apps/web/src/api.ts apps/web/src/securex-sign.ts apps/web/src/DealDetail.tsx apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/zh.json apps/web/src/locales/uk.json apps/web/src/locales/ru.json
git commit -m "The deal page of a live SecureX deal shows what is left in its guaranty fund and lets the buyer add to it by signing with the deal's key, with the top-ups made and why one was refused, and offers a top-up sent but not confirmed to be sent again under its own number rather than a new one; the account history names a top-up"
```

---

### Task 16: The inspection card and the parties' inbox

**Files:**
- Create: `apps/web/src/components/InspectionCard.tsx`
- Create: `apps/web/src/components/InspectionInbox.tsx`
- Modify: `apps/web/src/components/InspectionsSection.tsx`
- Modify: `apps/web/src/Deals.tsx`

**Interfaces:**
- Consumes: Tasks 12, 13, 15, 15a; `signOfferFee`.
- Produces: `InspectionCard({ dealId, currency, milestone, orders, me, dealActive, onChanged })` (a FUND_SHORT refusal offers a button to `#guaranty-fund`, Task 15a's panel; a cancelled order shows the refund due or paid), `InspectionInbox({ onOpen })`.

- [ ] **Step 1: The card**

Create `apps/web/src/components/InspectionCard.tsx`:

```tsx
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../api';
import type { InspectionFileView, InspectionMilestoneView, InspectionOrderView } from '../api';
import { securexRefusal, signOfferFee } from '../securex-sign';
import { inspectionRefusal } from '../inspection-refusal';
import { fmtMoney } from '../format';
import { StatusPill } from './StatusPill';
import type { PillTone } from './StatusPill';
import { ConfirmDialog } from './Modal';
import { Spinner } from './Loading';
import { InspectionSiteSummary, InspectionTermsSummary } from './InspectionSiteForm';

const STEPS = ['REQUESTED', 'QUOTING', 'QUOTED', 'ACCEPTED', 'SCHEDULED', 'REPORTED', 'CLOSED'] as const;
const VERDICT_TONE: Record<string, PillTone> = { PASS: 'emerald', CONDITIONAL: 'gold', FAIL: 'red' };

/** The order that speaks for the milestone: its latest one not cancelled, else its latest (as the server's release gate reads it). */
function currentOrder(orders: InspectionOrderView[]): InspectionOrderView | null {
  const live = orders.filter((o) => o.status !== 'CANCELLED');
  return live[live.length - 1] ?? orders[orders.length - 1] ?? null;
}

const day = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString() : '');

/**
 * One inspected milestone of an agreed deal, for the buyer and the seller
 * (and SettlX, reading): the order's progress, the offers ranked by price
 * then date (the buyer accepts one by signing its fee), the report with its
 * verdict, results and files, and the buyer's choices on a conditional or a
 * failed result, or to waive the inspection.
 */
export function InspectionCard({ dealId, currency, milestone, orders, me, dealActive, onChanged }: {
  dealId: string; currency: string; milestone: InspectionMilestoneView; orders: InspectionOrderView[];
  /** BUYER and SELLER act on their own steps; SETTLX may open a missing order; anyone else reads. */
  me?: string;
  dealActive: boolean;
  onChanged: () => Promise<void> | void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  // The refusal's code: FUND_SHORT offers the way to the guaranty fund's top-up (components/TopUpPanel.tsx).
  const [errCode, setErrCode] = useState('');
  const [reserve, setReserve] = useState('');
  const [disputing, setDisputing] = useState(false);
  const [disputeReason, setDisputeReason] = useState('');
  const [waiveOpen, setWaiveOpen] = useState(false);
  const isBuyer = me === 'BUYER';
  const order = currentOrder(orders);
  const released = milestone.state === 'RELEASED';

  const act = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(label); setErr(''); setErrCode('');
    try { await fn(); await onChanged(); }
    catch (e: any) {
      setErr(inspectionRefusal(e, t) ?? securexRefusal(e) ?? e.message);
      setErrCode(e?.body?.code ?? '');
    }
    finally { setBusy(''); }
  };
  // Held in memory and handed to the browser to save: the server sends it no-store.
  const download = async (f: InspectionFileView) => {
    try {
      const url = URL.createObjectURL(await api.inspectionFile(f.id));
      const a = document.createElement('a');
      a.href = url; a.download = f.filename; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e: any) { setErr(e.message); }
  };

  const reached = order && order.status !== 'CANCELLED' ? STEPS.indexOf(order.status as (typeof STEPS)[number]) : -1;
  const accepted = order?.offers.find((o) => o.id === order.acceptedOfferId) ?? null;
  const reported = order?.status === 'REPORTED';
  const conditionalOpen = reported && order?.verdict === 'CONDITIONAL' && !order.conditionalAcceptedAt;
  const failed = order?.verdict === 'FAIL' && (order.status === 'REPORTED' || order.status === 'CLOSED');
  const canReopen = !!order && isBuyer && dealActive && !milestone.waivedAt && !released && (order.status === 'CANCELLED' || failed);

  return (
    <div className="rounded-xl border border-ink-600 p-4 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-cream font-medium">{t('inspections.milestoneLine', { seq: milestone.seq, title: milestone.title })}</div>
        {order && <StatusPill label={t(`inspections.status.${order.status}`)} tone={order.status === 'CANCELLED' ? 'neutral' : 'gold'} />}
      </div>
      <InspectionTermsSummary milestone={milestone} />
      <InspectionSiteSummary milestone={milestone} />

      {milestone.waivedAt && <p className="text-xs text-cream-dim">{t('inspections.waived', { date: day(milestone.waivedAt) })}</p>}
      {!order && !milestone.waivedAt && (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-xs text-cream-dim">{t('inspections.notOrderedYet')}</p>
          {me === 'SETTLX' && dealActive && (
            <button className="btn !py-1 !px-3 text-xs" disabled={!!busy}
              onClick={() => act('open', () => api.reopenInspection(dealId, milestone.seq))}>
              {busy === 'open' ? <Spinner size={13} /> : t('inspections.createOrder')}
            </button>
          )}
        </div>
      )}

      {order && (
        <ol className="flex flex-wrap gap-1.5 text-[11px]">
          {STEPS.map((s, i) => (
            <li key={s} className={`px-2 py-0.5 rounded-full border ${i <= reached ? 'border-gold/40 text-gold' : 'border-ink-600 text-cream-dim/60'}`}>
              {t(`inspections.status.${s}`)}
            </li>
          ))}
        </ol>
      )}
      {order?.status === 'CANCELLED' && <p className="text-xs text-cream-dim">{t('inspections.cancelledNote')}</p>}
      {order?.status === 'CANCELLED' && order.refundDue && (
        <p className="text-xs text-cream-dim">
          {order.refundPaidAt
            ? t('inspections.refundPaid', { amount: fmtMoney(order.refundDue), currency, date: day(order.refundPaidAt), reference: order.refundRef ?? '' })
            : t('inspections.refundDue', { amount: fmtMoney(order.refundDue), currency })}
        </p>
      )}

      {order && (order.status === 'QUOTING' || order.status === 'QUOTED') && (
        <div className="space-y-2">
          <span className="label block">{t('inspections.offers')}</span>
          {order.offers.length === 0 ? <p className="text-xs text-cream-dim">{t('inspections.noOffers')}</p> : order.offers.map((o) => (
            <div key={o.id} className="rounded-lg border border-ink-600/70 p-3 text-sm flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-0.5">
                <div className="text-cream">{o.company} · {fmtMoney(o.price)} {o.currency}</div>
                <div className="text-xs text-cream-dim">
                  {[
                    o.proposedDate && `${t('inspections.proposedDate')}: ${o.proposedDate}`,
                    o.accreditation && `${t('inspections.accreditation')}: ${o.accreditation}`,
                    o.rating && `${t('inspections.rating')}: ${o.rating}/5`,
                    o.validUntil && `${t('inspections.validUntil')}: ${o.validUntil}`,
                  ].filter(Boolean).join(' · ')}
                </div>
                {o.includes && <div className="text-xs text-cream-dim">{t('inspections.includes')}: {o.includes}</div>}
                {o.excludes && <div className="text-xs text-cream-dim">{t('inspections.excludes')}: {o.excludes}</div>}
              </div>
              {o.status !== 'OPEN' ? (
                <StatusPill label={t(`inspections.offerStatus.${o.status}`)} tone="neutral" />
              ) : isBuyer && order.status === 'QUOTED' && (
                <button className="btn-gold !py-1 !px-3 text-xs" disabled={!!busy}
                  onClick={() => act(`accept ${o.id}`, async () =>
                    api.acceptInspectionOffer(dealId, order.id, o.id, await signOfferFee(dealId, order.id, o.id)))}>
                  {busy === `accept ${o.id}` ? <Spinner size={13} /> : t('inspections.acceptAndSign')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}

      {order?.feeAmount && order.status !== 'CANCELLED' && (
        <p className="text-xs text-cream-dim">
          {t('inspections.feeCharged', { fee: fmtMoney(order.feeAmount), currency })}{accepted ? ` · ${accepted.company}` : ''}
        </p>
      )}
      {order?.status === 'SCHEDULED' && order.scheduledFor && (
        <p className="text-xs text-cream-dim">{t('inspections.scheduledFor', { date: order.scheduledFor })}</p>
      )}

      {order?.verdict && (
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <span className="label">{t('inspections.results')}</span>
            <StatusPill label={t(`inspections.verdict.${order.verdict}`)} tone={VERDICT_TONE[order.verdict]} />
          </div>
          {order.results.length > 0 && (
            <table className="w-full text-xs">
              <thead>
                <tr className="text-cream-dim text-left">
                  <th className="py-1">{t('inspections.criterionName')}</th><th>{t('inspections.measured')}</th>
                  <th>{t('inspections.limit')}</th><th>{t('inspections.results')}</th><th>{t('inspections.comment')}</th>
                </tr>
              </thead>
              <tbody>
                {order.results.map((r) => (
                  <tr key={r.id} className="border-t border-ink-600/60">
                    <td className="py-1 text-cream">{r.criterion}</td>
                    <td>{r.measured}</td>
                    <td>{r.limit ?? ''}</td>
                    <td className={r.ok ? 'text-emerald-700 dark:text-emerald-300' : 'text-red-700 dark:text-red-300'}>
                      {r.ok ? t('inspections.within') : t('inspections.outside')}
                    </td>
                    <td className="text-cream-dim">{r.comment ?? ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          {order.verdict === 'PASS' && <p className="text-xs text-emerald-700 dark:text-emerald-300">{t('inspections.pass')}</p>}
          {order.conditionalAcceptedAt && (
            <p className="text-xs text-cream-dim">{t('inspections.conditionalAccepted', { date: day(order.conditionalAcceptedAt) })}</p>
          )}
        </div>
      )}

      {order && order.files.length > 0 && (
        <div className="space-y-1">
          <span className="label block">{t('inspections.files')}</span>
          <ul className="flex flex-wrap gap-2">
            {order.files.map((f) => (
              <li key={f.id}>
                <button className="btn !py-1 !px-2 text-xs" title={`sha256 ${f.sha256}`} onClick={() => download(f)}>
                  {t('inspections.fileVersion', { kind: t(`inspections.fileKind.${f.kind}`), version: f.version })} · {t('inspections.download')}
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {isBuyer && conditionalOpen && order && (
        <div className="space-y-2">
          <p className="text-sm">{t('inspections.conditionalPrompt')}</p>
          <textarea className="field w-full text-xs" rows={2} placeholder={t('inspections.reserveNote')}
            value={reserve} onChange={(e) => setReserve(e.target.value)} />
          <button className="btn-gold !py-1 !px-3 text-xs" disabled={!!busy}
            onClick={() => act('reserve', () => api.acceptInspectionWithReserve(dealId, order.id, reserve.trim()))}>
            {busy === 'reserve' ? <Spinner size={13} /> : t('inspections.acceptWithReserve')}
          </button>
        </div>
      )}
      {isBuyer && reported && failed && <p className="text-sm">{t('inspections.failPrompt')}</p>}
      {isBuyer && (conditionalOpen || (reported && failed)) && (disputing ? (
        <div className="space-y-2">
          <textarea className="field w-full text-xs" rows={2} placeholder={t('inspections.disputeReason')}
            value={disputeReason} onChange={(e) => setDisputeReason(e.target.value)} />
          <div className="flex gap-2">
            <button className="btn !py-1 !px-3 text-xs border-red-500/40" disabled={!!busy || !disputeReason.trim()}
              onClick={() => act('dispute', async () => {
                await api.disputeMilestone(dealId, milestone.seq, disputeReason.trim());
                setDisputing(false);
              })}>
              {busy === 'dispute' ? <Spinner size={13} /> : t('inspections.dispute')}
            </button>
            <button className="text-cream-dim hover:text-cream text-xs" onClick={() => setDisputing(false)}>{t('common.cancel')}</button>
          </div>
        </div>
      ) : (
        // The milestone dispute needs the seller's delivery claim first (server: milestone must be CLAIMED).
        <button className="btn !py-1 !px-3 text-xs border-red-500/40" disabled={!!busy || milestone.state !== 'CLAIMED'}
          title={milestone.state !== 'CLAIMED' ? t('inspections.disputeNeedsClaim') : undefined} onClick={() => setDisputing(true)}>
          {t('inspections.dispute')}
        </button>
      ))}

      <div className="flex flex-wrap gap-2">
        {canReopen && (
          <button className="btn !py-1 !px-3 text-xs" disabled={!!busy}
            onClick={() => act('reopen', () => api.reopenInspection(dealId, milestone.seq))}>
            {busy === 'reopen' ? <Spinner size={13} /> : t('inspections.reopen')}
          </button>
        )}
        {isBuyer && !milestone.waivedAt && !released && (
          <button className="text-cream-dim hover:text-cream text-xs underline" disabled={!!busy} onClick={() => setWaiveOpen(true)}>
            {t('inspections.waive')}
          </button>
        )}
      </div>

      {waiveOpen && (
        <ConfirmDialog
          title={t('inspections.waiveTitle', { seq: milestone.seq })} message={t('inspections.waiveBody')}
          confirmLabel={t('inspections.waive')} cancelLabel={t('common.cancel')} danger busy={busy === 'waive'}
          onCancel={() => setWaiveOpen(false)}
          onConfirm={() => act('waive', async () => { await api.waiveInspection(dealId, milestone.seq); setWaiveOpen(false); })} />
      )}
      {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
      {errCode === 'FUND_SHORT' && isBuyer && (
        <button className="btn !py-1 !px-3 text-xs"
          onClick={() => document.getElementById('guaranty-fund')?.scrollIntoView({ behavior: 'smooth' })}>
          {t('inspections.topUpFund')}
        </button>
      )}
    </div>
  );
}
```

- [ ] **Step 2: Show the card once the deal is agreed**

In `apps/web/src/components/InspectionsSection.tsx`:

Before:
```tsx
import { InspectionSiteForm, InspectionSiteSummary, InspectionTermsSummary } from './InspectionSiteForm';

/**
 * A deal's inspected milestones. While the deal is negotiated (DRAFT,
 * PROPOSED) each shows its terms and the site form, editable by the buyer and
 * the seller; once agreed, its terms and its site.
 */
```
After:
```tsx
import { InspectionSiteForm } from './InspectionSiteForm';
import { InspectionCard } from './InspectionCard';

/**
 * A deal's inspected milestones. While the deal is negotiated (DRAFT,
 * PROPOSED) each shows its terms and the site form, editable by the buyer and
 * the seller; once agreed, its inspection card: the order, the offers, the
 * report and the buyer's choices.
 */
```

Before:
```tsx
        ) : (
          <div key={m.seq} className="rounded-xl border border-ink-600 p-4 space-y-2">
            <div className="text-cream font-medium">{t('inspections.milestoneLine', { seq: m.seq, title: m.title })}</div>
            <InspectionTermsSummary milestone={m} />
            <InspectionSiteSummary milestone={m} />
          </div>
        ))}
```
After:
```tsx
        ) : (
          <InspectionCard key={m.seq} dealId={deal.id} currency={data.currency} milestone={m}
            orders={data.orders.filter((o) => o.milestoneSeq === m.seq)} me={me}
            dealActive={deal.state === 'ACTIVE'} onChanged={onChanged} />
        ))}
```

- [ ] **Step 3: The inbox on the deals screen**

Create `apps/web/src/components/InspectionInbox.tsx`:

```tsx
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ClipboardCheck } from 'lucide-react';
import { api } from '../api';
import type { InspectionInboxItem } from '../api';
import { usePolling } from '../usePolling';
import { StatusPill } from './StatusPill';

/**
 * The inspection steps waiting on this buyer or seller across their deals:
 * how an inspection reaches whoever acts next, the app having no push channel
 * (server: GET /v1/inspections/inbox). Nothing shows when nothing waits.
 */
export function InspectionInbox({ onOpen }: { onOpen: (dealId: string) => void }) {
  const { t } = useTranslation();
  const [items, setItems] = useState<InspectionInboxItem[]>([]);
  const load = () => { api.inspectionInbox().then(setItems).catch(() => setItems([])); };
  useEffect(() => { load(); }, []);
  usePolling(load, 30_000);
  if (items.length === 0) return null;
  return (
    <section className="panel p-5 mb-6 border-gold/30">
      <h3 className="text-sm font-medium mb-3 inline-flex items-center gap-2">
        <ClipboardCheck size={15} className="text-gold" />{t('inspections.inboxTitle')}
      </h3>
      <ul className="space-y-1.5">
        {items.map((i) => (
          <li key={`${i.dealId}-${i.seq}-${i.kind}`}>
            <button className="text-sm text-cream hover:text-gold text-left inline-flex items-center gap-2" onClick={() => onOpen(i.dealId)}>
              {t(`inspections.inbox.${i.kind}`, { reference: i.reference, seq: i.seq })}
              {i.verdict && (
                <StatusPill label={t(`inspections.verdict.${i.verdict}`)}
                  tone={i.verdict === 'PASS' ? 'emerald' : i.verdict === 'FAIL' ? 'red' : 'gold'} />
              )}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
```

In `apps/web/src/Deals.tsx`, before:
```ts
import { FirstSteps, type FirstStepsScreen } from './FirstSteps';
```
After:
```ts
import { FirstSteps, type FirstStepsScreen } from './FirstSteps';
import { InspectionInbox } from './components/InspectionInbox';
```

Before:
```tsx
      {(isBuyer || isSeller) && showOnboarding && !firstStepsVisible && (
```
After:
```tsx
      {(isBuyer || isSeller) && <InspectionInbox onOpen={onOpen} />}

      {(isBuyer || isSeller) && showOnboarding && !firstStepsVisible && (
```

- [ ] **Step 4: Typecheck and build**

Run: `cd apps/web && npx tsc -b`
Expected: exits 0.
Run: `cd apps/web && SETTLX_BASE=app pnpm build`
Expected: build succeeds.

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/components/InspectionCard.tsx apps/web/src/components/InspectionInbox.tsx apps/web/src/components/InspectionsSection.tsx apps/web/src/Deals.tsx
git commit -m "On an agreed deal each inspected milestone shows its inspection: the order's progress, the offers ranked by price then date, which the buyer accepts by signing the fee or, when the fund is short, after topping it up, the fee charged and the inspection date, the report's verdict, results and files, the buyer's acceptance with reserve or dispute of a conditional result, a new order after a fail or a cancellation, the refund owed after a cancellation and its payment, and the buyer's waiver behind a confirmation; the deals screen lists the inspection steps waiting on the buyer or the seller"
```

---

### Task 17: The SettlX operator console, and the inspector screens retired

**Files:**
- Create: `apps/web/src/Inspections.tsx`
- Modify: `apps/web/src/App.tsx`
- Modify: `apps/web/src/Admin.tsx`
- Modify: `apps/web/src/Dashboard.tsx:91`
- Delete: `apps/web/src/Control.tsx`

**Interfaces:**
- Consumes: Tasks 12, 13.
- Produces: `Inspections({ onOpenDeal })` with the refund owed after a cancellation and the record of its payment; App view `{ name: 'inspections' }` for SettlX operators only.

- [ ] **Step 1: The console**

Create `apps/web/src/Inspections.tsx`:

```tsx
import { Fragment, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, Copy } from 'lucide-react';
import { INSPECTION_FILE_KINDS, INSPECTION_VERDICTS } from '@settlx/shared';
import type { InspectionFileKind, InspectionVerdict } from '@settlx/shared';
import { api } from './api';
import type { InspectionOrderDetail, InspectionQueueRow } from './api';
import { PageHeader } from './components/PageHeader';
import { StatusPill } from './components/StatusPill';
import { Checkbox } from './components/Checkbox';
import { ConfirmDialog } from './components/Modal';
import { SelectModal } from './components/SelectModal';
import { Spinner } from './components/Loading';
import { useToast } from './toast';
import { usePolling } from './usePolling';
import { fmtMoney } from './format';

const ENDED = new Set(['CLOSED', 'CANCELLED']);
const emptyOffer = () => ({
  company: '', providerRef: '', price: '', proposedDate: '', validUntil: '', accreditation: '', rating: '', includes: '', excludes: '',
});
type OfferForm = ReturnType<typeof emptyOffer>;
const orNull = (v: string) => (v.trim() ? v.trim() : null);

/**
 * The SettlX operator's inspection console: the order queue, and each order
 * carried to outspection.com by hand -- the request laid out as Outspection's
 * form, ready to copy, then Outspection's reference, the offers, the
 * inspection date once paid, the files, the result per criterion and the
 * verdict -- and the refunds a cancellation after acceptance leaves owing,
 * paid by SettlX outside the escrow. SettlX operators only (server: requireSettlx).
 */
export function Inspections({ onOpenDeal }: { onOpenDeal: (dealId: string) => void }) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<InspectionQueueRow[]>([]);
  const [showEnded, setShowEnded] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const load = () => { api.inspectionQueue(showEnded).then((r) => { setRows(r); setErr(''); }).catch((e) => setErr(e.message)); };
  useEffect(() => { load(); }, [showEnded]);
  usePolling(load, 30_000);

  if (openId) return <OrderPage orderId={openId} onBack={() => { setOpenId(null); load(); }} onOpenDeal={onOpenDeal} />;
  return (
    <div>
      <PageHeader title={t('inspections.console.title')} subtitle={t('inspections.console.subtitle')} />
      <section className="panel p-6 space-y-4">
        <Checkbox checked={showEnded} onChange={setShowEnded} label={t('inspections.console.showEnded')} />
        {err && <p className="text-red-600 dark:text-red-400 text-sm">{err}</p>}
        {rows.length === 0 ? <p className="text-cream-dim text-sm">{t('inspections.console.empty')}</p> : (
          <table className="w-full text-sm">
            <thead>
              <tr className="text-left text-cream-dim text-xs">
                <th className="py-2">{t('inspections.console.deal')}</th><th>{t('inspections.console.milestone')}</th>
                <th>{t('inspections.console.status')}</th><th>{t('inspections.console.next')}</th><th>{t('inspections.console.updated')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.id} className="border-t border-ink-600/60 cursor-pointer hover:bg-ink-700/30" onClick={() => setOpenId(r.id)}>
                  <td className="py-2 text-cream">{r.dealReference}</td>
                  <td>#{r.milestoneSeq} {r.milestoneTitle}</td>
                  <td>
                    <StatusPill label={t(`inspections.status.${r.status}`)}
                      tone={r.nextActor === 'OPERATOR' ? 'gold' : ENDED.has(r.status) ? 'neutral' : 'steel'} />
                  </td>
                  <td>{r.nextActor ? t(`inspections.console.actor.${r.nextActor}`) : '—'}</td>
                  <td className="text-cream-dim text-xs">{new Date(r.updatedAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>
    </div>
  );
}

function OrderPage({ orderId, onBack, onOpenDeal }: { orderId: string; onBack: () => void; onOpenDeal: (dealId: string) => void }) {
  const { t } = useTranslation();
  const toast = useToast();
  const [d, setD] = useState<InspectionOrderDetail | null>(null);
  const [busy, setBusy] = useState('');
  const [externalRef, setExternalRef] = useState('');
  const [offer, setOffer] = useState<OfferForm>(emptyOffer());
  const [date, setDate] = useState('');
  const [kind, setKind] = useState<InspectionFileKind>('REPORT_PDF');
  const [results, setResults] = useState<Record<string, { measured: string; ok: boolean; comment: string }>>({});
  const [verdict, setVerdict] = useState<InspectionVerdict | ''>('');
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelFee, setCancelFee] = useState('');
  const [refundRef, setRefundRef] = useState('');

  const load = async () => {
    const x = await api.inspectionOrder(orderId);
    setD(x);
    setExternalRef((v) => v || x.order.externalRef || '');
    setDate((v) => v || x.order.scheduledFor || '');
  };
  useEffect(() => { load().catch((e) => toast.error(e.message)); }, [orderId]);

  /** One console step: run it, say so, reload the order. The operator reads the server's sentence on a refusal. */
  const step = async (label: string, fn: () => Promise<unknown>, after?: () => void) => {
    setBusy(label);
    try { await fn(); after?.(); toast.success(t('inspections.console.saved')); await load(); }
    catch (e: any) { toast.error(e.message); }
    finally { setBusy(''); }
  };

  if (!d) return <Spinner />;
  const { order, deal, milestone, summary } = d;
  const s = order.status;
  const charged = s === 'ACCEPTED' || s === 'SCHEDULED';
  const cancellable = s === 'REQUESTED' || s === 'QUOTING' || s === 'QUOTED' || charged;
  const row = (name: string) => results[name] ?? { measured: '', ok: true, comment: '' };
  const setRow = (name: string, patch: Partial<{ measured: string; ok: boolean; comment: string }>) =>
    setResults((r) => ({ ...r, [name]: { ...row(name), ...patch } }));
  const reportReady = !!verdict && milestone.criteria.every((c) => row(c.name).measured.trim())
    && order.files.some((f) => f.kind === 'REPORT_PDF');
  const copy = async () => { await navigator.clipboard.writeText(summary.text); toast.success(t('common.copied')); };
  const field = (key: keyof OfferForm, label: string, type = 'text') => (
    <label className="block" key={key}>
      <span className="label block mb-1.5">{label}</span>
      <input type={type} className="field w-full" value={offer[key]} onChange={(e) => setOffer({ ...offer, [key]: e.target.value })} />
    </label>
  );

  return (
    <div className="space-y-6">
      <button className="text-cream-dim hover:text-cream text-sm inline-flex items-center gap-1.5" onClick={onBack}>
        <ArrowLeft size={14} />{t('inspections.console.back')}
      </button>
      <PageHeader title={`${deal.reference} · #${milestone.seq} ${milestone.title}`}
        subtitle={<StatusPill label={t(`inspections.status.${s}`)} tone={ENDED.has(s) ? 'neutral' : 'gold'} />}
        action={<button className="btn text-sm" onClick={() => onOpenDeal(deal.id)}>{t('inspections.console.openDeal')}</button>} />

      <section className="panel p-6 space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h3 className="text-lg">{t('inspections.console.summary')}</h3>
          <button className="btn text-sm inline-flex items-center gap-1.5" onClick={copy}><Copy size={14} />{t('inspections.console.copy')}</button>
        </div>
        <dl className="grid grid-cols-1 sm:grid-cols-[16rem_1fr] gap-x-4 gap-y-1.5 text-sm">
          {summary.fields.map((f) => (
            <Fragment key={f.label}>
              <dt className="text-cream-dim">{f.label}</dt>
              <dd className="text-cream select-all">{f.value}</dd>
            </Fragment>
          ))}
        </dl>
      </section>

      {(s === 'REQUESTED' || s === 'QUOTING' || s === 'QUOTED') && (
        <section className="panel p-6 space-y-3">
          <label className="block max-w-md">
            <span className="label block mb-1.5">{t('inspections.console.externalRef')}</span>
            <input className="field w-full" value={externalRef} onChange={(e) => setExternalRef(e.target.value)} />
          </label>
          <button className="btn-gold text-sm" disabled={!!busy || !externalRef.trim()}
            onClick={() => step('ref', () => api.markInspectionQuoting(order.id, externalRef.trim()))}>
            {busy === 'ref' ? <Spinner size={13} /> : t('inspections.console.saveRef')}
          </button>
        </section>
      )}

      <section className="panel p-6 space-y-3">
        <h3 className="text-lg">{t('inspections.offers')}</h3>
        {order.offers.length === 0 ? <p className="text-cream-dim text-sm">{t('inspections.noOffers')}</p> : (
          <ul className="space-y-1.5 text-sm">
            {order.offers.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center gap-2">
                <span className="text-cream">{o.company}</span>
                <span>{fmtMoney(o.price)} {o.currency}</span>
                {o.validUntil && <span className="text-cream-dim text-xs">{t('inspections.validUntil')}: {o.validUntil}</span>}
                <StatusPill label={t(`inspections.offerStatus.${o.status}`)}
                  tone={o.status === 'ACCEPTED' ? 'emerald' : o.status === 'OPEN' ? 'gold' : 'neutral'} />
              </li>
            ))}
          </ul>
        )}
        {(s === 'QUOTING' || s === 'QUOTED') && (
          <div className="space-y-3 pt-3 border-t border-ink-600/60">
            <span className="label block">{t('inspections.console.addOffer')}</span>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              {field('company', t('inspections.console.company'))}
              {field('providerRef', t('inspections.console.providerRef'))}
              {field('price', t('inspections.console.price', { currency: deal.currency }))}
              {field('proposedDate', t('inspections.proposedDate'), 'date')}
              {field('validUntil', t('inspections.validUntil'), 'date')}
              {field('accreditation', t('inspections.accreditation'))}
              {field('rating', t('inspections.console.rating'))}
              {field('includes', t('inspections.includes'))}
              {field('excludes', t('inspections.excludes'))}
            </div>
            <button className="btn-gold text-sm" disabled={!!busy || !offer.company.trim() || !offer.price.trim()}
              onClick={() => step('offer', () => api.addInspectionOffer(order.id, {
                company: offer.company.trim(), price: offer.price.trim(), currency: deal.currency,
                providerRef: orNull(offer.providerRef), proposedDate: orNull(offer.proposedDate), validUntil: orNull(offer.validUntil),
                accreditation: orNull(offer.accreditation), rating: orNull(offer.rating),
                includes: orNull(offer.includes), excludes: orNull(offer.excludes),
              }), () => setOffer(emptyOffer()))}>
              {busy === 'offer' ? <Spinner size={13} /> : t('inspections.console.saveOffer')}
            </button>
          </div>
        )}
      </section>

      {charged && (
        <section className="panel p-6 space-y-3">
          <p className="text-sm text-cream-dim">{t('inspections.feeCharged', { fee: fmtMoney(order.feeAmount ?? '0'), currency: deal.currency })}</p>
          <label className="block max-w-xs">
            <span className="label block mb-1.5">{t('inspections.console.scheduleDate')}</span>
            <input type="date" className="field w-full" value={date} onChange={(e) => setDate(e.target.value)} />
          </label>
          <button className="btn-gold text-sm" disabled={!!busy || !date}
            onClick={() => step('schedule', () => api.scheduleInspection(order.id, date))}>
            {busy === 'schedule' ? <Spinner size={13} /> : t('inspections.console.markScheduled')}
          </button>
        </section>
      )}

      {(charged || s === 'REPORTED') && (
        <section className="panel p-6 space-y-3">
          <h3 className="text-lg">{t('inspections.files')}</h3>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block w-56">
              <span className="label block mb-1.5">{t('inspections.console.fileKind')}</span>
              <SelectModal value={kind} options={INSPECTION_FILE_KINDS.map((k) => ({ value: k, label: t(`inspections.fileKind.${k}`) }))}
                placeholder={t('inspections.console.fileKind')} title={t('inspections.console.fileKind')}
                onChange={(v) => setKind(v as InspectionFileKind)} />
            </label>
            <label className="btn text-sm cursor-pointer">
              {busy === 'upload' ? <Spinner size={13} /> : t('inspections.console.upload')}
              <input type="file" className="hidden" disabled={!!busy} onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) step('upload', () => api.uploadInspectionFile(order.id, kind, f));
              }} />
            </label>
          </div>
          <ul className="text-sm space-y-1">
            {order.files.map((f) => (
              <li key={f.id} className="text-cream-dim">
                {t('inspections.fileVersion', { kind: t(`inspections.fileKind.${f.kind}`), version: f.version })} · {f.filename}
                {' · '}<span className="font-mono text-xs">sha256 {f.sha256.slice(0, 16)}…</span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {s === 'SCHEDULED' && (
        <section className="panel p-6 space-y-3">
          <h3 className="text-lg">{t('inspections.results')}</h3>
          <div className="space-y-2">
            {milestone.criteria.map((c) => (
              <div key={c.name} className="grid grid-cols-1 sm:grid-cols-[12rem_10rem_auto_1fr] gap-2 items-center">
                <span className="text-sm text-cream">
                  {c.name} <span className="text-cream-dim text-xs">{[c.target, c.limit].filter(Boolean).join(' / ')} {c.unit}</span>
                </span>
                <input className="field" placeholder={t('inspections.measured')} value={row(c.name).measured}
                  onChange={(e) => setRow(c.name, { measured: e.target.value })} />
                <Checkbox checked={row(c.name).ok} onChange={(ok) => setRow(c.name, { ok })} label={t('inspections.within')} />
                <input className="field" placeholder={t('inspections.comment')} value={row(c.name).comment}
                  onChange={(e) => setRow(c.name, { comment: e.target.value })} />
              </div>
            ))}
          </div>
          <label className="block w-56">
            <span className="label block mb-1.5">{t('inspections.console.verdict')}</span>
            <SelectModal value={verdict} options={INSPECTION_VERDICTS.map((v) => ({ value: v, label: t(`inspections.verdict.${v}`) }))}
              placeholder={t('inspections.console.verdict')} title={t('inspections.console.verdict')}
              onChange={(v) => setVerdict(v as InspectionVerdict)} />
          </label>
          <button className="btn-gold text-sm" disabled={!!busy || !reportReady}
            onClick={() => step('publish', () => api.publishInspectionReport(order.id, verdict as InspectionVerdict,
              milestone.criteria.map((c) => ({
                criterion: c.name, measured: row(c.name).measured.trim(), ok: row(c.name).ok, comment: row(c.name).comment.trim() || null,
              }))))}>
            {busy === 'publish' ? <Spinner size={13} /> : t('inspections.console.publish')}
          </button>
        </section>
      )}

      {s === 'REPORTED' && (
        <section className="panel p-6 flex flex-wrap items-center gap-3">
          {order.verdict && (
            <StatusPill label={t(`inspections.verdict.${order.verdict}`)}
              tone={order.verdict === 'PASS' ? 'emerald' : order.verdict === 'FAIL' ? 'red' : 'gold'} />
          )}
          <button className="btn text-sm" disabled={!!busy} onClick={() => step('close', () => api.closeInspection(order.id))}>
            {busy === 'close' ? <Spinner size={13} /> : t('inspections.console.close')}
          </button>
        </section>
      )}

      {s === 'CANCELLED' && order.refundDue && (
        // The escrow cannot put money back into the fund: SettlX pays this outside it, and records the payment here.
        <section className="panel p-6 space-y-3">
          <h3 className="text-lg">{t('inspections.console.refundTitle')}</h3>
          <p className="text-sm text-cream-dim">{t('inspections.console.refundDue', {
            fee: fmtMoney(order.feeAmount ?? '0'), kept: fmtMoney(order.cancellationFee ?? '0'),
            due: fmtMoney(order.refundDue), currency: deal.currency,
          })}</p>
          {order.refundPaidAt ? (
            <p className="text-sm text-emerald-700 dark:text-emerald-300">
              {t('inspections.console.refundPaidLine', { date: new Date(order.refundPaidAt).toLocaleDateString(), reference: order.refundRef ?? '' })}
            </p>
          ) : (
            <div className="flex flex-wrap items-end gap-3">
              <label className="block w-80">
                <span className="label block mb-1.5">{t('inspections.console.refundReference')}</span>
                <input className="field w-full" value={refundRef} onChange={(e) => setRefundRef(e.target.value)} />
              </label>
              <button className="btn-gold text-sm" disabled={!!busy || !refundRef.trim()}
                onClick={() => step('refund', () => api.markInspectionRefundPaid(order.id, refundRef.trim()), () => setRefundRef(''))}>
                {busy === 'refund' ? <Spinner size={13} /> : t('inspections.console.markRefundPaid')}
              </button>
            </div>
          )}
        </section>
      )}

      {cancellable && (
        <div>
          <button className="btn text-sm border-red-500/40 hover:border-red-400 hover:text-red-300" disabled={!!busy}
            onClick={() => { setCancelFee(''); setCancelOpen(true); }}>
            {t('inspections.console.cancel')}
          </button>
        </div>
      )}
      {cancelOpen && (
        <ConfirmDialog title={t('inspections.console.cancelTitle')} message={t('inspections.console.cancelBody')}
          confirmLabel={t('inspections.console.cancel')} cancelLabel={t('common.cancel')} danger busy={busy === 'cancel'}
          confirmDisabled={charged && !cancelFee.trim()}
          onCancel={() => setCancelOpen(false)}
          onConfirm={() => step('cancel', () => api.cancelInspection(order.id, charged ? cancelFee.trim() : null), () => setCancelOpen(false))}>
          {charged && (
            <label className="block">
              <span className="label block mb-1.5">{t('inspections.console.cancellationFee', { currency: deal.currency })}</span>
              <input className="field w-full" value={cancelFee} onChange={(e) => setCancelFee(e.target.value)} />
            </label>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
```

- [ ] **Step 2: Put the console in the navigation and take the inspector screens out**

In `apps/web/src/App.tsx`:

Before:
```ts
import type { Mode } from './api';
```
After:
```ts
import type { InspectionQueueRow, Mode } from './api';
```

Before:
```ts
import { Control } from './Control';
```
After:
```ts
import { Inspections } from './Inspections';
```

Before:
```ts
  | { name: 'control' }
```
After:
```ts
  | { name: 'inspections' }
```

Before:
```ts
      bankTransfers: 'nav.bankTransfers', bankDesk: 'nav.bankDesk', control: 'nav.control',
```
After:
```ts
      bankTransfers: 'nav.bankTransfers', bankDesk: 'nav.bankDesk', inspections: 'nav.inspections',
```

Before:
```ts
  const [view, setView] = useState<View>(
    isController ? { name: 'control' } : isOperator ? { name: 'dashboard' } : { name: 'deals' },
  );
```
After:
```ts
  // An inspector account from the retired in-house flow lands on the deals it can still read.
  const [view, setView] = useState<View>(isOperator ? { name: 'dashboard' } : { name: 'deals' });
```

Before:
```ts
  // Sidebar counts of what's actually waiting on this person — the cards on
  // Approvals/Control/Disputes already highlight actionable rows once you're
```
After:
```ts
  // Sidebar counts of what's actually waiting on this person — the cards on
  // Approvals/Inspections/Disputes already highlight actionable rows once you're
```

Before:
```ts
  const [navCounts, setNavCounts] = useState<{ approvals: number; control: number; disputes: number; kyc: number }>(
    { approvals: 0, control: 0, disputes: 0, kyc: 0 },
  );
  useEffect(() => {
    let cancelled = false;
    if (isOperator) {
      const me = session?.institution;
      Promise.all([
        api.openProposals().catch(() => []),
        api.listDisputes().catch(() => []),
        api.listKyc('PENDING').catch(() => []),
      ]).then(([proposals, disputes, pendingKyc]) => {
        if (cancelled) return;
        const unsigned = proposals.filter((r) => !me || !r.approvals.some((a) => a.approver === me)).length;
        const stale = disputes.filter((d) => d.disputedAt && Date.now() - new Date(d.disputedAt).getTime() > 3 * 86400_000).length;
        setNavCounts((c) => ({ ...c, approvals: unsigned, disputes: stale, kyc: pendingKyc.length }));
      });
    } else if (isController) {
      api.missionsMine().catch(() => []).then((missions) => {
        if (cancelled) return;
        setNavCounts((c) => ({ ...c, control: missions.filter((m) => m.status === 'ASSIGNED').length }));
      });
    }
    return () => { cancelled = true; };
  }, [isOperator, isController, session?.institution, view]);
```
After:
```ts
  const [navCounts, setNavCounts] = useState<{ approvals: number; inspections: number; disputes: number; kyc: number }>(
    { approvals: 0, inspections: 0, disputes: 0, kyc: 0 },
  );
  useEffect(() => {
    let cancelled = false;
    if (isOperator) {
      const me = session?.institution;
      Promise.all([
        api.openProposals().catch(() => []),
        api.listDisputes().catch(() => []),
        api.listKyc('PENDING').catch(() => []),
        // The inspection queue is SettlX's alone (requireSettlx): a partner bank's operator would only be refused.
        isSettlxOperator ? api.inspectionQueue().catch((): InspectionQueueRow[] => []) : Promise.resolve<InspectionQueueRow[]>([]),
      ]).then(([proposals, disputes, pendingKyc, orders]) => {
        if (cancelled) return;
        const unsigned = proposals.filter((r) => !me || !r.approvals.some((a) => a.approver === me)).length;
        const stale = disputes.filter((d) => d.disputedAt && Date.now() - new Date(d.disputedAt).getTime() > 3 * 86400_000).length;
        const waiting = orders.filter((o) => o.nextActor === 'OPERATOR').length;
        setNavCounts((c) => ({ ...c, approvals: unsigned, disputes: stale, kyc: pendingKyc.length, inspections: waiting }));
      });
    }
    return () => { cancelled = true; };
  }, [isOperator, isSettlxOperator, session?.institution, view]);
```

Before:
```ts
    { name: 'control', labelKey: 'nav.control', icon: ClipboardCheck, show: isController, count: navCounts.control },
```
After: (delete the line)

Before:
```ts
    { name: 'disputes', labelKey: 'nav.disputes', icon: AlertTriangle, show: isOperator, count: navCounts.disputes },
```
After:
```ts
    { name: 'disputes', labelKey: 'nav.disputes', icon: AlertTriangle, show: isOperator, count: navCounts.disputes },
    // SettlX's operator carries inspection orders to Outspection by hand (Inspections.tsx).
    { name: 'inspections', labelKey: 'nav.inspections', icon: ClipboardCheck, show: isSettlxOperator, count: navCounts.inspections },
```

Before:
```tsx
          {view.name === 'control' && isController && <Control />}
```
After:
```tsx
          {view.name === 'inspections' && isSettlxOperator && <Inspections onOpenDeal={(id) => setView({ name: 'deal', id })} />}
```

In `apps/web/src/Dashboard.tsx`, before:
```ts
type NavTarget = 'deals' | 'disputes' | 'treasury' | 'control';
```
After:
```ts
type NavTarget = 'deals' | 'disputes' | 'treasury';
```

Delete the inspector screen:

```bash
git rm apps/web/src/Control.tsx
```

- [ ] **Step 3: No inspector accounts from the admin screen**

In `apps/web/src/Admin.tsx`:

Before:
```ts
function emptyForm() {
  return {
    email: '', name: '', party: 'BUYER' as PartyRole, country: '',
    homePorts: '', zones: '', productTypes: '', missionFee: '150',
  };
}
```
After:
```ts
function emptyForm() {
  return { email: '', name: '', party: 'BUYER' as PartyRole, country: '', productTypes: '' };
}
```

Before:
```tsx
        ...(form.party === 'INSPECTOR' ? {
          homePorts: form.homePorts, zones: form.zones, productTypes: form.productTypes, missionFee: form.missionFee,
        } : form.party === 'SELLER' ? {
          productTypes: form.productTypes,
        } : {}),
```
After:
```tsx
        ...(form.party === 'SELLER' ? { productTypes: form.productTypes } : {}),
```

Before:
```tsx
              options={[
                { value: 'BUYER', label: t('admin.roleBuyer') },
                { value: 'SELLER', label: t('admin.roleSeller') },
                { value: 'INSPECTOR', label: t('admin.roleInspector') },
              ]}
```
After:
```tsx
              options={[
                // No inspector accounts: inspections are ordered through Outspection. Existing ones still list as inspectors.
                { value: 'BUYER', label: t('admin.roleBuyer') },
                { value: 'SELLER', label: t('admin.roleSeller') },
              ]}
```

Delete this whole block (and the blank line after it):
```tsx
        {form.party === 'INSPECTOR' && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-4">
            <label className="block">
              <span className="label block mb-1.5">{t('admin.homePorts')}</span>
              <input className="field w-full" placeholder="SNDKR|INNML" value={form.homePorts}
                onChange={(e) => setForm({ ...form, homePorts: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('admin.zones')}</span>
              <input className="field w-full" placeholder="SN|GM" value={form.zones}
                onChange={(e) => setForm({ ...form, zones: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('admin.productTypes')}</span>
              <input className="field w-full" placeholder="AGRI|TEXTILE" value={form.productTypes}
                onChange={(e) => setForm({ ...form, productTypes: e.target.value })} />
            </label>
            <label className="block">
              <span className="label block mb-1.5">{t('admin.missionFee')}</span>
              <input className="field w-full" value={form.missionFee}
                onChange={(e) => setForm({ ...form, missionFee: e.target.value })} />
            </label>
          </div>
        )}
```

- [ ] **Step 4: Typecheck, build, and the shell test that reads App.tsx**

Run: `cd apps/web && npx tsc -b`
Expected: exits 0 (nothing imports `Control.tsx`; `api.missionsMine` stays defined for the read-only routes).
Run: `cd apps/web && SETTLX_BASE=app pnpm build`
Expected: build succeeds.
Run: `cd services/deal-engine && npx jest src/error-code-coverage.test.ts`
Expected: PASS (the App shell hook-order check included: no hook was added).

- [ ] **Step 5: Commit**

```bash
git add apps/web/src/Inspections.tsx apps/web/src/App.tsx apps/web/src/Admin.tsx apps/web/src/Dashboard.tsx
git commit -m "SettlX operators have an inspection console: the order queue with what waits on them counted in the sidebar, and for each order Outspection's request laid out field by field and ready to copy, its reference, the offers, paid and scheduled, the files, a result per criterion, the verdict, closing, cancellation and the refund owed to the buyer with the record of its payment; the inspector screen is gone from the app and no inspector account can be created from the admin screen"
```

(`git rm` already staged the deletion of `apps/web/src/Control.tsx`; it goes in this commit.)

---

### Task 18 (ops): Devnet end to end

Run on the devnet host by the operator, not by an agent without that access. Nothing here changes code; it is the evidence the spec's end-to-end test asks for.

- [ ] **Step 1: Deploy**

1. Merge nothing; on the devnet host check out `reserve-custody` at the last commit of this plan, and the chain repo at Task 2a's commit.
2. **Redeploy `DealEscrow` on the SecureX devnet** (Task 2a added a function, and a deployed contract cannot gain one): from the chain repo, through the tunnel to the node, `OLD_ESCROW_ADDRESS=<the current escrow> I_UNDERSTAND_THIS_ORPHANS_DEALS=yes npx hardhat run scripts/upgrade-escrow.ts --network securex`. It prints how many deals the old escrow holds before deploying; every one of them is orphaned: the new escrow knows none of them, so they can no longer be funded, released, refunded or read, and what the old escrow holds for them stays there. On the devnet that is accepted (devnet data is disposable); cancel or ignore those deals in the app. The token, the Issuer, the custody contracts and every balance outside the old escrow are untouched; the script carries over `rotationDelay` and every `REGISTRAR_ROLE` holder.
3. Point the deal-engine at the new escrow: set `SECUREX_ESCROW` to the address the script printed, by editing the host's environment yourself (never paste the file or any key into a log or a chat).
4. Rebuild the linked packages: `cd packages/core && npx tsc -b .` in the chain repo, then in SettlX `cd packages/shared && npx tsc -b` and `cd services/securex && npx tsc -b`.
5. `cd services/deal-engine && pnpm db:migrate` — applies `0037_inspection_orders` and `0038_fund_top_ups`. Expected: drizzle-kit reports two migrations applied.
6. `pnpm db:verify` — expected: no plaintext in a registered column (the new tables are empty).
7. Restart the deal-engine, build the web app with `SETTLX_BASE=app pnpm build` and publish it as usual. Expected: the engine starts (a route registered twice would stop it here) and `GET /v1/securex/config` names the new escrow.

- [ ] **Step 2: The pass path**

1. Buyer creates a SecureX deal with two milestones; milestone 2 ticked Inspection, quantity 500 t, packing Bags "50 kg jute bags", scopes quantity + lab, criteria Moisture limit ≤ 10 %, KOR limit ≥ 47 lbs (try first without a quantity: the form says so and creation waits). Expected: the deal is PROPOSED; the seller sees the quantity and packing with the terms; the seller's deals screen lists "enter the inspection site for milestone 2".
2. Seller opens the deal: Accept is disabled with the hint. Seller fills the site form (country, city, warehouse, address, contact, phone, a window starting tomorrow) and saves. Expected: Accept is enabled; the audit history shows `INSPECTION_SITE_SET`. Try `POST /v1/deals/:id/accept` before the site in a second deal: expect 409 `INSPECTION_SITE_REQUIRED`.
3. Seller accepts; validators finalise. Expected: the finalise reply carries `inspectionOrders: 1`; the SettlX console lists the order REQUESTED, sidebar count 1; the audit history shows `INSPECTION_REQUESTED`. A Delubac operator gets 403 on `GET /v1/inspections/queue`.
4. In the console, open the order: copy the request; check each field against the deal (quantity "500 t", packing "Bags (50 kg jute bags)"). Enter an Outspection reference (QUOTING), then two offers in the deal's currency, one with a `validUntil` in the past. Expected: QUOTED; the buyer's deals screen lists "inspection offers to choose"; the card ranks the offers by price then date; the past one shows Expired.
5. Buyer clicks Accept and sign fee on the expired offer: expect the OFFER_EXPIRED sentence. Add a third offer priced above what the fund has left (the Guaranty fund panel shows it): Accept and sign fee answers the FUND_SHORT sentence with a "Top up the guaranty fund" button that scrolls to the panel; top up by the difference (the vault signs twice). Expected: a `topUpBuffer` transaction (nonce 2000), `FUND_TOPPED_UP` in the audit history, the panel's "left" up by the amount, a `DEAL_TOPUP` debit in a secure buyer's account history; the expensive offer is now accepted. On a fresh deal, do the same with the cheaper offer: the vault signs; expected: ACCEPTED, "Fee of … charged to the guaranty fund", a `chargeBuffer` transaction on SecureX with nonce 1002, `bufferSpent` up by the price (check with `custody:check` or the explorer).
6. Release signature for milestone 2 is refused before the report: buyer's Approve on milestone 2 shows the INSPECTION_OUTSTANDING sentence.
7. Console: date and Paid / scheduled (SCHEDULED); upload a PDF as Report (twice: v1, v2) and a photo. Expected: each upload adds `INSPECTION_FILE_ANCHORED` with its SHA-256 (compare with `sha256sum` of the file); both parties can download them.
8. Enter a result per criterion, verdict Pass, Publish. Expected: REPORTED; both parties' screens list "inspection report published"; the card shows the results table.
9. Seller claims milestone 2, buyer accepts, buyer and SettlX sign the release. Expected: the milestone is RELEASED and the order CLOSED (`INSPECTION_CLOSED` with reason RELEASED).

- [ ] **Step 3: The other paths**

1. **Fail and re-inspection:** another deal through Step 2.8 with verdict Fail. Expected: release refused with INSPECTION_FAILED; the buyer's card offers Dispute (enabled once the seller has claimed) and Order a new inspection. Order it: the old order CLOSED (reason REINSPECTION), a new one REQUESTED in charge slot 1; accepting its offer charges with nonce 1102.
2. **Conditional:** verdict Conditional. Expected: release refused with INSPECTION_CONDITIONAL_OPEN until the buyer clicks Accept with reserve; then the release goes through.
3. **Waiver:** on an order still QUOTED, the buyer waives. Expected: confirmation dialog; `INSPECTION_WAIVED`; the order CANCELLED; the release goes through without a report.
4. **Cancellation after acceptance:** on an ACCEPTED order, the console's Cancel requires the fee Outspection kept; enter less than the fee. Expected: CANCELLED with `refundDue`; the queue keeps the order (next: SettlX) under "Refund owed to the buyer"; the buyer's card shows "Refund due". Pay the buyer outside the escrow, enter the payment's reference and Mark the refund paid. Expected: `INSPECTION_REFUND_PAID` with the amount and reference; the buyer's card shows the refund paid; the order leaves the queue; a second Mark is refused.
5. **Top-up refusals and retries:** a public deal whose deal address holds less than the amount answers TOPUP_FUNDS_MISSING (the row is FAILED; the next top-up takes a new number); two top-ups signed from two tabs before either is sent: the second answers TOPUP_STALE or TOPUP_PENDING; a seller or a Delubac operator cannot reach the top-up routes (403). Lost confirmation: stop the SecureX node's RPC (or the tunnel) just after a top-up is sent so the relay times out: expect TOPUP_UNCONFIRMED and the panel's "Send it again"; a new top-up of another amount answers TOPUP_PENDING. Restore the RPC and send it again: the row keeps its number, the escrow shows one `BufferToppedUp` for nonce 2000 + n and `buffer` up by the amount once, and the row is DONE (source ALREADY_LANDED if the first relay had landed).
6. **Retired flow:** `POST /v1/missions/<any>/submit` and `POST /v1/deals/<id>/securex/charges/1` answer 410 `INSPECTOR_FLOW_RETIRED`; creating a person with party INSPECTOR is refused; an old inspector account signs in to the deals screen and can still open its past missions' deals.

- [ ] **Step 4: Record**

Write the results (pass or the step that failed, with the deal references and transaction hashes) in the devnet log the team keeps; open an issue for anything that failed. No commit.

---

## Notes for the reviewer: spec points this plan had to decide

- **Unique order per milestone.** The spec says unique "among orders not CANCELLED", which would forbid a re-inspection after a CLOSED order; the plan makes it unique among orders neither CLOSED nor CANCELLED (`inspection_orders_live_uniq`).
- **Re-inspection nonce.** The escrow takes each nonce once per deal and the charge nonce was `1000 + seq`, so a second fee on one milestone could never execute. Each order gets a charge slot (0-8), nonce `1000 + 100*slot + seq`; slot 0 is unchanged. At most nine orders per milestone.
- **Cancellation after acceptance (decided 2026-11-16).** The full price is charged at acceptance; the escrow cannot put money back into the fund. The order records `refundDue` (the fee charged less what Outspection kept); SettlX pays it back to the buyer by an operator payment outside the escrow and records it on the order (`refundPaidAt`, `refundRef`, audited `INSPECTION_REFUND_PAID`). The console lists open refunds; the buyer's card shows the refund due, then paid.
- **Fund top-up (decided 2026-11-16).** `DealEscrow` fixed the buffer at `create`, so Task 2a adds `topUpBuffer`, buyer-signed and add-only (invariants listed in Task 2a), which means redeploying `DealEscrow` on the devnet and orphaning its existing deals (Task 18). Money comes from what the deal address holds, then the buyer's SecureX account on a secure deal, then devnet test money. A public deal is topped up only from what its deal address already holds: opening a deposit for a top-up would need the deposit route (built for the funding shortfall) and the public payout pass (which collects a buyer's deal address once the deal is funded) to learn about top-ups; that is left for later and said in the app.
- **A top-up lands at most once.** Its number, and so its escrow nonce, is kept across retries: a relay whose outcome is unknown leaves the row UNCONFIRMED (never FAILED), only one SIGNED or UNCONFIRMED top-up may exist per deal (a partial unique index), and a retry first reads the escrow's `nonceUsed`: taken means landed (DONE, nothing moves); not taken means it is relayed again under the same nonce, which the escrow accepts once. Only a top-up refused before anything was relayed is FAILED and frees the next number.
- **Top-up and the account sweep on a secure deal.** The sweep (accounts/sweep.ts) collects a buyer's deal address once the escrow is funded. Collected between the hot wallet's transfer and the relayed `topUpBuffer`, the money would be credited back to the account while the retry, under the same debit reference, would not debit again: SettlX would pay the top-up. So the sweep leaves a buyer's address alone while the deal has a SIGNED or UNCONFIRMED top-up, asked per address right before collecting; what remains is the instant between that check and the collect, which would show as a DEAL_RETURN credit on a deal whose top-up then landed.
- **A new order after a cancellation** (not only after a fail) is allowed, else a cancelled milestone could never be released without a waiver.
- **Quantity and packing (decided 2026-11-16).** The buyer enters them with each inspected milestone (quantity, unit t/bags/containers/units, packing bulk/bags/containers with a free-text detail); they are part of the terms the seller accepts, checked by the shared rule and shown in the copy-ready summary. Only a milestone written without them (none after this plan) falls back to "not held by SettlX".
- **Arbitration of a disputed inspected milestone** is held by the gate too (FAIL blocks release); only the buyer's waiver or a new passing order opens it.
- **Validation** is read as finalisation (deal becomes ACTIVE), where `assignController` was called.
- **Notifications** are the inbox, the operator queue and the audit feed, polled: no push or e-mail channel exists.
- `GET /v1/deals/:id/milestones` had no party check; now that milestones carry the site and contact, Task 11 adds one.
