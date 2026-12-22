# Mainnet Readiness

What has to be true before SettlX moves real money. One line per item, with who
moves it and where it stands. Update the status in place as things close.

Status: **Open** (not started), **In progress**, **Waiting** (on someone outside
SettlX), **Done**. Last reviewed 2026-11-27 (Bitcoin rail).

Sections A to C block mainnet outright. D to F are the work to get there.
H is the Bitcoin rail's own list: Bitcoin stays on test networks until its rows close.

---

## A. Legal and the bank

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| A1 | Licence position for holding and moving client money (Switzerland, and each market served) | Counsel | Open | Company accounts and the pooled hot wallet make SettlX hold client balances between deals. |
| A2 | Travel Rule on the crypto legs: what data is sent with deposits and withdrawals, above what threshold, to whom | Counsel + platform | Open | Applies whatever the chain. |
| A3 | Compliance record retention period per jurisdiction | Counsel | Open | Set by `COMPLIANCE_RETENTION_YEARS` (10 today). |
| A4 | Whether a regulator expects the contract or invoice itself to be kept | Counsel | Open | If yes, those documents move into the compliance record and only the rest is erased. |
| A5 | Delubac co-signing model | Bank | Done | No longer applies: since 2026-09-18 Banque Delubac holds no key in any escrow and approves nothing (`Technical Architecture.md`, *Who decides, and who signs*). What stays open with the bank is the custody account's structure (A6) and the API that replaces its operators' manual confirmation of arrivals (A7). |
| A6 | Fiat escrow structure: account holder, allocation per transaction, interest and fees, insolvency treatment | Bank | Waiting | |
| A7 | On/off-ramp integration surface and its reconciliation record | Bank | Waiting | Also the API for cash into and out of accounts (F1), and for confirming arrivals on public fiat deals, which the bank's operators do by hand until then. |
| A8 | An independent arbitration operator, so the second approval on a refund is not the buyer | SettlX | Open | |
| A9 | Client terms updated for what was built: company accounts, pooled hot wallet, 0.2% each way, split withdrawals, refund window up to 180 days | Counsel | Open | |
| A10 | Counsel's position on SettlX lending to client companies from its own funds: licence, rate and disclosure rules per market, the loan terms the buyer accepts | Counsel | Open | Deal loans (`services/deal-engine/src/loans/`): SettlX lends from its own lender wallet, never client money; simple interest, actual/365; repaid first from what the financed deal returns. Crypto deals only. |

## B. Security

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| B1 | External audit of the contracts: SecureX `DealEscrow`, the bridge token and issuer, the reserve vault and vault registry, the deposit contract, the Soroban escrow | Auditor | Open | Book first: it takes the longest. `DealEscrow` now keeps each operation's nonces in its own domain, keyed by the operation's typehash (per-operation escrow nonces; the engine reads them that way since 2026-11-19): the audit covers that version. |
| B2 | External review and penetration test of the engine and web app: accounts ledger, withdrawals and stuck payouts, bridge, auth, passkey step-up | Auditor | Open | |
| B3 | Re-check the August internal assessment: 14 High and 7 Medium findings are still marked open there; mark each fixed or not | Platform | Open | `docs/Security-Assessment-2026-08.md`. Much has changed since; nobody has re-checked. |
| B4 | Rotate the two original operator passwords in the database | Platform | Open | Outstanding per the assessment, §10.1. |
| B5 | Post-quantum readiness | Platform | In progress | Symmetric encryption (AES-256-GCM) and hashes (SHA-256, keccak-256) are fine. Done on the devnet: hybrid ECDSA + ML-DSA-65 signatures on SecureX deal escrows (SettlX-co/SettlX#4); vault recovery shares sealed with ML-KEM-768 (#17) with a user recovery code (#19); TLS on secure.settlx.co negotiates hybrid X25519MLKEM768 with any client that offers it (OpenSSL 3.5's default groups; the custody watch alerts if it stops, #20). For mainnet: audit the vendored ML-DSA verifiers; give the production server OpenSSL 3.5 or later; secp256k1, ed25519 and passkey (P-256) signatures on public chains and in WebAuthn follow those ecosystems' own migrations. |
| B6 | A contract-level split release for back-to-back sales: `DealEscrow` pays the supplier's share itself | Platform + auditor | Done | Done 2026-11-26 (spec `docs/superpowers/specs/2026-11-26-escrow-supplier-carveout-design.md`): DealEscrow's rider pays the supplier's share of each released tranche straight to SettlX's collection address in the release itself, on the trader's one signature at acceptance; the collection-time split and its divert alarm are removed. A crash between a release and its bookkeeping is alarmed (`B2B_RELEASE_UNRECORDED`) and repaired by the operator's record-release route. Suppliers have no SecureX address, so the payee is SettlX's hot wallet and SettlX pays the supplier from there. The operator path for a supplier payout left stranded, first listed here, is not built: it moved to D12. What is still open around it: B7 (audit), B8 (published collection address), B9 (`activate` requiring the rider), D12 (rotation and a stuck supplier row). |
| B7 | External audit of `DealEscrow`'s rider (`setRider`, the release with a carve-out, `riderOf`, `carveOut`, the refund, cancel, purge and rotation changes, the tenth nonce domain) | Auditor | Open | Written on 2026-11-26, after B1 was scoped; add it to B1's scope. Covered by the chain repository's rider tests and a seeded property test against a model. |
| B8 | Publish SettlX's collection address on each chain and pin it in the web build (`VITE_SETTLX_COLLECTION_ADDRESSES`) | Platform | Open | The trader's browser checks every carve-out against the purchase amounts it shows, but takes the payee from SettlX's answer while the pin is unset (as on the devnet). The pin is the only browser-side defence against a compromised API redirecting carve-outs. |
| B9 | An on-chain `activate` that refuses a back-to-back sale without its rider (a "rider required" flag at `create`, or activation by the registrar only) | Platform + auditor | Open | Every engine path that activates a linked sale sets the rider first. The one remaining path is `DealEscrow.activate` called directly by someone holding both activate signatures, which needs node access no party has today: it matters once nodes are public. |
| B10 | Invitation tokens at rest: only an HMAC digest (`seller_invites.token_digest`), plus a sealed copy (`mail_token`) blanked once its email is queued, the invitation is accepted, or it ends; never in a URL, a reply to the inviter (but `devLink` under capture) or a log line | Platform + auditor | Done | Invite by email (`Technical Architecture.md`, *Inviting a counterparty by email*). The link carries the token in the fragment, the view and accept take it in a POST body, and the request log redacts `/invite/` path segments and `token` parameters. To be covered by B2: the lookup and invite routes (one identical refusal, same reads on every branch), the public view and accept, their rate limits. |

## C. Identity checks (KYC / KYB)

Person KYC is built in house on the RWA-Experts principle, with one change: the
checks run on the server, not in the applicant's browser (a browser can post back
any score it likes). A reviewer still makes every decision.

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| C1 | Identity document: OCR of the machine-readable zone, check digits, comparison with what was typed | Platform | Done | `kyc/ocr.ts`, `kyc/mrz-check.ts`, bundled OCR, nothing fetched. |
| C2 | Selfie: liveness challenges (head turns) and face match against the document | Platform | Done | `kyc/face/`. |
| C3 | Sanctions screening of the person and the company name, against OFAC, EU, UK and UN lists | Platform | Done | `kyc/sanctions/`. Parties are screened again before each deal is funded. |
| C4 | Counsel confirms in-house checks plus human review are acceptable without a licensed KYC vendor | Counsel | Open | |
| C5 | KYB: company documents (registry extract, articles; ownership register optional), viewed by the reviewer | Platform | Done | `kyc/kyb.ts`. Sealed and stored like identity documents. Approval refused while the file is incomplete. |
| C6 | KYB: beneficial owners (25% and over) and directors collected, each with an identity document read and checked, and screened; the applicant declares the list complete | Platform | Done | No selfie for them: they are not at the screen. |
| C7 | KYB: registration checked against a free official register: GLEIF (LEI, worldwide), France (SIRENE), UK Companies House (needs `COMPANIES_HOUSE_API_KEY`) | Platform | Done | `kyc/registry.ts`. Elsewhere the reviewer confirms from the extract and writes how. |
| C7b | Paid registry coverage for the corridors' countries (Senegal, Côte d'Ivoire, India...) if reviewers spend too long on extracts | SettlX | Open | e.g. OpenCorporates. |
| C8 | PEP screening of everyone named, against OpenSanctions' PEP collection (about 720,000 people, daily) | Platform | Done | `kyc/pep/`. A match needs the reviewer's note; it never holds funding. |
| C8b | OpenSanctions data licence for business use (the data is CC BY-NC 4.0) | SettlX | Open | Required before mainnet. |
| C9 | Ongoing screening: every customer re-screened when a list changes, not only before funding | Platform | Done | `rescreenAll` in `server.ts`, run after each list refresh that changed something. |

