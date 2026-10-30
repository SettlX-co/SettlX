# Platform Modes, Part A: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Users are public or secure (set by a SettlX operator) and deal in fiat, crypto or both (set by themselves); every deal is stamped with its privacy and rail at creation, and the server lets only compatible parties deal.

**Architecture:** New columns on `customers` and `deals`, a `bank_accounts` table and a `fiat_currencies` table (migration 0034). All matching rules live in one pure module, `services/deal-engine/src/modes.ts`, unit-tested in isolation; `server.ts` routes call it and turn its refusals into HTTP codes. Downstream code (erase sweep, account routes, funding) reads the deal's stamp, never the users' current settings. The web app adds rails to registration, a profile section for bank accounts, an admin user page, rail/currency/chain choices when creating and accepting a deal, and a "Privé" badge.

**Tech Stack:** Fastify + drizzle-orm + Postgres (services/deal-engine), jest, React + Vite (apps/web), i18n JSON locales (en, fr, ru, uk, zh).

**Spec:** `docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md`. Read it before any task.

## Global Constraints

- Repo `D:/Sermium/SettlX`, branch `platform-modes`. Never push. Never `git add -A` or `git add .`: stage exact paths. Never add a `Co-Authored-By` or any AI attribution trailer. Commit messages: one plain sentence describing the behaviour (see `git log --oneline -15`).
- `pnpm` is not on PATH: run `corepack pnpm ...`. Deal-engine tests: `corepack pnpm --filter @settlx/deal-engine test` (or `npx jest <file>` from `services/deal-engine`). Deal-engine typecheck: `npx tsc -b` from `services/deal-engine`. Web typecheck: `npx tsc -b` from `apps/web` (`tsc -p .` checks nothing there). Web build: `SETTLX_BASE=app npm run build` from `apps/web`.
- Do not touch `docs/exports/` (untracked, not ours) or `D:/Frontend/RWA-Experts`.
- Values, verbatim: `mode` is `PUBLIC` | `SECURE`, default `PUBLIC`. `rails` is `FIAT` | `CRYPTO` | `BOTH`. Deal `privacy` is `PUBLIC` | `SECURE`; deal `rail` is `FIAT` | `CRYPTO`. Refusal codes: `MODE_MISMATCH`, `RAIL_NOT_SHARED`, `RAIL_NOT_ALLOWED_SECURE`, `CURRENCY_NOT_OFFERED`, `BANK_ACCOUNT_REQUIRED`, `BANK_ACCOUNT_UNVERIFIED`, `WALLET_INVALID_FOR_CHAIN`, `ACCOUNT_SECURE_ONLY`, `PUBLIC_FUNDING_NOT_READY`, `SECURE_PENDING_FOR_SELLER`.
- Every new refusal `code` must be handled somewhere in `apps/web/src` or listed with a reason in `MESSAGE_IS_ENOUGH` in `services/deal-engine/src/error-code-coverage.test.ts`; that test fails otherwise.
- Bank-account text columns are encrypted at rest through `src/crypto/schema-map.ts`, like every other user-scoped field.
- Only a SettlX operator (`requireSettlx`) changes a user's mode, verifies a bank account or edits the fiat currency list. Each of those writes an audit event (`repo.recordAudit`).
- Existing data: customers become `mode = SECURE`, `rails = CRYPTO`; deals become `privacy = SECURE`, `rail = CRYPTO`. New registrations are `PUBLIC`.
- Every user-facing string goes through i18n in all five locales (`apps/web/src/locales/{en,fr,ru,uk,zh}.json`); French is the reference wording ("Privé" for the badge).

## File Structure

| File | Responsibility |
|---|---|
| `services/deal-engine/drizzle/0034_platform_modes.sql` + `drizzle/meta/_journal.json` | Columns, tables, existing-data stamping |
| `services/deal-engine/src/db/schema.ts` | Drizzle definitions for the above |
| `services/deal-engine/src/crypto/schema-map.ts` | `bank_accounts` encrypted columns |
| `services/deal-engine/src/modes.ts` (new) | Pure rules: rails per mode, shared rail, create/accept checks, wallet format per chain |
| `services/deal-engine/src/modes.test.ts` (new) | Unit tests for every rule and refusal code |
| `services/deal-engine/src/deal.repository.ts` | Mode/rails/bank-account/fiat-currency persistence; deal stamp fields; erase sweep filter |
| `services/deal-engine/src/server.ts` | Routes: register, profile, bank accounts, admin user page, fiat currencies, deal create/accept enforcement, account and funding guards |
| `services/deal-engine/src/{assistant,compliance/record,securex/settlement,securex/e2e-helpers}.ts` | Read `rail` instead of `fundingMethod`/`payoutMethod` |
| `apps/web/src/api.ts` | Client calls and types |
| `apps/web/src/Register.tsx` | Rails choice at registration |
| `apps/web/src/BankAccounts.tsx` (new) | Profile section: rails and bank accounts |
| `apps/web/src/Admin.tsx`, `apps/web/src/AdminUser.tsx` (new) | Admin user page: mode, rails, accounts, verify; fiat currency list |
| `apps/web/src/components/CreateDealModal.tsx`, `apps/web/src/components/SellerPicker.tsx` | Seller filter by mode, rail/currency/chain/refund choices |
| `apps/web/src/DealDetail.tsx`, `apps/web/src/Deals.tsx` | Seller acceptance inputs, "Privé" badge, funding-not-ready notice |
| `apps/web/src/App.tsx` | Hide account screens for public users |

---

### Task 1: Data model and migration

**Files:**
- Create: `services/deal-engine/drizzle/0034_platform_modes.sql`
- Modify: `services/deal-engine/drizzle/meta/_journal.json` (append idx 34, tag `0034_platform_modes`, same shape as the 0033 entry)
- Modify: `services/deal-engine/src/db/schema.ts` (`customers` ~L263, `deals` ~L4-79)
- Modify: `services/deal-engine/src/crypto/schema-map.ts`
- Modify: `docs/Mainnet-Readiness.md` (F2 note: the payer migration must now be 0035 or later)
- Test: `services/deal-engine/src/crypto/schema-map.test.ts` if it exists, else the check in step 4

**Interfaces:**
- Produces: drizzle tables `schema.bankAccounts`, `schema.fiatCurrencies`; columns `customers.mode`, `customers.rails`; `deals.privacy`, `deals.rail`, `deals.currency`, `deals.chain`, `deals.buyerBankAccountId`, `deals.sellerBankAccountId`, `deals.buyerRefundWallet`, `deals.sellerPayoutWallet`. `deals.fundingMethod` and `deals.payoutMethod` are removed.

