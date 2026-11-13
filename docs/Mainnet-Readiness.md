# Mainnet Readiness

What has to be true before SettlX moves real money. One line per item, with who
moves it and where it stands. Update the status in place as things close.

Status: **Open** (not started), **In progress**, **Waiting** (on someone outside
SettlX), **Done**. Last reviewed 2026-10-28.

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

## B. Security

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| B1 | External audit of the contracts: SecureX `DealEscrow`, the bridge token and issuer, the reserve vault and vault registry, the deposit contract, the Soroban escrow | Auditor | Open | Book first: it takes the longest. |
| B2 | External review and penetration test of the engine and web app: accounts ledger, withdrawals and stuck payouts, bridge, auth, passkey step-up | Auditor | Open | |
| B3 | Re-check the August internal assessment: 14 High and 7 Medium findings are still marked open there; mark each fixed or not | Platform | Open | `docs/Security-Assessment-2026-08.md`. Much has changed since; nobody has re-checked. |
| B4 | Rotate the two original operator passwords in the database | Platform | Open | Outstanding per the assessment, §10.1. |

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
| D4 | Monitoring and alerts: engine, nodes, rails, and the bridge map checks (everything minted is backed, no stuck payouts, hot wallet equals accounts) | Platform | Open | |
| D5 | Secrets out of `.env` into a key management service or HSM: hot wallet key, compliance root key, deposit seed, JWT secret, column encryption keys | Platform | Open | |
| D6 | The 2-of-3 vault keys given to three separate holders, on hardware | SettlX | Open | |
| D7 | Incident runbook: pausing deposits and withdrawals, rotating a compromised key, handling stuck payouts | Platform | Open | |
| D8 | Each fiat mirror token's admin is a cold key, never the relay (registrar) key: its admin role can grant minting | Platform | Open | `npm run fiat:token` needs `SECUREX_TOKEN_ADMIN_KEY` off the devnet; the registrar key stands in only on chain ID 90210. |

## E. Moving to real networks

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| E1 | Mainnet networks in the code, per section G | Platform | Open | The code knows only `stellar-testnet` and `ethereum-sepolia`. |
| E2 | Deposit contract and vault registry deployed on each chain | Platform | Open | Vault delays return to the one-hour minimum automatically off test networks. |
| E3 | A new SecureX chain with its own chain ID (not 90210), fresh secrets, no test data | Platform | Open | |
| E4 | Confirm every test shortcut is refused on the new chain: test money, simulated deposits and transfers, test USDC, "create a Stellar test account" | Platform | Open | They are gated on chain ID 90210. |
| E5 | Hot wallet caps and refill thresholds set for real amounts; vaults funded | SettlX + platform | Open | |
| E6 | Cost of per-deposit receiving addresses on Ethereum: each one is topped up with gas to forward the money | Platform | Open | Free on Sepolia, real ETH on mainnet. Set a minimum deposit, or favour cheaper EVM chains. |

## F. Product work still open

| # | Item | Who | Status | Notes |
|---|---|---|---|---|
| F1 | Cash into and out of company accounts | Platform | Waiting | On the bank's API (A7). |
| F2 | Record who paid each deposit | Platform | In progress | Separate session; its migration must be 0037 or later (0033 is KYB, 0034, 0035 and 0036 platform modes). |
| F3 | Emails reaching inboxes, not spam: SPF, DKIM and DMARC on the sending domain | Platform | Open | |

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
| G1.0 | Generic EVM rail and chain registry | | Open | Unlocks every chain below, and BNB, Metis and Robinhood (G3). Token decimals per chain. |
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