## D. Infrastructure

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| D1 | SecureX on at least 4 validators on separate machines, so one can fail without stopping the chain | Platform | Open | Today: one Besu node, the only copy of the ledger. |
| D2 | Dedicated servers for SettlX | Platform | Open | Today the VPS is shared with BookRunner and Supabase. Its disk was 92% full on 2026-10-28, before the PEP data was added. |
| D3 | Database backups, chain data backups, and a restore actually tested | Platform | Open | None found on the server. |
| D4 | Monitoring and alerts: engine, nodes, rails, and the bridge map checks (everything minted is backed, no stuck payouts, hot wallet equals accounts) | Platform | In progress | Built: the custody co-signer's watch of the vaults on each chain, which pages the admin team, and its heartbeat, a dead-man check that pages when its pings stop. Not built: monitoring of the engine, the nodes, the rails and the bridge map checks; the engine's own alarms (e.g. `B2B_RELEASE_UNRECORDED`, `B2B_CARVEOUT_MISMATCH`, `B2B_SUPPLIER_UNPAID`, `LOAN_LENDER_SHORT`) are written to the platform log and the server log, and nothing pages on them yet. |
| D5 | Secrets out of `.env` into a key management service or HSM: hot wallet key, compliance root key, deposit seed, JWT secret, column encryption keys | Platform | Open | |
| D6 | The 2-of-3 vault keys given to three separate holders, on hardware | SettlX | In progress | Custody v2 on testnets: each chain's reserves in 2-of-3 vaults with guardians, a co-signer that watches with a heartbeat and alerts; the three keys still to be given to separate holders on hardware. |
| D7 | Incident runbook: pausing deposits and withdrawals, rotating a compromised key, handling stuck payouts | Platform | Open | |
| D8 | Each fiat mirror token's admin is a cold key, never the relay (registrar) key: its admin role can grant minting | Platform | Open | `npm run fiat:token` needs `SECUREX_TOKEN_ADMIN_KEY` off the devnet; the registrar key stands in only on chain ID 90210. |
| D9 | The lender wallet key (`SECUREX_LENDER_KEY`) held like the other platform keys: out of `.env` (D5), its own holder, never the hot wallet's key | Platform | Open | The engine turns lending off when the lender key is the hot wallet's. |
| D10 | One consistent SecureX node behind `SECUREX_RPC`, not a load-balanced pool | Platform | Open | The loan transfer receipt checks (`loans/`) assume one node answers them in order. Behind a pool, a lagging backend could show a loan's nonce taken with no receipt. (The back-to-back half of this item went with the collection-time split on 2026-11-26: the supplier's payment and the release watch read the escrow's state, not a log cursor.) |
| D11 | Two operating rules for trade finance in the runbook: `SECUREX_LENDER_KEY` is never rotated while any loan is paid out and not seen delivered; a deal's compliance record is frozen at its erasure, so a loan's later repayments are read from `loan_repayments` and the platform log | Platform | Open | The rotation rule and the query that checks it are in `loans/lender-wallet.ts`; neither rule is in `docs/runbooks/` yet. |
| D12 | Back-to-back: hot-wallet rotation and a stuck supplier row. The hot wallet keeps its old key until every back-to-back rider naming it is settled or refunded (spec 2026-11-26 §10); and an operator route that pays a supplier row stuck `DUE` (a carve-out paid to a former hot-wallet address, a mismatch) after checking the release nonce and the carve-out | Platform | In progress | The rotation rule and the manual handling of a stuck row are in the runbook (`docs/runbooks/reserve-custody.md` §9.21). The operator route is not built: today such a row stays `DUE`, alarmed once (`B2B_CARVEOUT_MISMATCH` or `B2B_SUPPLIER_UNPAID`), and the purchase is never erased. |
| D13 | Accept one back-to-back sale through the web dialog with the key vault locked first: the carve-out preview refuses, the accept button stays disabled, and "Try again" recovers once the vault is unlocked; likewise the "sign the carve-out again" dialog | SettlX | Open | A manual check no script runs. Both dialogs are typechecked and built, not clicked through. |
| D14 | The Resend API key (`RESEND_API_KEY`) stored outside the repository and the image, with the other platform secrets (D5), and rotated: at once if exposed, and on a schedule | Platform | Open | Read through `secretOrUndefined` like the other platform secrets. Off the devnet `MAIL_TRANSPORT` must be unset: `capture` wins over a key and posts nothing, and puts the invitation link in the invite and resend replies (`devLink`). |
| D15 | The mail outbox assumes one engine process, like the other passes | Platform | Open | Each row is claimed with one UPDATE and a 10-minute lease, so two processes would not send a row at once; a send stuck past the lease is sent again, relying on Resend's idempotency key (F11). Running several engine processes needs a review of every pass, this one included. |