- [ ] **Step 1: Write the migration**

```sql
-- Platform modes, part A: public or secure users, fiat or crypto deals.
ALTER TABLE customers ADD COLUMN mode text NOT NULL DEFAULT 'PUBLIC';
ALTER TABLE customers ADD COLUMN rails text NOT NULL DEFAULT 'CRYPTO';
-- Everyone already here works the SecureX way: keep it so.
UPDATE customers SET mode = 'SECURE', rails = 'CRYPTO';

ALTER TABLE deals ADD COLUMN privacy text NOT NULL DEFAULT 'SECURE';
ALTER TABLE deals ADD COLUMN rail text NOT NULL DEFAULT 'CRYPTO';
ALTER TABLE deals ADD COLUMN currency text;
ALTER TABLE deals ADD COLUMN chain text;
ALTER TABLE deals ADD COLUMN buyer_bank_account_id uuid;
ALTER TABLE deals ADD COLUMN seller_bank_account_id uuid;
ALTER TABLE deals ADD COLUMN buyer_refund_wallet text;
ALTER TABLE deals ADD COLUMN seller_payout_wallet text;
ALTER TABLE deals DROP COLUMN funding_method;
ALTER TABLE deals DROP COLUMN payout_method;

CREATE TABLE bank_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  holder_name text NOT NULL,
  account_number text NOT NULL,
  bic text,
  bank_name text,
  currency text NOT NULL,
  label text,
  verified_at timestamptz,
  verified_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX bank_accounts_user_idx ON bank_accounts (user_id);

CREATE TABLE fiat_currencies (
  code text PRIMARY KEY,
  added_at timestamptz NOT NULL DEFAULT now(),
  added_by uuid
);
INSERT INTO fiat_currencies (code) VALUES ('EUR');
```

The `deals.privacy` column default is `SECURE` only so the existing rows are stamped by the `ADD COLUMN`; every new deal sets it explicitly in `repo.create` (Task 3), so the default is never relied on.

- [ ] **Step 2: Drizzle schema**

In `customers` add:

```ts
  /** PUBLIC | SECURE. Set only by a SettlX operator. New users are public. */
  mode: text('mode').notNull().default('PUBLIC'),
  /** FIAT | CRYPTO | BOTH. Chosen by the user; a secure user is CRYPTO. */
  rails: text('rails').notNull().default('CRYPTO'),
```

In `deals` remove `fundingMethod` and `payoutMethod` and add:

```ts
  /** PUBLIC | SECURE, stamped at creation from the parties' shared mode. Never changes. */
  privacy: text('privacy').notNull().default('SECURE'),
  /** FIAT | CRYPTO. Funding and payout always use the same rail. */
  rail: text('rail').notNull().default('CRYPTO'),
  /** Fiat deals: ISO 4217 code. */
  currency: text('currency'),
  /** Public crypto deals: the rails Network the money comes in and goes out on. */
  chain: text('chain'),
  buyerBankAccountId: uuid('buyer_bank_account_id'),
  sellerBankAccountId: uuid('seller_bank_account_id'),
  buyerRefundWallet: text('buyer_refund_wallet'),
  sellerPayoutWallet: text('seller_payout_wallet'),
```

Add the tables:

```ts
export const bankAccounts = pgTable('bank_accounts', {
  id: uuid('id').primaryKey().defaultRandom(),
  userId: uuid('user_id').notNull(),
  holderName: text('holder_name').notNull(),
  accountNumber: text('account_number').notNull(),
  bic: text('bic'),
  bankName: text('bank_name'),
  currency: text('currency').notNull(),
  label: text('label'),
  /** Set by a SettlX operator after checking the holder against KYC; cleared by any edit. */
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  verifiedBy: uuid('verified_by'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/** The currencies Banque Delubac holds: what a fiat deal may be in. */
export const fiatCurrencies = pgTable('fiat_currencies', {
  code: text('code').primaryKey(),
  addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
  addedBy: uuid('added_by'),
});
```

- [ ] **Step 3: Encryption map**

In `src/crypto/schema-map.ts`, add a `bank_accounts` entry, user-scoped (scope key `userId`, the same way `withdrawal_destinations` is declared), encrypting `holderName`, `accountNumber`, `bic`, `bankName`, `label`. Follow the exact shape of the neighbouring entries; do not invent a new scope kind.

- [ ] **Step 4: Typecheck and existing tests**

Run: `npx tsc -b` (from `services/deal-engine`).
Expected: errors at every reader of `fundingMethod`/`payoutMethod` (server.ts, deal.repository.ts, assistant.ts, compliance/record.ts, securex/settlement.ts, securex/e2e-helpers.ts and its tests). Replace each: a reader of either becomes `deal.rail`; a writer passes `rail`. Where code branched on `fundingMethod === 'FIAT'` or `payoutMethod === 'FIAT'`, branch on `rail === 'FIAT'`. In `createDealSchema`, replace the two properties with `rail: { type: 'string', enum: ['CRYPTO', 'FIAT'] }` (the full create rules come in Task 4). Re-run until `npx tsc -b` exits 0, then run the full jest suite: all pass.

- [ ] **Step 5: Readiness note, then commit**

In `docs/Mainnet-Readiness.md` F2, change "its migration must be 0034 or later (0033 is KYB)" to "its migration must be 0035 or later (0033 is KYB, 0034 platform modes)".

```bash
git add services/deal-engine/drizzle/0034_platform_modes.sql services/deal-engine/drizzle/meta/_journal.json services/deal-engine/src/db/schema.ts services/deal-engine/src/crypto/schema-map.ts docs/Mainnet-Readiness.md <every file changed in step 4>
git commit -m "Users carry a mode and the rails they deal on, deals carry their privacy and one rail, and bank accounts and the bank's currencies have their own tables"
```

---

### Task 2: The rules, as a pure module

**Files:**
- Create: `services/deal-engine/src/modes.ts`
- Create: `services/deal-engine/src/modes.test.ts`

**Interfaces:**
- Produces (exact):

