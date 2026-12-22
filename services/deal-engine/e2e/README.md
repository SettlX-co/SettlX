# The Bitcoin rail, end to end, on one machine

`src/rails/e2e-bitcoin.ts` runs the rail whole: a real `bitcoind` on regtest, a real Esplora API on it, the SecureX
contracts on a Hardhat node, a second Hardhat node standing in for Ethereum Sepolia (so a USD deal runs beside the
Bitcoin ones), and the engine of this working copy, driven through its routes. Everything listens on 127.0.0.1 and
nothing leaves the machine: no testnet, no real key. The sanctions lists are local files of invented names.

## Before the first run

- Docker, with `bitcoin/bitcoin:28.1` and `mempool/electrs:v3.2.0` pulled.
- The contracts repository, installed and compiled (`npx hardhat compile`): `PRIVATE_BLOCKCHAIN_DIR`, by default
  `private blockchain` beside this repository.
- A Postgres where databases can be created and dropped: `E2E_PG_URL`. Each run makes one, `btc_e2e_<time>`, and drops it.

## Running it

```
npm run e2e:bitcoin -- up              # what is kept between runs: bitcoind, the explorer, the SecureX node
npm run e2e:bitcoin                    # every scenario; brings the above up if it is not
npm run e2e:bitcoin -- crash reorg     # those only
npm run e2e:bitcoin -- down            # remove the two containers (the SecureX node stays)
```

Exit code 0 only if every check passed. Every check prints a line that says what it proves; the engine's own log is the
file named at the start.

| Scenario | What it runs |
|---|---|
| `deposit` | A deposit seen in the mempool and not minted, credited at one confirmation, minted once in mBTC, swept, then returned |
| `deal` | A public BTC deal released in two milestones, each paid on Bitcoin net of the stated fees, the rest of the fund returned; a USD deal in the same database does not move, then finishes on its own rail |
| `cancel` | A part-funded deal cancelled, its deposit returned |
| `reorg` | `invalidateblock` before the credit (mined again; or double-spent and dropped), after it, and after a payout confirmed; at two confirmations |
| `crash` | The engine killed with a payout signed and not sent, then with one sent and not recorded: one payment each time |
| `explorer` | The Esplora API frozen in the middle of a pass, then refusing connections: the USD rail goes on paying; back up, the Bitcoin payouts go out |
| `outputs` | The treasury split into many small outputs: a payout its quote does not cover is paid with the platform's allowance, the seller's net unchanged; with an allowance too small it is not started and nothing of it is burned, and it is paid once a larger output comes |
| `closing` | A deposit opened before its deal is called off keeps the buyer's address open, and what comes is returned; one opened as the address closes is refused |
| `hybrid` | A BTC deal signed with ECDSA and ML-DSA-65; the verifier is deployed and registered on the SecureX node the first time |

Each ends by closing the books: every payout paid, every payment and sweep confirmed, each deposit minted once, the
treasury's coins in the node's own UTXO set equal to what was swept less what was paid, every mBTC backed by them, and the
engine's map and reserve report saying the same.

## Good to know

- Blocks are mined on demand, and waits poll for what they wait for. On a busy machine `E2E_PATIENCE=4` makes every one of
  them four times as long.
- The engine reaches the explorer through a door in the script (`Door`), which only ever holds, drops or refuses a
  request. That is how it is stopped exactly between signing and broadcasting.
- The RPC password of the running `bitcoind` is in `E2E_BTC_DIR`. If that directory is lost, `down` then `up`.
- The chain is kept in the containers' memory and grows from run to run; `down` then `up` starts an empty one.
- The engine runs with `RAILS_EVERY_MS=2000`, mail captured and the PEP collection off; `reorg` restarts it with
  `RAILS_BITCOIN_CONFIRMATIONS=2`. No guard or limit of it is changed.

| Variable | Default |
|---|---|
| `E2E_PG_URL` | required |
| `PRIVATE_BLOCKCHAIN_DIR` | `../private blockchain`, from the repository |
| `E2E_BTC_DIR` | `settlx-btc-e2e` in the temporary directory: generated secrets and logs |
| `E2E_SECUREX_ADDRESSES` | `securex.json` in it: `token`, `escrow`, `issuer` of a SecureX node already running (chain id 90211) |
| `E2E_ENGINE_PORT`, `E2E_SECUREX_PORT`, `E2E_ORIGIN_PORT` | 4701, 8701, 8702 |
| `BTC_REGTEST_RPC_PORT`, `BTC_REGTEST_ESPLORA_PORT`, `E2E_BTC_DOOR_PORT` | 4711, 4712, 4713 |
| `E2E_KEEP_DB=1` | keep the run's database |