## E. Moving to real networks

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| E1 | Mainnet networks in the code, per section G | Platform | Open | The code knows the testnet EVM chains in its registry (`packages/shared/src/evm-chains.ts`: Ethereum Sepolia, Base Sepolia, Arbitrum Sepolia, OP Sepolia, Avalanche Fuji, Polygon Amoy, BNB testnet) and `stellar-testnet`; no mainnet chain yet. |
| E2 | Deposit contract and vault registry deployed on each chain | Platform | Open | Vault delays return to the one-hour minimum automatically off test networks. |
| E3 | A new SecureX chain with its own chain ID (not 90210), fresh secrets, no test data | Platform | Open | |
| E4 | Confirm every test shortcut is refused on the new chain: test money, simulated deposits and transfers, test USDC, "create a Stellar test account" | Platform | Open | They are gated on chain ID 90210. |
| E5 | Hot wallet caps and refill thresholds set for real amounts; vaults funded | SettlX + platform | Open | |
| E6 | Cost of per-deposit receiving addresses on Ethereum: each one is topped up with gas to forward the money | Platform | Open | Free on Sepolia, real ETH on mainnet. Set a minimum deposit, or favour cheaper EVM chains. |
| E7 | Lender wallet funding and limits: how SettlX's own capital reaches it, a ceiling per loan and in total, who approves a refill | SettlX + platform | Open | `loanMaxPct` (80%) and `loanMaxTermDays` (365) are settings; a short lender wallet refuses funding (`LOAN_LENDER_SHORT`) and is audited. On the devnet it is funded with test money (`POST /v1/admin/lending/devnet-fund`, chain 90210 only). |

## F. Product work still open

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| F1 | Cash into and out of company accounts | Platform | Waiting | On the bank's API (A7). |
| F2 | Record who paid each deposit | Platform | In progress | Separate session; its migration must be 0037 or later (0033 is KYB, 0034, 0035 and 0036 platform modes). |
| F3 | Emails reaching inboxes, not spam: SPF, DKIM and DMARC on the sending domain | Platform | Open | |
| F4 | Inspections ordered through Outspection, carried by SettlX's operator; fees charged from the guaranty fund | Platform | Done | An API integration with Outspection is open. |
| F5 | Back-to-back deals: trader status, a private purchase deal linked to the sale, the supplier's share of each released tranche paid by the escrow to SettlX for the supplier, a 1% back-to-back fee | Platform | Done | Built and run end to end on the devnet (`src/e2e-b2b.ts`, passing on the new escrow on 2026-11-26). The contract-level split release (B6) is done: the escrow's rider replaced the split at collection. |
| F6 | Deal loans from SettlX's lender wallet: the operator's offer, paid in at funding, repaid first from the deal's returns, by hand or by deposit | Platform | Done | Crypto deals only: fiat loans are out of scope. Built on the devnet, with an end-to-end script (`src/e2e-loans.ts`). Counsel A10, key D9, funding E7. |
| F7 | A bound on the platform-log scan that looks for a loan's `LOAN_DISBURSED` (`DealRepository.platformAuditHas`) | Platform | Open | It decrypts every platform-level event of that type on each call: fine on the devnet, slow once the log is large. |
| F8 | Loan edge cases left open by the final review, each safe today and to settle before real money | Platform | Open | (1) A resent or FAILED loan transfer sends the whole principal even when less is now missing: the surplus comes back through automatic repayment. (2) A lowered principal stays lowered when the lender wallet is short. (3) The approval checks the lender wallet against the full principal, so it can refuse a funding that would have passed. (4) A buyer-part transfer written down but never broadcast blocks funding (502) until its nonce is used, with no resend at the recorded nonce. (5) A delivered loan on a deal that never funds keeps charging interest until the deal's returns repay it: a policy decision. (6) The public reserve counts the principal of loans never delivered. (7) An OVERDUE loan that is sent again goes back to DISBURSED with no audit line for the new due date. (8) Any failure while reading the lender key setup turns lending off under a message that blames the key. (9) After a refused funding on a secure deal (the buyer's balance dropped), a retry hits `DEAL_FUND_MISMATCH` unless the buyer refills the deal address, and SettlX settles it by hand: the runbook should say so. |
| F9 | `activateDeal` gives the funding claim back when on-chain activation fails after the escrow already pulled the money | Platform | Open | A retry then refuses the permit, and a public buyer would be asked to deposit the whole amount again. No money moves twice. It predates loans. |
| F10 | Invitation email live through Resend: the sending domain verified in Resend with SPF and DKIM, DMARC published (F3), `MAIL_FROM` on that domain | SettlX + platform | Open | Until then the devnet runs `MAIL_TRANSPORT=capture` and nothing is delivered; with neither a key nor capture the engine queues and waits. Sender assumed `SettlX <no-reply@settlx.co>`. |
| F11 | Confirm Resend's idempotency key on a retry, on the first live send | Platform | Open | The outbox sends its row id as `Idempotency-Key` on every attempt. Resend keeps a key 24 hours; if a retry after a refused send is answered with the cached failure, derive the key from the row id and the attempt. |
| F12 | An operator view of DEAD emails (given up after 8 attempts), and a way to send one again | Platform | Open | Today a DEAD row is only in `outbound_emails` and an `EMAIL_FAILED` event in the platform log (outbox id, kind, attempts, the error without the address). The inviter can resend, which queues a new email. A DEAD row keeps its sealed address and bodies. |
| F13 | Contact names are no longer unique (migration 0043 replaced the unique index on `contacts.name_bidx` with a plain one), so two invitees may bear the same name | Platform | Done | The operator's create-person route and the `create-account` CLI refuse an ambiguous name and link by user id; the seed scripts skip invitees. Any new tool must look a contact up by user id, not by name. |