```ts
export type Mode = 'PUBLIC' | 'SECURE';
export type Rails = 'FIAT' | 'CRYPTO' | 'BOTH';
export type Rail = 'FIAT' | 'CRYPTO';
export type ModeCode =
  | 'MODE_MISMATCH' | 'RAIL_NOT_SHARED' | 'RAIL_NOT_ALLOWED_SECURE' | 'CURRENCY_NOT_OFFERED'
  | 'BANK_ACCOUNT_REQUIRED' | 'BANK_ACCOUNT_UNVERIFIED' | 'WALLET_INVALID_FOR_CHAIN';
export type Refusal = { code: ModeCode; message: string };
export interface Party { mode: Mode; rails: Rails }
export interface BankAccountRef { id: string; userId: string; currency: string; verified: boolean }

export function railsAllowed(mode: Mode, rails: Rails): boolean;
export function railsOf(rails: Rails): Rail[];
export function sharedRails(a: Party, b: Party): Rail[];
export function walletValidForChain(chain: string, address: string): boolean;

export interface CreateInput {
  buyer: Party; seller: Party;
  rail?: Rail;                       // omitted: chosen when exactly one rail is shared
  currency?: string; offeredCurrencies: string[]; sellerCurrencies: string[];
  buyerRefundAccount?: BankAccountRef;
  chain?: string; availableChains: string[]; buyerRefundWallet?: string;
}
export type CreateStamp = {
  privacy: Mode; rail: Rail;
  currency?: string; buyerBankAccountId?: string;
  chain?: string; buyerRefundWallet?: string;
};
export function checkCreate(input: CreateInput): { ok: true; stamp: CreateStamp } | { ok: false; refusal: Refusal };

export interface AcceptInput {
  deal: { privacy: Mode; rail: Rail; currency?: string | null; chain?: string | null };
  buyer: Party; seller: Party; sellerUserId: string;
  sellerPayoutAccount?: BankAccountRef; sellerPayoutWallet?: string;
}
export type AcceptStamp = { sellerBankAccountId?: string; sellerPayoutWallet?: string };
export function checkAccept(input: AcceptInput): { ok: true; stamp: AcceptStamp } | { ok: false; refusal: Refusal };
```

- [ ] **Step 1: Write the failing tests**

```ts
import { checkAccept, checkCreate, railsAllowed, sharedRails, walletValidForChain, type Party } from './modes';

const pub = (rails: Party['rails']): Party => ({ mode: 'PUBLIC', rails });
const sec: Party = { mode: 'SECURE', rails: 'CRYPTO' };
const EVM = '0x' + 'ab'.repeat(20);
const G = 'GBXDADXJ6ZGMMSY3GOQPL3WDBSN5VBVJCVHUB7YF34XBAYJACGQUYCCD';
const acct = (over: Partial<{ id: string; userId: string; currency: string; verified: boolean }> = {}) =>
  ({ id: 'acc-1', userId: 'buyer', currency: 'EUR', verified: true, ...over });
const base = { offeredCurrencies: ['EUR', 'USD'], sellerCurrencies: ['EUR'], availableChains: ['ethereum-sepolia', 'stellar-testnet'] };

describe('rails per mode', () => {
  it('a secure user deals in crypto only', () => {
    expect(railsAllowed('SECURE', 'CRYPTO')).toBe(true);
    expect(railsAllowed('SECURE', 'FIAT')).toBe(false);
    expect(railsAllowed('SECURE', 'BOTH')).toBe(false);
    expect(railsAllowed('PUBLIC', 'BOTH')).toBe(true);
  });
  it('shared rails are the intersection', () => {
    expect(sharedRails(pub('BOTH'), pub('FIAT'))).toEqual(['FIAT']);
    expect(sharedRails(pub('CRYPTO'), pub('FIAT'))).toEqual([]);
    expect(sharedRails(pub('BOTH'), pub('BOTH'))).toEqual(['FIAT', 'CRYPTO']);
  });
});

describe('wallet format per chain', () => {
  it('checks EVM and Stellar addresses', () => {
    expect(walletValidForChain('ethereum-sepolia', EVM)).toBe(true);
    expect(walletValidForChain('ethereum-sepolia', G)).toBe(false);
    expect(walletValidForChain('stellar-testnet', G)).toBe(true);
    expect(walletValidForChain('stellar-testnet', EVM)).toBe(false);
    expect(walletValidForChain('unknown-chain', EVM)).toBe(false);
  });
});

describe('checkCreate', () => {
  it('refuses parties in different modes', () => {
    const r = checkCreate({ ...base, buyer: pub('CRYPTO'), seller: sec, rail: 'CRYPTO' });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'MODE_MISMATCH' }) });
  });
  it('a secure deal is crypto, with no chain fixed', () => {
    const r = checkCreate({ ...base, buyer: sec, seller: sec });
    expect(r).toEqual({ ok: true, stamp: { privacy: 'SECURE', rail: 'CRYPTO' } });
  });
  it('refuses fiat on a secure deal', () => {
    const r = checkCreate({ ...base, buyer: sec, seller: sec, rail: 'FIAT' });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'RAIL_NOT_ALLOWED_SECURE' }) });
  });
  it('refuses a rail the parties do not share', () => {
    const r = checkCreate({ ...base, buyer: pub('CRYPTO'), seller: pub('FIAT') });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'RAIL_NOT_SHARED' }) });
  });
  it('picks the one shared rail when none is given', () => {
    const r = checkCreate({ ...base, buyer: pub('BOTH'), seller: pub('CRYPTO'), chain: 'stellar-testnet', buyerRefundWallet: G });
    expect(r).toEqual({ ok: true, stamp: { privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'stellar-testnet', buyerRefundWallet: G } });
  });
  it('asks for a rail when two are shared and none is given', () => {
    const r = checkCreate({ ...base, buyer: pub('BOTH'), seller: pub('BOTH') });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'RAIL_NOT_SHARED' }) });
  });
  it('fiat: the currency must be offered by the bank and held by the seller', () => {
    const fiat = { ...base, buyer: pub('FIAT'), seller: pub('FIAT'), rail: 'FIAT' as const, buyerRefundAccount: acct() };
    expect(checkCreate({ ...fiat, currency: 'GBP' })).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'CURRENCY_NOT_OFFERED' }) });
    expect(checkCreate({ ...fiat, currency: 'USD' })).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'CURRENCY_NOT_OFFERED' }) });
    expect(checkCreate({ ...fiat, currency: 'EUR' })).toEqual({
      ok: true, stamp: { privacy: 'PUBLIC', rail: 'FIAT', currency: 'EUR', buyerBankAccountId: 'acc-1' },
    });
  });
  it('fiat: the buyer needs a verified refund account in that currency', () => {
    const fiat = { ...base, buyer: pub('FIAT'), seller: pub('FIAT'), rail: 'FIAT' as const, currency: 'EUR' };
    expect(checkCreate(fiat)).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkCreate({ ...fiat, buyerRefundAccount: acct({ currency: 'USD' }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkCreate({ ...fiat, buyerRefundAccount: acct({ verified: false }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_UNVERIFIED' }) });
  });
  it('public crypto: an available chain and a refund wallet valid on it', () => {
    const c = { ...base, buyer: pub('CRYPTO'), seller: pub('CRYPTO'), rail: 'CRYPTO' as const };
    expect(checkCreate({ ...c, chain: 'bnb-mainnet', buyerRefundWallet: EVM }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
    expect(checkCreate({ ...c, chain: 'ethereum-sepolia', buyerRefundWallet: G }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
    expect(checkCreate({ ...c, chain: 'ethereum-sepolia', buyerRefundWallet: EVM }))
      .toEqual({ ok: true, stamp: { privacy: 'PUBLIC', rail: 'CRYPTO', chain: 'ethereum-sepolia', buyerRefundWallet: EVM } });
  });
});

describe('checkAccept', () => {
  const fiatDeal = { privacy: 'PUBLIC' as const, rail: 'FIAT' as const, currency: 'EUR', chain: null };
  const cryptoDeal = { privacy: 'PUBLIC' as const, rail: 'CRYPTO' as const, currency: null, chain: 'stellar-testnet' };
  it('refuses when a party is no longer in the deal mode', () => {
    const r = checkAccept({ deal: cryptoDeal, buyer: pub('CRYPTO'), seller: sec, sellerUserId: 's', sellerPayoutWallet: G });
    expect(r).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'MODE_MISMATCH' }) });
  });
  it('fiat: a verified seller account in the deal currency', () => {
    const a = { deal: fiatDeal, buyer: pub('FIAT'), seller: pub('FIAT'), sellerUserId: 's' };
    expect(checkAccept(a)).toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkAccept({ ...a, sellerPayoutAccount: acct({ userId: 'other' }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_REQUIRED' }) });
    expect(checkAccept({ ...a, sellerPayoutAccount: acct({ userId: 's', verified: false }) }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'BANK_ACCOUNT_UNVERIFIED' }) });
    expect(checkAccept({ ...a, sellerPayoutAccount: acct({ userId: 's' }) }))
      .toEqual({ ok: true, stamp: { sellerBankAccountId: 'acc-1' } });
  });
  it('public crypto: a payout wallet valid on the deal chain', () => {
    const a = { deal: cryptoDeal, buyer: pub('CRYPTO'), seller: pub('CRYPTO'), sellerUserId: 's' };
    expect(checkAccept({ ...a, sellerPayoutWallet: EVM }))
      .toEqual({ ok: false, refusal: expect.objectContaining({ code: 'WALLET_INVALID_FOR_CHAIN' }) });
    expect(checkAccept({ ...a, sellerPayoutWallet: G })).toEqual({ ok: true, stamp: { sellerPayoutWallet: G } });
  });
  it('secure: nothing extra', () => {
    expect(checkAccept({ deal: { privacy: 'SECURE', rail: 'CRYPTO' }, buyer: sec, seller: sec, sellerUserId: 's' }))
      .toEqual({ ok: true, stamp: {} });
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx jest src/modes.test.ts` (from `services/deal-engine`)
Expected: FAIL, "Cannot find module './modes'".

