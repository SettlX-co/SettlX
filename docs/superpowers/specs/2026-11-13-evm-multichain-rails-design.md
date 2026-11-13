# More EVM chains on SecureX: one chain registry — design

**Status:** approved approach (A), 2026-11-13. Branch: `reserve-custody`.

## Goal

SecureX takes money in and pays it out on seven more EVM chains besides Ethereum:
Base, BNB Chain, Avalanche C-Chain, Polygon PoS, Arbitrum One, Optimism and
Robinhood Chain. Each works exactly as Ethereum does today, in both directions:

- deposits into a company account (private mode) and into a public crypto deal;
- withdrawals from a company account and public-deal payouts and refunds;
- its own custody contract set (registry, vault factory, deposit escrow, payout,
  vaults), run by a two-of-three Safe, watched by the co-signer.

On the devnet each chain is its testnet. Mainnet is out of scope here.

## Decisions taken

- **In and out on every chain.** A chain's collateral never leaves it, and SecureX
  pays out on a chain only what that chain backs (the Issuer's per-origin backing,
  unchanged).
- **Same signers everywhere.** On every chain the admin is a Safe with the same three
  owners as the Sepolia Safe, the guardians are the same two addresses, and the cold
  key is the same. The co-signer signs with the same EVM key on every chain. The user
  creates each Safe in the Safe app.
- **Approach A: one chain registry.** Sepolia becomes the first entry of a list of EVM
  chains; nothing is copied per chain.

## Not in scope

Solana (its own rail, next spec); inspection providers (waiting for the Outspection
API); mainnet deploys; moving funds between chains (no bridge).

## The chain registry

One module in `@settlx/shared` (`evm-chains.ts`), read by the deal-engine, the
co-signer and the web app. One entry per chain:

| Field | Meaning |
|---|---|
| `network` | the rail id, stable, stored in the database (e.g. `base-sepolia`) |
| `label` | display name (e.g. "Base Sepolia") |
| `chainId` | EIP-155 id |
| `envPrefix` | the chain's env prefix (deal-engine `RAILS_<prefix>_*`, co-signer `<prefix>_*`) |
| `testnet` | a testnet: short devnet delays, faucet and test-token helpers allowed |
| `confirmations` | blocks before a deposit is credited |
| `maxRange` | the widest `eth_getLogs` window the scanner asks for |
| `blockSeconds` | average block time, for the deposit and withdrawal ETAs shown to users |
| `gasTopUp` | native amount sent to a deposit address before it is swept, in the chain's native token |
| `explorerTx` | block-explorer URL template for a transaction |
| `nativeSymbol` | ETH, BNB, AVAX, POL |

Token address and decimals are not in the registry: they come from each chain's env
(`RAILS_<prefix>_TOKEN`), and the decimals are read from the token contract at start-up.

Devnet entries:

| `network` | Chain | `chainId` | `envPrefix` | Token |
|---|---|---|---|---|
| `ethereum-sepolia` | Ethereum Sepolia | 11155111 | `SEPOLIA` | Circle testnet USDC or the test token (as today) |
| `base-sepolia` | Base Sepolia | 84532 | `BASE_SEPOLIA` | Circle testnet USDC |
| `arbitrum-sepolia` | Arbitrum Sepolia | 421614 | `ARBITRUM_SEPOLIA` | Circle testnet USDC |
| `optimism-sepolia` | OP Sepolia | 11155420 | `OPTIMISM_SEPOLIA` | Circle testnet USDC |
| `avalanche-fuji` | Avalanche Fuji | 43113 | `AVALANCHE_FUJI` | Circle testnet USDC |
| `polygon-amoy` | Polygon Amoy | 80002 | `POLYGON_AMOY` | Circle testnet USDC |
| `bnb-testnet` | BNB Smart Chain testnet | 97 | `BNB_TESTNET` | SettlX test token |
| `robinhood-testnet` | Robinhood Chain testnet | confirmed at implementation | `ROBINHOOD_TESTNET` | Circle testnet USDC if deployed there, else the test token |

Robinhood Chain's entry is added only once its chain id, RPC, Safe deployment and
token are confirmed on chain; until then the other six ship without it.

`ethereum-sepolia` keeps its network id and its `RAILS_SEPOLIA_*` / `SEPOLIA_*` env
names, so the running devnet needs no env change and no data migration. A chain is
on when its env is complete (as `sepoliaRail()` decides today); a chain whose env is
absent is simply not offered.

## Token decimals

SecureX mirror tokens have 6 decimals. Today a deposit's net is minted as is and a
payout's gross is paid as is, so a token with other decimals would be wrong by orders
of magnitude. Each EVM rail converts:

- **in:** token units → mirror units, rounding down; the remainder stays in the escrow
  with the fee;
- **out:** mirror units → token units, exact (multiply by 10^(d−6)).

A token with fewer than 6 decimals is refused at start-up. This matters for Binance-Peg
USDC on BNB mainnet (18 decimals); on the devnet it is exercised by giving the BNB test
token 18 decimals on purpose.

## Changes by component

### Deal-engine (`services/deal-engine/src`)

- `rails/sepolia.ts` becomes `rails/evm.ts`: `evmRail(entry)` builds a rail from a
  registry entry and its env. Chain id, network id, HKDF info (`settlx-<network>-deposit`;
  Sepolia keeps `settlx-sepolia-deposit` so its existing deposit addresses do not
  move), scan window and gas top-up come from the entry.
- `runtime.ts`: `availableRails()` returns Stellar plus every configured EVM rail. The
  tick list, public redemption and the reserve check loop over the EVM rails instead of
  naming Sepolia.
