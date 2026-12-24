# SettlX

Trust infrastructure for global trade. A deal's money sits in a two-of-three escrow
between the buyer, the seller and SettlX, on SecureX, SettlX's private chain. Money
comes in and goes out on public chains, or through a partner bank for fiat. Inspection
reports are release conditions, and every step is written to a hash-chained audit trail.

**Status:** running on a devnet, with test money only. The contracts and the
post-quantum verifiers have had no external audit. What stands between this and real
money is listed, item by item, in [`docs/Mainnet-Readiness.md`](docs/Mainnet-Readiness.md).

## How a deal moves

1. **Two modes.** A *public* deal is paid straight to the wallet or bank account stamped
   on it. A *private* deal runs from balances companies keep with SettlX on SecureX.
2. **Money in.** Deposits on Stellar, Ethereum and other EVM test networks, or Bitcoin
   testnet, or a bank wire. Each is mirrored one for one by a token on SecureX: a USD
   mirror, one per fiat currency, and mBTC. Nothing is converted.
3. **Escrow.** Every movement out of it needs two signatures out of the buyer's, the
   seller's and SettlX's. SettlX alone cannot move it. Each party signs in the browser,
   with keys derived from a vault that only their passkey opens.
4. **Money out.** What the escrow releases is paid on the rail the money came from.

Deals created earlier on Stellar keep settling in their own Soroban escrow. The whole
design is in [`docs/Technical Architecture.md`](docs/Technical%20Architecture.md).

## Quantum resistance

A large enough quantum computer would break the public-key cryptography almost
everything uses today (ECDSA, ECIES, X25519). Two things follow: traffic and databases
copied now could be opened later, and signatures could be forged once such a machine
exists. SettlX answers with **hybrids**: a post-quantum algorithm is added to the
classical one and both must hold, so breaking either alone gains nothing.

| What | Protection | Where it runs |
|---|---|---|
| Traffic between browsers and SettlX | TLS key exchange X25519 + ML-KEM-768 (`X25519MLKEM768`), for every browser that offers it. An alert fires if the server stops negotiating it. | Devnet |
| Escrow signatures on SecureX | ECDSA **and** ML-DSA-65 (FIPS 204) over the same message, from the buyer, the seller and SettlX. The escrow records each party's post-quantum key when the deal is created and refuses an ECDSA signature alone. | Devnet, for deals created since 12 December 2026, whatever their currency |
| Key vault recovery shares | Each share is encrypted twice, with ECIES and with ML-KEM-768 (FIPS 203) + AES-256-GCM, to keys that do not derive from each other. A copy of the database plus a quantum computer opens none. | Devnet, for vaults created since 14 December 2026 |
| Data at rest, sessions, secrets | AES-256 and HMAC-SHA256, which quantum computers do not break at these sizes. Platform secrets live in OpenBao. | Devnet |

**What is not quantum-resistant**

- **The public chains.** Stellar, Ethereum and Bitcoin sign with classical curves, so the
  money held there does too: deposit addresses, vaults and the Bitcoin treasury. That
  changes when those networks do.
- **Passkeys.** WebAuthn authenticators sign with classical curves.
- **SecureX's own plumbing.** Transactions, validators and SettlX's operating keys are
  ECDSA, including the key that mints the mirror tokens. The hybrid check protects what
  leaves an escrow, not these.
- **What came before.** Deals and vaults created before the dates above keep the
  protection they were created with, and a deal stays ECDSA-only if one of its parties
  registered a key from an app too old to make a post-quantum one. Traffic from a browser too old to offer ML-KEM is
  protected by X25519 only.

**What to know before relying on it**

- The on-chain verifiers are third-party code with **no external audit**, and stay on the
  devnet until they have one.
- ML-KEM and ML-DSA rest on the same family of problems (module lattices), and research on
  attacks against it is active. That is why nothing here relies on them alone. The escrow
  picks the algorithm by a scheme number fixed in each deal, so another can be used for new
  deals; one built on hash functions only, SLH-DSA, is already registered beside ML-DSA.
- SettlX's own post-quantum seed must never be lost: open deals need it to sign. Its backup
  and replacement are in [`docs/runbooks/key-custody.md`](docs/runbooks/key-custody.md).