- [ ] **Step 3: Implement**

```ts
/**
 * Who may deal with whom, and on what.
 *
 * A user is public or secure (set by a SettlX operator) and deals in fiat,
 * crypto or both (set by themselves). A deal is stamped at creation with its
 * privacy and its one rail, and that stamp, not the users' later settings,
 * drives everything downstream. Pure: the routes in server.ts feed it what
 * they read and turn a refusal into an HTTP answer.
 * See docs/superpowers/specs/2026-10-30-platform-modes-part-a-design.md.
 */
import { StrKey } from '@stellar/stellar-sdk';

export type Mode = 'PUBLIC' | 'SECURE';
export type Rails = 'FIAT' | 'CRYPTO' | 'BOTH';
export type Rail = 'FIAT' | 'CRYPTO';
export type ModeCode =
  | 'MODE_MISMATCH' | 'RAIL_NOT_SHARED' | 'RAIL_NOT_ALLOWED_SECURE' | 'CURRENCY_NOT_OFFERED'
  | 'BANK_ACCOUNT_REQUIRED' | 'BANK_ACCOUNT_UNVERIFIED' | 'WALLET_INVALID_FOR_CHAIN';
export type Refusal = { code: ModeCode; message: string };
export interface Party { mode: Mode; rails: Rails }
export interface BankAccountRef { id: string; userId: string; currency: string; verified: boolean }

const refuse = (code: ModeCode, message: string) => ({ ok: false as const, refusal: { code, message } });

/** A secure user deals in crypto only. */
export function railsAllowed(mode: Mode, rails: Rails): boolean {
  return mode === 'PUBLIC' || rails === 'CRYPTO';
}

export function railsOf(rails: Rails): Rail[] {
  return rails === 'BOTH' ? ['FIAT', 'CRYPTO'] : [rails];
}

export function sharedRails(a: Party, b: Party): Rail[] {
  const theirs = railsOf(b.rails);
  return railsOf(a.rails).filter((r) => theirs.includes(r));
}

/** The address format of a rails Network. An unknown chain has no valid address. */
export function walletValidForChain(chain: string, address: string): boolean {
  if (chain.startsWith('ethereum-') || chain.startsWith('bnb-')) return /^0x[0-9a-fA-F]{40}$/.test(address);
  if (chain.startsWith('stellar-')) return StrKey.isValidEd25519PublicKey(address);
  return false;
}

export interface CreateInput {
  buyer: Party; seller: Party;
  rail?: Rail;
  currency?: string; offeredCurrencies: string[]; sellerCurrencies: string[];
  buyerRefundAccount?: BankAccountRef;
  chain?: string; availableChains: string[]; buyerRefundWallet?: string;
}
export type CreateStamp = {
  privacy: Mode; rail: Rail;
  currency?: string; buyerBankAccountId?: string;
  chain?: string; buyerRefundWallet?: string;
};

export function checkCreate(i: CreateInput): { ok: true; stamp: CreateStamp } | { ok: false; refusal: Refusal } {
  if (i.buyer.mode !== i.seller.mode) return refuse('MODE_MISMATCH', 'buyer and seller must both be public or both be secure');
  const privacy = i.buyer.mode;
  if (privacy === 'SECURE') {
    if (i.rail === 'FIAT') return refuse('RAIL_NOT_ALLOWED_SECURE', 'secure deals are in crypto only');
    return { ok: true, stamp: { privacy, rail: 'CRYPTO' } };
  }
  const shared = sharedRails(i.buyer, i.seller);
  const rail = i.rail ?? (shared.length === 1 ? shared[0] : undefined);
  if (!rail || !shared.includes(rail)) {
    return refuse('RAIL_NOT_SHARED', shared.length ? 'choose fiat or crypto' : 'buyer and seller have no rail in common');
  }
  if (rail === 'FIAT') {
    const currency = i.currency ?? '';
    if (!i.offeredCurrencies.includes(currency) || !i.sellerCurrencies.includes(currency)) {
      return refuse('CURRENCY_NOT_OFFERED', 'that currency is not offered by the bank or not held by the seller');
    }
    const a = i.buyerRefundAccount;
    if (!a || a.currency !== currency) return refuse('BANK_ACCOUNT_REQUIRED', `a bank account in ${currency} is needed for refunds`);
    if (!a.verified) return refuse('BANK_ACCOUNT_UNVERIFIED', 'that bank account is not verified yet');
    return { ok: true, stamp: { privacy, rail, currency, buyerBankAccountId: a.id } };
  }
  const chain = i.chain ?? '';
  const wallet = i.buyerRefundWallet ?? '';
  if (!i.availableChains.includes(chain) || !walletValidForChain(chain, wallet)) {
    return refuse('WALLET_INVALID_FOR_CHAIN', 'give a refund wallet on one of the available chains');
  }
  return { ok: true, stamp: { privacy, rail, chain, buyerRefundWallet: wallet } };
}

export interface AcceptInput {
  deal: { privacy: Mode; rail: Rail; currency?: string | null; chain?: string | null };
  buyer: Party; seller: Party; sellerUserId: string;
  sellerPayoutAccount?: BankAccountRef; sellerPayoutWallet?: string;
}
export type AcceptStamp = { sellerBankAccountId?: string; sellerPayoutWallet?: string };

export function checkAccept(i: AcceptInput): { ok: true; stamp: AcceptStamp } | { ok: false; refusal: Refusal } {
  if (i.buyer.mode !== i.deal.privacy || i.seller.mode !== i.deal.privacy) {
    return refuse('MODE_MISMATCH', 'your account mode changed: contact SettlX');
  }
  if (i.deal.privacy === 'SECURE') return { ok: true, stamp: {} };
  if (i.deal.rail === 'FIAT') {
    const a = i.sellerPayoutAccount;
    if (!a || a.userId !== i.sellerUserId || a.currency !== i.deal.currency) {
      return refuse('BANK_ACCOUNT_REQUIRED', `a bank account in ${i.deal.currency} is needed to be paid`);
    }
    if (!a.verified) return refuse('BANK_ACCOUNT_UNVERIFIED', 'that bank account is not verified yet');
    return { ok: true, stamp: { sellerBankAccountId: a.id } };
  }
  const wallet = i.sellerPayoutWallet ?? '';
  if (!i.deal.chain || !walletValidForChain(i.deal.chain, wallet)) {
    return refuse('WALLET_INVALID_FOR_CHAIN', `give a payout wallet on ${i.deal.chain}`);
  }
  return { ok: true, stamp: { sellerPayoutWallet: wallet } };
}
```

