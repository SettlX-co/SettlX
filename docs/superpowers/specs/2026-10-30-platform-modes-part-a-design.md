# Platform modes, part A: public or secure users, fiat or crypto deals

Date: 2026-10-30. Status: design approved in conversation, awaiting review of this written spec.

## Why

SettlX runs two kinds of business on one platform:

- **Secure**: SecureX's confidential way. Deals are crypto only, deal content is encrypted under per-deal keys and shredded after settlement, money comes in and goes out through any chain, and a seller withdraws what is due on demand and in parts. This is how SettlX works today.
- **Public**: everything is kept, nothing is shredded, and deals can be in fiat (through Banque Delubac) or in crypto. Money comes in on one rail and goes out on the same rail, automatically, at each milestone release. There is no account balance to withdraw from.

Each deal is either fiat or crypto, never both.

This spec covers **part A, the foundation**: who is public or secure, who deals in fiat or crypto, how a deal is stamped, and who may deal with whom. Two later parts build on it, each with its own spec:

- **Part B, public crypto deals**: the buyer funds on one chain into that chain's vaults; each milestone release pays the seller's wallet on that chain automatically; a refund pays the buyer's wallet on that chain.
- **Part C, public fiat deals**: the Delubac flow, with an operator in the loop until the bank's API exists (bank details and reference for the buyer, operator confirms receipt, payout orders to the seller's bank account, refunds to the buyer's).

New chains (BNB and the rest of `docs/Mainnet-Readiness.md` section G) stay their own track; part B works on each chain as soon as its rail exists.

## Decisions taken (2026-10-29/30)

1. Buyer and seller must share the same mode; a deal never mixes public and secure.
2. Public fiat runs with an operator in the loop until Delubac's API exists.
3. Public crypto money sits in the same per-chain vaults as secure money (no separate escrow contract per chain).
4. A new user starts **public**; only a SettlX operator moves a user to secure (or back).
5. Fiat deals can be in any currency Delubac holds, chosen per deal.
6. Public deals are kept readable for good: protected on disk like every field today, never shredded.
7. Secure deals carry a visible "Privé" badge.
8. One platform, with the mode stamped on each user and each deal (not two deployments).

## 1. Profile and admin

### Stored per user (on `customers`)