To check it yourself:

```bash
# the live site: "Negotiated TLS1.3 group: X25519MLKEM768" (needs OpenSSL 3.5 or later)
openssl s_client -connect secure.settlx.co:443 -groups X25519MLKEM768 </dev/null 2>/dev/null | grep Negotiated

# the signatures, the sealed recovery shares and the recovery code
cd packages/shared && npx jest pq share-kem recovery-code
```

More: [`docs/Key-Vault.md`](docs/Key-Vault.md) for the vault and its recovery,
`docs/Mainnet-Readiness.md` row B5 for what mainnet still needs. The escrow contract, its
verifiers, the measurements and the inventory of every cryptographic use are in the
private blockchain repository (`docs/Crypto-Inventory.md` there).

## Running it locally

You need Node 22 or later, pnpm 9 (through `corepack`), PostgreSQL 16, and the private
blockchain repository checked out **beside** this one, in a folder named
`private blockchain`: `@securex/core` is linked from it.

```bash
# 1. The shared cryptography, in the private blockchain repository
npm install && npx tsc -b packages/core

# 2. This repository
corepack pnpm install
corepack pnpm build

# 3. A database: postgres://settlx:settlx@localhost:5432/settlx
docker compose up -d

# 4. Settings: copy the example, then set at least DATABASE_URL and
#    JWT_SECRET (32 characters or more: openssl rand -hex 32)
cd services/deal-engine
cp .env.example .env

# 5. Create the tables, then ask what is missing or wrong in the settings
corepack pnpm db:migrate
corepack pnpm checkup

# 6. The API, on the PORT in .env
corepack pnpm dev
```

The web app, in another terminal: `VITE_API_BASE=http://localhost:4000 corepack pnpm --filter web dev`
(4000 is the port in `.env.example`; the address of the app must be in `ALLOWED_ORIGINS`).

Each rail, SecureX and each optional service turns on when its settings are present;
`.env.example` explains them all. dotenv does not overwrite variables already set in your
shell: if `.env` looks right and the values are wrong, open a new terminal.

## Tests

```bash
corepack pnpm test         # every package's unit tests
corepack pnpm typecheck
cd apps/web && npx tsc -b  # the web app: `tsc -p .` checks nothing there
```

End-to-end scripts drive a running engine through its real routes, one per product:
`services/deal-engine/src/e2e-*.ts`. The Bitcoin one runs entirely on your machine, on a
private Bitcoin network: [`services/deal-engine/e2e/README.md`](services/deal-engine/e2e/README.md).

## What is where

| Path | What |
|---|---|
| `apps/web` | The web app: buyers, sellers and operators (React, Vite) |
| `services/deal-engine` | The API and everything behind it: deals, rails, payouts, accounts, compliance (Fastify, PostgreSQL) |
| `services/securex` | The client for SecureX's contracts |
| `services/cosigner` | The second signer of the reserve vaults, run on its own machine |
| `services/settlement` | Stellar: accounts, assets and the Soroban escrow's client |
| `packages/shared` | Deal state machine, key vault, post-quantum signing and sealing |
| `contracts/` | Soroban contracts (Rust). SecureX's Solidity contracts are in the private blockchain repository |
| `ops/` | Deploying the engine, and OpenBao |

## Documents

- [`docs/Technical Architecture.md`](docs/Technical%20Architecture.md): the system, the escrows, the rails, what is built
- [`docs/deal-state-machine.md`](docs/deal-state-machine.md) and [`docs/domain-model.md`](docs/domain-model.md): a deal's life and its data
- [`docs/api-specification.md`](docs/api-specification.md): the HTTP API
- [`docs/How-SettlX-Is-Secured.md`](docs/How-SettlX-Is-Secured.md): security in plain language
- [`docs/Key-Vault.md`](docs/Key-Vault.md): how a user's keys are held and recovered
- [`docs/Mainnet-Readiness.md`](docs/Mainnet-Readiness.md): what is open before real money
- [`docs/runbooks/`](docs/runbooks/): key custody, reserve custody, the Bitcoin rail