## G. Chains to bridge

The SecureX token is backed 1:1 by USDC, so what decides the work for a chain is
whether Circle issues USDC on it natively (checked against Circle's list of USDC
contracts, October 2026), then whether it runs the EVM.

### G1. EVM chains with native USDC: one generic EVM rail, then configuration

Built once: the Sepolia rail turned into a generic EVM rail driven by a chain
registry (chain ID, RPC endpoints, USDC address, confirmations, block time,
explorer), the wallet asking to switch or add the network, explorer links per
chain. Then each chain is a registry entry plus a deployment of the deposit
contract and vault registry, a funded gas wallet, and its vaults.

| # | Chain | USDC | Status | Notes |
|---|---|---|---|---|
| G1.0 | Generic EVM rail and chain registry | | Done | Built 2026-11-13 on testnets: one generic EVM rail driven by a chain registry (`packages/shared/src/evm-chains.ts`: chain ID, confirmations, block time, explorer; each chain's RPC and USDC address set in the environment, the token's decimals read from it); a mainnet chain is a registry entry, a deployment and its vaults. Unlocks every chain below, and BNB, Metis and Robinhood (G3). |
| G1.1 | Ethereum | Native | Open | Built on Sepolia today. Gas is costly: see E6. |
| G1.2 | Base | Native | Open | |
| G1.3 | Arbitrum | Native | Open | |
| G1.4 | OP Mainnet | Native | Open | |
| G1.5 | Polygon PoS | Native | Open | |
| G1.6 | Avalanche C-Chain | Native | Open | |
| G1.7 | Arc (Circle) | Native | Open | USDC is the gas token: receiving addresses are topped up in USDC, not a second coin. Validators are permissioned. |
| G1.8 | Monad | Native | Open | |
| G1.9 | Sonic | Native | Open | |
| G1.10 | Injective (its EVM) | Native | Open | |
| G1.11 | Cronos | Native | Open | |
| G1.12 | Plasma | Native | Open | A stablecoin chain built mostly around USDT; USDC is there too. |
| G1.13 | World Chain | Native | Open | |

### G2. Chains outside the EVM with native USDC: one rail each

Each needs its own deposit detection, its own 2-of-3 vaults (the chain's native
multisig or an audited program) and its own payout code, and its own audit (B1).

| # | Chain | USDC | Status | Notes |
|---|---|---|---|---|
| G2.1 | Stellar | Native | In progress | Built on testnet; mainnet is configuration plus vaults. |
| G2.2 | Solana | Native | Open | SPL token; vaults on an audited multisig program. |
| G2.3 | Sui | Native | Open | Move; native multisig accounts. |
| G2.4 | Aptos | Native | Open | Move; native multisig accounts. |
| G2.5 | Algorand | Native | Open | A receiving account must opt in to USDC first, as a Stellar account needs a trustline. Native multisig. |
| G2.6 | Hedera | Native | Open | USDC is a Hedera token, not an ERC-20, though Hedera runs EVM contracts: accounts must be associated with it first. Native threshold keys. |
| G2.7 | NEAR | Native | Open | A receiving account must be registered with the USDC contract (a small storage deposit). |

### G3. Chains whose dollar is not Circle's USDC: decided, included

Decided 2026-10-28: these are bridged like the others. Each chain's vaults hold
that chain's dollar, SecureX mints 1:1 on the way in and burns on the way out,
nothing moves between chains. What this accepts: a SecureX token is no longer
backed by USDC alone but by each chain's dollar, and an account can come in with
one dollar and go out with another (in with USDT on Tron, out with USDC on Base)
at 1:1. The bridge map should show the backing per issuer.

| # | Chain | Dollar held | Status | Notes |
|---|---|---|---|---|
| G3.1 | BNB Chain | Binance-Peg USDC | Open | EVM: a G1 entry. It has 18 decimals, not 6, which the generic rail must handle. |
| G3.2 | Metis | Bridged USDC | Open | EVM: a G1 entry. |
| G3.3 | Robinhood Chain | USDG (Paxos) | Open | EVM: a G1 entry. USDC sent there arrives as USDG. |
| G3.4 | Tron | USDT | Open | Its own rail: contracts port from Solidity, but addresses and tooling are Tron's. Counsel to look at Tron flows for screening (C, A2). |
| G3.5 | Backing per issuer on the bridge map, and a limit per issuer if wanted | Platform | Open | So the share of SecureX money behind each dollar is always visible. |

### The principle, on every chain

Each chain has its own 2-of-3 vaults holding what was deposited on that chain,
and SecureX mints on the way in and burns on the way out. USDC is never moved
between chains by SettlX. A withdrawal to a chain is therefore limited to what
that chain's vaults hold, which the Retrait tab already shows per chain and
uses to propose a split.

## H. Bitcoin rail