Note for the test with `currency: 'USD'`: USD is offered by the bank but not held by the seller (`sellerCurrencies: ['EUR']`), so it is `CURRENCY_NOT_OFFERED`, as asserted.

- [ ] **Step 4: Run them to see them pass**

Run: `npx jest src/modes.test.ts`
Expected: PASS, all tests. Then `npx tsc -b`: exit 0.

- [ ] **Step 5: Commit**

```bash
git add services/deal-engine/src/modes.ts services/deal-engine/src/modes.test.ts
git commit -m "The rules of who may deal with whom live in one pure module: same mode, a shared rail, crypto only when secure, a bank-held currency and verified account for fiat, a valid wallet on the chain for public crypto"
```

---

### Task 3: Persistence

**Files:**
- Modify: `services/deal-engine/src/deal.repository.ts`
- Test: `services/deal-engine/src/deal.repository.modes.test.ts` (new) if the repository has DB-backed tests (look for an existing `*.test.ts` that instantiates `DealRepository` against Postgres; follow its setup and skip pattern). If none exists, cover these methods through Task 4's route-level tests instead and say so in the report.

**Interfaces:**
- Consumes: Task 1 tables and columns.
- Produces (exact method names on `DealRepository`):

```ts
customerByUserId(userId: string): Promise<{ userId: string; mode: 'PUBLIC'|'SECURE'; rails: 'FIAT'|'CRYPTO'|'BOTH'; party: string } | null>;
setCustomerMode(userId: string, mode: 'PUBLIC'|'SECURE'): Promise<void>;            // also sets rails = 'CRYPTO' when mode is SECURE
setCustomerRails(userId: string, rails: 'FIAT'|'CRYPTO'|'BOTH'): Promise<void>;
listBankAccounts(userId: string): Promise<BankAccount[]>;                              // decrypted
getBankAccount(id: string): Promise<BankAccount | null>;
saveBankAccount(userId: string, input: { id?: string; holderName: string; accountNumber: string; bic?: string; bankName?: string; currency: string; label?: string }): Promise<BankAccount>; // an update clears verifiedAt/verifiedBy and sets updatedAt
deleteBankAccount(userId: string, id: string): Promise<'deleted' | 'in_use' | 'not_found'>;   // in_use when an open deal references it
verifyBankAccount(id: string, operatorId: string): Promise<BankAccount | null>;
listFiatCurrencies(): Promise<string[]>;
addFiatCurrency(code: string, operatorId: string): Promise<void>;
removeFiatCurrency(code: string): Promise<void>;
setDealAcceptStamp(dealId: string, stamp: { sellerBankAccountId?: string; sellerPayoutWallet?: string }): Promise<void>;
```

where `BankAccount = { id, userId, holderName, accountNumber, bic, bankName, currency, label, verifiedAt, verifiedBy, createdAt, updatedAt }`.

