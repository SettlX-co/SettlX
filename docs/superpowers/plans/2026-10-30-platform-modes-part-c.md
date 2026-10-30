# Platform Modes, Part C: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A public fiat deal is funded by bank wire into its currency's partner bank, mirrored on SecureX by that currency's own mirror token (issued per confirmed arrival, burned per wire sent), so escrow, releases, refunds, the buffer and disputes work exactly as on a public crypto deal, and every payout and refund leaves as a wire order the bank's operator sends to the stamped bank account.

**Architecture:** The money path of a public crypto deal is reused end to end, with the token swapped and the two edges replaced. In: the bank's operator confirms an arrival against the deal's expected wire, and the engine issues `amount − 0.2%` of the currency's mirror token to the buyer's deal address through the Issuer (origin `keccak256("bank:" + code)`), where part B's funding (activation, permits, `permitAndFund`) takes it unchanged. Out: a new `fiat/payouts.ts` pass, the sibling of `rails/public-payouts.ts`, collects a party's deal address into the hot wallet with the party's permit and records a **wire order** (not a `securex_withdrawals` row); the tokens are burned only when the bank's operator marks it `SENT`, and re-issued if it comes back `RETURNED`. The SecureX client and the hot wallet gain token views (`sx.withToken(token)`, `hotWalletFor(hw, token)`) that share the one registrar and hot-wallet signer, so the crypto code keeps calling them exactly as today.

**Tech Stack:** Fastify + drizzle + Postgres (services/deal-engine), `@settlx/securex` (services/securex, ethers v6) against `DealEscrow`, `Issuer`, `MirrorToken` on SecureX (unchanged), jest; React + Vite (apps/web), five locales.

**Spec:** `docs/superpowers/specs/2026-10-30-platform-modes-part-c-design.md` (read it first). Context: part A spec `2026-10-30-platform-modes-part-a-design.md`, part B spec `2026-10-30-platform-modes-part-b-design.md` and plan `docs/superpowers/plans/2026-10-30-platform-modes-part-b.md`.

## Global Constraints

