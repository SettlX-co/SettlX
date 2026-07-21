# SettlX

Trust infrastructure for global trade. Regulated, non-custodial escrow settling on
Stellar in USDC and EURC, with native 2-of-3 multisig release, physical-inspection
inputs, and a tamper-evident audit trail.

## Quick start (local)

Prerequisites: Node 20+, pnpm 9+, PostgreSQL 16, internet access (Stellar testnet).

```bash
# 1. Install
pnpm install

# 2. Create the database (psql, as a superuser)
#    CREATE DATABASE settlx;
#    CREATE USER settlx WITH PASSWORD 'settlx';
#    GRANT ALL PRIVILEGES ON DATABASE settlx TO settlx;
#    \c settlx
#    GRANT ALL ON SCHEMA public TO settlx;
#    ALTER SCHEMA public OWNER TO settlx;

# 3. Generate persistent Stellar testnet keys
pnpm --filter @settlx/settlement exec tsx src/keygen.ts
#    Copy the five S... secrets into services/deal-engine/.env

# 4. Apply migrations
pnpm --filter @settlx/deal-engine db:generate
pnpm --filter @settlx/deal-engine db:migrate

# 5. Build + test
pnpm build
pnpm test

# 6. Run the API
pnpm --filter @settlx/deal-engine exec tsx src/server.ts
```

Then run the demo script in `docs/03-api.md` to drive a deal from creation to an
on-chain `RELEASED` state with a verifiable explorer link.

## Run the end-to-end demo

This drives a full trade settlement: deal creation → compliance → on-chain 2-of-3
escrow → inspection → release → audit verification. It settles a real transaction on
the Stellar testnet and prints a clickable explorer link.

**1. Start the API** (in one terminal):

```bash
cd services/deal-engine
npx tsx src/server.ts        # listens on http://localhost:3000
```

**2. Run the demo** (in a second terminal):

Windows (PowerShell):
```powershell
.\scripts\demo.ps1
```

Mac / Linux (requires curl + jq):
```bash
./scripts/demo.sh
```

Override the API base URL with the `SETTLX_API` environment variable if needed.

**What you'll see:** the deal moves through each lifecycle state, the escrow is
provisioned as a native 2-of-3 multisig (SettlX, Banque Delubac, arbitration), the
release is co-signed and submitted on-chain, and the audit trail is verified
(`chain intact: true`, 11 events). The seller receives the **full invoice amount**;
the platform fee is borne by the buyer on top of the deal price (LC convention).

Click the printed `explorer` link to inspect the settlement transaction on
stellar.expert.

> The Stellar testnet resets periodically (next: 16 December 2026). After a reset,
> re-run `keygen.ts` and re-fund the escrow/seller accounts via Friendbot.

## .env (services/deal-engine/.env)

```
DATABASE_URL=postgres://settlx:settlx@localhost:5432/settlx
HORIZON_URL=https://horizon-testnet.stellar.org
ESCROW_SECRET=S...
SETTLX_SECRET=S...
DELUBAC_SECRET=S...
ARBITRATION_SECRET=S...
SELLER_SECRET=S...
```

> **Stellar testnet resets periodically** (next: 16 December 2026). After a reset,
> re-run keygen and re-fund the accounts.

> **Gotcha:** dotenv does not overwrite environment variables already set in your
> shell. If `.env` looks correct but values are wrong, open a fresh terminal.

## Docs

- `docs/01-architecture.md` — system architecture and diagrams
- `docs/02-state-machine.md` — deal lifecycle
- `docs/03-api.md` — HTTP API reference and demo script
- `docs/adr/` — architecture decision records