- [ ] **Step 1:** `create(input)` (~L85) accepts and stores `privacy`, `rail`, `currency`, `chain`, `buyerBankAccountId`, `buyerRefundWallet` (required `privacy` and `rail`; the rest optional). `createCustomer` (~L1242) accepts optional `mode` and `rails`.
- [ ] **Step 2:** `listPeople()` (~L1269) also returns `mode` and `rails` from the customer row (`null` for contacts without a customer).
- [ ] **Step 3:** `closedUnerasedSecurexDeals()` (~L2561) adds `eq(schema.deals.privacy, 'SECURE')` to its where clause, with a comment: "a public deal keeps everything: it is never shredded (platform modes, part A)".
- [ ] **Step 4:** the methods above. "Open deal" for `deleteBankAccount` means any deal whose `buyerBankAccountId` or `sellerBankAccountId` is the account and whose state is not `CLOSED`, `CANCELLED` or `REJECTED` (check the deal state names used by the repository and use the terminal ones).
- [ ] **Step 5:** tests as described under Files, then `npx tsc -b` and the full jest suite.
- [ ] **Step 6: Commit**

```bash
git add services/deal-engine/src/deal.repository.ts <test file if created>
git commit -m "The repository stores each user's mode, rails and bank accounts, the bank's currencies and each deal's stamp, and the erase sweep only ever picks secure deals"
```

---

### Task 4: Server routes

**Files:**
- Modify: `services/deal-engine/src/server.ts`
- Modify: `services/deal-engine/src/error-code-coverage.test.ts` only if a code is deliberately left to its message (prefer handling it in the web app in Tasks 5-6; until then the coverage test may fail, so run it after Task 6, and say so in the report)
- Test: route tests in a new `services/deal-engine/src/modes.routes.test.ts` if the codebase has a pattern for booting routes in tests (search for `app.inject(`); otherwise a live end-to-end script `services/deal-engine/src/e2e-modes.ts` following `src/kyc/e2e-kyb.ts` (register users through the real routes, operator session from `securex/e2e-helpers.ts`), run against a local engine.

**Interfaces:**
- Consumes: Task 2 `checkCreate`, `checkAccept`, `railsAllowed`, `walletValidForChain`; Task 3 repository methods; `availableRails()` from `src/rails/runtime.ts`.
- Produces (HTTP, for Tasks 5-6):
  - `POST /v1/auth/register` accepts `rails` (`FIAT` | `CRYPTO` | `BOTH`, default `CRYPTO`); the new customer is `PUBLIC`.
  - `GET /v1/me/profile` → `{ mode, rails, bankAccounts: BankAccount[] }` (customer only).
  - `PUT /v1/me/rails` `{ rails }` → 409 `RAIL_NOT_ALLOWED_SECURE` when secure and not `CRYPTO`.
  - `POST /v1/me/bank-accounts` `{ id?, holderName, accountNumber, bic?, bankName?, currency, label? }` → the saved account (currency must be in `listFiatCurrencies()`, else 400 `CURRENCY_NOT_OFFERED`).
  - `DELETE /v1/me/bank-accounts/:id` → 204, or 409 when in use.
  - `GET /v1/fiat-currencies` → `string[]` (any signed-in user).
  - `GET /v1/admin/people/:userId` (SettlX) → `{ person, mode, rails, bankAccounts, kycStatus }`.
  - `PUT /v1/admin/people/:userId/mode` (SettlX) `{ mode }` → updated person; audit `CUSTOMER_MODE_CHANGED { from, to }`.
  - `POST /v1/admin/bank-accounts/:id/verify` (SettlX) → the account; audit `BANK_ACCOUNT_VERIFIED`.
  - `POST /v1/admin/fiat-currencies` `{ code }` / `DELETE /v1/admin/fiat-currencies/:code` (SettlX); audit both.
  - `GET /v1/contacts` adds `mode` and `rails` per contact (needed by the seller picker).
  - `POST /v1/deals` accepts `rail?`, `currency?`, `buyerBankAccountId?`, `chain?`, `buyerRefundWallet?` (replacing `fundingMethod`/`payoutMethod`) and refuses with the Task 2 codes (HTTP 409, body `{ error, code }`).
  - `POST /v1/deals/:id/accept` accepts `sellerBankAccountId?`, `sellerPayoutWallet?`, refuses with Task 2 codes, and stores the accept stamp before `repo.sellerAccept`.
  - `/v1/account/deposits`, `/v1/account/withdrawals` (POST) and the devnet top-up/pay/transfer routes refuse a public customer: 403 `ACCOUNT_SECURE_ONLY`.
  - Funding a public deal is refused: 409 `PUBLIC_FUNDING_NOT_READY` (see step 5).

- [ ] **Step 1: Register and profile.** In `/v1/auth/register` (~L778) read `rails` (default `CRYPTO`, validated against the three values) and pass `mode: 'PUBLIC', rails` to `createCustomer`. Add the `/v1/me/*` and `/v1/fiat-currencies` routes above, all `requireAuth`, customer only (403 otherwise).

- [ ] **Step 2: Admin.** Add the admin routes above with `requireSettlx`. `PUT .../mode` validates the value, calls `setCustomerMode`, and records `CUSTOMER_MODE_CHANGED` with `{ from, to }`. Verifying records `BANK_ACCOUNT_VERIFIED` with the account id and holder (the payload is encrypted with the audit event, as other audit payloads).

- [ ] **Step 3: Deal creation.** In `POST /v1/deals` (~L1292), after the KYC gate:

```ts
  const [buyerC, sellerC] = await Promise.all([repo.customerByUserId(buyerId), repo.customerByUserId(b.sellerId)]);
  if (!buyerC || !sellerC) return reply.code(404).send({ error: 'unknown buyer or seller' });
  const [offered, sellerAccounts, refundAccount] = await Promise.all([
    repo.listFiatCurrencies(),
    repo.listBankAccounts(b.sellerId),
    b.buyerBankAccountId ? repo.getBankAccount(b.buyerBankAccountId) : Promise.resolve(null),
  ]);
  const checked = checkCreate({
    buyer: buyerC, seller: sellerC, rail: b.rail,
    currency: b.currency, offeredCurrencies: offered, sellerCurrencies: sellerAccounts.map((a) => a.currency),
    buyerRefundAccount: refundAccount && refundAccount.userId === buyerId
      ? { id: refundAccount.id, userId: refundAccount.userId, currency: refundAccount.currency, verified: !!refundAccount.verifiedAt }
      : undefined,
    chain: b.chain, availableChains: availableRails(), buyerRefundWallet: b.buyerRefundWallet,
  });
  if (!checked.ok) return reply.code(409).send({ error: checked.refusal.message, code: checked.refusal.code });
```