- Repo `D:/Sermium/SettlX`, branch `platform-modes-c`. Never push. Stage exact paths (never `git add -A` / `git add .`). No `Co-Authored-By` or AI attribution trailer. Commit messages: one plain sentence describing the behaviour.
- `corepack pnpm` (pnpm is not on PATH). Deal-engine: `npx jest <file>`, `npx tsc -b` from `services/deal-engine`. SecureX package: `npx jest <file>` and `npx tsc -b` from `services/securex` (the engine imports its `dist`, so rebuild it after changing it). Web: `npx tsc -b` and `SETTLX_BASE=app npm run build` from `apps/web`.
- Do not touch `docs/exports/`, the untracked `contracts/` leftovers, anything in `D:/Sermium/private blockchain` (read only: the `MirrorToken` artifact is copied from it), or `D:/Frontend/RWA-Experts`. Nothing runs against SecureX, Sepolia, Stellar or the server except in Task 8, which the controller runs.
- No contract changes. `Issuer.issue(token, to, amount, origin, depositRef)` and `Issuer.redeem(token, from, amount, origin, redemptionRef)` already take any `MirrorToken` and keep `backing[token][origin]`; `DealEscrow.create` already takes the token per deal.
- A bank's origin is `ethers.id('bank:' + code)` (Delubac: `ethers.id('bank:DELUBAC')`). A bank's operators are the operators whose `institution` equals the bank's `code`. SettlX operators see every bank screen read-only and act for no bank.
- Transfer fee: 0.2% (`DEPOSIT_FEE_BPS` / `WITHDRAW_FEE_BPS`, rails/fees.ts) on every arrival and on every wire order. Deal fee from the settings (`dealFeePublicBps`, 100). Funding amount = `total + 10% buffer`, wired as `fiatWireAmount(total + buffer)` (gross-up for 0.2%, rounded up to the cent).
- Bank amounts are whole cents (`numeric(20,2)` or a two-decimal string); token amounts are base units (`text`, the mirror's decimals, 6). A wire order's `net` is always a whole number of cents; the sub-cent remainder stays in its `fee`.
- A public fiat deal never writes `account_entries`, never becomes a `DEAL_RETURN`, never a `securex_withdrawals` row. Its payouts go only to `deals.sellerBankAccountId`, its refunds only to `deals.buyerBankAccountId`, checked again before every order (exists, owned by that party, verified, in the deal's currency).
- A fiat mirror token is recorded once per currency (`fiat_currencies.token` is write-once): running deals always find the token they were funded in.
- New refusal codes: `NOT_THIS_BANK`, `ARRIVAL_ALREADY_CONFIRMED`, `WIRE_NOT_EXPECTED`, `ARRIVAL_NOT_UNMATCHED`, `WIRE_ORDER_NOT_QUEUED`, `WIRE_ORDER_NOT_SENT`, `CURRENCY_IN_USE`. Reused as is: `CURRENCY_NOT_OFFERED`, `DEPOSIT_PENDING`, `DEPOSIT_WRONG_CHAIN`, `DEAL_KEY_REQUIRED`, `PAYOUT_PERMIT_REQUIRED`, `REFUND_PERMIT_REQUIRED`, `BANK_ACCOUNT_IN_USE`, `PUBLIC_FUNDING_NOT_READY` (now only: a public deal off SecureX, and the legacy escrow/inspection routes). Each new code is handled in `apps/web/src` (`services/deal-engine/src/error-code-coverage.test.ts`).
- New step-up operations: `fiat-arrival { expectedId, bankRef, amount }`, `wire-sent { orderId, bankRef }`, `wire-returned { orderId }`, each called through `withStepUp` in `apps/web/src/api.ts` (`step-up-client-coverage.test.ts`).
- The two web-coverage tests (`error-code-coverage.test.ts`, `step-up-client-coverage.test.ts`) fail on the new codes and routes from Task 1 and Task 3 until Task 7 adds their web side; in Tasks 1-6 "full jest" means every other suite green and those two failing only on part C's codes and routes. Task 7 makes them green.
- Migration is `0036_platform_modes_c` (0035 is part B). Tasks 1, 3, 5 and 6 append to the same file before it is applied anywhere. Update `docs/Mainnet-Readiness.md` F2 to say the payer migration must be 0037 or later.

## Design decisions (one line each)

- **New tables, not `bank_transfer_requests`:** that table is one user-scoped request with one confirmation and one Stellar mint, sealed per user; a deal needs one expected wire with many arrivals, each unique per bank reference, and outgoing orders with their own lifecycle, so `fiat_expected_wires`, `fiat_arrivals`, `fiat_wire_orders` (and `fiat_custody_reports`) are new, and `bank_transfer_requests` keeps serving secure account top-ups untouched.
- **Multi-token client = a token view per call site, sharing one registrar:** `sx.withToken(token)` returns the same client bound to another token (same provider, same `NonceManager` registrar, same escrow), because a second `connect()` would put a second nonce counter on the relay key; existing crypto code calls `cfg.sx` unchanged.
- **Hot wallet the same way:** `hotWalletFor(hw, token)` reuses the hot wallet's signer for another token contract.
- **Fiat payouts are a sibling pass (`fiat/payouts.ts`), not a branch inside `publicPayoutsTick`:** the crash-safe skeleton (record every collection by `tx:logIndex`, collect only when the destination can receive, close keys when over) is the same, but the destination check, the token per deal and the row written all differ, and the crypto pass stays as reviewed in part B.
- **Backing check reads the Issuer:** tokens in circulation are `Issuer.backing(token, bankOrigin)`; the expected custody balance is that plus what the database says the bank holds beyond the tokens (fees kept, arrivals not issued yet, unmatched wires, wires sent or returned whose burn or re-issue is pending), against the balance the bank's operator last reported (`fiat_custody_reports`).
- **Bank = institution:** `bank_partners.code` is compared with the operator session's `institution`; `requireOperator` treats every non-SettlX institution as a custodian (read-only except its own routes), not only `DELUBAC`, so a later bank cannot inherit write access.
- **Legacy deal path removed in code, history kept:** deal-scoped `/v1/transfers/bank/request`, the deal and `PAYOUT` branches of `/confirm`, the `AWAITING_FUNDING` branch of finalise and the release-time `PAYOUT` row go; the columns stay, pending legacy rows are rejected by the migration.
- **Expected wires are incoming only:** the spec's "direction `DEPOSIT`" is the table itself (`fiat_expected_wires`, one per deal); the outgoing side is `fiat_wire_orders`.
- **Refund permit asked when the buyer opens the wire** (in addition to approval): money can arrive before approval, and a cancel by SettlX must be able to refund it without waiting for the buyer.

## File Structure

| File | Responsibility |
|---|---|
| `services/deal-engine/drizzle/0036_platform_modes_c.sql`, `drizzle/meta/_journal.json`, `src/db/schema.ts` | `bank_partners` (Delubac seeded), `fiat_currencies.bank_id` / `token`, `deals.bank_id`, `fiat_expected_wires`, `fiat_arrivals`, `fiat_wire_orders`, `fiat_custody_reports`; pending legacy deal wires rejected |
| `src/crypto/schema-map.ts` | `fiat_arrivals.note` sealed (an unmatched wire's sender) |
| `src/fiat/banks.ts` (new) + test | Banks, origins, who acts for a bank, which currencies are offered, a deal's token |
| `src/fiat/amounts.ts` (new) + test | Cents and base units, the wire to ask for, an arrival's issue, a wire order's amounts, chain references |
| `src/fiat/desk.ts` (new) + test | The bank desk's input parsing and refusals (the new codes, as `code: '...'` literals) |
| `src/fiat/moves.ts` (new) + test | Issue an arrival, burn a sent order, re-issue a returned one, retry what a crash left, re-queue or hold an order |
| `src/fiat/payouts.ts` (new) + test | Collect a public fiat deal's deal addresses and record wire orders |
| `src/fiat/backing.ts` (new) + test | Expected custody per bank and currency, and the difference with the bank's report |
| `src/fiat/runtime.ts` (new) | Live wiring of the above to SecureX, the hot wallet and the repository; `fiatTick` |
| `src/fiat/deploy-token.ts` (new), `src/fiat/MirrorToken.json` (copied ABI + bytecode), `package.json` | `npm run fiat:token -- EUR` |
| `services/securex/src/escrow.ts` + `src/with-token.test.ts` | `Securex.withToken(token)` |
| `src/accounts/hot-wallet.ts` + `hot-wallet.test.ts` | `hotWalletFor(hw, token)` |
| `src/securex/runtime.ts`, `src/securex/settlement.ts`, `src/release.orchestrator.ts` | Env and settlement per deal token; provisioning a public fiat deal |
| `src/modes-guards.ts`, `src/party-permit.ts`, `src/approvers.ts`, `src/step-up.ts` | Funding unblocked for public fiat; permits on public fiat; bank desk routes for custodians; new step-up operations |
| `src/deal.repository.ts` | Bank, currency, expected wire, arrival, wire order, custody methods; bank account edits while in use |
| `src/server.ts` | Admin currency routes; deal creation stamp; deal wire routes; bank desk routes; legacy fiat path removed; per-deal token everywhere a deal's token is read |
| `src/rails/runtime.ts` | `fiatTick` after the public payouts pass |
| `apps/web/src/...` | `PublicFiatPanel.tsx` (deal page), `BankDesk.tsx` (bank operators, SettlX read-only), Admin currencies with bank and token, BankTransfers back to top-ups only, `api.ts`, five locales |
| `src/e2e-public-fiat.ts` (new), `src/e2e-modes.ts`, `src/e2e-public-crypto.ts` | Devnet end to end; old "public fiat refused" checks updated |

---

### Task 1: Banks, currencies with a bank and a token, the token script

**Files:** Create `services/deal-engine/drizzle/0036_platform_modes_c.sql`, `src/fiat/banks.ts`, `src/fiat/banks.test.ts`, `src/fiat/deploy-token.ts`, `src/fiat/deploy-token.test.ts`, `src/fiat/MirrorToken.json`; modify `drizzle/meta/_journal.json`, `src/db/schema.ts`, `src/deal.repository.ts`, `src/server.ts` (admin currency routes ~4169 and ~4271-4302, deal creation ~1358-1430), `package.json`, `docs/Mainnet-Readiness.md`.

**Interfaces — produces:**
```ts
// src/fiat/banks.ts
export interface BankPartner {
  id: string; code: string; name: string; accountHolder: string; accountNumber: string;
  bic: string | null; bankName: string; active: boolean; createdAt: Date;
}
export interface FiatCurrencyRow { code: string; bankId: string; token: string | null }
/** The Issuer origin a bank's wires are booked under. */
export function bankOrigin(code: string): string;                      // ethers.id(`bank:${code}`)
/** May this session act for this bank (confirm arrivals, send wires, report custody)? */
export function mayActForBank(caller: { role?: string; institution?: string }, bank: { code: string; active: boolean }): boolean;
/** The codes a new fiat deal may be in: a token deployed and its bank active. */
export function offeredCurrencies(rows: FiatCurrencyRow[], banks: Array<{ id: string; active: boolean }>): string[];
// repository (deal.repository.ts):
listBankPartners(): Promise<BankPartner[]>;
getBankPartner(id: string): Promise<BankPartner | null>;
bankPartnerByCode(code: string): Promise<BankPartner | null>;
listFiatCurrencyRows(): Promise<FiatCurrencyRow[]>;
fiatCurrency(code: string): Promise<FiatCurrencyRow | null>;
addFiatCurrency(code: string, operatorId: string, bankId: string): Promise<void>;   // signature gains bankId
setCurrencyBank(code: string, bankId: string): Promise<void>;
setCurrencyToken(code: string, token: string): Promise<boolean>;                     // false when a token is already recorded
fiatCurrencyInUse(code: string): Promise<boolean>;                                   // a deal not in TERMINAL_DEAL_STATES has currency = code
// repo.create input gains: bankId?: string
```
HTTP: `GET /v1/fiat-currencies` (any session) → offered codes only. `GET /v1/admin/fiat-currencies` (SettlX) → `Array<{ code; bankId; bankCode; bankName; token: string | null; offered: boolean }>`. `POST /v1/admin/fiat-currencies` `{ code, bankId? }` (bankId optional only when exactly one bank is active) → that list. `PUT /v1/admin/fiat-currencies/:code/bank` `{ bankId }` → that list, audit `FIAT_CURRENCY_BANK_CHANGED { code, from, to }`. `DELETE /v1/admin/fiat-currencies/:code` → 409 `CURRENCY_IN_USE` while a deal not over uses it. `GET /v1/admin/banks` (SettlX) → `Array<{ id; code; name; active }>`.

- [ ] **Step 1: Tests first** (`src/fiat/banks.test.ts`):
```ts
import { ethers } from 'ethers';
import { bankOrigin, mayActForBank, offeredCurrencies } from './banks';

const delubac = { id: 'b1', code: 'DELUBAC', active: true };
it('a bank books its wires under its own origin', () => {
  expect(bankOrigin('DELUBAC')).toBe(ethers.id('bank:DELUBAC'));
  expect(bankOrigin('DELUBAC')).not.toBe(bankOrigin('OTHER'));
});
it("only the bank's own operators act for it, and only while it is active", () => {
  expect(mayActForBank({ role: 'OPERATOR', institution: 'DELUBAC' }, delubac)).toBe(true);
  expect(mayActForBank({ role: 'OPERATOR', institution: 'SETTLX' }, delubac)).toBe(false);
  expect(mayActForBank({ role: 'CUSTOMER', institution: 'DELUBAC' }, delubac)).toBe(false);
  expect(mayActForBank({ role: 'OPERATOR', institution: 'DELUBAC' }, { ...delubac, active: false })).toBe(false);
});
it('a currency is offered only with a token and an active bank', () => {
  const rows = [
    { code: 'EUR', bankId: 'b1', token: '0x0000000000000000000000000000000000000E0E' },
    { code: 'CHF', bankId: 'b1', token: null },
    { code: 'GBP', bankId: 'b2', token: '0x0000000000000000000000000000000000000B0B' },
  ];
  expect(offeredCurrencies(rows, [delubac, { id: 'b2', active: false }])).toEqual(['EUR']);
});
```
And `src/fiat/deploy-token.test.ts`:
```ts
import { tokenArgs } from './deploy-token';
it('names the mirror after its currency, with the USDC mirror decimals', () => {
  expect(tokenArgs(['EUR'], 6)).toEqual({ code: 'EUR', name: 'Mirror EUR', symbol: 'mEUR', decimals: 6 });
  expect(tokenArgs([' eur '], 6).code).toBe('EUR');
});
it('refuses anything that is not an ISO 4217 code', () => {
  expect(() => tokenArgs([], 6)).toThrow(/usage/);
  expect(() => tokenArgs(['EURO'], 6)).toThrow(/ISO 4217/);
});
```
Run `npx jest src/fiat`: FAIL (modules missing).

- [ ] **Step 2: Implement `src/fiat/banks.ts`:**
```ts
import { ethers } from 'ethers';
/**
 * Partner banks (platform modes part C). Each fiat currency is held by one
 * bank; a fiat deal is stamped with its currency's bank at creation. A bank's
 * operators are the operators of the institution named by its code.
 */
export interface BankPartner { id: string; code: string; name: string; accountHolder: string; accountNumber: string; bic: string | null; bankName: string; active: boolean; createdAt: Date }
export interface FiatCurrencyRow { code: string; bankId: string; token: string | null }
export function bankOrigin(code: string): string { return ethers.id(`bank:${code}`); }
export function mayActForBank(caller: { role?: string; institution?: string }, bank: { code: string; active: boolean }): boolean {
  return caller.role === 'OPERATOR' && bank.active && caller.institution === bank.code;
}
export function offeredCurrencies(rows: FiatCurrencyRow[], banks: Array<{ id: string; active: boolean }>): string[] {
  const active = new Set(banks.filter((b) => b.active).map((b) => b.id));
  return rows.filter((r) => !!r.token && active.has(r.bankId)).map((r) => r.code).sort();
}
```
- [ ] **Step 3: Migration** `drizzle/0036_platform_modes_c.sql` (journal idx 36, tag `0036_platform_modes_c`, `when` = 0035's `1793350800000` + 86400000 = `1793437200000`):
```sql
-- Platform modes, part C: public fiat deals mirrored on SecureX per currency, banks confirming arrivals and sending wires.
CREATE TABLE bank_partners (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  account_holder text NOT NULL,
  account_number text NOT NULL,
  bic text,
  bank_name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO bank_partners (code, name, account_holder, account_number, bic, bank_name) VALUES
  ('DELUBAC', 'Banque Delubac', 'SettlX Client Funds (Banque Delubac)', 'FR76 3000 4000 0112 3456 7890 143', 'DELUFRP1XXX',
   'Banque Delubac — demo/testnet account, no real transfer is executed');
--> statement-breakpoint
ALTER TABLE fiat_currencies ADD COLUMN bank_id uuid REFERENCES bank_partners(id);
--> statement-breakpoint
UPDATE fiat_currencies SET bank_id = (SELECT id FROM bank_partners WHERE code = 'DELUBAC');
--> statement-breakpoint
ALTER TABLE fiat_currencies ALTER COLUMN bank_id SET NOT NULL;
--> statement-breakpoint
ALTER TABLE fiat_currencies ADD COLUMN token text;
--> statement-breakpoint
ALTER TABLE deals ADD COLUMN bank_id uuid;
--> statement-breakpoint
-- The deal-scoped wires of the old fiat path are no longer confirmed: what was pending is closed.
UPDATE bank_transfer_requests SET status = 'REJECTED', reviewed_at = now()
  WHERE status = 'PENDING' AND (deal_id IS NOT NULL OR direction = 'PAYOUT');
```
Schema: `bankPartners` table; `fiatCurrencies.bankId: uuid('bank_id').notNull()`, `token: text('token')`; `deals.bankId: uuid('bank_id')` with the comment "Fiat deals: the bank holding the deal's currency at creation; never changed". Fix the `fiatCurrencies` comment to "The currencies fiat deals may be in, each held by one partner bank".
- [ ] **Step 4: Repository** methods above (`setCurrencyToken` = `UPDATE fiat_currencies SET token = $2 WHERE code = $1 AND token IS NULL RETURNING code`; `fiatCurrencyInUse` uses `notInArray(deals.state, [...TERMINAL_DEAL_STATES])`). `repo.create` writes `bankId: input.bankId`.
- [ ] **Step 5: Server.** `GET /v1/fiat-currencies` → `offeredCurrencies(await repo.listFiatCurrencyRows(), await repo.listBankPartners())`. Add the admin routes above (`requireSettlx`, `normaliseCurrency` + `/^[A-Z]{3}$/`, 404 for an unknown bank, audit `FIAT_CURRENCY_ADDED { code, bankId }` as today plus the bank). `DELETE`: `if (await repo.fiatCurrencyInUse(code)) return reply.code(409).send({ error: \`a deal that is not over is in ${code}: it can be removed once those deals are over\`, code: 'CURRENCY_IN_USE' })`. `POST /v1/me/bank-accounts` keeps validating against `repo.listFiatCurrencies()` (every listed code, offered or not). In `POST /v1/deals`: `offered` = the offered codes (as `GET /v1/fiat-currencies`); after `checkCreate` succeeds with `rail === 'FIAT'`, read `const ccy = await repo.fiatCurrency(checked.stamp.currency!)` and pass `bankId: ccy!.bankId`, and `fundingCurrency` / `payoutCurrency` = the deal currency instead of `'USDC'` (so the deal page names EUR).
- [ ] **Step 6: Token script.** Copy `abi` and `bytecode` (plus `contractName`, `source: "D:/Sermium/private blockchain/contracts/MirrorToken.sol"`) from `D:/Sermium/private blockchain/artifacts/contracts/MirrorToken.sol/MirrorToken.json` into `src/fiat/MirrorToken.json`, the same shape as `src/rails/reserves/ReserveVault.json`. `src/fiat/deploy-token.ts`:
```ts
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { awaitReceipt, makeProvider } from '@settlx/securex';
import { normaliseCurrency } from '../modes-guards';

/**
 * Deploy a currency's mirror token on SecureX and record it (platform modes
 * part C): `npm run fiat:token -- EUR`. A MirrorToken with the USDC mirror's
 * decimals, MINTER_ROLE granted to the Issuer and nothing else, its address
 * written once to fiat_currencies.token. Admin: SECUREX_TOKEN_ADMIN_KEY, or
 * the registrar key on a devnet (said so). Refuses a currency not listed or
 * one that already has a token.
 */
export function tokenArgs(argv: string[], decimals: number) {
  if (!argv[0]) throw new Error('usage: npm run fiat:token -- <ISO 4217 code>');
  const code = normaliseCurrency(argv[0]);
  if (!code || !/^[A-Z]{3}$/.test(code)) throw new Error(`${argv[0]} is not an ISO 4217 code`);
  return { code, name: `Mirror ${code}`, symbol: `m${code}`, decimals };
}

const GAS = { gasPrice: 0, gasLimit: 6_000_000 } as const;

async function main() {
  const env = process.env;
  for (const k of ['SECUREX_RPC', 'SECUREX_CHAIN_ID', 'SECUREX_TOKEN', 'SECUREX_ISSUER']) if (!env[k]) throw new Error(`${k} is not set`);
  const provider = makeProvider(env.SECUREX_RPC!, Number(env.SECUREX_CHAIN_ID));
  const key = env.SECUREX_TOKEN_ADMIN_KEY ?? env.SECUREX_REGISTRAR_KEY;
  if (!key) throw new Error('SECUREX_TOKEN_ADMIN_KEY (or, on a devnet, SECUREX_REGISTRAR_KEY) is not set');
  if (!env.SECUREX_TOKEN_ADMIN_KEY) console.log('token admin: the registrar key (devnet). Set SECUREX_TOKEN_ADMIN_KEY elsewhere.');
  const admin = new ethers.NonceManager(new ethers.Wallet(key, provider));
  const usdc = new ethers.Contract(env.SECUREX_TOKEN!, ['function decimals() view returns (uint8)'], provider);
  const args = tokenArgs(process.argv.slice(2), Number(await usdc.decimals()));
  const { DealRepository } = await import('../deal.repository');
  const repo = new DealRepository();
  const row = await repo.fiatCurrency(args.code);
  if (!row) throw new Error(`${args.code} is not on the currency list: add it in the admin first`);
  if (row.token) { console.log(`${args.code} already has its token ${row.token}`); return; }
  const art = JSON.parse(readFileSync(join(__dirname, 'MirrorToken.json'), 'utf8'));
  const factory = new ethers.ContractFactory(art.abi, art.bytecode, admin);
  const deployed = await factory.deploy(args.name, args.symbol, args.decimals, await admin.getAddress(), GAS);
  await awaitReceipt(provider, deployed.deploymentTransaction()!.hash);
  const address = await deployed.getAddress();
  const token = new ethers.Contract(address, art.abi, admin);
  const grant = await token.grantRole(await token.MINTER_ROLE(), env.SECUREX_ISSUER, GAS);
  await awaitReceipt(provider, grant.hash);
  if (!(await repo.setCurrencyToken(args.code, address))) throw new Error(`${args.code} got a token meanwhile; ${address} is unused`);
  await repo.recordAudit(null, 'system', 'FIAT_TOKEN_DEPLOYED', { code: args.code, token: address, symbol: args.symbol, decimals: args.decimals });
  console.log(`${args.symbol} ${address}: minter = Issuer ${env.SECUREX_ISSUER}; recorded for ${args.code}`);
}
if (require.main === module) main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
```
(`awaitReceipt(provider, txHash)` and `makeProvider(rpcUrl, chainId)` are `services/securex/src/provider.ts`'s; SecureX mines only when a transaction arrives, so receipts are polled, never `wait()`ed.) `package.json` scripts: `"fiat:token": "dotenv -e .env -- tsx src/fiat/deploy-token.ts"`.
- [ ] **Step 7:** `docs/Mainnet-Readiness.md` F2: "its migration must be 0037 or later (0033 is KYB, 0034, 0035 and 0036 platform modes)".
- [ ] **Step 8:** `npx jest src/fiat src/modes-guards.test.ts`, `npx tsc -b`, full `npx jest`. Commit — "Each fiat currency is held by a partner bank, Delubac first, and has its own mirror token on SecureX deployed by npm run fiat:token; a currency without a token is not offered, and a fiat deal is stamped with its currency's bank".

---

### Task 2: Any currency's token on SecureX, and permits on public fiat deals

**Files:** modify `services/securex/src/escrow.ts`, create `services/securex/src/with-token.test.ts`; modify `src/accounts/hot-wallet.ts`, create `src/accounts/hot-wallet.test.ts`; modify `src/fiat/banks.ts` (+ test), `src/securex/runtime.ts`, `src/securex/settlement.ts` (+ `settlement.test.ts`), `src/release.orchestrator.ts` (the seven `securexSettlement(this.repo)` calls: ~139, 356, 462, 578, 729, 789, 815), `src/modes-guards.ts` (+ test), `src/party-permit.ts` (+ test), `src/server.ts`.

**Interfaces — consumes:** `repo.fiatCurrency(code)` (Task 1).
**Interfaces — produces:**
```ts
// services/securex/src/escrow.ts, on interface Securex:
/** The same client in another mirror token: same provider, same registrar (one nonce counter), same escrow. */
withToken(token: string): Securex;
// src/accounts/hot-wallet.ts
/** The hot wallet in another token: same address, same signer. */
export function hotWalletFor(hw: HotWallet, token: string): HotWallet;
// src/fiat/banks.ts
export class CurrencyTokenMissingError extends Error { constructor(readonly currency: string | null) }
/** null: the deployment's USDC mirror (a crypto deal). A fiat deal: its currency's token, or CurrencyTokenMissingError. */
export async function dealTokenOf(
  deal: { rail?: string | null; currency?: string | null },
  tokenOfCurrency: (code: string) => Promise<string | null>,
): Promise<string | null>;
// src/securex/runtime.ts
export async function securexEnv(token?: string | null): Promise<SecurexEnv>;   // was ()
export function securexClient(token?: string | null): Securex;                  // cfg.sx, or cfg.sx.withToken(token)
export async function dealToken(repo: DealRepository, deal: { rail?: string | null; currency?: string | null }): Promise<string | null>;
export function securexSettlement(repo: DealRepository, token?: string | null): SecurexSettlement;   // gains token
// src/modes-guards.ts — permitRequired now applies to every public deal (CRYPTO and FIAT)
```
- [ ] **Step 1: `withToken`, tests first** (`services/securex/src/with-token.test.ts`):
```ts
import { ethers } from 'ethers';
import { connect } from './escrow';

const at = (n: number) => ethers.getAddress(`0x${n.toString(16).padStart(40, '0')}`);
const provider = new ethers.JsonRpcProvider('http://127.0.0.1:9', 90210, { staticNetwork: true });
afterAll(() => provider.destroy());
const cfg = { rpcUrl: '', escrow: at(1), token: at(2), issuer: at(3), registrarKey: ethers.Wallet.createRandom().privateKey, chainId: 90210, provider };

it('a token view keeps the escrow and changes only the token', () => {
  const sx = connect(cfg);
  const eur = sx.withToken(at(4));
  expect(eur.tokenAddress).toBe(at(4));
  expect(eur.escrowAddress).toBe(at(1));
  expect(sx.tokenAddress).toBe(at(2));
});
it('a view of a view is a view of the client', () => {
  expect(connect(cfg).withToken(at(4)).withToken(at(2)).tokenAddress).toBe(at(2));
});
```
FAIL. Implement by splitting `connect` (escrow.ts:209) into `connect(cfg)` — builds `provider` and the `NonceManager` registrar exactly as today — and `bind(cfg, provider, registrar): Securex`, which holds everything that was below them (the escrow and token contracts, the caches, `send`, `issueUnder`, the returned object), plus `withToken: (token) => bind({ ...cfg, token }, provider, registrar)`. Comment on `withToken`: "a second connect() would put a second nonce counter on the relay key: two counters on one account is the stranded-nonce failure described on `registrar`". PASS. `npx tsc -b` in `services/securex` (rebuilds `dist`).
- [ ] **Step 2: `hotWalletFor`, tests first** (`src/accounts/hot-wallet.test.ts`):
```ts
import { ethers } from 'ethers';
import { hotWalletFor, type HotWallet } from './hot-wallet';
it('the hot wallet in another token keeps its address and its signer', async () => {
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:9', 90210, { staticNetwork: true });
  const signer = new ethers.NonceManager(new ethers.Wallet(ethers.Wallet.createRandom().privateKey, provider));
  const usdc = '0x0000000000000000000000000000000000000002';
  const eur = '0x0000000000000000000000000000000000000004';
  const hw: HotWallet = { address: await signer.getAddress(), token: new ethers.Contract(usdc, [], signer), provider, chainId: 90210 };
  const e = hotWalletFor(hw, eur);
  expect(await e.token.getAddress()).toBe(eur);
  expect(e.token.runner).toBe(signer);
  expect(e.address).toBe(hw.address);
  provider.destroy();
});
```
Implement: `return { ...hw, token: new ethers.Contract(token, TOKEN_ABI, hw.token.runner) };` with the comment that the signer is the hot wallet's one `NonceManager`.
- [ ] **Step 3: `dealTokenOf`, tests first** (append to `banks.test.ts`): crypto deal → null without calling the lookup; fiat EUR with a token → that token; fiat with no token or no currency → `CurrencyTokenMissingError`. Implement.
- [ ] **Step 4: Runtime.** In `src/securex/runtime.ts`: `securexClient(token)` = `token ? cfg.sx.withToken(token) : cfg.sx`; `securexEnv(token)` reads `chainId`, `decimals` and `permitPayload` from `securexClient(token)`; `dealToken(repo, deal)` = `dealTokenOf(deal, async (c) => (await repo.fiatCurrency(c))?.token ?? null)`; `securexSettlement(repo, token)` passes `sx: securexClient(token)`, `env: () => securexEnv(token)`, and `fundFromAccount` only when `!token` (a fiat deal is public: never from an account). In `release.orchestrator.ts` each call becomes `securexSettlement(this.repo, await dealToken(this.repo, deal))` (the `deal` row is in scope at each).
- [ ] **Step 5: Provisioning a public fiat deal** (tests first, `settlement.test.ts`): replace "refuses a deal to be funded by bank transfer" with two cases: `provision({ ...deal, rail: 'FIAT', privacy: 'PUBLIC' })` creates the deal (calls `createDeal`); `provision({ ...deal, rail: 'FIAT', privacy: 'SECURE' })` rejects `/secure deals are in crypto/`. In `settlement.ts` `provision`: `if (deal.rail === 'FIAT' && deal.privacy !== 'PUBLIC') throw new Error('secure deals are in crypto only')`.
- [ ] **Step 6: Permits on public fiat deals** (tests first). `modes-guards.test.ts` `permitRequired`: "a secure deal needs neither" keeps the secure case; new case: `permitRequired({ privacy: 'PUBLIC', rail: 'FIAT' }, 'SELLER', false)` → `PAYOUT_PERMIT_REQUIRED`, buyer → `REFUND_PERMIT_REQUIRED`, collectable → null. `party-permit.test.ts`: for a public fiat deal the refusal message says "bank account" (`/bank account/`), not a chain. Implement: `permitRequired` returns null only when `deal.privacy !== 'PUBLIC' || collectable`; `checkPartyPermit`'s last message: on `rail === 'FIAT'` "…it lets SettlX pay what the deal releases to you on to your bank account by wire", else today's wallet sentence.
- [ ] **Step 7: Server, a deal's token wherever a deal's token is read.** Add next to `dealKeyAddress`:
```ts
/** A deal's mirror token, client, env and hot wallet: the USDC mirror's for a crypto deal, its currency's for a fiat one. */
async function dealChain(deal: any) {
  const token = await dealToken(repo, deal);
  const hw = hotWallet();
  return { token, sx: securexClient(token), env: await securexEnv(token), hw: hw && token ? hotWalletFor(hw, token) : hw };
}
```
and use it in: `fundingPosition` (~5028: `env`, and `tokenBalance` from `sx`), `gateSecurexApproval` (~410: the charge's `env`, and `checkApprovalSignature({ env: () => securexEnv(token), dealKey })`), `GET /v1/deals/:id/securex/sign/:action` (~6318), `gatePartyPermit` (~5660: its `hw`), `GET`/`POST /v1/deals/:id/securex/return-permit` (~5685-5715: their `hw`). Leave every account, rails and secure-only use of `securexEnv()` / `hotWallet()` as it is.
- [ ] **Step 8:** `npx tsc -b` (both packages), full jest in both. Commit — "The SecureX client and the hot wallet work in any currency's mirror token, sharing one relay and one hot-wallet signer, a public fiat deal can have its escrow in its currency's token, and its parties give the payout and refund permits as on a public crypto deal".

---

### Task 3: The expected wire, arrivals confirmed by the bank, issuance

**Files:** create `src/fiat/amounts.ts` (+ test), `src/fiat/desk.ts` (+ test), `src/fiat/moves.ts` (+ test), `src/fiat/runtime.ts`; modify migration 0036 + `src/db/schema.ts`, `src/crypto/schema-map.ts`, `src/deal.repository.ts`, `src/approvers.ts` (+ `approvers.test.ts`), `src/step-up.ts` (+ `step-up.test.ts`), `src/server.ts` (`requireOperator` ~258, new routes), `src/rails/runtime.ts` (`railsTick` ~285), `src/error-code-coverage.test.ts` (`LITERAL_CODE_SOURCES`).

**Interfaces — consumes:** `bankOrigin`, `mayActForBank`, `BankPartner`, `repo.getBankPartner` (Task 1); `securexClient(token)`, `dealToken`, `dealChain`, `gatePartyPermit` on fiat (Task 2).
**Interfaces — produces:**
```ts
// src/fiat/amounts.ts
export function centUnit(decimals: number): bigint;                       // 10^(decimals-2)
export function parseMoney(v: unknown): string | null;                     // "1234.5" -> "1234.50"; > 2 decimals, <= 0, not a number -> null
export function moneyToBase(amount: string, decimals: number): bigint;
export function centsText(cents: bigint): string;                          // 110221n -> "1102.21"
export function baseToMoney(units: bigint, decimals: number): string;      // whole cents only, else throws
export function fiatWireAmount(need: bigint, decimals: number): string;    // smallest wire (cents) whose issue covers `need`
export function arrivalAmounts(amount: string, decimals: number): { gross: bigint; issued: bigint; fee: bigint };
export function wireOrderAmounts(gross: bigint, decimals: number): { gross: bigint; fee: bigint; net: bigint };  // net whole cents
export function arrivalDepositRef(arrivalId: string): string;              // ethers.id(`settlx-fiat-arrival:${id}`)
export function wireRedemptionRef(orderId: string, attempt: number): string;   // ethers.id(`settlx-wire:${id}:${attempt}`)
export function wireReissueRef(orderId: string, attempt: number): string;      // ethers.id(`settlx-wire-returned:${id}:${attempt}`)
// src/fiat/desk.ts
export type DeskRefusal = { status: number; code: string; error: string };
export function parseArrival(body: unknown, today: string): { ok: true; value: { amount: string; valueDate: string; bankRef: string; note?: string } } | { ok: false; error: string };
export function arrivalRefusal(i: { caller: { role?: string; institution?: string }; bank: { code: string; active: boolean }; dealState: string; dealErased: boolean }): DeskRefusal | null;
export const ALREADY_CONFIRMED: DeskRefusal;   // 409 ARRIVAL_ALREADY_CONFIRMED
export function notThisBank(bank: { name: string }): DeskRefusal;   // 403 NOT_THIS_BANK
export function unmatchedReturnRefusal(a: { status: string }): DeskRefusal | null;   // 409 ARRIVAL_NOT_UNMATCHED
// src/fiat/moves.ts
export interface FiatChain {
  issue(token: string, to: string, amount: bigint, origin: string, depositRef: string): Promise<{ txHash: string | null }>;
}
export async function issueArrival(c: FiatChain, a: { id: string; token: string; recipient: string; issued: bigint; bankCode: string }): Promise<{ txHash: string | null }>;
// repository:
openExpectedWire(i: { dealId: string; bankId: string; currency: string; expectedAmount: string; recipient: string }): Promise<ExpectedWire>;  // idempotent per deal
expectedWireForDeal(dealId: string): Promise<ExpectedWire | null>;
getExpectedWire(id: string): Promise<ExpectedWire | null>;
markWireSentByBuyer(dealId: string, at: Date): Promise<void>;
listExpectedWires(bankId: string | null): Promise<ExpectedWire[]>;          // null: every bank (SettlX)
recordArrival(i: NewArrival): Promise<'inserted' | 'duplicate'>;
arrivalsForDeal(dealId: string): Promise<FiatArrival[]>;
listArrivals(bankId: string | null): Promise<FiatArrival[]>;
getArrival(id: string): Promise<FiatArrival | null>;
setArrivalIssued(id: string, issueTx: string | null): Promise<void>;       // issued_at = now()
arrivalsAwaitingIssue(): Promise<FiatArrival[]>;                           // CONFIRMED, issued_at null
markArrivalReturned(id: string): Promise<boolean>;                         // UNMATCHED -> RETURNED only
// types: ExpectedWire = typeof schema.fiatExpectedWires.$inferSelect; FiatArrival = (typeof schema.fiatArrivals.$inferSelect) opened;
// NewArrival = { id; bankId; expectedId: string | null; dealId: string | null; currency; amount; valueDate; bankRef;
//   status: 'CONFIRMED' | 'UNMATCHED'; issued: string | null; fee: string | null; note: string | null; confirmedBy: string }
```
HTTP: `GET /v1/deals/:id/wire` (parties, operators) → `DealWire` (below); `POST /v1/deals/:id/wire` (buyer; body `{ refundPermit? }`) opens the expected wire and answers `DealWire`; `POST /v1/deals/:id/wire/sent` (buyer). `GET /v1/bank/desk` (operators) → `BankDesk` (below; Task 5 and 6 fill `orders` and `backing`, empty until then). `POST /v1/bank/expected/:id/arrivals` `{ amount, valueDate, bankRef, note?, stepUp }`; `POST /v1/bank/arrivals/unmatched` `{ currency, amount, valueDate, bankRef, note? }`; `POST /v1/bank/arrivals/:id/returned`.
```ts
interface DealWire {
  currency: string; transferFeeBps: number;
  bank: { name: string; accountHolder: string; accountNumber: string; bic: string | null; bankName: string };
  expected: { id: string; reference: string; amount: string; buyerSentAt: string | null; createdAt: string } | null;
  needed: string; received: string; missing: string; missingWire: string;
  arrivals: Array<{ id: string; amount: string; issued: string | null; valueDate: string; bankRef: string; issuedAt: string | null; createdAt: string }>;
  orders: DealWireOrder[];                 // Task 5; [] until then
  waitingForBankAccount: Array<{ party: 'SELLER' | 'BUYER'; amount: string; reason: AccountProblem }>;   // AccountProblem: Task 5; [] until then
}
interface BankDesk {
  actsFor: { bankId: string; code: string; name: string } | null;     // null: SettlX, read-only
  expected: Array<{ id: string; dealId: string; dealReference: string; bankCode: string; currency: string; reference: string; amount: string;
    received: string; missing: string; buyerName: string; buyerSentAt: string | null; dealState: string; createdAt: string }>;
  arrivals: Array<{ id: string; bankCode: string; dealReference: string | null; currency: string; amount: string; valueDate: string; bankRef: string;
    status: 'CONFIRMED' | 'UNMATCHED' | 'RETURNED'; issuedAt: string | null; note: string | null; createdAt: string }>;
  orders: DeskWireOrder[];                 // Task 5
  backing: BackingRow[];                   // Task 6
}
```
- [ ] **Step 1: Amounts, tests first** (`src/fiat/amounts.test.ts`), figures checked against rails/fees.ts:
```ts
import { arrivalAmounts, baseToMoney, centsText, fiatWireAmount, parseMoney, wireOrderAmounts } from './amounts';
import { depositNet } from '../rails/fees';
it('asks the smallest wire, to the cent, whose issue covers what the deal needs', () => {
  expect(fiatWireAmount(1_100_000_000n, 6)).toBe('1102.21');
  expect(depositNet(1_102_210_000n)).toBeGreaterThanOrEqual(1_100_000_000n);
  expect(depositNet(1_102_200_000n)).toBeLessThan(1_100_000_000n);
  expect(fiatWireAmount(601_000_000n, 6)).toBe('602.21');
  expect(fiatWireAmount(0n, 6)).toBe('0.00');
});
it('an arrival issues its amount less 0.2%', () => {
  expect(arrivalAmounts('500.00', 6)).toEqual({ gross: 500_000_000n, issued: 499_000_000n, fee: 1_000_000n });
  expect(arrivalAmounts('602.21', 6).issued).toBe(601_005_580n);
});
it('a wire order sends whole cents, the remainder stays in its fee', () => {
  expect(wireOrderAmounts(600_000_000n, 6)).toEqual({ gross: 600_000_000n, net: 598_800_000n, fee: 1_200_000n });
  expect(wireOrderAmounts(123_456_789n, 6)).toEqual({ gross: 123_456_789n, net: 123_200_000n, fee: 256_789n });
});
it('reads bank amounts strictly', () => {
  expect(parseMoney('1234.5')).toBe('1234.50');
  expect(parseMoney(' 12 ')).toBe('12.00');
  for (const bad of ['0', '-1', '1.234', 'abc', '', null, 12]) expect(parseMoney(bad)).toBeNull();
  expect(centsText(110221n)).toBe('1102.21');
  expect(baseToMoney(598_800_000n, 6)).toBe('598.80');
  expect(() => baseToMoney(598_800_001n, 6)).toThrow(/cents/);
});
```
FAIL, then implement (`fiatWireAmount`: `cents = (depositGross(need) + cent - 1n) / cent`, `centsText(cents)`; `wireOrderAmounts`: `net = (withdrawNet(gross) / cent) * cent`; `parseMoney`: `/^\d{1,15}(\.\d{1,2})?$/` on the trimmed string, then > 0, normalised to two decimals). PASS.
- [ ] **Step 2: Desk refusals, tests first** (`src/fiat/desk.test.ts`): `arrivalRefusal` → 403 `NOT_THIS_BANK` for a SettlX operator and for another institution; 409 `WIRE_NOT_EXPECTED` for a deal in any of `TERMINAL_DEAL_STATES` or erased; null for `ACCEPTED`, `ACTIVE`, `DISPUTED`. `parseArrival`: amount via `parseMoney`, `valueDate` `YYYY-MM-DD` not after `today`, `bankRef` trimmed 1–64 chars `[A-Za-z0-9 ._/-]`, `note` ≤ 300 chars; each failure its own sentence. `unmatchedReturnRefusal({ status: 'CONFIRMED' })` → 409 `ARRIVAL_NOT_UNMATCHED`. Implement with each code written as `code: 'X'` (the coverage test scrapes that form); add `join(__dirname, 'fiat', 'desk.ts')` to `LITERAL_CODE_SOURCES` in `error-code-coverage.test.ts`.
- [ ] **Step 3: Issuing, tests first** (`src/fiat/moves.test.ts`): `issueArrival` calls `issue(token, recipient, issued, bankOrigin(bankCode), arrivalDepositRef(id))` once and passes the Issuer's "already used" answer (`{ txHash: null }`) through. Implement.
- [ ] **Step 4: Migration** (append to 0036) and schema `fiatExpectedWires`, `fiatArrivals`:
```sql
CREATE TABLE fiat_expected_wires (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL UNIQUE,
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  currency text NOT NULL,
  reference text NOT NULL UNIQUE,
  expected_amount numeric(20, 2) NOT NULL,
  recipient text NOT NULL,
  buyer_sent_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE fiat_arrivals (
  id uuid PRIMARY KEY,
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  expected_id uuid REFERENCES fiat_expected_wires(id),
  deal_id uuid,
  currency text NOT NULL,
  amount numeric(20, 2) NOT NULL,
  value_date date NOT NULL,
  bank_ref text NOT NULL,
  status text NOT NULL,
  source text NOT NULL DEFAULT 'MANUAL',
  issued text,
  fee text,
  issue_tx text,
  issued_at timestamptz,
  note text,
  confirmed_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT fiat_arrivals_bank_ref_unique UNIQUE (bank_id, bank_ref)
);
--> statement-breakpoint
CREATE INDEX fiat_arrivals_deal_idx ON fiat_arrivals (deal_id);
```
`status`: `CONFIRMED | UNMATCHED | RETURNED`; `source`: `MANUAL` (the bank's operator; a bank API or arrival notice later calls the same confirmation step with its own source). `schema-map.ts`: `fiat_arrivals: { idColumn: 'id', scope: { kind: 'dealOrGlobal', column: 'dealId' }, text: ['note'] }` (an unmatched wire's note names a sender). Repository: ids made with `randomUUID()` before sealing; `recordArrival` inserts with `onConflictDoNothing({ target: [bankId, bankRef] })` and answers `'duplicate'` when nothing was inserted; the expected wire's `reference` is `SXW-` + 8 upper-case hex, retried on a clash as `createBankTransferRequest` does.
- [ ] **Step 5: Custodians and step-up.** `approvers.ts` `custodianMayPerform` also allows `/^\/v1\/bank\/(expected\/[^/]+\/arrivals|arrivals\/unmatched|arrivals\/[^/]+\/returned|wire-orders\/[^/]+\/(sent|returned)|custody)$/` (test: these POSTs allowed, `POST /v1/deals/:id/escrow` still refused). `server.ts` `requireOperator`: the custodian check becomes `req.user?.institution !== 'SETTLX'` (every bank is a custodian, not only Delubac), its message "a partner bank has read access and executes fiat transfers; it does not change deal state" (same `CUSTODIAN_READ_ONLY`). `step-up.ts`: add `{ op: 'fiat-arrival'; expectedId: string; bankRef: string; amount: string }`, `{ op: 'wire-sent'; orderId: string; bankRef: string }`, `{ op: 'wire-returned'; orderId: string }` to the union and to `parseStepUpOperation` (test each round-trips and drops extra fields).
- [ ] **Step 6: Live wiring** `src/fiat/runtime.ts`:
```ts
/** The live FiatChain: the Issuer through the relay, in the given token. Null without SecureX. */
export function fiatChain(): FiatChain | null;
/** Issue one confirmed arrival now; recorded when done. Errors are logged: fiatTick retries. */
export async function issueConfirmedArrival(repo: DealRepository, arrival: FiatArrival, log: Log): Promise<void>;
/** One pass: issue every confirmed arrival not issued yet (Task 5 and 6 add their passes here). */
export async function fiatTick(repo: DealRepository, log: Log): Promise<void>;
```
`issueConfirmedArrival` finds the expected wire (recipient), the deal's token (`repo.fiatCurrency(arrival.currency)`), the bank's code, then `issueArrival` and `repo.setArrivalIssued(id, txHash)`. In `rails/runtime.ts` `railsTick`, after the public payouts pass: `try { await fiatTick(repo, log); } catch (e) { log('fiat pass failed', String(e)); }`.
- [ ] **Step 7: Deal routes.** `GET /v1/deals/:id/wire`: `loadDealForCaller`; 404 unless `privacy === 'PUBLIC' && rail === 'FIAT'`; from `dealChain(deal)` and `fundingPosition(deal)`: `needed` = toFund, `received` = balance while funding, `missing` = shortfall, `missingWire = fiatWireAmount(shortfall)`; bank from `deal.bankId`; arrivals from `repo.arrivalsForDeal`. `POST /v1/deals/:id/wire`: buyer only (403); 409 unless public fiat on SecureX; 409 `deal not in ACCEPTED state`; `screenBeforeFunding`; buyer deal key or 409 `DEAL_KEY_REQUIRED`; `gatePartyPermit(reply, deal, buyerId, 'BUYER', body.refundPermit)`; bank active; `openExpectedWire({ dealId, bankId: deal.bankId, currency: deal.currency, expectedAmount: fiatWireAmount(pos.toFund, decimals), recipient: pos.buyer })`; audit `FIAT_WIRE_EXPECTED { reference, amount }` the first time; answer `DealWire`. `POST /v1/deals/:id/wire/sent`: buyer, the expected wire exists, `markWireSentByBuyer`, audit `FIAT_WIRE_SENT_BY_BUYER`.
- [ ] **Step 8: Bank desk routes** (`requireOperator`). `GET /v1/bank/desk`: `actsFor` = the active bank whose code is the caller's institution, else null; a bank operator gets its bank's rows only, SettlX every bank's; `received` = sum of the expected wire's CONFIRMED arrivals, `missing = max(0, amount − received)`. `POST /v1/bank/expected/:id/arrivals`:
```ts
const wire = UUID_RE.test(id) ? await repo.getExpectedWire(id) : null;   // 404
const bank = (await repo.getBankPartner(wire.bankId))!;
const deal = (await repo.get(wire.dealId))!;
const refusal = arrivalRefusal({ caller: u, bank, dealState: deal.state, dealErased: !!deal.erasedAt });
if (refusal) return reply.code(refusal.status).send({ error: refusal.error, code: refusal.code });
const parsed = parseArrival(req.body, new Date().toISOString().slice(0, 10));   // 400
if (!(await requireStepUp(req, reply, { op: 'fiat-arrival', expectedId: wire.id, bankRef: parsed.value.bankRef, amount: parsed.value.amount }))) return;
const { decimals } = await securexEnv(await dealToken(repo, deal));
const a = arrivalAmounts(parsed.value.amount, decimals);
const id = randomUUID();
if (await repo.recordArrival({ id, bankId: bank.id, expectedId: wire.id, dealId: deal.id, currency: wire.currency, ...parsed.value,
  status: 'CONFIRMED', issued: a.issued.toString(), fee: a.fee.toString(), note: parsed.value.note ?? null, confirmedBy: u.sub }) === 'duplicate') {
  return reply.code(ALREADY_CONFIRMED.status).send({ error: ALREADY_CONFIRMED.error, code: ALREADY_CONFIRMED.code });
}
await repo.recordAudit(deal.id, u.sub, 'FIAT_ARRIVAL_CONFIRMED', { arrivalId: id, bank: bank.code, amount: parsed.value.amount, bankRef: parsed.value.bankRef, valueDate: parsed.value.valueDate, source: 'MANUAL' });
await issueConfirmedArrival(repo, (await repo.getArrival(id))!, (m, d) => req.log.warn({ d }, m));
return reply.code(201).send(await repo.getArrival(id));
```
`POST /v1/bank/arrivals/unmatched`: the caller's bank (`actsFor`, else `notThisBank`), `currency` held by that bank, `parseArrival`, `recordArrival` with `status: 'UNMATCHED'`, no deal, no issue; duplicate → `ARRIVAL_ALREADY_CONFIRMED`; audit `FIAT_ARRIVAL_UNMATCHED`. `POST /v1/bank/arrivals/:id/returned`: the arrival's bank's operator, `unmatchedReturnRefusal`, `markArrivalReturned`, audit `FIAT_ARRIVAL_RETURNED` (the wire went back at the bank, outside the app).
- [ ] **Step 9:** `npx jest src/fiat src/approvers.test.ts src/step-up.test.ts src/error-code-coverage.test.ts` (the last fails until Task 7 handles the codes: run it with `-t 'finds the codes'` here), `npx tsc -b`, full jest otherwise green. Commit — "A public fiat deal's buyer opens an expected wire with a unique reference, the bank's own operators confirm each arrival once by its bank reference after a passkey check, and each confirmed arrival issues its amount less 0.2% to the buyer's deal address under the bank's origin; an unmatched wire is recorded and its return audited".

---

### Task 4: Funding a public fiat deal, cancelling it, and the old fiat path removed

**Files:** modify `src/modes-guards.ts` (+ test), `src/server.ts` (`depositStillComing` ~367, `refusePublicFunding` ~2353, finalise/cosign ~2510-2530, cancel ~2290, deal deposits POST ~5111, `/v1/transfers/bank/request` ~3569, `/v1/transfers/bank/:id/confirm` ~3614, release cosign ~4553-4562, `/v1/deals/:id/payouts` ~1598), `src/deal.repository.ts` (`createBankTransferRequest` ~753), `src/e2e-modes.ts` (~338-347), `src/e2e-public-crypto.ts` (~566-574); create `src/legacy-fiat-path.test.ts`.

**Interfaces — consumes:** `dealChain`, `securexSettlement(repo, token)` (Task 2); the issued tokens on the buyer's deal address (Task 3).
**Interfaces — produces:** `fundingBlocked(deal)` true only for a public deal whose rail is neither `CRYPTO` nor `FIAT`. `repo.createBankTransferRequest(input: { userId: string; amount: string; currency: 'USDC' | 'EURC'; note?: string })` (no `dealId`, no `direction`).

- [ ] **Step 1: Tests first** (`modes-guards.test.ts`): `fundingBlocked({ privacy: 'PUBLIC', rail: 'FIAT' })` → false (rename the case "a public deal is funded on its rail: crypto (part B) and fiat (part C)"); `{ privacy: 'PUBLIC' }` and `rail: null` stay true. FAIL, implement, PASS. Update the orchestrator's throw text (release.orchestrator.ts ~129, ~352) to "a public deal with no rail is not funded".
- [ ] **Step 2: Funding.** Nothing else changes for the quorum: buyer approval carries activation, permit and refund permit (Task 2), `depositStillComing` refuses while the buyer's deal address is short, SettlX's co-signature claims the funding (`claimFundingOr409`), provisions the escrow in the currency's token and `activateDeal` funds it from the buyer's deal address. In `depositStillComing` the fiat sentence: `deal.rail === 'FIAT'` → `your wire has not fully arrived yet: ${left} ${deal.currency} still to come. Approve once it has.` (same `DEPOSIT_PENDING`). In finalise/cosign remove the `if (deal?.rail === 'FIAT') { … AWAITING_FUNDING … }` block (~2512-2530): every deal goes through `activateDeal`.
- [ ] **Step 3: No crypto deposit into a fiat deal.** In `POST /v1/deals/:id/securex/deposits` and its devnet-pay, before the chain lock: `if (deal.rail === 'FIAT') return reply.code(409).send({ error: 'this deal is paid by bank wire: its page shows the wire', code: 'DEPOSIT_WRONG_CHAIN' })`. `GET /v1/deals/:id/payouts` answers the empty shape for a fiat deal too (`deal.privacy !== 'PUBLIC' || deal.rail !== 'CRYPTO'`): its wire orders are in `GET /v1/deals/:id/wire`.
- [ ] **Step 4: Cancel.** In `POST /v1/deals/:id/cancel` the buyer's permit gate applies to every public deal: replace `deal!.rail === 'CRYPTO'` with nothing (keep `privacy === 'PUBLIC' && chainOf(deal) === 'securex' && hotWallet() && dealKeyAddress`). What arrived stays on the buyer's deal address and the fiat payout pass (Task 5) refunds it as `REFUND`.
- [ ] **Step 5: The old fiat path goes.** `POST /v1/transfers/bank/request`: a body with `dealId` → `400 { error: 'a deal is paid by the wire shown on its page, not by a transfer request' }`; drop the deal branch and `refusePublicFunding` there; `createBankTransferRequest` loses `dealId` / `direction`. `/v1/transfers/bank/:id/confirm`: a row with `dealId` or `direction === 'PAYOUT'` → `409 { error: 'this wire belonged to the old deal path and is no longer confirmed here' }`; remove the `PAYOUT` branch and the deal branch (its `activateDeal` call). Release cosign: remove the `// Seller chose fiat payout` block (~4552-4562) that created a `PAYOUT` request: the seller of a fiat deal is paid once, by the wire order.
- [ ] **Step 6: The old path stays gone (test).** Create `src/legacy-fiat-path.test.ts`, which reads `server.ts` as the coverage tests do:
```ts
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const server = readFileSync(join(__dirname, 'server.ts'), 'utf8');
it('no release queues a wire on top of the released tokens', () => {
  expect(server).not.toMatch(/direction:\s*'PAYOUT'/);
});
it('finalising never stops at AWAITING_FUNDING for a bank transfer', () => {
  expect(server).not.toContain('AWAITING_FUNDING');
});
it('a transfer request is never created for a deal', () => {
  const calls = [...server.matchAll(/createBankTransferRequest\(\{([^}]*)\}/g)].map((m) => m[1]);
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) expect(c).not.toMatch(/dealId/);
});
```
Run it before Step 5 (FAIL) and after (PASS).
- [ ] **Step 7: The e2e scripts that said "refused".** `e2e-modes.ts` ~338-347: keep "the legacy escrow step" and "the legacy inspection step" (`PUBLIC_FUNDING_NOT_READY`); replace the four others with: a bank transfer request naming the deal → 400; a deposit into the fiat deal → 409 `DEPOSIT_WRONG_CHAIN`; the buyer approving finalisation with no signatures → refused with a code other than `PUBLIC_FUNDING_NOT_READY`. `e2e-public-crypto.ts` ~566-574: drop the three "public fiat still refused" checks (keep "and accepted"); update its header comment (~49) accordingly.
- [ ] **Step 8:** `npx tsc -b`, full jest. Commit — "A public fiat deal is funded as a public crypto deal is, from what its wires issued to the buyer's deal address, and cancelling it before funding refunds what arrived; the old fiat path, which paid a fiat seller both the released tokens and a wire, is gone".

---

### Task 5: Wire orders: payouts and refunds by wire, sent, returned, held

**Files:** create `src/fiat/payouts.ts` (+ test); modify `src/fiat/moves.ts` (+ test), `src/fiat/runtime.ts`, `src/fiat/desk.ts` (+ test), migration 0036 + schema, `src/deal.repository.ts` (wire orders; `openSecurexDealKeys` ~2625; `saveBankAccount` ~1426), `src/server.ts` (`GET /v1/deals/:id/wire`, `GET /v1/bank/desk`, new wire-order routes, `POST /v1/me/bank-accounts` ~4131).

**Interfaces — consumes:** `wireOrderAmounts`, `wireRedemptionRef`, `wireReissueRef`, `bankOrigin`, `fiatChain`, `fiatTick` (Task 3); `refundReason` and `PublicDealKey` from `rails/public-payouts.ts`; `hotWalletFor`, `securexClient` (Task 2).
**Interfaces — produces:**
```ts
// src/fiat/payouts.ts
export type WirePurpose = 'PAYOUT' | 'REFUND';
export type WireStatus = 'QUEUED' | 'SENT' | 'RETURNED' | 'HELD';
export type HeldReason = 'ACCOUNT' | 'RETURNED';
export type AccountProblem = 'MISSING' | 'NOT_OWNER' | 'UNVERIFIED' | 'WRONG_CURRENCY';
export interface FiatMove { dealId: string; party: 'SELLER' | 'BUYER'; bankAccountId: string; gross: bigint; purpose: WirePurpose; milestoneSeq?: number }
export interface FiatPlanInput {
  deal: { id: string; privacy: string; rail: string; currency: string | null; state: string; sellerBankAccountId: string | null; buyerBankAccountId: string | null };
  sellerBalance: bigint; buyerBalance: bigint; buyerStillFunding: boolean; latestReleasedSeq?: number | null;
}
export function planFiatMoves(input: FiatPlanInput, missing?: (dealId: string, party: 'SELLER' | 'BUYER') => void): FiatMove[];
/** Why a stamped account cannot be paid now, or null when it can. */
export function accountProblem(account: { userId: string; currency: string; verifiedAt: Date | null } | null, owner: string, currency: string): AccountProblem | null;
/** Where a QUEUED or HELD order goes this pass, or null for no change. */
export function wireOrderNext(o: { status: WireStatus; returnedAt: Date | null }, account: { verifiedAt: Date | null } | null, problem: AccountProblem | null): { status: 'QUEUED' | 'HELD'; heldReason: HeldReason | null } | null;
export interface FiatDealKey extends PublicDealKey { currency: string | null; bank_id: string | null; seller_bank_account_id: string | null; buyer_bank_account_id: string | null }
export interface WireOrderRow {
  dealId: string; bankId: string; currency: string; party: 'SELLER' | 'BUYER'; userId: string; bankAccountId: string;
  purpose: WirePurpose; reason: RefundReason | null; milestoneSeq: number | null;
  gross: string; fee: string; net: string; status: 'QUEUED' | 'HELD'; heldReason: HeldReason | null; collectRef: string; collectTx: string;
}
export interface FiatPayoutDeps {
  repo: {
    openSecurexDealKeys(): Promise<FiatDealKey[]>;
    wireCollectRefs(dealId: string): Promise<string[]>;
    recordWireOrder(row: WireOrderRow): Promise<boolean>;
    wireCollectRefOwner(ref: string): Promise<string | null>;
    getBankAccount(id: string): Promise<{ id: string; userId: string; currency: string; verifiedAt: Date | null } | null>;
    closeDealKey(id: string): Promise<void>;
    recordAudit(dealId: string | null, actor: string, eventType: string, payload: unknown): Promise<unknown>;
  };
  /** The currency's token-bound SecureX reads and hot wallet; null when it has no token or no hot wallet (nothing is done). */
  forCurrency(currency: string): Promise<{
    decimals: number;
    sx: { tokenBalance(address: string): Promise<bigint>; readDeal(id: string): Promise<{ state: string }> };
    hotWallet: { address: string; canCollect(owner: string): Promise<boolean>; collect(from: string, amount: bigint): Promise<string>;
      collectedFrom(from: string): Promise<Array<{ ref: string; tx: string; amount: bigint }>> };
  } | null>;
  addressOf(jwk: unknown): string | null;
  log: (msg: string, detail?: unknown) => void;
}
export async function fiatPayoutsTick(deps: FiatPayoutDeps): Promise<{ queued: number }>;
// src/fiat/moves.ts (FiatChain gains)
redeemFromHot(token: string, amount: bigint, origin: string, redemptionRef: string): Promise<{ txHash: string | null }>;
export async function burnSentOrder(c: FiatChain, o: { id: string; token: string; gross: bigint; attempt: number; bankCode: string }): Promise<{ txHash: string | null }>;
export async function reissueReturnedOrder(c: FiatChain, o: { id: string; token: string; gross: bigint; attempt: number; bankCode: string; hotWallet: string }): Promise<{ txHash: string | null }>;
// src/fiat/desk.ts
export function parseSent(body: unknown, today: string): { ok: true; value: { bankRef: string; sentDate: string } } | { ok: false; error: string };
type Caller = { role?: string; institution?: string };
type DeskBank = { code: string; name: string; active: boolean };
export function sentRefusal(i: { caller: Caller; bank: DeskBank; order: { status: WireStatus }; problem: AccountProblem | null }): DeskRefusal | null;   // NOT_THIS_BANK, WIRE_ORDER_NOT_QUEUED
export function returnedRefusal(i: { caller: Caller; bank: DeskBank; order: { status: WireStatus } }): DeskRefusal | null;                            // NOT_THIS_BANK, WIRE_ORDER_NOT_SENT
// repository: WireOrder = typeof schema.fiatWireOrders.$inferSelect
recordWireOrder(row: WireOrderRow): Promise<boolean>;          // onConflictDoNothing on collect_ref
wireCollectRefs(dealId: string): Promise<string[]>;
wireCollectRefOwner(ref: string): Promise<string | null>;
wireOrdersForDeal(dealId: string): Promise<WireOrder[]>;
listWireOrders(bankId: string | null): Promise<WireOrder[]>;
getWireOrder(id: string): Promise<WireOrder | null>;
markWireOrderSent(id: string, s: { bankRef: string; sentDate: string; sentBy: string }): Promise<WireOrder | null>;   // QUEUED -> SENT, attempt + 1, burned_at null; null when not QUEUED
setWireOrderBurned(id: string, burnTx: string | null): Promise<void>;
markWireOrderReturned(id: string, by: string): Promise<WireOrder | null>;   // SENT -> RETURNED, returned_at now(), reissued_at null; null when not SENT
setWireOrderReissued(id: string, reissueTx: string | null): Promise<void>;  // -> HELD, held_reason RETURNED
setWireOrderState(id: string, status: 'QUEUED' | 'HELD', heldReason: HeldReason | null): Promise<void>;
wireOrdersPendingChain(): Promise<WireOrder[]>;   // SENT with burned_at null, RETURNED with reissued_at null
wireOrdersToRecheck(): Promise<WireOrder[]>;      // QUEUED or HELD
```
- [ ] **Step 1: `planFiatMoves`, `accountProblem`, `wireOrderNext`, tests first** (`src/fiat/payouts.test.ts`, styled on `rails/public-payouts.test.ts`):
  - everything on the seller's deal address → one `PAYOUT` to `sellerBankAccountId` with the latest released seq; the buyer's once past funding → `REFUND` to `buyerBankAccountId`; nothing from the buyer while funding; nothing for a secure deal or a public crypto deal; a missing stamped account is reported through `missing` and moves nothing.
  - `accountProblem`: null for the owner's verified account in the deal currency; `MISSING` (null), `NOT_OWNER`, `UNVERIFIED` (`verifiedAt` null), `WRONG_CURRENCY`.
  - `wireOrderNext`: QUEUED + a problem → `{ HELD, ACCOUNT }`; QUEUED fine → null; HELD(ACCOUNT) fine → `{ QUEUED, null }`; HELD after a return (`returnedAt` set) stays (null) until `verifiedAt > returnedAt`, then `{ QUEUED, null }`; SENT and RETURNED → null.
  FAIL, implement, PASS.
- [ ] **Step 2: `fiatPayoutsTick`, tests first** with fakes (as `publicPayoutsTick`'s tests): a released tranche on the seller's address is collected and recorded once as a `QUEUED` `PAYOUT` with `wireOrderAmounts` figures and `collectRef` = the transfer's `tx:logIndex`; a second pass records nothing new; a collection already recorded by another deal raises `FIAT_COLLECT_CONFLICT` and is not recorded; a stamped account that cannot be paid leaves the money on the address (no collect) and audits `FIAT_PAYOUT_WAITING_FOR_ACCOUNT { party, problem }` once; a collection found on chain whose account went unverified meanwhile is recorded `HELD`/`ACCOUNT`; a party without the permit (`canCollect` false) is skipped and logged; a currency with no token (`forCurrency` null) is skipped; a cancelled deal's buyer address is refunded with reason `REFUND`; keys close once the deal is over, the addresses empty and nothing unrecorded. Implement following `publicPayoutsTick`'s structure (rails/public-payouts.ts:244), with `deps.forCurrency(head.currency)` for balances, collection and `collectedFrom`, `accountProblem` in place of `canReceive`, `refundReason(onChain, head.state)` for the reason, and `repo.recordWireOrder` in place of `recordPublicPayout`; keys are filtered to `privacy === 'PUBLIC' && rail === 'FIAT'`.
- [ ] **Step 3: Burn on SENT, re-issue on RETURNED, tests first** (`moves.test.ts`): `burnSentOrder` calls `redeemFromHot(token, gross, bankOrigin(code), wireRedemptionRef(id, attempt))`; `reissueReturnedOrder` calls `issue(token, hotWallet, gross, bankOrigin(code), wireReissueRef(id, attempt))`; a resend after a return (attempt 2) uses new references. Implement; in `runtime.ts` `fiatChain().redeemFromHot` = `ensureIssuerApproval(hotWalletFor(hw, token), SECUREX_ISSUER)` then `securexClient(token).redeemWithPermit(hw.address, amount, origin, ref, 0n, '0x')` (the allowance is already there, so no permit is relayed).
- [ ] **Step 4: Migration** (append to 0036) and schema `fiatWireOrders`:
```sql
CREATE TABLE fiat_wire_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deal_id uuid NOT NULL,
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  currency text NOT NULL,
  party text NOT NULL,
  user_id uuid NOT NULL,
  bank_account_id uuid NOT NULL,
  purpose text NOT NULL,
  reason text,
  milestone_seq integer,
  gross text NOT NULL,
  fee text NOT NULL,
  net text NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED',
  held_reason text,
  bank_ref text,
  sent_date date,
  sent_by uuid,
  attempt integer NOT NULL DEFAULT 0,
  burn_tx text,
  burned_at timestamptz,
  returned_at timestamptz,
  reissue_tx text,
  reissued_at timestamptz,
  collect_ref text NOT NULL UNIQUE,
  collect_tx text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX fiat_wire_orders_deal_idx ON fiat_wire_orders (deal_id);
--> statement-breakpoint
CREATE INDEX fiat_wire_orders_status_idx ON fiat_wire_orders (status);
```
`openSecurexDealKeys` also selects `d.currency, d.bank_id, d.seller_bank_account_id, d.buyer_bank_account_id`.
- [ ] **Step 5: `fiatTick` grows** (runtime.ts), in this order: issue arrivals not issued (Task 3); `fiatPayoutsTick` with live deps (`forCurrency` from `repo.fiatCurrency`, `securexClient(token)`, `hotWalletFor(hotWallet(), token)` and the hot-wallet helpers `canCollect` / `collect` / `collectedFrom`); for `wireOrdersPendingChain()`: SENT → `burnSentOrder` then `setWireOrderBurned`, RETURNED → `reissueReturnedOrder` then `setWireOrderReissued`; for `wireOrdersToRecheck()`: `wireOrderNext` with the stamped account, then `setWireOrderState` and audit `FIAT_WIRE_ORDER_HELD` / `FIAT_WIRE_ORDER_REQUEUED`.
- [ ] **Step 6: Bank desk routes** (`requireOperator`). `POST /v1/bank/wire-orders/:id/sent` `{ bankRef, sentDate, stepUp }`: order, its bank, its stamped account (`accountProblem`); `sentRefusal` — when the account has a problem the order is first set `HELD`/`ACCOUNT` and the refusal is `WIRE_ORDER_NOT_QUEUED` with "the destination account changed and waits for SettlX to verify it again"; `parseSent` (400); `requireStepUp({ op: 'wire-sent', orderId, bankRef })`; `markWireOrderSent` (null → `WIRE_ORDER_NOT_QUEUED`); audit `FIAT_WIRE_SENT { orderId, bankRef, sentDate, net }`; burn now (`burnSentOrder` + `setWireOrderBurned`; a failure is logged, the tick retries). `POST /v1/bank/wire-orders/:id/returned` `{ stepUp }`: `returnedRefusal`, `requireStepUp({ op: 'wire-returned', orderId })`, `markWireOrderReturned` (null → `WIRE_ORDER_NOT_SENT`), audit `FIAT_WIRE_RETURNED`, re-issue now (`reissueReturnedOrder` + `setWireOrderReissued`, which makes it `HELD`/`RETURNED`). `GET /v1/bank/desk` `orders`:
```ts
interface DeskWireOrder { id: string; dealId: string; dealReference: string; bankCode: string; currency: string; party: 'SELLER' | 'BUYER';
  purpose: WirePurpose; reason: RefundReason | null; milestoneSeq: number | null; net: string; status: WireStatus; heldReason: HeldReason | null;
  bankRef: string | null; sentDate: string | null; wireReference: string;            // `SXO-${id.slice(0, 8).toUpperCase()}`
  destination: { holderName: string; accountNumber: string; bic: string | null; bankName: string | null }; createdAt: string }
```
`GET /v1/deals/:id/wire` fills `orders` (`DealWireOrder` = `{ id, party, purpose, reason, milestoneSeq, gross, fee, net, status, heldReason, bankRef, sentDate, createdAt }`, gross and fee via `formatUnits`, net via `baseToMoney`) and `waitingForBankAccount` (each party whose deal address holds money, the buyer only once past funding, whose stamped account has an `accountProblem`).
- [ ] **Step 7: A stamped account can be fixed mid-deal** (spec 3: editing clears verification until SettlX verifies it again). `saveBankAccount`: an account a running deal names may be edited (verification cleared as today) but not change currency: `throw new Error('bank account in use')` only when `currency` differs from the stored one; deletion stays refused. `POST /v1/me/bank-accounts` keeps `BANK_ACCOUNT_IN_USE` with "a deal that is not over pays to this account: its currency cannot change (its details can, and SettlX verifies them again)". Test in `deal.repository.modes.test.ts` with its mocked db: an in-use account edited in the same currency is updated with `verifiedAt: null`; a currency change throws.
- [ ] **Step 8:** `npx jest src/fiat`, `npx tsc -b`, full jest. Commit — "What a public fiat deal releases or returns is collected with the party's permit into a wire order to their stamped bank account, less 0.2%, checked again before each order; the bank's operator marks it sent, which burns the tokens, or returned, which issues them again and holds the order until SettlX verifies the account again".

---

### Task 6: The backing check

**Files:** create `src/fiat/backing.ts` (+ test); modify migration 0036 + schema, `src/deal.repository.ts`, `src/fiat/desk.ts` (+ test), `src/server.ts` (`GET /v1/bank/desk` `backing`, `POST /v1/bank/custody`).

**Interfaces — consumes:** `bankOrigin`, `securexClient` (Tasks 1-2); arrivals (Task 3) and wire orders (Task 5) rows.
**Interfaces — produces:**
```ts
// src/fiat/backing.ts
export interface CustodyArrival { status: 'CONFIRMED' | 'UNMATCHED' | 'RETURNED'; amount: bigint; issued: bigint | null; issuedAt: Date | null }   // base units
export interface CustodyOrder { status: 'QUEUED' | 'SENT' | 'RETURNED' | 'HELD'; gross: bigint; net: bigint; burnedAt: Date | null; reissuedAt: Date | null }
/**
 * What the bank's custody account should hold for one currency: the tokens in
 * circulation under its origin, plus what it holds beyond them.
 */
export function expectedCustody(backing: bigint, arrivals: CustodyArrival[], orders: CustodyOrder[]): bigint;
export interface BackingRow {
  bankId: string; bankCode: string; currency: string; token: string | null;
  tokensInCirculation: string; expectedCustody: string;
  reported: { balance: string; asOf: string; reportedAt: string } | null;
  difference: string | null;          // reported − expected, null without a report
}
// src/fiat/desk.ts
export function parseCustody(body: unknown, today: string): { ok: true; value: { currency: string; balance: string; asOf: string } } | { ok: false; error: string };
// repository
backingPairs(): Promise<Array<{ bankId: string; currency: string; token: string | null }>>;   // fiat_currencies ∪ arrivals ∪ orders
custodyInputs(bankId: string, currency: string, decimals: number): Promise<{ arrivals: CustodyArrival[]; orders: CustodyOrder[] }>;
recordCustodyReport(r: { bankId: string; currency: string; balance: string; asOf: string; reportedBy: string }): Promise<void>;
latestCustodyReport(bankId: string, currency: string): Promise<{ balance: string; asOf: string; createdAt: Date } | null>;
```
- [ ] **Step 1: Tests first** (`src/fiat/backing.test.ts`), one per rule, each checking `expectedCustody` moves exactly as the bank's account does:
```ts
import { expectedCustody, type CustodyArrival, type CustodyOrder } from './backing';
const arr = (o: Partial<CustodyArrival>) => ({ status: 'CONFIRMED', amount: 500_000_000n, issued: 499_000_000n, issuedAt: new Date(), ...o }) as CustodyArrival;
const ord = (o: Partial<CustodyOrder>) => ({ status: 'QUEUED', gross: 600_000_000n, net: 598_800_000n, burnedAt: null, reissuedAt: null, ...o }) as CustodyOrder;
it('an issued arrival: the tokens plus the fee kept', () => expect(expectedCustody(499_000_000n, [arr({})], [])).toBe(500_000_000n));
it('an arrival not issued yet counts whole', () => expect(expectedCustody(0n, [arr({ issuedAt: null, issued: 499_000_000n })], [])).toBe(500_000_000n));
it('an unmatched wire is in the account until returned', () => {
  expect(expectedCustody(0n, [arr({ status: 'UNMATCHED', issued: null, issuedAt: null })], [])).toBe(500_000_000n);
  expect(expectedCustody(0n, [arr({ status: 'RETURNED', issued: null, issuedAt: null })], [])).toBe(0n);
});
it('a queued or held order changes nothing (the tokens are in the hot wallet)', () =>
  expect(expectedCustody(600_000_000n, [], [ord({}), ord({ status: 'HELD', gross: 0n, net: 0n })])).toBe(600_000_000n));
it('a sent order: the net left the account, the gross was burned', () => {
  expect(expectedCustody(0n, [], [ord({ status: 'SENT', burnedAt: new Date() })])).toBe(1_200_000n);           // 600 burned: 0 + 600 - 598.80
  expect(expectedCustody(600_000_000n, [], [ord({ status: 'SENT' })])).toBe(1_200_000n);                       // burn pending
});
it('a returned order: the net came back, the gross is issued again', () => {
  expect(expectedCustody(0n, [], [ord({ status: 'RETURNED', burnedAt: new Date() })])).toBe(600_000_000n);     // re-issue pending
  expect(expectedCustody(600_000_000n, [], [ord({ status: 'HELD', reissuedAt: new Date() })])).toBe(600_000_000n);
});
```
FAIL, then implement:
```ts
export function expectedCustody(backing: bigint, arrivals: CustodyArrival[], orders: CustodyOrder[]): bigint {
  let out = backing;
  for (const a of arrivals) {
    if (a.status === 'UNMATCHED') out += a.amount;
    if (a.status === 'CONFIRMED') out += a.issuedAt ? a.amount - (a.issued ?? 0n) : a.amount;
  }
  for (const o of orders) {
    if (o.status === 'SENT') out -= o.net;
    // Burned and not issued back yet: the backing is short of it.
    if ((o.status === 'SENT' && o.burnedAt) || (o.status === 'RETURNED' && !o.reissuedAt)) out += o.gross;
  }
  return out;
}
```
PASS. `parseCustody` tests (balance via `parseMoney` but zero allowed, `asOf` not in the future, currency three letters) in `desk.test.ts`.
- [ ] **Step 2: Migration** (append to 0036) and schema `fiatCustodyReports`:
```sql
CREATE TABLE fiat_custody_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_id uuid NOT NULL REFERENCES bank_partners(id),
  currency text NOT NULL,
  balance numeric(20, 2) NOT NULL,
  as_of date NOT NULL,
  reported_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX fiat_custody_reports_bank_idx ON fiat_custody_reports (bank_id, currency, created_at);
```
- [ ] **Step 3: Server.** `GET /v1/bank/desk` `backing`: for each `backingPairs()` row the caller may see, `tokensInCirculation` = `securexClient(token).backing(bankOrigin(code))` (0 without a token), `expectedCustody` from `custodyInputs`, the latest report, `difference` = report − expected; amounts as two-decimal strings (`formatUnits` then cut to the cent: the expected figure is whole cents by construction). `POST /v1/bank/custody` `{ currency, balance, asOf }`: the caller's bank (`actsFor`, else `notThisBank`), the currency held by that bank, `parseCustody`, `recordCustodyReport`, audit `FIAT_CUSTODY_REPORTED { bank, currency, balance, asOf, expected, difference }`, answer the bank's backing rows. A non-zero difference is shown on the desk to the bank and to SettlX (Task 7).
- [ ] **Step 4:** `npx jest src/fiat`, `npx tsc -b`, full jest. Commit — "For each bank and currency, SettlX and the bank see the tokens in circulation under the bank's origin, what the custody account should therefore hold, the balance the bank last reported, and the difference".

---

### Task 7: Web

**Files:** create `apps/web/src/PublicFiatPanel.tsx`, `apps/web/src/BankDesk.tsx`; modify `apps/web/src/api.ts`, `DealDetail.tsx` (~436-460 banner flags, ~838-841 panel choice, ~853-858 cancel text, ~935-993 the old wire section and its state/handlers), `BankTransfers.tsx` (top-ups only), `Admin.tsx` (`BankCurrencies` ~123), `BankAccounts.tsx`, `App.tsx` (view `bankDesk`), `components/StatusPill.tsx` (wire order tones), `locales/{en,fr,ru,uk,zh}.json`; `services/deal-engine/src/error-code-coverage.test.ts` only if a code is deliberately left to its sentence (none planned).

**Interfaces — consumes:** every HTTP shape above (`DealWire`, `BankDesk`, `DeskWireOrder`, `BackingRow`, admin currencies, banks).
- [ ] **Step 1: api.ts.** Types `DealWire`, `DealWireOrder`, `BankDesk`, `DeskWireOrder`, `BackingRow`, `AdminCurrency`, `BankPartnerRef`, exactly as the server answers. Calls: `dealWire(dealId)` GET; `openDealWire(dealId, refundPermit?)` POST `/v1/deals/${dealId}/wire`; `wireSentByBuyer(dealId)` POST `/v1/deals/${dealId}/wire/sent`; `bankDesk()` GET `/v1/bank/desk`; `confirmArrival(expectedId, b: { amount; valueDate; bankRef; note? })` = `withStepUp('POST', \`/v1/bank/expected/${expectedId}/arrivals\`, b)`; `recordUnmatched(b)` POST `/v1/bank/arrivals/unmatched`; `arrivalReturned(id)` POST `/v1/bank/arrivals/${id}/returned`; `wireSent(orderId, b: { bankRef; sentDate })` = `withStepUp('POST', \`/v1/bank/wire-orders/${orderId}/sent\`, b)`; `wireReturned(orderId)` = `withStepUp('POST', \`/v1/bank/wire-orders/${orderId}/returned\`, {})`; `reportCustody(b: { currency; balance; asOf })` POST `/v1/bank/custody`; `adminFiatCurrencies()`, `addFiatCurrency(code, bankId?)`, `setCurrencyBank(code, bankId)`, `removeFiatCurrency(code)`, `adminBanks()`. `requestBankTransfer` loses `dealId`.
- [ ] **Step 2: Deal page, public fiat** (`PublicFiatPanel.tsx`, rendered by `DealDetail` for `deal.privacy === 'PUBLIC' && deal.rail === 'FIAT' && deal.settlementChain === 'securex'` in place of `PublicDealPanel`):
  - Buyer, `ACCEPTED`: "Pay by bank wire": a button that runs `ensureReturnPermit(deal.id)` through `withDealKey` (registers the deal key and signs the refund permit with the key vault) then `openDealWire`; then the bank's custody account (holder, IBAN or account number, BIC, bank name), the exact amount and currency, the wire reference, each with a copy button; "I've sent it" (`wireSentByBuyer`, shows the date); received / missing (`missingWire`) and the arrivals list (amount, value date, bank reference); "Approve funding" (`onApprove`, as the crypto panel) once `missing` is zero, otherwise disabled with the missing amount.
  - Both parties: arrivals (incoming) and wire orders (outgoing): purpose (payout, refund with reason over-payment / unused buffer / refund), milestone, amount sent (net), fee 0.2%, status Queued / Sent / Returned / Held with the bank reference and date; a held order says why (account to be verified again, wire returned).
  - "Waiting for your bank account" to the party concerned, with the problem in words and a link to their bank accounts.
  - Deal facts: "Funded and paid by bank wire (<bank name>)", deal fee % and transfer fee 0.2%.
  - `DealDetail.tsx`: `publicFiat` flag next to `publicCrypto`; `publicFundingComing` excludes it; remove `buyerAwaitingFiatFunding`, `requestDealTransfer`, `dealTransfers`, `transferForm`, `transferResult` and the `fundByWire` section; banner for the fiat buyer `dealDetail.banner.buyerPaysByWire`; cancel dialog text `dealDetail.cancel.fiatRefund` ("what arrived goes back to your refund account, less 0.2%").
- [ ] **Step 3: Bank desk** (`BankDesk.tsx`, view `bankDesk` in `App.tsx`, nav "Bank desk" for operators). Three parts, each a table: expected arrivals (deal reference, buyer, amount, received, missing, buyer's "sent" date; a "Confirm arrival" form: amount, value date, bank reference, note; and "Record an unmatched wire" with currency, amount, value date, bank reference, note); wire orders to send (destination holder, account number, BIC, bank, net amount, currency, wire reference; "Mark sent" with bank reference and date; on sent ones "Mark returned"; held ones shown apart with their reason); custody (per currency: tokens in circulation, expected custody, last reported balance and date, the difference in red when not zero; a form to report the balance with its date). Unmatched wires listed with "Returned at the bank". `actsFor === null` (SettlX): everything read-only, forms hidden, a line "read-only: the bank's operators act here". Refusal codes shown in words: `NOT_THIS_BANK`, `ARRIVAL_ALREADY_CONFIRMED`, `WIRE_NOT_EXPECTED`, `ARRIVAL_NOT_UNMATCHED`, `WIRE_ORDER_NOT_QUEUED`, `WIRE_ORDER_NOT_SENT` (a `DESK_REFUSAL` map to `bankDesk.refusal.<CODE>`).
- [ ] **Step 4: Admin and accounts.** `BankCurrencies` reads `adminFiatCurrencies()`: code, bank (a select from `adminBanks()` calling `setCurrencyBank`), token (short address) or "token missing — not offered for new deals" with the hint "npm run fiat:token -- <code>"; removing shows `CURRENCY_IN_USE` in words. `BankTransfers.tsx`: drop the deal reference and `PAYOUT` rendering (it lists account top-ups only), heading "Account top-ups by wire". `BankAccounts.tsx`: an account a deal uses can be edited; the form warns that it must be verified again and payouts wait until then; `BANK_ACCOUNT_IN_USE` now says the currency cannot change.
- [ ] **Step 5: Locales.** Every new key in all five files (`en`, `fr`, `ru`, `uk`, `zh`): `fiatDeal.*`, `bankDesk.*` (including `bankDesk.refusal.*`), `admin.currencies.*`, `dealDetail.banner.buyerPaysByWire`, `dealDetail.cancel.fiatRefund`, `nav.bankDesk`; remove keys no longer used (`dealDetail.fundByWireHeading`, `dealDetail.fundByWireSubtitle`, `dealDetail.requestTransfer`, `dealDetail.myTransfersForDeal`, `bankTransfers.payout`, `bankTransfers.deposit`) from all five.
- [ ] **Step 6:** from `services/deal-engine`: `npx jest src/error-code-coverage.test.ts src/step-up-client-coverage.test.ts` green; from `apps/web`: `npx tsc -b`, `SETTLX_BASE=app npm run build`.
- [ ] **Step 7: Commit** — "Public fiat deals in the app: the buyer pays by bank wire with the bank's account, amount and reference, both parties see each arrival and each wire order with its status and bank reference, the bank's operators confirm arrivals, send and return wires and report custody on their desk, and SettlX sees each currency's bank and token".

---

### Task 8: Devnet end to end (controller)

- [ ] **Step 1:** write `services/deal-engine/src/e2e-public-fiat.ts`, built like `src/e2e-public-crypto.ts` (its `answer`, `refusedWith`, `waitFor`, `Renewing`, `person`, `submit` helpers, copied) with users, KYC and verified bank accounts as `src/e2e-modes.ts`'s fiat section does, a Delubac session from `operatorSession('DELUBAC')` and a SettlX one from `operatorSession()`. Amounts computed with `fiatWireAmount`, `arrivalAmounts`, `wireOrderAmounts` (never typed in). Checks, in order:
  1. Admin: EUR shows bank Delubac and its token; `CHF` added without a token shows "token missing", a public CHF deal is refused `CURRENCY_NOT_OFFERED`, CHF removed.
  2. Two public fiat users (EUR, verified EUR accounts); a public EUR deal of 1000.00 with milestones 60/40 carries fee 1% and `bankId` = Delubac; the seller accepts with the payout permit; a deposit into it → `DEPOSIT_WRONG_CHAIN`; a bank transfer request naming it → 400.
  3. The buyer opens the wire (refund permit): amount `1102.21`, a `SXW-` reference; "I've sent it".
  4. A SettlX operator confirming → 403 `NOT_THIS_BANK`. Delubac confirms 500.00 (bank ref `E2E-<run>-1`): missing `602.21`; the same bank ref again → `ARRIVAL_ALREADY_CONFIRMED`; Delubac confirms 602.21 (`-2`): missing 0; the buyer's deal address holds `499000000 + 601005580` base units of mEUR (read with `securex()!.sx.withToken(token).tokenBalance`).
  5. Delubac confirms 2.50 more (`-3`, the over-payment). The buyer approves funding (activation + permit + refund permit), SettlX co-signs: `ACTIVE`, escrow token = mEUR (`readDeal(...).token`).
  6. The over-payment comes back: a `REFUND`/`OVERPAYMENT` wire order to the buyer's account, net = `wireOrderAmounts(<buyer leftover>)`; Delubac marks it sent; it is burned (`burnedAt` set within the wait).
  7. Milestone 1 released: a `PAYOUT` order (seq 1) of net `598.80`; Delubac marks it sent, then returned: re-issued, `HELD`/`RETURNED`; marking it sent while held → `WIRE_ORDER_NOT_QUEUED`; the seller edits the account's label (verification cleared), SettlX verifies it again; the order goes `QUEUED`; Delubac marks it sent again; burned.
  8. Milestone 2 released: `PAYOUT` (seq 2) net `399.20`, and the unused buffer `REFUND`/`BUFFER` net `89.82`; both sent and burned; the deal `COMPLETED`; the deal wrote no `account_entries` row.
  9. A second deal cancelled before funding: wire opened, Delubac confirms 300.00, the buyer cancels: `REFUND`/`REFUND` order net `298.80`, sent, burned; an arrival on the cancelled deal → `WIRE_NOT_EXPECTED`.
  10. An unmatched wire: recorded, then marked returned; marking it returned again → `ARRIVAL_NOT_UNMATCHED`.
  11. Backing: at the start the script reads the EUR/Delubac `expectedCustody` (E0) and reports E0 as the custody balance; it adds every bank movement it makes (+ each arrival, + the unmatched wire, − its return, − net per sent, + net per returned) and at the end reports E0 + movements: `difference` is `0.00`, and `tokensInCirculation` equals `Issuer.backing(mEUR, bank:DELUBAC)`.
  Commit it — "An end-to-end run of public fiat deals on the devnet: a wire expected and confirmed in two parts by Delubac, activation in the euro mirror, payouts and refunds as wire orders sent, returned and sent again after verification, a cancel refunded, and custody balancing the tokens".
- [ ] **Step 2:** deploy the engine (migration 0036) and run `npm run fiat:token -- EUR` on the server (records mEUR), restart the engine, build and deploy the web with `SETTLX_BASE=app`; run the e2e on the host; browser check in the user's Chrome session: the deal's wire panel (buyer and seller), the bank desk as Delubac and as SettlX (read-only), the admin currency list with bank and token.