Design `docs/superpowers/specs/2026-11-27-bitcoin-rail-design.md`, plan
`docs/superpowers/plans/2026-11-27-bitcoin-rail.md`, code
`services/deal-engine/src/rails/bitcoin/`, runbook `docs/runbooks/bitcoin-rail.md`. On
2026-12-22 the rail, public deals in BTC with their web screens, and the regtest end to
end are built and reviewed on the branch `bitcoin-rail`, deployed nowhere. Phase A only: a
treasury hot wallet, test networks only; customers reach it through a public deal in BTC.
Every row below blocks Bitcoin on mainnet. The statements come from the code and from the
branch's task reviews; one marked *unverified* has not been checked against a live
node or a network.

### Custody, the switch and the networks

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| H1 | Custody, Phase A: a treasury hot wallet. One key (`RAILS_BITCOIN_TREASURY_KEY`) held by the engine receives every sweep of the deposit addresses and pays every withdrawal; the deposit addresses derive from one seed (`RAILS_BITCOIN_DEPOSIT_SEED`) | Platform | Done | Built and reviewed, for test networks only. `atRisk` is the whole treasury: the reserve report and the rails map say `protected: false`, carry a `note`, `vaults: []`, and an `atRisk` equal to `held`. No vault, no delay, no second key: not safe for real money. |
| H2 | Custody, Phase B: Taproot two-of-three vaults (the server, the co-signer, a cold key) with a timelocked spend path; the co-signer's Bitcoin signer; listed destinations; the reserve driver's propose, wait, execute and cancel cycle for Bitcoin; the monitor's paging for Bitcoin | Platform + auditor | Open | None of it is built, and its plan is not written (design, *Custody*; plan, *After this plan*). The Bitcoin rail is a report, not a `ReserveDriver`: it feeds neither `reservesPass` nor the vault planning. The largest part of the work, and on the path to any mainnet use. The Bitcoin passes' alerts go to the engine's error log; nothing pages on them (D4). |
| H3 | The mainnet switch | Platform | Open | `MAINNET_ENABLED = false` in `rails/bitcoin/config.ts`: with `RAILS_BITCOIN_NETWORK=bitcoin` the config throws before any secret is read, and the engine stops at boot, naming the variable. Already coded behind the switch and tested with it injected on: https-only Esplora URLs, and a required treasury ceiling (H4). Turning it on is a code change, to be made only once H2, H8, H9 and H11 are closed. |
| H4 | The treasury ceiling for mainnet: choose `RAILS_BITCOIN_MAX_TREASURY` (satoshis) | SettlX + platform | Open | The code requires it on mainnet and lets a test network run without one. A deposit that would take the platform's holding over it is HELD, not minted, and retried each pass. The holding counted is the treasury's outputs (confirmed or not) plus what is minted and not yet in a CONFIRMED sweep, so while a sweep is in flight a deposit can be HELD when it would fit. The figure is a decision not yet taken. |
| H5 | Confirmations per network | SettlX + platform | Open | Defaults 1 on regtest, 2 on testnet, 6 on mainnet (`DEFAULT_CONFIRMATIONS`), overridable by `RAILS_BITCOIN_CONFIRMATIONS` (1 to 10000); an open question in the design (D6). A reorg is never reversed automatically: a credited deposit that leaves the best chain is `REORGED_AFTER_CREDIT` and a confirmed payout that does is `REORGED_AFTER_PAY`, each alerted, nothing burned, minted or paid again. The loss is the platform's, so the mainnet figure is set together with the ceiling (H4). |
| H6 | Genesis hashes, and which networks exist | Platform | Open | `packages/shared/src/bitcoin.ts` pins `bitcoin`, `bitcoin-testnet` (the classic testnet) and `bitcoin-regtest` with their genesis hashes; every pass asks each Esplora URL for `/block-height/0` and uses only those that answer the pinned hash (none left: nothing is credited, swept or paid). The hashes are the well-known constants entered by hand and compared with them, **unverified** against a running node: the first regtest run must compare `getblockhash 0` and an Esplora's `/block-height/0` with them. `testnet4` and `signet` are not registered: add them when the network Bitcredit's sandbox runs is confirmed (H16). |
| H7 | Explorer trust | Platform | Open | The rail reads the chain only through the Esplora URLs it is given (`RAILS_BITCOIN_ESPLORA_URLS`), tried in order with the first usable answer taken; it has no node of its own. The genesis check proves a backend serves the right chain, not that it tells the truth: a hostile or compromised backend on the right chain could report a payment or a depth that is not real, and a deposit would be minted on it, bounded only by the ceiling (H4). In place: a pass whose tip is below the last pass's decides nothing; a payment is un-pended only when the address history and the transaction lookup agree; outputs are matched by script, not by the explorer's address string; a payment is abandoned only when every backend answers and none knows it. Not in place: the best chain's block hash for a height is read from one backend (checking it on every backend, as the abandon does for a transaction, is parked, H30), credits are not cross-checked across backends, and no node of our own runs. To decide before mainnet: our own node, or two independent backends that must agree. |
| H8 | External audit of the Bitcoin rail, added to B2's scope: the deposit derivation (BIP-86 Taproot with the versioned HKDF index encoding, which must never change once an address exists, and its collision retry), the signing of sweeps and payments, the sweep and payment state machines with their crash windows, the double-pay defences (the payment record is written before any broadcast; `findPayment` throws while a payment may still confirm), the reorg policy, the operator routes | Auditor | Open | Tasks 1 to 6 each went through review rounds, and none is an external review. The Phase B vaults, when built, need their own audit, as B1 does for the other chains. |
| H9 | Legal: a Bitcoin custody licence (the treasury and the seed are custody of client bitcoin); the Travel Rule on Bitcoin deposits and withdrawals (A2); whether a state fund may hold Bitcoin | Counsel | Open | From the design's open questions. A1 covers client money in general. |
| H10 | Secrets and the mBTC mirror's admin | Platform | Open | The seed and the treasury key are read through the platform secrets provider (`PLATFORM_SECRETS`, so a file or command provider resolves them): D5 covers moving them out of `.env`. Whoever holds the seed can spend every deposit address; losing it loses the means to sweep the deposits. The mBTC token (`npm run btc:token`: 6 decimals, the Issuer its only minter) takes its admin from `SECUREX_TOKEN_ADMIN_KEY` off the devnet, a cold key as in D8 (the registrar key stands in only on chain 90210). Its address is recorded in `SECUREX_BTC_TOKEN` and an audit row `BTC_MIRROR_DEPLOYED`: the guard against a second mirror checks the env value only; the rail stays off with a value that is not an address, equals `SECUREX_TOKEN`, does not carry 6 decimals or that the Issuer cannot mint; its symbol is not checked. |
| H11 | Passkey step-up on the operator abandon routes | Platform | Built, not deployed | The three routes (`API specification`, *Company SecureX account*: abandon a sweep, an unsigned payment, a conflicted payment) take `requireSettlx` and a passkey step-up bound to the sweep or the withdrawal, and the web client can answer it (`api.ts`). The buttons wait for the web (H14). They change records only and never mint, burn or credit. |
| H12 | The Bitcoin rail's SQL verified on a real Postgres | Platform | Done | Done 2026-11-27 (commit 0866db0): all 45 migrations (0000 to 0044) applied to a scratch `postgres:16`, and the Bitcoin stores and the ledger's Bitcoin exclusion run by `store.pg.int.test.ts`, 37 opt-in tests (`RAILS_BTC_PG_IT=1` and `DATABASE_URL`, local hosts only), passed twice; no defect found in the Bitcoin migration (then 0044, now 0045), `schema.ts`, `store.ts` or the repository. The one corner not tested: two payment plans claiming shared outputs in opposite order could deadlock (Postgres 40P01) instead of answering `claimed`; it cannot happen under the pass lock, and if plans ever ran outside it the claim inserts should be sorted by (txid, vout). Only Postgres 16 was used (the devnet's version was not checked), and the advisory-lock wiring was not exercised there. Re-run the suite before deploying any change to these tables. |
| H13 | What of Bitcoin customers reach | Platform | Built, not deployed | A public deal in BTC and nothing else: it is offered while the rail runs, funded by a Bitcoin deposit and paid out to Bitcoin wallets (H17 to H21). `availableRails()` still lists USD rails only, so no account, loan, back-to-back or secure route offers Bitcoin (H20, H22 to H25). |
| H14 | The web app (Task 7) | Platform | Built, not deployed | Public BTC deals are created, funded and followed (H21); operators see the treasury, the open sweep, the payouts sent and not confirmed, the bitcoin that came and is not credited, and the three abandons on the rows the engine would accept them on (H11). Every Bitcoin amount is shown in BTC. Open: `GET /v1/account/withdrawals/latest` treats any non-EVM network as Stellar; no Bitcoin account row can exist (H23). |
| H15 | The rest of Task 8: the regtest end to end, then a devnet run | Platform | Open | The regtest end to end is done (`rails/e2e-bitcoin.ts`, `services/deal-engine/e2e/README.md`): a deposit minted and swept, a BTC deal paid out in two milestones beside a USD deal, a part-funded deal cancelled, reorgs before and after the credit and after a payout, the engine killed around a broadcast, the explorer lost in the middle of a pass; each ends with everything minted backed. It does not run a fee bump or the operator abandons (unit tests only). Still to do, the devnet run, which follows the usual release steps (`docs/runbooks/bitcoin-rail.md`: backup, dependencies installed and migrations 0045 to 0047 applied by the deploy script, `npm run btc:token`, `SECUREX_BTC_TOKEN` and `RAILS_BITCOIN_*` set, a float sent to the treasury, web built with `SETTLX_BASE=app` and with `VITE_SECUREX_PQ_VERIFIER` equal to the engine's `SECUREX_PQ_VERIFIER`, without which the published app signs no hybrid deal, USD included: check that the built files contain the address). |
| H16 | The test network: which network Bitcredit's sandbox runs, and whether it has a public sandbox mint | SettlX | Waiting | Open questions in the design (D3). The engine runs on `bitcoin-testnet` or `bitcoin-regtest` until then. After this plan, not started: a Bitcredit spike (their eBills library on their testnet, a quote, an inspection report's hash on a bill) and financing by assignment (a release that pays a financier through the escrow's rider). |

### Still to build or to run before mainnet (final review, 2026-12-22)

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| H33 | Consolidation of the treasury | Platform | Open | Every sweep and every change is an output of its own, and nothing joins them. A payout that needs many is paid with a bounded sum of the platform's (`RAILS_BITCOIN_MAX_PLATFORM_FEE`), and is not started beyond it; past 500 outputs an electrs with its default limit no longer lists the address and the rail stops, raised. Until it exists an operator does it by hand (runbook, *Too many small outputs*). |
| H34 | The Bitcoin passes in a loop of their own | Platform | Open | The rails run one after the other in one pass. An explorer that hangs costs about 10 seconds a URL, and is asked again by the public payout pass: seen end to end, a USD payout took 44 seconds instead of 3 with passes every 2 seconds. It delays the others and does not stop them. |
| H35 | A way for operators to settle a payment that is not credited | Platform | Open | Bitcoin that came too late (`EXPIRED_INTENT`) or in too small an amount (`DUST`) is listed to the operators and shown to the buyer, and nothing in the engine sends it back or credits it. Sending it back takes the deposit's derived key, by hand. |
| H36 | More than one engine | Platform | Open | One engine only. The Bitcoin pass takes a Postgres advisory lock, but the public payouts, the hot wallet's nonce and the alarms' rate limits are kept in the process: two engines would collide on them. Neither would the second take over from the first by itself. |
| H37 | What only unit tests have run | Platform | Open | The replacement by fee, the three operator abandons, a sweep jammed by a credited deposit that was double-spent, the treasury ceiling (`HELD`), and an alarm reaching a person. Run each on regtest, then on the test network, before mainnet. |

### BTC as a deal and account currency (proposed, not scheduled)

Outline: `docs/superpowers/plans/2026-11-27-bitcoin-rail-btc-currency-followup.md`.
Nine tasks, sizes S, M and L. The minimum for a public BTC deal driven through the
API is H17 to H20; one a customer can open from the web also needs H21. H19 is the
risky one.

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| H17 | 6b-1: deal creation accepts `currency: 'BTC'` for a public crypto deal; the rail lists come by currency (`railAdaptersOf`); `dealTokenOf` resolves BTC to `SECUREX_BTC_TOKEN` | Platform | Built, not deployed | `modes.ts checkCreate`, `modes-guards.ts`, `rails/runtime.ts dealRails`, `fiat/banks.ts dealTokenOf`. An amount in BTC has up to 6 decimals: migration 0046 takes the two-decimal scale off `deals.total_amount`. |
| H18 | 6b-2: stamped-wallet validation for Bitcoin addresses | Platform | Built, not deployed | A refund or payout wallet is checked for its network, and refused when it is the treasury or one of our deposit addresses (`modes.ts`, `refuseWalletCannotReceive`). |
| H19 | 6b-3: token-aware public payouts, hot-wallet sums, the eraser and the overviews | Platform | Built, not deployed | Collection and payout work in the deal's own token; the hot-wallet and reserve sums, the overviews and the map keep mBTC apart from USD (`Technical Architecture`, *A public deal in BTC*). Open: an amount no check can foresee (a buyer who sends a few satoshis too many or too few, or fees that rise for good) stays held, shown to the party and raised every hour. The SQL is run by `deal.repository.btc.pg.int.test.ts`, opt-in. |
| H20 | 6b-4: BTC refused in loans, back-to-back, inspection fee charges and guaranty-fund top-ups | Platform | Built, not deployed | `409 CURRENCY_NOT_SUPPORTED`. A BTC deal's guaranty fund, less the platform fee, must also be payable back to the buyer (`BTC_AMOUNT_TOO_SMALL` at creation). |
| H21 | 6b-5: web for public BTC deals | Platform | Built, not deployed | Creation, acceptance, the deposit with its BIP-21 request, progress and payouts, in five languages. |
| H22 | 6b-6: a per-currency account ledger and migration 0045 | Platform | Open | Size M. `account_entries.currency` exists (default `'USDC'`) and nothing reads it: `balanceOf`, `totalBalances`, `debitWithin` and `entriesOf` sum every row. |
| H23 | 6b-7: account BTC deposits and withdrawals, finalise and returns | Platform | Open | Size L. Replaces the Bitcoin exclusion in `uncreditedAccountDeposits` with a currency-aware credit; `ensureIssuerApproval` on mBTC for account burns; funding a deal from the account per currency (`accounts/deal-fund.ts`); `returns.ts` makes the real return in mBTC instead of refusing; the credit-back of a refused never-burned account withdrawal (`failedUnburnedAccountWithdrawals`) goes to the BTC ledger instead of staying FAILED. |
| H24 | 6b-8: per-currency hot-wallet and map checks | Platform | Open | Size S. `hotWalletAgainstAccounts` compares mBTC hot balance with BTC entries; `/v1/account` answers `balances` per currency. |
| H25 | 6b-9: web for BTC accounts | Platform | Open | Size M. |

### Limits in the code

| Limit | Value | Where |
|---|---|---|
| Engine pass | every 15 seconds, one at a time | `RAILS_EVERY_MS`, `rails/runtime.ts` |
| Confirmations N | 1 regtest, 2 testnet, 6 mainnet; 1 to 10000 | `config.ts` |
| Addresses read each pass | those opened in the last 30 days, and any with a payment not final; older ones round-robin, 20 a pass, up to 365 days (30 plus 335) | `BITCOIN_CREDIT_WINDOW_DAYS`, `BITCOIN_LAPSED_READS_PER_PASS`, `deposits.ts`; `BITCOIN_LAPSED_WATCH_DAYS`, `store.ts` |
| Read budget of one pass | 150 Esplora reads or 5 seconds, then reading stops and resumes first at the unread addresses | `BITCOIN_PASS_BUDGET`, `deposits.ts` |
| Unreadable addresses | at most 10 whose last attempt failed are retried per pass; alerted after 4 attempts in a row | `BITCOIN_FAILED_RETRIES_PER_PASS`, `READ_FAILURES_BEFORE_ALERT` |
| A mint that keeps failing | alerted after 3 passes in a row | `MINT_FAILURES_BEFORE_ALERT` |
| Re-check of credited payments, confirmed payouts and confirmed sweeps | within 2 x N blocks of the tip | `RECHECK_MULTIPLE` |
| Address history | 25 transactions a page, 40 pages: an address with more than 1000 confirmed transactions cannot be read (logged, alerted) | `esplora.ts` |
| Esplora call | 10 seconds timeout; next URL on error, timeout, 5xx, 429, 408 or a malformed body; a hex above 400000 bytes is refused before any request | `esplora.ts` |
| Deposit address draws | up to 8 attempts past a taken address or index, then a refusal | `MAX_ADDRESS_ATTEMPTS`, `open-deposit.ts` |
| Alerts | the same alarm at most once per 15 minutes, in memory (a restart may repeat one) | `ALERT_MIN_INTERVAL_MS`, `alarms.ts` |
| Sweep | fee rate for 6 blocks, at least 1 sat/vB, postponed above 100 sat/vB; at most 200 inputs; an output worth no more than 58 vB at the rate is dust, and a sweep whose output would be under 330 sat is not built; one open sweep per network | `sweep.ts`, index `bitcoin_sweeps_one_open` |
| Unswept deposit | a credited deposit worth sweeping and still unswept after 24 hours is alerted, 20 a pass at most | `UNSWEPT_ALERT_AFTER_MS`, `STALE_PER_PASS` |
| Withdrawal quote | miner fee at the 3-block estimate (or the nearest slower), times 150%, assuming 2 inputs, rounded up to a mirror unit; refused above 100 sat/vB | `payments.ts` |
| Withdrawal payment | at most 20 inputs, only treasury outputs N deep; the payee gets exactly the row's `net` x 100 sat; dust floors 546 (P2PKH), 540 (P2SH), 294 (P2WPKH), 330 (P2WSH, P2TR) | `payments.ts` |
| Miner fee above a payout's quote, paid by the platform | at most 2000 sat a payout unless set, never above 100000; only for a payout that needs more treasury outputs than its quote covers; beyond it the payout is not started | `RAILS_BITCOIN_MAX_PLATFORM_FEE`, `payments.ts` |
| A step of the pass that keeps failing | alerted after 3 passes in a row | `STEP_FAILURES_BEFORE_ALERT`, `alarms.ts` |
| A rail kept off by its checks | asked again every minute, said every 15 | `RECHECK_EVERY_MS`, `boot.ts` |
| Fee replacement (RBF) | after 30 minutes unconfirmed, at most 5 replacements, never above the quoted fee; each adds at least 1 sat/vB on its own size; unconfirmed 3 hours after planning is alerted | `REPLACE_AFTER_MS`, `MAX_REPLACEMENTS`, `INCREMENTAL_RELAY_FEE_RATE`, `STALLED_ALERT_AFTER_MS` |
| Fees | 0.2% in each direction, on the mirror amount (`DEPOSIT_FEE_BPS`, `WITHDRAW_FEE_BPS`); the miner fee is the quote above | `rails/fees.ts` |
| A payment's credit window | a payment first seen within 30 days of its deposit's opening is credited however late it is buried | `BITCOIN_CREDIT_WINDOW_DAYS` |

### Parked review findings and carry-forwards

Each is open, safe as built, and listed so it is not lost. They come from the
branch's task reviews; none blocks the testnet phase.

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| H26 | Rail interface leftovers (Task 1) | Platform | Open | The payout-error regexes live in three places (`withdrawals.ts`, `stellar-adapter.ts`, `evm-adapter.ts`); `evm-adapter` imports `BAD_ADDRESS` from `stellar-adapter`; adapters register as a side effect of importing `rail-of.ts`, so a module importing `railFor` from `./rail` alone sees an empty registry; `assetCode()` on an unconfigured Stellar rail answers USDC instead of throwing; `parseWithdrawal` depends on `modes.ts isEvmChain`; `Network` is effectively `string`; the deal-deposit 502 path is not unit-tested. `modes.ts` and `public-payouts.ts` still branch on `stellar-` (H18). |
| H27 | The BTC mirror and the configuration (Tasks 2 and 3) | Platform | Open | `BTC.mirrorDecimals` is a literal 6, not derived from `MIRROR_DECIMALS`; the Bitcoin network name check is case-sensitive and not tied to the registry; `deployBtcMirror`'s verification throws are covered only by the opt-in integration test; `BitcoinRailConfig` would print the seed and key if serialised (a `toJSON` redaction is optional); an upper-case `HTTPS://` URL is refused on mainnet (harmless); the `@scure` packages are ESM-only, so a plain `node dist` (CJS) deploy relies on `require(esm)` (the repo runs under `tsx`); no multibyte id and no attempt above 2^32 in the derivation tests. |
| H28 | The Esplora client (Task 3) | Platform | Open | A base URL keeps its query and fragment, which breaks URL joining; a 401, 403 or 404 stops the fallback, and `tx()` answers null on the first backend's 404 (the payment abandon asks every backend, the deposit pass does not); response bodies are read whole (`res.text()`, no size cap); `addressTxs` pages can mix backends mid-walk and an unconfirmed first page is capped at 50 by Esplora, so its doc overclaims. |
| H29 | The deposit pass and the sweep (Task 4) | Platform | Open | A crash between the Issuer's return and the `mint_tx` write leaves `mint_tx` null (harmless); the ceiling double-counts a broadcast, unconfirmed sweep (conservative); a stall on a shorter but heavier testnet reorg is logged as a stall, not a reorg; the `tapInternalKey` derivation is never zeroed; the budget log line is cosmetic; `STALE_PER_PASS` (20) applies to large rows only; the symbol is not checked at boot; an address whose script cannot be derived sorts first (costs no call); one test asserts nothing (`expect(b).toBeDefined()`); an address with more than 1000 transactions is never judged and a payment past 365 days is not seen by the engine (recoverable from the seed and stored attempt). Alarm state is in memory: a restart repeats a current alarm and resets the failure counts. |
| H30 | Payments (Task 5) | Platform | Open | A retried payment loses its old txids on re-plan from ABANDONED_CONFLICTED (keep them in a `dead` jsonb and watch them for a while: if the conflicting spender is reorged out deeper than N and an old version confirms, nothing would notice); the best chain's hash for a height is read from one backend (H7); the stall clock is not reset on re-plan; a PLANNED record left by a STUCK row raises no alarm and its claims lock treasury outputs until an operator abandons it; `abandonBitcoinSweep` treats an input whose funding transaction sits unconfirmed in a mempool as unspendable, so an abandoned sweep can later confirm and jam its successor, and its credits never get `sweep_tx` (document, or require the funding transaction unknown); an unknown payee type is retried, not refused (`dustLimitSats` throws; latent); `claimed()` loads every claim ever on each `spendable()` call; the miner fee has no column and is recovered from the row's `fee`; fee accounting after an older version confirms keeps the current version's `feeSats` and `changeSats` (*unverified* whether a later round fixed it); the "still known" abandon refusal is tested on a single-version record only; `payments.ts` is 983 lines (split the watch and the replacement). |
| H31 | The adapter, the routes and the reports (Task 6) | Platform | Open | The account withdrawal route computes its amounts after the debit; a repeat abandon is audited twice and a refusal is not audited; the Bitcoin capacity double-counts claimed outputs (the safe side); the reserve report counts the treasury only, so `covered` reads false between a mint and its sweep; the idempotent abandon-conflicted patch also accepts a BURNED row, so a stale press right after an operator's retry moves it back to STUCK (no money at risk: limit it to PAID, or 409 for BURNED); the return route asks for the step-up before the Bitcoin refusal; `railLimitsFor` reads `securex()!.sx` inside the per-rail read, so without SecureX the rails read unavailable; the reserves route's catch path calls `a.treasury()` and `a.railConfig()`, which could in theory throw again; a leftover `BTC` row in `fiat_currencies` could never be deleted (the route refuses `BTC`); the map's `securex.btc` amounts are formatted with the USD mirror's decimals (`f`), not mBTC's, which agree only because both are 6. |
| H32 | Interactions with older code, for when Bitcoin deposits are opened | Platform | Open | `deposit_intents.status` EXPIRED contradicts the contract written at `expireStaleDepositIntents` (a later payment is still credited): no caller today, but if it is wired, Bitcoin payments after day 7 would be flagged. |