Then pass `...checked.stamp` into `repo.create` instead of `fundingMethod`/`payoutMethod`. Update `createDealSchema` with the new optional properties (`rail` enum, `currency` pattern `^[A-Z]{3}$`, `chain` string, `buyerBankAccountId` string, `buyerRefundWallet` string). Check how `availableRails()` is exported and called elsewhere in server.ts and use the same import.

- [ ] **Step 4: Acceptance.** In `POST /v1/deals/:id/accept` (~L2039), before `gateSecurexApproval`:

```ts
  const [buyerC, sellerC] = await Promise.all([repo.customerByUserId(deal.buyerId), repo.customerByUserId(deal.sellerId)]);
  const body = (req.body as any) ?? {};
  const payout = body.sellerBankAccountId ? await repo.getBankAccount(body.sellerBankAccountId) : null;
  const accepted = checkAccept({
    deal: { privacy: deal.privacy, rail: deal.rail, currency: deal.currency, chain: deal.chain },
    buyer: buyerC!, seller: sellerC!, sellerUserId: deal.sellerId,
    sellerPayoutAccount: payout ? { id: payout.id, userId: payout.userId, currency: payout.currency, verified: !!payout.verifiedAt } : undefined,
    sellerPayoutWallet: body.sellerPayoutWallet,
  });
  if (!accepted.ok) return reply.code(409).send({ error: accepted.refusal.message, code: accepted.refusal.code });
```

and after the SecureX gate passes, `await repo.setDealAcceptStamp(id, accepted.stamp)` before `repo.sellerAccept(id)`.

- [ ] **Step 5: Funding guard.** Add near the deal helpers:

```ts
/**
 * Public money moves deal in, deal out, on its own rail (parts B and C of
 * platform modes). Until those exist, a public deal is not funded, so no
 * public money can enter the secure accounts path.
 */
function refusePublicFunding(reply: any, deal: { privacy: string }): boolean {
  if (deal.privacy !== 'PUBLIC') return false;
  reply.code(409).send({ error: 'funding for public deals is coming', code: 'PUBLIC_FUNDING_NOT_READY' });
  return true;
}
```

Call it (returning early when it returns true) at every entry that funds a deal: both `orch.provisionEscrow(id)` call sites (~L2162 in `finalise/cosign`, ~L3353), the bank-transfer confirm that runs `activateDeal` for a deal-scoped DEPOSIT, and the SecureX activation path that calls `fundFromAccount` (find it from `gateSecurexApproval(... { kind: 'activate' } ...)` and `securex/runtime.ts`). On the SecureX seller-accept path, a public deal must not reach funding: run the guard before `gateSecurexApproval` when the activation would fund. List every call site you guarded in the report.

- [ ] **Step 6: Account guard.** For a customer whose `mode` is `PUBLIC`, refuse with 403 `ACCOUNT_SECURE_ONLY` ("public accounts have no balance: money moves deal in, deal out") on `POST /v1/account/deposits` (~L4599), `POST /v1/account/withdrawals` (~L4822) and the devnet top-up/pay/transfer routes. `GET /v1/account` returns `{ mode: 'PUBLIC', balances: [] }` for a public customer instead of an error, so the web can hide the screens.

- [ ] **Step 7: Invitations.** Find the seller-invitation creation and acceptance (`repo.acceptInvite` ~L3653, `/v1/sellers/register`). An invitation sent by a secure buyer records that it is for a secure deal (if the invite row has no field for it, add `forMode text` in the Task 1 migration file before it is applied anywhere; amend Task 1's migration and schema in this task's commit and say so). The invited seller registers `PUBLIC`; while their mode is not the inviting buyer's, deal creation with them is refused by `checkCreate` (`MODE_MISMATCH`), and the buyer's view of that contact carries `pendingSecure: true` so the web shows "waiting for SettlX to enable secure dealing for this seller" (`SECURE_PENDING_FOR_SELLER` is the code on the create refusal in that case: when the seller has an accepted invite from this buyer and modes differ, send that code instead of `MODE_MISMATCH`).

- [ ] **Step 8: Contacts.** `GET /v1/contacts` (~L3335) adds `mode` and `rails` for each contact with a customer row.

- [ ] **Step 9: Tests.** Per Files above: every refusal code reachable through a route, the happy paths (public fiat create + accept with verified accounts; public crypto create + accept with wallets; secure create + accept unchanged), the account guard, the funding guard, admin-only routes refusing a customer and a Delubac operator, the audit events. Then `npx tsc -b` and the full jest suite (the error-code coverage test may still fail until Task 6: note it).

- [ ] **Step 10: Commit**

```bash
git add services/deal-engine/src/server.ts <test files> <Task 1 files if amended in step 7>
git commit -m "The server keeps buyers and sellers to one mode and a shared rail, takes bank accounts and wallets where a deal needs them, lets only SettlX set modes and verify accounts, and refuses accounts and funding to public users until their rails exist"
```

---

### Task 5: Web, profile and admin

**Files:**
- Modify: `apps/web/src/api.ts`, `apps/web/src/Register.tsx`, `apps/web/src/Admin.tsx`, `apps/web/src/App.tsx`
- Create: `apps/web/src/BankAccounts.tsx`, `apps/web/src/AdminUser.tsx`
- Modify: `apps/web/src/locales/{en,fr,ru,uk,zh}.json`

**Interfaces:**
- Consumes: Task 4 HTTP routes.
- Produces: `api.ts` functions `myProfile()`, `setMyRails(rails)`, `saveBankAccount(input)`, `deleteBankAccount(id)`, `fiatCurrencies()`, `adminPerson(userId)`, `setPersonMode(userId, mode)`, `verifyBankAccount(id)`, `addFiatCurrency(code)`, `removeFiatCurrency(code)`; types `Mode`, `Rails`, `BankAccount`.