- `mode`: `PUBLIC` | `SECURE`, default `PUBLIC`. Changed only by a SettlX operator (`requireSettlx`).
- `rails`: one of `FIAT`, `CRYPTO`, `BOTH`. Chosen at registration, editable in the profile. A secure user is crypto only: the fiat choice is shown disabled with "secure accounts deal in crypto", and the server refuses `FIAT`/`BOTH` while `mode = SECURE` (switching a `BOTH` user to secure sets `rails = CRYPTO`, and the operator's confirmation says so).

### Bank accounts (new table `bank_accounts`)

One row per account: `userId`, holder name, IBAN or account number, BIC, bank name, currency (ISO 4217), label, `verifiedAt`, `verifiedBy`, `createdAt`. Text columns are encrypted like other user-scoped fields (`crypto/schema-map.ts`).

- A fiat user needs at least one account before a fiat deal: a seller to be paid, a buyer to be refunded.
- A new or edited account is **unverified**. A SettlX operator checks the holder against the KYC company name and marks it verified. Only a verified account can be chosen for a payout or a refund. Editing any field of a verified account clears `verifiedAt`.
- An account used by a deal that is not closed cannot be deleted.

Crypto wallets are **not** stored on the profile: they are given per deal (part B).

### Admin screen

`Admin.tsx` today lists and creates people only. It gains a **user page** (from the list) showing identity, KYC status, mode, rails and bank accounts, with:

- **Mode switch** with a confirmation that states: deals already running keep the mode they started with; moving from secure to public does not bring back anything already shredded; a `BOTH` user becomes `CRYPTO` when made secure.
- **Verify** per bank account.

Every mode change and every verification is written to the audit log with the operator.

## 2. The deal stamp and the matching rules

### Stamped at creation, never changed afterwards (on `deals`)

- `privacy`: `PUBLIC` | `SECURE`, the parties' shared mode.
- `rail`: `FIAT` | `CRYPTO`. It replaces today's `fundingMethod` / `payoutMethod` pair, since funding and payout now always use the same rail. Every reader of those two columns moves to `rail`.
- Fiat deal: `currency` (ISO 4217); `buyerBankAccountId` at creation; `sellerBankAccountId` at acceptance.
- Public crypto deal: `chain` (a rails `Network`, e.g. `ethereum-sepolia`, `stellar-testnet`); `buyerRefundWallet` at creation; `sellerPayoutWallet` at acceptance (address format checked for the chain).
- Secure deal: `rail = CRYPTO`, no `chain`: money comes in and goes out through any chain, as today.

The stamp, not the users' current settings, drives everything downstream.

### Creating a deal (buyer)

- The seller picker shows only sellers in the buyer's mode.
- The rail choice shows only rails both parties support; if one rail is shared it is chosen without asking. Secure: always crypto.
- Fiat: the currency must be on the operator-maintained list of Delubac currencies (a setting) and one in which the seller has a bank account (verified or not; acceptance needs a verified one). The buyer picks a verified refund account in that currency.
- Public crypto: the buyer picks a chain from `availableRails()` and gives a refund wallet on it.

### Accepting (seller)

- Public crypto: the seller gives a payout wallet on the deal's chain.
- Fiat: the seller picks a verified bank account in the deal's currency; with none, acceptance waits, with a message saying to add one and have it verified.
- If either party's mode no longer equals the deal's `privacy`, acceptance is refused: "your account mode changed: contact SettlX".

### Invitations

An invited seller who is not registered signs up public (the default). An invitation for a secure deal waits until SettlX switches that seller to secure; both parties see "waiting for SettlX to enable secure dealing for this seller".

### Enforcement

Every rule above is enforced by the server on create, accept and invitation acceptance, not only by the screens. Refusals carry a code (`MODE_MISMATCH`, `RAIL_NOT_SHARED`, `RAIL_NOT_ALLOWED_SECURE`, `CURRENCY_NOT_OFFERED`, `BANK_ACCOUNT_REQUIRED`, `BANK_ACCOUNT_UNVERIFIED`, `WALLET_INVALID_FOR_CHAIN`).

## 3. What the stamp changes downstream

### Shredding

The erase sweep (`rails/runtime.ts` `eraseTick`, `deal.repository.ts` `closedUnerasedSecurexDeals`) selects only deals with `privacy = SECURE`. A public deal keeps its per-deal key and its content for good: it is still protected on disk (column encryption, as every field today), and always readable by its parties, operators and compliance. The compliance record is written for both kinds when a deal closes.

### Accounts and withdrawals

A public user has no account balance: the Compte / Dépôt / Retrait screens are hidden for them, and the server refuses `/v1/account/*` deposits and withdrawals for a public user (`ACCOUNT_SECURE_ONLY`). Public money moves deal in, deal out (parts B and C). Secure users keep today's accounts unchanged.

### Funding and payout until parts B and C exist

Part A lets public deals be created and accepted. Funding a public crypto deal is part B; the fiat flow is part C (today's bank-transfer requests stay as they are until then). A public deal reaching the funding step before its part exists shows "funding for public deals is coming" and the server refuses it (`PUBLIC_FUNDING_NOT_READY`), so no public money can enter the secure accounts path.

### Badge

Secure deals show a "Privé" badge in the deal list and on the deal page (all five languages). Public deals show none.

### Existing data

Devnet data is disposable: existing deals are stamped `SECURE` + `CRYPTO` (today's behaviour), existing customers `mode = SECURE`, `rails = CRYPTO`, so the current devnet keeps working as it does. New registrations are public.

## 4. Testing

- Server unit tests for every refusal code and the happy paths: same-mode matching, shared-rail selection, secure is crypto only, currency offered and held, verified accounts only, wallet format per chain, mode changed before acceptance, invitation waiting for secure.
- Erase sweep selects only `SECURE` deals; a closed public deal is never erased.
- Account routes refuse public users.
- Admin: mode change and verification are SettlX-operator only, audited, and editing a verified account clears verification.
- Web: typecheck (`npx tsc -b`), and a browser check of registration (rails), profile (bank accounts), admin user page, deal creation (seller filter, rail, currency, chain), acceptance and the badge.
- Migration: existing deals and customers stamped as above.

## Out of scope for part A

Moving public crypto money (part B), the Delubac flow (part C), new chains, the bank's API, and any change to secure-mode behaviour beyond reading the stamp.