- `Network` (runtime.ts, availability.ts) becomes `'stellar-testnet' | EvmNetwork`,
  with `EvmNetwork` derived from the registry.
- `modes.ts` `isEvmChain` and `walletValidForChain` ask the registry.
- `availability.ts` `proposeSplit` prefers the chain with the most available, not
  "ethereum first".
- `server.ts` and `accounts/returns.ts`: every Stellar-or-Sepolia ternary (origin id,
  hot-wallet balance, block time, withdrawal validation and refs, per-withdrawal cap,
  `describeRail`) goes through one `railOf(network)` lookup. `describeRail` returns the
  label, kind (`evm` | `stellar`), chain id, decimals, explorer template and testnet flag.
- Test tokens: `/v1/rails/sepolia/test-usdc` becomes `/v1/rails/:network/test-token`,
  offered on testnet entries whose token is the SettlX test token.
- Reserves: `reserves/index.ts`, `stamped-keys.ts` (`PREFIX`), `delay.ts`
  (`TESTNETS`), `host-sign.ts` (chain ids) and `custody-check.ts` (`sepoliaFacts`)
  take the EVM chain list from the registry; `custody:check` reports per chain.
- `secrets.ts`: each EVM chain's key env names are listed from its prefix.
- `sepolia-vaults.ts` → `evm-vaults.ts`; its co-signer call names the network.

### Co-signer (`services/cosigner`)

- Config: the `SEPOLIA_*` block becomes one block per configured EVM chain, found by
  registry prefix; each has its own RPC, contract addresses, start block, limits
  (`PER_MOVE`, `PER_24H`, `HOT_CEILING`), cursor file and payout alert threshold. The
  co-signer key file may be shared (same key on every chain, as decided).
- `server.ts`: `POST /v1/evm/:network/transfer-signature`; the old
  `/v1/sepolia/transfer-signature` stays as an alias for `ethereum-sepolia` until the
  deal-engine no longer calls it. Limits are keyed by network.
- `main.ts`: one `evmTick` per configured chain, each with its own head checks and
  stall pages naming the chain. The heartbeat is pinged only when every chain's watch is
  healthy (unchanged rule).

### Web (`apps/web/src`)

- Chain names, explorer links, decimals and testnet flags come from `describeRail`; the
  `rails.railName.<network>` locale keys and the `TX_LINK` map go.
- The Stellar-or-else branches in AccountPanel, BringIn, DepositProgress,
  WithdrawProgress and PublicDealPanel switch on `kind` instead of a network name.
- `evm-wallet.ts`: switches the user's wallet to the deal's chain
  (`wallet_switchEthereumChain`, then `wallet_addEthereumChain` with the registry's
  RPC and native symbol if unknown); amounts use the rail's decimals.

### Contracts and deploy (`private blockchain`)

- `VaultRegistry._isTestChain`, `ReserveVault._isTestChain` and `TEST_CHAINS` in
  `custody-v2.ts` add the six testnet chain ids (and Robinhood's once confirmed), so the
  testnets get the devnet floors (short vault delay, short guardian removal).
- `deploy-custody-v2.ts`: `MAX_PAYOUT` is parsed with the token's decimals, read from the
  token.
- `hardhat.config.ts`: one network entry per testnet (RPC from env).
- The deploy runs once per chain with the same inputs (Safe of that chain, the two
  guardians, the cold key, the operator) and writes `custody-<chainId>.json`, as today.
- Before each deploy: confirm the chain supports Cancun opcodes (VaultFactory and
  ReserveVault use MCOPY) and that the canonical Safe 1.4.1 contracts are deployed there;
  otherwise set `CUSTODY_SAFE_*` overrides.

## Rollout

1. **Refactor, Sepolia only.** The registry holds Sepolia alone. Every existing test
   passes unchanged; the devnet is redeployed and behaves as before (deposit, public
   deal payout, withdrawal, `custody:check` PASS).
2. **Base Sepolia as the pilot.** User creates the Safe; deploy custody v2; configure
   deal-engine and co-signer; a deposit, a public deal paid out on Base, and a split
   withdrawal Sepolia + Base pass end to end; `custody:check` PASS for both chains.
3. **The other five testnets, then Robinhood.** Same steps per chain; each chain is
   turned on only after its own end-to-end pass.

## Testing

- **Unit:** the registry (unique ids and prefixes; env completeness decides "on");
  decimal conversion both ways, including 18-decimal rounding and the refusal under 6;
  `railOf` for every network; `isEvmChain` for every entry; co-signer config with two
  EVM chains and a shared key; per-network limits.
- **Integration:** the existing Sepolia rail tests run against the generic rail
  unchanged. A two-chain test runs two local hardhat nodes (chain ids 31337 and 31338,
  already test chains in the contracts): deposit on each, withdrawal split across both,
  each chain's payout capped by its own backing, a payout refused on a chain that backs
  too little.
- **Co-signer:** one watch per chain; a stall on one chain pages that chain and stops
  the heartbeat; a vault proposal on chain B is checked against chain B's limits.
- **Devnet e2e:** per chain, as in Rollout.

## Risks

- **Testnet USDC is scarce** (Circle's faucet gives small amounts per hour). End-to-end
  runs use small amounts; the test token covers chains without Circle USDC.
- **Public RPCs prune history and rate-limit** (seen on Sepolia). Each chain's start
  block is set to its registry deploy block, and each chain gets its own RPC env so a
  paid endpoint can replace a public one.
- **Gas.** The deployer, the operator and each deposit address's top-up need that
  chain's gas token; the user funds the deployer and operator from faucets per chain.
- **Co-signer host.** Seven more watches on the 1 GB host shared with the Yamale node.
  Each watch is one poll every 30 s; memory is checked after the pilot, before the
  other five.
