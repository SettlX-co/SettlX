# Platform modes, part C: public fiat deals

Date: 2026-10-30. Status: design approved in conversation, awaiting review of this written spec.

Builds on part A (`2026-10-30-platform-modes-part-a-design.md`: users public or secure, fiat deals stamped with `currency`, `buyerBankAccountId`, `sellerBankAccountId`, verified bank accounts) and part B (`2026-10-30-platform-modes-part-b-design.md`: public crypto deals, fee settings, payout and refund permits, payouts to stamped destinations, cancel before funding). Part C lifts `PUBLIC_FUNDING_NOT_READY` for public **fiat** deals.

## Decisions taken (2026-10-30)

1. A public fiat deal's money is mirrored on SecureX: each currency has its own mirror token, issued when a wire arrives at the bank and destroyed when a wire leaves it. Escrow, releases, refunds, the buffer, disputes and the refund window work as on crypto deals; SettlX never holds two of three signatures.
2. Banks in general, Delubac first. The partner bank's operator validates each arrival against an expected incoming wire. Later the bank's API (checking the custody account) or the bank's notice of arrival does it automatically, through the same confirmation step.
3. SettlX assigns each currency to one bank; a deal is stamped with its currency's bank at creation.

## 1. Banks, currencies and tokens

- New table `bank_partners`: `id`, `code` (e.g. `DELUBAC`), name, the custody account shown to buyers (holder, IBAN or account number, BIC, bank name), `active`, `createdAt`. Delubac is seeded. A bank's operators are the operators of the institution named by its `code` (Delubac: the existing `DELUBAC` operators); a later bank adds its own institution.
- `fiat_currencies` gains `bankId` (the bank holding it) and `token` (the address of its mirror token on SecureX, null until deployed). The admin's currency list shows each currency's bank and token; a currency whose token is missing shows "token missing" and is not offered for new deals (`CURRENCY_NOT_OFFERED`).
- A mirror token per currency (e.g. `mEUR`, with the same decimals as the USDC mirror) is deployed by a script (`npm run fiat:token -- EUR`) that creates the `MirrorToken`, grants the Issuer its minter role and records the address. The Issuer contract is unchanged: it already takes any mirror token and keeps backing per (token, origin); the bank is the origin (`keccak256("bank:" + code)`).
- The engine's SecureX client, built today around the USDC mirror alone, takes the token per call (or one client per token) so escrows, permits, issuance and burns work in any currency's token.
- A fiat deal is stamped at creation with `bankId`, from its currency, never changed afterwards (a currency later moved to another bank leaves running deals with theirs).
- Arrival confirmation has a pluggable source: `MANUAL` (the bank's operator) is the only one built in part C. A bank API and the bank's arrival notice are later sources calling the same confirmation step.
- Backing check: per bank and currency, the tokens in circulation (the Issuer's backing for that origin) against the custody balance the bank's operator last reported (entered by hand with its date in part C; from the API later). A difference is shown to SettlX and the bank.
- Fees: the deal fee comes from the settings (1% for a public deal). The transfer fee is 0.2% on every incoming wire and every payout or refund wire, as on crypto deals.

## 2. Funding

- Once the seller has accepted, the buyer's deal page shows "Pay by bank wire": the bank's custody account, the exact amount (price + 10% guaranty fund, the deal fee paid out of the fund at activation, grossed up for the 0.2% transfer fee) and a unique wire reference for the deal. The app records an **expected incoming wire** (direction `DEPOSIT`, the deal, its bank, the expected amount, the reference). The buyer may press "I've sent it" (stores the date) so the operator looks for it.
- The bank's operator sees the expected wires for their bank and confirms each arrival with the amount received, the value date and the bank's own transaction reference, after a step-up. Only that bank's operators can confirm; each arrival is confirmed once (the bank's reference is unique per bank). Each confirmed arrival issues the amount less 0.2% as mirror tokens to the buyer's deal address, origin the bank, deposit reference the arrival's id.
- Several arrivals add up. Less than the full amount: the deal waits and the page shows what is missing. More: the excess, less 0.2%, is refunded by wire to the buyer's refund account (`OVERPAYMENT`).
- Full amount there: buyer and seller sign activation with their key vaults, as on public crypto deals; the buyer gives the refund permit when approving (the seller gave the payout permit at acceptance); the escrow is funded from the buyer's deal address. The funding claim and cancel rules of part B apply unchanged.
- A wire the operator cannot match (wrong reference, unknown sender) is marked unmatched; returning it happens at the bank, outside the app, and is audited.
- Cancel before funding (part B): what arrived goes back to the buyer's refund account, less 0.2% (`REFUND`).
- Today's fiat path for secure deals is removed: secure deals are crypto only (part A). That ends the case where a fiat seller received both the released tokens and a wire. `POST /v1/transfers/bank/request` with a `dealId`, and the legacy deal branches of `/confirm`, are replaced by the flow above; account-level top-ups by wire for secure users are unchanged.

## 3. Payouts and refunds

- Each milestone release: buyer and seller sign; the escrow releases to the seller's deal address. Using the payout permit, the engine collects those tokens into SettlX's hot wallet on SecureX and creates a **wire order** to the deal's stamped seller bank account for the released amount less 0.2%.
- Wire order statuses: `QUEUED` (waiting for the bank) → `SENT` (the bank's operator marks it sent with the bank's reference and date, after a step-up; only then are the tokens burned through the Issuer, origin the bank, so the tokens in circulation always equal what is in the bank's account) → possibly `RETURNED` (the wire bounced: the tokens are issued again to the hot wallet, and the order is `HELD` until the account is fixed and verified again, then `QUEUED`).
- Refunds go to the buyer's refund account, less 0.2%: `OVERPAYMENT`, the unused buffer at close (`BUFFER`), and `REFUND` (cancel before funding, a dispute ruled for the buyer, the automatic refund at the end of the refund window).
- The stamped bank account is checked again before each order: it must exist, belong to that party, be verified and be in the deal's currency. Otherwise no order is made: the money stays on the party's deal address, the page shows "waiting for your bank account", and it is retried on each pass. A party cannot switch to another account mid-deal; editing the stamped account clears its verification until SettlX verifies it again.
- Screens: the deal page lists incoming arrivals and outgoing wire orders with status and bank reference. The bank operator's screen has three parts: expected arrivals, wire orders to send, and the custody balance entry. SettlX operators see all of it read-only.
- Public fiat deals touch no account balance (`account_entries`), like public crypto deals.

## 4. Testing

- Unit tests: a deal stamped with its currency's bank; a currency without a token refused; the funding amount; partial and excess arrivals; arrival confirmation only by the bank's operators, with step-up, never twice; issuance with the bank as origin; wire orders and their statuses, burning only on `SENT`, re-issuing on `RETURNED`; the bank account checks at payout time; cancel before funding; the legacy fiat path gone.
- End to end on the devnet (`e2e-public-fiat.ts`): a public EUR deal created and accepted, its wire expected, two partial arrivals confirmed by a Delubac operator, activation, two releases each giving a wire order marked sent, an over-payment refunded, a returned wire paid again after re-verification, the buffer refunded at close, a deal cancelled before funding and refunded, and the backing check balancing.
- Browser check: the deal's wire panel, the bank operator's screen, the admin currency list with bank and token.

## Out of scope

A bank's API and arrival notices (only the pluggable source is built), FX between currencies, and any bank other than Delubac (the table supports more; none is added).
