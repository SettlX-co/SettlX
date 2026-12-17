# Mainnet Readiness

What has to be true before SettlX moves real money. One line per item, with who
moves it and where it stands. Update the status in place as things close.

Status: **Open** (not started), **In progress**, **Waiting** (on someone outside
SettlX), **Done**. Last reviewed 2026-11-26 (invite by email).

Sections A to C block mainnet outright. D to F are the work to get there.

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