- [ ] **Step 1: api.ts** — the functions and types above, following the existing call helpers in `api.ts`.
- [ ] **Step 2: Register.tsx** — a required choice "I deal in: fiat / crypto / both" (radio), sent as `rails`.
- [ ] **Step 3: BankAccounts.tsx** — profile section (reachable where the user's own settings live: look at how `Security.tsx` is reached from `App.tsx` and add this next to it): shows the user's rails (editable; for a secure user the fiat options are disabled with "secure accounts deal in crypto"), the list of bank accounts with a "verified" / "awaiting verification" pill, an add/edit form (holder, IBAN or account number, BIC, bank, currency from `fiatCurrencies()`, label) and delete (showing the 409 sentence when in use). Editing a verified account warns that it will need verification again.
- [ ] **Step 4: Admin.tsx + AdminUser.tsx** — each person in the list opens `AdminUser`: identity, KYC status, mode and rails, bank accounts with **Verify**, and a **Mode** switch whose confirmation states the three consequences from the spec (running deals keep their mode; secure→public does not bring back anything shredded; a BOTH user becomes CRYPTO when made secure). A small "Bank currencies" panel on Admin lists `fiatCurrencies()` with add (3-letter code) and remove.
- [ ] **Step 5: App.tsx** — hide Compte / Dépôt / Retrait for a public customer (from `GET /v1/account`'s `mode`, or `myProfile()`), and handle `ACCOUNT_SECURE_ONLY` by routing to the deals screen with its sentence.
- [ ] **Step 6: Locales** — every new string in the five locales; French reference wording. Watch that keys go into the top-level blocks, not a nested block of the same name (this has bitten before: check with a JSON parse that `t()` resolves each new key).
- [ ] **Step 7: Verify** — `npx tsc -b` in `apps/web` (exit 0) and `SETTLX_BASE=app npm run build` (succeeds).
- [ ] **Step 8: Commit**

```bash
git add apps/web/src/api.ts apps/web/src/Register.tsx apps/web/src/BankAccounts.tsx apps/web/src/Admin.tsx apps/web/src/AdminUser.tsx apps/web/src/App.tsx apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/ru.json apps/web/src/locales/uk.json apps/web/src/locales/zh.json
git commit -m "Users choose fiat, crypto or both and keep their bank accounts in their profile; SettlX sees each user's page to set their mode, verify their accounts and keep the bank's currency list"
```

---

### Task 6: Web, deals

**Files:**
- Modify: `apps/web/src/components/CreateDealModal.tsx`, `apps/web/src/components/SellerPicker.tsx`, `apps/web/src/DealDetail.tsx`, `apps/web/src/Deals.tsx`, `apps/web/src/api.ts`, locales
- Modify: `services/deal-engine/src/error-code-coverage.test.ts` only for codes deliberately left to their sentence, each with a reason

**Interfaces:**
- Consumes: Task 4 routes (`/v1/contacts` mode/rails/pendingSecure, `/v1/deals` create body, `/v1/deals/:id/accept` body), Task 5 api functions.

- [ ] **Step 1: SellerPicker** — shows only contacts whose `mode` equals the buyer's (`myProfile().mode`); a contact with `pendingSecure` shows "waiting for SettlX to enable secure dealing for this seller" and cannot be picked.
- [ ] **Step 2: CreateDealModal** — remove the funding/payout method selects. Public buyer: a rail choice limited to the rails both share (hidden and preset when one is shared); fiat → currency (from `fiatCurrencies()` ∩ the seller's held currencies: `GET /v1/contacts` gives rails only, so if the seller's currencies are needed client-side, rely on the server's `CURRENCY_NOT_OFFERED` refusal and show its sentence) and the buyer's verified refund account in that currency (none: a link to the profile's bank accounts); crypto → chain (from the rails available: reuse how `BringIn.tsx` lists chains, Ethereum first) and a refund wallet field. Secure buyer: nothing extra. The review step shows the chosen rail and its details. Each Task 2 refusal code is mapped to its sentence next to the field it concerns.
- [ ] **Step 3: DealDetail accept** — when the seller accepts a public deal: fiat → pick a verified account in the deal currency (none: link to the profile, and the `BANK_ACCOUNT_REQUIRED` / `BANK_ACCOUNT_UNVERIFIED` sentences); crypto → payout wallet on the deal's chain. `MODE_MISMATCH` shows "your account mode changed: contact SettlX". `PUBLIC_FUNDING_NOT_READY` shows "funding for public deals is coming" where the funding action is.
- [ ] **Step 4: Badge** — a "Privé" pill (`StatusPill` or the same styling) on secure deals in `Deals.tsx` rows and the `DealDetail.tsx` header, all five locales.
- [ ] **Step 5: Error-code coverage** — run `npx jest src/error-code-coverage.test.ts` in `services/deal-engine`: every new code handled in `apps/web/src` or listed with a reason. PASS.
- [ ] **Step 6: Verify** — web `npx tsc -b` exit 0; `SETTLX_BASE=app npm run build` succeeds; deal-engine full jest passes.
- [ ] **Step 7: Commit**

```bash
git add apps/web/src/components/CreateDealModal.tsx apps/web/src/components/SellerPicker.tsx apps/web/src/DealDetail.tsx apps/web/src/Deals.tsx apps/web/src/api.ts apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/ru.json apps/web/src/locales/uk.json apps/web/src/locales/zh.json <error-code-coverage.test.ts if changed>
git commit -m "A buyer picks a seller in the same mode and a rail they share, with a currency and refund account for fiat or a chain and refund wallet for crypto; the seller gives where to be paid on acceptance; secure deals carry a Privé badge"
```

---

### Task 7: Devnet deploy and browser check

**Files:** none changed unless a defect is found (then fix in the task that owns the file, with a test, and commit).

- [ ] **Step 1: Deploy the engine** (migration 0034 runs):

```bash
tar -czf /tmp/de-src.tgz -C services/deal-engine src drizzle
scp /tmp/de-src.tgz usecert-vps:/tmp/
ssh usecert-vps 'cd /home/apps/settlx/services/deal-engine && tar -xzf /tmp/de-src.tgz && node_modules/.bin/dotenv -e .env -- node_modules/.bin/drizzle-kit migrate; sudo systemctl restart settlx-deal-engine'
```

Expected: migrate prints 0034 applied; `curl -s https://secure.settlx.co/api/health` → `{"status":"ok",...}`.

- [ ] **Step 2: Deploy the web** — `SETTLX_BASE=app npm run build` in `apps/web`, tar `dist` to `/var/www/settlx-devnet/app`, `chown -R www-data`.
- [ ] **Step 3: Browser check** (in-app browser, https://secure.settlx.co/app/). The user signs in; never type a password. Check: registration shows the rails choice; profile shows rails and bank accounts (add one: "awaiting verification"); as a SettlX operator, the admin user page shows mode/rails/accounts, Verify works, the mode switch confirmation shows its three sentences; deal creation offers only same-mode sellers and the rail/currency/chain inputs; a secure deal shows "Privé"; a public user sees no Compte/Dépôt/Retrait. Never screenshot the Key vault screen.
- [ ] **Step 4: Report** what was checked, with screenshots of the checked screens (not the vault).
