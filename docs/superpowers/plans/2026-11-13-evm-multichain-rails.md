# EVM multichain rails Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** SecureX takes money in and pays it out on six more EVM testnets (Base Sepolia, Arbitrum Sepolia, OP Sepolia, Avalanche Fuji, Polygon Amoy, BNB Smart Chain testnet) exactly as it does on Ethereum Sepolia, through one chain registry, each chain with its own custody v2 set watched by the same co-signer.

**Architecture:** One registry module, `packages/shared/src/evm-chains.ts`, lists the EVM chains. The deal-engine builds one generic EVM rail per registry entry whose environment is complete (`rails/evm.ts`), every "Stellar or else Sepolia" branch goes through one `railOf(network)` lookup (`rails/rail-of.ts`), and amounts are converted between the token's decimals and the 6-decimal mirror at the rail's edge. The co-signer runs one config block, one signing route and one watch per configured chain; the web app reads chain names, explorer links and wallet parameters from the same registry. The custody contracts gain the six testnet chain ids as test chains, and the deploy scripts read the token's decimals.

**Tech Stack:** TypeScript (Node 20, ethers 6, jest + ts-jest) in `D:/Sermium/SettlX-rc` (pnpm + Turborepo: `packages/shared`, `services/deal-engine`, `services/cosigner`, `apps/web` with React 19 + Vite + i18next); Solidity 0.8.24 + Hardhat 2 (mocha/chai) in `D:/Sermium/private blockchain`.

**Spec:** `D:/Sermium/SettlX-rc/docs/superpowers/specs/2026-11-13-evm-multichain-rails-design.md`. Read it before Task 1. Robinhood Chain is out of scope (no USDC there).

## Global Constraints

- Work only in `D:/Sermium/SettlX-rc` and `D:/Sermium/private blockchain`, both on branch `reserve-custody`. Never touch `D:/Sermium/SettlX`, `D:/Frontend/*` (RWA-Experts above all) or any other checkout.
- Commit messages carry no `Co-Authored-By` line and no Claude or AI attribution of any kind.
- Stage exact paths only (`git add <path> <path>`). Never `git add -A`, `git add .` or `git commit -a`.
- In `D:/Sermium/SettlX-rc`, never stage anything under `contracts/escrow/test_snapshots/` (those files are modified in the working tree and must stay out of every commit). Run `git diff --cached --name-only` before each commit and check the list.
- Do not push. Do not commit this plan file.
- Commit messages follow the repo style: one or two plain-English sentences saying what now holds, no `feat:` prefix. Example: "The deal-engine builds one EVM rail per registry chain whose environment is complete; Sepolia's rail, addresses and receiving addresses are unchanged".
- Ethereum Sepolia keeps everything it has today: network id `ethereum-sepolia`; deal-engine env prefix `RAILS_SEPOLIA_`; co-signer env prefix `SEPOLIA_` (and `PAYOUT_ALERT_ABOVE` unprefixed); HKDF info `settlx-sepolia-deposit` for its per-deposit receiving addresses; the co-signer route `/v1/sepolia/transfer-signature`; the co-signer's `<audit>.sepolia-cursor` and `<audit>.sepolia-vaults` files; the rail cursor key `ethereum-sepolia:<escrow>`; the page texts guardians know ("Sepolia vault ...", "Sepolia payout ..."). No data migration, no env rename on the running devnet.
- The chains, exactly (network id, label, chain id, env prefix): `ethereum-sepolia` Ethereum Sepolia 11155111 `SEPOLIA`; `base-sepolia` Base Sepolia 84532 `BASE_SEPOLIA`; `arbitrum-sepolia` Arbitrum Sepolia 421614 `ARBITRUM_SEPOLIA`; `optimism-sepolia` OP Sepolia 11155420 `OPTIMISM_SEPOLIA`; `avalanche-fuji` Avalanche Fuji 43113 `AVALANCHE_FUJI`; `polygon-amoy` Polygon Amoy 80002 `POLYGON_AMOY`; `bnb-testnet` BNB Smart Chain Testnet 97 `BNB_TESTNET`.
- Mirror tokens have 6 decimals (`MIRROR_DECIMALS = 6`). A token with fewer than 6 decimals is refused at start-up. Deposits convert token units to mirror units rounding DOWN (the remainder stays on the chain); payouts convert mirror units to token units EXACTLY (times 10^(d-6)).
- The 0.2% fee is taken by the contracts (DepositEscrow and RedemptionPayout `feeBps` 20) and mirrored in `services/deal-engine/src/rails/fees.ts` (`DEPOSIT_FEE_BPS = WITHDRAW_FEE_BPS = 20n`). It does not change.
- Phase 1 (Tasks 1-8) changes no behaviour with Sepolia as the only registry entry: every existing test file passes unmodified. New tests in Phase 1 go into NEW test files only, so Task 8's gate can prove that no existing test file changed.
- Tests make no call to a public chain, Horizon or any server. Never read `.env` files and never print secrets.
- Comments explain why, in the files' existing voice and density. Update every comment a change makes false.
- `packages/shared` is consumed from its `dist/`: after any change under `packages/shared/src`, run `npx tsc -b` in `packages/shared` before testing or typechecking a consumer.

### Commands (verified on 2026-11-13; bash syntax, Git Bash on Windows)

| What | Command | Baseline |
|---|---|---|
| shared tests | `cd "D:/Sermium/SettlX-rc/packages/shared" && npx jest` | 10 suites, 131 tests |
| shared build | `cd "D:/Sermium/SettlX-rc/packages/shared" && npx tsc -b` | no output, exit 0 |
| deal-engine tests | `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest` | 84 suites, 1489 tests, about 60 s |
| deal-engine, one file | `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/evm.test.ts` | |
| deal-engine typecheck | `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx tsc --noEmit` | no output, exit 0 |
| co-signer tests | `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx jest` | 9 suites, 260 tests |
| co-signer typecheck | `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx tsc --noEmit` | no output, exit 0 |
| web typecheck | `cd "D:/Sermium/SettlX-rc/apps/web" && npx tsc -b` (never `tsc -p .`: it checks nothing) | no output, exit 0 |
| web lint, changed files | `cd "D:/Sermium/SettlX-rc/apps/web" && npx eslint src/<file> ...` | |
| web build | `cd "D:/Sermium/SettlX-rc/apps/web" && SETTLX_BASE=app pnpm build` (without `SETTLX_BASE=app` the devnet app's `/assets` 404) | |
| contracts, one file | `cd "D:/Sermium/private blockchain" && npx hardhat test test/origin/<File>.test.ts` | the four custody files (`HardhatConfig`, `CustodyV2Deploy`, `VaultRegistry`, `ReserveVault`): 123 passing |
| contracts typecheck | `cd "D:/Sermium/private blockchain" && npx tsc --noEmit -p .` | |

The test counts above are the 2026-11-13 baseline; a commit landing on the branch meanwhile may move them. What matters is "all passing" and, in Phase 1, the Task 8 gate.

The web app has no unit-test runner: its tasks are verified with `npx tsc -b`, eslint on the changed files and the build. Logic that needs a unit test lives in `packages/shared` (jest).

### Record the Phase 1 base

Before Task 1, in `D:/Sermium/SettlX-rc`:

```bash
cd "D:/Sermium/SettlX-rc" && git rev-parse HEAD > "$TEMP/evm-multichain-phase1-base" && cat "$TEMP/evm-multichain-phase1-base"
```

Note the hash in the task log too: Task 8's gate needs it.

## File map

`D:/Sermium/SettlX-rc`:

| File | Responsibility | Task |
|---|---|---|
| `packages/shared/src/evm-chains.ts` (new) | The registry: one entry per EVM chain, lookups | 1, 9 |
| `packages/shared/src/token-units.ts` (new) | Token units to and from 6-decimal mirror units; refusal under 6 | 1 |
| `services/deal-engine/src/rails/evm.ts` (was `sepolia.ts`) | Generic EVM rail from a registry entry and its env; amounts converted at the edge | 2 |
| `services/deal-engine/src/rails/sepolia.ts` (shim) | Sepolia's rail by its old names, for the scripts and the tests that name it | 2 |
| `services/deal-engine/src/rails/fees.ts` | Deposit quotes on a token with other decimals | 3 |
| `services/deal-engine/src/rails/evm-deposits.ts` | Credits converted to mirror units; scan window from the entry | 3 |
| `services/deal-engine/src/rails/rail-of.ts` (new) | `railOf(network)` and the per-rail facts (origin, hot balance, cap, units, block time, description) | 4 |
| `services/deal-engine/src/rails/runtime.ts` | Ticks, public redemption and rail list over every EVM rail | 4 |
| `services/deal-engine/src/rails/availability.ts` | `Network` type; the split prefers the most available | 4, 10 |
| `services/deal-engine/src/accounts/returns.ts`, `src/modes.ts` | Through `railOf`; `isEvmChain` asks the registry | 4 |
| `services/deal-engine/src/server.ts` | Every Stellar-or-Sepolia branch through `railOf`; `/v1/rails/:network/test-token`; token check at start | 5 |
| `services/deal-engine/src/rails/reserves/evm-vaults.ts` (was `sepolia-vaults.ts`) and `sepolia-vaults.ts` (shim) | Reserve driver per EVM chain; co-signer path per network | 6 |
| `services/deal-engine/src/rails/reserves/{index,stamped-keys,delay,host-sign,manual-sign}.ts`, `src/secrets.ts` | The chain list from the registry | 6 |
| `services/deal-engine/src/rails/reserves/custody-check.ts` | `custody:check` per EVM chain | 7 |
| `services/cosigner/src/{config,server,monitor,main}.ts` | One config block, route, limits and watch per EVM chain | 11, 12 |
| `apps/web/src/rail-names.ts` (new) and the screens | Names, explorer links, kind; wallet chain switch; token decimals | 13, 14 |
| `services/deal-engine/src/rails/evm-two-chain.int.test.ts` (new) | Two local Hardhat chains end to end (opt-in) | 17 |

`D:/Sermium/private blockchain`:

| File | Responsibility | Task |
|---|---|---|
| `contracts/origin/TestChains.sol` (new), `contracts/dev/TestChainsProbe.sol` (new) | The test-chain list, in one place | 15 |
| `contracts/origin/VaultRegistry.sol`, `contracts/origin/ReserveVault.sol`, `scripts/lib/custody-v2.ts` | Use it | 15 |
| `hardhat.config.ts`, `scripts/deploy-custody-v2.ts`, `scripts/lib/custody-v2.ts`, `scripts/lib/origin-extras.ts` (new), `scripts/deploy-origin-extras.ts` (new) | One network per testnet; MAX_PAYOUT in the token's decimals; fee vault and test token per chain | 16 |

Tasks 18-20 are operations, run by the controller, not by subagents.

---

# Phase 1: the refactor, Sepolia as the only chain (no behaviour change)

### Task 1: The chain registry and token units in `@settlx/shared`

**Files:**
- Create: `packages/shared/src/evm-chains.ts`
- Create: `packages/shared/src/token-units.ts`
- Create: `packages/shared/src/evm-chains.test.ts`
- Create: `packages/shared/src/token-units.test.ts`
- Modify: `packages/shared/src/index.ts` (append two lines)

**Interfaces:**
- Produces (exported from `@settlx/shared`):
  - `interface EvmChainEntry { network: string; label: string; chainId: number; envPrefix: string; testnet: boolean; confirmations: number; maxRange: number; blockSeconds: number; gasTopUp: string; explorerTx: string; nativeSymbol: string; publicRpc: string }`
  - `const EVM_CHAINS` (an `as const` tuple satisfying `readonly EvmChainEntry[]`; Sepolia first, always)
  - `type EvmNetwork` (the union of the entries' `network` literals; `'ethereum-sepolia'` in Phase 1)
  - `evmChain(network: string): EvmChainEntry | undefined`
  - `evmChainById(chainId: number | bigint | string): EvmChainEntry | undefined`
  - `isEvmNetwork(network: string): network is EvmNetwork`
  - `evmTxUrl(network: string, tx: string): string | undefined`
  - `MIRROR_DECIMALS = 6`; `interface TokenUnits { readonly decimals: number; toMirror(tokenUnits: bigint): bigint; toToken(mirrorUnits: bigint): bigint }`; `class TokenDecimalsRefused extends Error`; `tokenUnits(decimals: number): TokenUnits`; `MIRROR_UNITS: TokenUnits` (6 decimals, the identity)

- [ ] **Step 1: Write the failing tests**

`packages/shared/src/token-units.test.ts`:

```ts
import { MIRROR_DECIMALS, MIRROR_UNITS, TokenDecimalsRefused, tokenUnits } from './token-units';

describe('token units', () => {
  it('is the identity on a 6-decimal token', () => {
    expect(MIRROR_DECIMALS).toBe(6);
    expect(MIRROR_UNITS.decimals).toBe(6);
    expect(MIRROR_UNITS.toMirror(1_234_567n)).toBe(1_234_567n);
    expect(MIRROR_UNITS.toToken(1_234_567n)).toBe(1_234_567n);
  });

  it('rounds what comes in down and pays what goes out exactly, on an 18-decimal token', () => {
    const u = tokenUnits(18);
    expect(u.toToken(1_000_000n)).toBe(10n ** 18n);
    expect(u.toMirror(10n ** 18n)).toBe(1_000_000n);
    expect(u.toMirror(10n ** 18n + 999_999_999_999n)).toBe(1_000_000n);
    expect(u.toMirror(999_999_999_999n)).toBe(0n);
    for (const m of [0n, 1n, 998_000_000n, 123_456_789_012n]) expect(u.toMirror(u.toToken(m))).toBe(m);
  });

  it('refuses a token with fewer than 6 decimals, and anything that is not a decimals count', () => {
    for (const d of [0, 2, 5]) expect(() => tokenUnits(d)).toThrow(TokenDecimalsRefused);
    expect(() => tokenUnits(5)).toThrow('a token with 5 decimals cannot carry 6-decimal mirror amounts: refused');
    for (const d of [-1, 1.5, 78, Number.NaN]) expect(() => tokenUnits(d)).toThrow(TokenDecimalsRefused);
  });

  it('refuses a negative amount both ways', () => {
    expect(() => tokenUnits(18).toMirror(-1n)).toThrow('an amount cannot be negative');
    expect(() => tokenUnits(18).toToken(-1n)).toThrow('an amount cannot be negative');
  });
});
```

`packages/shared/src/evm-chains.test.ts`:

```ts
import { EVM_CHAINS, evmChain, evmChainById, evmTxUrl, isEvmNetwork } from './evm-chains';

describe('the EVM chain registry', () => {
  it('names every chain once: network, chain id and env prefix are each unique', () => {
    for (const k of ['network', 'chainId', 'envPrefix'] as const) {
      const values = EVM_CHAINS.map((c) => c[k]);
      expect(new Set(values).size).toBe(values.length);
    }
  });

  it('holds only well-formed entries', () => {
    for (const c of EVM_CHAINS) {
      expect(c.network).toMatch(/^[a-z0-9]+(-[a-z0-9]+)+$/);
      expect(c.network).not.toBe('stellar-testnet');
      expect(c.envPrefix).toMatch(/^[A-Z][A-Z0-9_]*[A-Z0-9]$/);
      expect(c.label.length).toBeGreaterThan(0);
      expect(Number.isSafeInteger(c.chainId) && c.chainId > 0).toBe(true);
      expect(Number.isSafeInteger(c.confirmations) && c.confirmations >= 1).toBe(true);
      expect(Number.isSafeInteger(c.maxRange) && c.maxRange >= 100).toBe(true);
      expect(c.blockSeconds).toBeGreaterThan(0);
      expect(c.gasTopUp).toMatch(/^\d+(\.\d{1,18})?$/);
      expect(Number(c.gasTopUp)).toBeGreaterThan(0);
      expect(c.explorerTx).toMatch(/^https:\/\/[^{}]+\{tx\}$/);
      expect(c.publicRpc).toMatch(/^https:\/\//);
      expect(c.nativeSymbol).toMatch(/^[A-Z]{2,5}$/);
    }
  });

  it('keeps Ethereum Sepolia first and exactly as the running devnet knows it', () => {
    expect(EVM_CHAINS[0].network).toBe('ethereum-sepolia');
    expect(evmChain('ethereum-sepolia')).toEqual({
      network: 'ethereum-sepolia', label: 'Ethereum Sepolia', chainId: 11155111, envPrefix: 'SEPOLIA', testnet: true,
      confirmations: 3, maxRange: 1000, blockSeconds: 12, gasTopUp: '0.006',
      explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', nativeSymbol: 'ETH',
      publicRpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    });
  });

  it('looks chains up by network and by chain id, and knows nothing else', () => {
    expect(evmChainById(11155111)?.network).toBe('ethereum-sepolia');
    expect(evmChainById(11155111n)?.network).toBe('ethereum-sepolia');
    expect(evmChainById('11155111')?.network).toBe('ethereum-sepolia');
    expect(evmChainById(1)).toBeUndefined();
    expect(evmChain('stellar-testnet')).toBeUndefined();
    expect(isEvmNetwork('ethereum-sepolia')).toBe(true);
    expect(isEvmNetwork('stellar-testnet')).toBe(false);
    expect(isEvmNetwork('ethereum-mainnet')).toBe(false);
  });

  it('links a transaction to its explorer', () => {
    expect(evmTxUrl('ethereum-sepolia', '0xabc')).toBe('https://sepolia.etherscan.io/tx/0xabc');
    expect(evmTxUrl('stellar-testnet', '0xabc')).toBeUndefined();
  });
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `cd "D:/Sermium/SettlX-rc/packages/shared" && npx jest src/evm-chains.test.ts src/token-units.test.ts`
Expected: FAIL in both suites with `Cannot find module './evm-chains'` / `Cannot find module './token-units'`.

- [ ] **Step 3: Write `packages/shared/src/token-units.ts`**

```ts
/**
 * Amounts between an EVM chain's token and SecureX's mirror token.
 *
 * Mirror tokens have 6 decimals. A token with more (BNB Chain's USDC has 18)
 * is converted at the rail's edge: what comes in is rounded DOWN to mirror
 * units, the remainder staying on the chain in the escrow, like the fee; what
 * goes out is exact, mirror units times 10^(d-6). A token with fewer than 6
 * decimals cannot carry every mirror amount and is refused.
 */
export const MIRROR_DECIMALS = 6;

export interface TokenUnits {
  /** The token's own decimals. */
  readonly decimals: number;
  /** Token base units to mirror base units, rounded down. */
  toMirror(tokenUnits: bigint): bigint;
  /** Mirror base units to token base units, exactly. */
  toToken(mirrorUnits: bigint): bigint;
}

/** A token SecureX cannot mirror: fewer than 6 decimals, or no decimals count at all. */
export class TokenDecimalsRefused extends Error {}

export function tokenUnits(decimals: number): TokenUnits {
  if (!Number.isSafeInteger(decimals) || decimals < 0 || decimals > 77) {
    throw new TokenDecimalsRefused(`${decimals} is not a token's decimals`);
  }
  if (decimals < MIRROR_DECIMALS) {
    throw new TokenDecimalsRefused(`a token with ${decimals} decimals cannot carry ${MIRROR_DECIMALS}-decimal mirror amounts: refused`);
  }
  const scale = 10n ** BigInt(decimals - MIRROR_DECIMALS);
  const notNegative = (v: bigint) => {
    if (v < 0n) throw new Error('an amount cannot be negative');
    return v;
  };
  return {
    decimals,
    toMirror: (v) => notNegative(v) / scale,
    toToken: (v) => notNegative(v) * scale,
  };
}

/** A 6-decimal token: the identity both ways. Stellar amounts use it too (their 7th place is the deal-engine's fees.ts business). */
export const MIRROR_UNITS: TokenUnits = tokenUnits(MIRROR_DECIMALS);
```

- [ ] **Step 4: Write `packages/shared/src/evm-chains.ts`**

```ts
/**
 * The EVM chains SecureX takes money in from and pays it out to: one entry
 * per chain, read by the deal-engine, the co-signer and the web app, so a
 * chain is added here once and nowhere else.
 *
 * A chain is ON where its environment is complete (the deal-engine's
 * RAILS_<envPrefix>_KEY, _RPC, _ESCROW, _PAYOUT and _TOKEN; the co-signer's
 * <envPrefix>_RPC and the rest of its block): an entry with no environment
 * is simply not offered. The token and its decimals are not here: the token
 * comes from each chain's environment and its decimals from the token itself.
 *
 * `network` is stored in the database (deposits, withdrawals, vaults, rail
 * cursors): never rename one. Ethereum Sepolia keeps the id and the env
 * prefix it had before this registry existed, and stays first: it is the
 * default chain wherever one is picked.
 */
export interface EvmChainEntry {
  /** The rail id, stable, stored in the database. */
  network: string;
  /** What the app shows. */
  label: string;
  /** EIP-155 chain id. */
  chainId: number;
  /** The env prefix: the deal-engine reads RAILS_<envPrefix>_*, the co-signer <envPrefix>_*. */
  envPrefix: string;
  /** A test network: short devnet delays, faucet and test-token helpers are allowed. */
  testnet: boolean;
  /** Blocks before a deposit is credited (the deal-engine's RAILS_<envPrefix>_CONFIRMATIONS overrides it). */
  confirmations: number;
  /** The widest eth_getLogs window asked for: public RPCs refuse wider ones. */
  maxRange: number;
  /** Average block time in seconds, for the deposit and withdrawal ETAs users see. */
  blockSeconds: number;
  /**
   * Native token sent to a per-deposit receiving address before it forwards
   * the deposit, as a decimal string of the chain's native token (18 places);
   * sent when the address holds less than half of it.
   */
  gasTopUp: string;
  /** Block-explorer URL of a transaction; `{tx}` is replaced by its hash. */
  explorerTx: string;
  /** The chain's native token: ETH, BNB, AVAX, POL. */
  nativeSymbol: string;
  /** A public RPC, offered to a user's wallet that does not know the chain (wallet_addEthereumChain). The services never use it. */
  publicRpc: string;
}

export const EVM_CHAINS = [
  {
    network: 'ethereum-sepolia', label: 'Ethereum Sepolia', chainId: 11155111, envPrefix: 'SEPOLIA', testnet: true,
    confirmations: 3, maxRange: 1000, blockSeconds: 12, gasTopUp: '0.006',
    explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://ethereum-sepolia-rpc.publicnode.com',
  },
] as const satisfies readonly EvmChainEntry[];

/** The network id of an EVM chain in the registry. */
export type EvmNetwork = (typeof EVM_CHAINS)[number]['network'];

export function evmChain(network: string): EvmChainEntry | undefined {
  return EVM_CHAINS.find((c) => c.network === network);
}

/** The chain with this EIP-155 id (a number, a bigint, or its decimal string, as payloads carry it). */
export function evmChainById(chainId: number | bigint | string): EvmChainEntry | undefined {
  const id = Number(chainId);
  return EVM_CHAINS.find((c) => c.chainId === id);
}

export function isEvmNetwork(network: string): network is EvmNetwork {
  return evmChain(network) !== undefined;
}

/** The explorer page of transaction `tx` on `network`; undefined off the registry. */
export function evmTxUrl(network: string, tx: string): string | undefined {
  return evmChain(network)?.explorerTx.replace('{tx}', tx);
}
```

- [ ] **Step 5: Export both from the package**

Append to `packages/shared/src/index.ts`, after `export * from './cosigner-auth';`:

```ts
export * from './evm-chains';
export * from './token-units';
```

- [ ] **Step 6: Run the whole suite, typecheck and build**

Run: `cd "D:/Sermium/SettlX-rc/packages/shared" && npx jest && npx tsc --noEmit && npx tsc -b && ls dist/evm-chains.js dist/token-units.js`
Expected: 12 suites, 140 tests (131 + 9), all passing; both tsc runs silent; both dist files listed.

- [ ] **Step 7: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add packages/shared/src/evm-chains.ts packages/shared/src/token-units.ts packages/shared/src/evm-chains.test.ts packages/shared/src/token-units.test.ts packages/shared/src/index.ts
git diff --cached --name-only
git commit -m "The shared package holds the EVM chain registry, Ethereum Sepolia its only entry for now, and the conversion between a token's units and the 6-decimal mirror, which refuses a token with fewer than 6 decimals"
```

---

### Task 2: The generic EVM rail (`rails/evm.ts`)

**Files:**
- Rename: `services/deal-engine/src/rails/sepolia.ts` to `services/deal-engine/src/rails/evm.ts` (`git mv`), then rewrite it as below
- Create: `services/deal-engine/src/rails/sepolia.ts` (a shim)
- Create: `services/deal-engine/src/rails/evm.test.ts`

**Interfaces:**
- Consumes: `EVM_CHAINS`, `evmChain`, `tokenUnits`, `TokenDecimalsRefused`, `EvmChainEntry`, `EvmNetwork`, `TokenUnits` from `@settlx/shared` (Task 1).
- Produces (from `rails/evm.ts`); every amount is in MIRROR units unless the doc says token units:
  - `interface EvmRail { network: EvmNetwork; chain: EvmChainEntry; chainId: bigint; provider: ethers.JsonRpcProvider; operator: ethers.NonceManager; escrow: ethers.Contract; payout: ethers.Contract; token: ethers.Contract; startBlock: number; confirmations: number; testToken: boolean; depositSeed: Buffer | null; units?: Promise<TokenUnits> }`
  - `railVar(chain: Pick<EvmChainEntry, 'envPrefix'>, name: string): string` (`RAILS_<envPrefix>_<name>`)
  - `buildEvmRail(chain: EvmChainEntry, env = process.env, secret = secretOrUndefined): EvmRail | null`
  - `evmRail(network: string): EvmRail | null` (cached), `evmRails(): EvmRail[]` (registry order)
  - `tokenUnitsOf(rail: EvmRail): Promise<TokenUnits>`; `checkEvmTokens(log: (msg: string, detail?: unknown) => void): Promise<void>`
  - `evmOriginId(chainId: bigint): string` (unchanged)
  - `depositEvent(rail, depositRef)` (token units, as recorded); `sweepEscrow(rail)`; `payoutFloat(rail): Promise<bigint>`; `maxPayoutOf(rail): Promise<bigint>`; `evmRedemptionRef(rail, to, gross, nonce)`; `payEvmWithdrawal(rail, to, gross, nonce)`; `devnetDeposit(rail, amount, accountRef)`; `devnetMintTo(rail, to, amount)`; `depositHkdfInfo(network: string): string`; `depositWallet(rail, depositId)`; `transfersInto(rail, address, fromBlock, toBlock)` (token units); `PROGRESS_WINDOWS = 5`; `recentLogs(rail, contract, filter, from, head): Promise<ethers.Log[]>`; `forwardReceived(rail, depositId, accountRef)`
- Produces (the shim `rails/sepolia.ts`): `sepoliaRail(): EvmRail | null`, `type SepoliaRail = EvmRail`, `SEPOLIA_CHAIN_ID = 11155111n`, and re-exports of the functions the old module exported.

- [ ] **Step 1: Write the failing test** `services/deal-engine/src/rails/evm.test.ts`

```ts
import { hkdfSync } from 'node:crypto';
import { ethers } from 'ethers';
import { EVM_CHAINS, TokenDecimalsRefused, type EvmChainEntry } from '@settlx/shared';
import {
  buildEvmRail, depositHkdfInfo, depositWallet, devnetMintTo, evmRedemptionRef, maxPayoutOf, payEvmWithdrawal, payoutFloat,
  PROGRESS_WINDOWS, railVar, recentLogs, tokenUnitsOf, type EvmRail,
} from './evm';

const SEPOLIA = EVM_CHAINS.find((c) => c.network === 'ethereum-sepolia')!;
/** A second chain for these tests: not in the registry before Task 9. */
const BASE: EvmChainEntry = {
  ...SEPOLIA, network: 'base-sepolia', label: 'Base Sepolia', chainId: 84532, envPrefix: 'BASE_SEPOLIA', blockSeconds: 2, gasTopUp: '0.0004',
};
const KEY = '0x' + '11'.repeat(32);
const SEED = 'ab'.repeat(32);
const full = (p: string): Record<string, string | undefined> => ({
  [`RAILS_${p}_KEY`]: KEY, [`RAILS_${p}_RPC`]: 'http://127.0.0.1:1',
  [`RAILS_${p}_ESCROW`]: ethers.Wallet.createRandom().address, [`RAILS_${p}_PAYOUT`]: ethers.Wallet.createRandom().address,
  [`RAILS_${p}_TOKEN`]: ethers.Wallet.createRandom().address,
});
const build = (chain: EvmChainEntry, env: Record<string, string | undefined>) => buildEvmRail(chain, env, (n) => env[n]);

describe('an EVM rail from its registry entry and its environment', () => {
  it('is on only when KEY, RPC, ESCROW, PAYOUT and TOKEN are all set', () => {
    expect(build(SEPOLIA, full('SEPOLIA'))).not.toBeNull();
    for (const k of ['KEY', 'RPC', 'ESCROW', 'PAYOUT', 'TOKEN']) {
      expect(build(SEPOLIA, { ...full('SEPOLIA'), [`RAILS_SEPOLIA_${k}`]: undefined })).toBeNull();
    }
    // Another chain's variables never turn this one on.
    expect(build(BASE, full('SEPOLIA'))).toBeNull();
  });

  it('takes its chain id, network and defaults from its registry entry, and its overrides from its own variables', () => {
    const b = build(BASE, full('BASE_SEPOLIA'))!;
    expect([b.network, b.chainId, b.confirmations, b.startBlock, b.testToken, b.depositSeed]).toEqual(['base-sepolia', 84532n, 3, 0, false, null]);
    const s = build(SEPOLIA, { ...full('SEPOLIA'), RAILS_SEPOLIA_CONFIRMATIONS: '5', RAILS_SEPOLIA_START_BLOCK: '42', RAILS_SEPOLIA_TEST_TOKEN: '1' })!;
    expect([s.network, s.chainId, s.confirmations, s.startBlock, s.testToken]).toEqual(['ethereum-sepolia', 11155111n, 5, 42, true]);
    expect(railVar(BASE, 'REGISTRY')).toBe('RAILS_BASE_SEPOLIA_REGISTRY');
    expect(railVar(SEPOLIA, 'KEY')).toBe('RAILS_SEPOLIA_KEY');
  });

  it("keeps Sepolia's receiving addresses where they were, and gives every other chain its own", () => {
    expect(depositHkdfInfo('ethereum-sepolia')).toBe('settlx-sepolia-deposit');
    expect(depositHkdfInfo('base-sepolia')).toBe('settlx-base-sepolia-deposit');
    const s = build(SEPOLIA, { ...full('SEPOLIA'), RAILS_SEPOLIA_DEPOSIT_SEED: SEED })!;
    const before = new ethers.Wallet(ethers.hexlify(Buffer.from(hkdfSync('sha256', Buffer.from(SEED, 'hex'), 'settlx-sepolia-deposit', 'dep-1', 32))));
    expect(depositWallet(s, 'dep-1')!.address).toBe(before.address);
    const b = build(BASE, { ...full('BASE_SEPOLIA'), RAILS_BASE_SEPOLIA_DEPOSIT_SEED: SEED })!;
    expect(depositWallet(b, 'dep-1')!.address).not.toBe(before.address);
  });
});

/** A rail whose token has `decimals`, every call recorded. */
function fakeRail(decimals: bigint, balance = 0n) {
  const calls: string[] = [];
  const rail = {
    network: 'base-sepolia', testToken: true,
    operator: { reset: () => calls.push('reset'), getAddress: async () => '0xOP' },
    token: {
      decimals: async () => { calls.push('decimals'); return decimals; },
      balanceOf: async () => balance,
      mint: async (to: string, v: bigint) => { calls.push(`mint ${to} ${v}`); return { hash: '0xm', wait: async () => ({ status: 1 }) }; },
    },
    payout: {
      getAddress: async () => '0xPAYOUT',
      maxPayout: async () => 25_000n * 10n ** decimals,
      redemptionRef: async (to: string, gross: bigint, nonce: bigint) => { calls.push(`ref ${to} ${gross} ${nonce}`); return '0xref'; },
      paid: async () => false,
      payout: async (to: string, gross: bigint, nonce: bigint) => {
        calls.push(`payout ${to} ${gross} ${nonce}`);
        return { hash: '0xpaid', wait: async () => ({ status: 1 }) };
      },
    },
  } as unknown as EvmRail;
  return { rail, calls };
}

describe("amounts at the rail's edge", () => {
  it('pays out exactly on an 18-decimal token: mirror units times 10^12', async () => {
    const { rail, calls } = fakeRail(18n);
    expect(await payEvmWithdrawal(rail, '0xTO', 1_500_000n, 7n)).toBe('0xpaid');
    expect(calls).toContain(`payout 0xTO ${1_500_000n * 10n ** 12n} 7`);
    expect(await evmRedemptionRef(rail, '0xTO', 1_500_000n, 7n)).toBe('0xref');
    expect(calls).toContain(`ref 0xTO ${1_500_000n * 10n ** 12n} 7`);
    await devnetMintTo(rail, '0xW', 5_000_000_000n);
    expect(calls).toContain(`mint 0xW ${5_000n * 10n ** 18n}`);
  });

  it('reads what the payout holds, and the most it pays at once, in mirror units rounded down', async () => {
    expect(await payoutFloat(fakeRail(18n, 5n * 10n ** 18n + 999n).rail)).toBe(5_000_000n);
    expect(await maxPayoutOf(fakeRail(18n).rail)).toBe(25_000_000_000n);
    expect(await payoutFloat(fakeRail(6n, 1_234_567n).rail)).toBe(1_234_567n);
  });

  it('reads the decimals once per rail', async () => {
    const { rail, calls } = fakeRail(18n);
    await tokenUnitsOf(rail);
    await tokenUnitsOf(rail);
    await payoutFloat(rail);
    expect(calls.filter((c) => c === 'decimals')).toHaveLength(1);
  });

  it('refuses a token with fewer than 6 decimals, and pays nothing with it', async () => {
    const { rail, calls } = fakeRail(2n);
    await expect(tokenUnitsOf(rail)).rejects.toBeInstanceOf(TokenDecimalsRefused);
    await expect(payEvmWithdrawal(rail, '0xTO', 1n, 1n)).rejects.toBeInstanceOf(TokenDecimalsRefused);
    expect(calls.some((c) => c.startsWith('payout'))).toBe(false);
  });
});

describe('recentLogs: a progress read in windows the RPC accepts', () => {
  const contract = (hitAt: number | null) => {
    const asked: Array<[number, number]> = [];
    return {
      asked,
      c: {
        queryFilter: async (_f: unknown, from: number, to: number) => {
          asked.push([from, to]);
          return hitAt !== null && hitAt >= from && hitAt <= to ? [{ blockNumber: hitAt }] : [];
        },
      } as unknown as ethers.Contract,
    };
  };
  const rail = { chain: { ...SEPOLIA, maxRange: 1000 } } as unknown as EvmRail;

  it('reads one window when the range fits, as before', async () => {
    const k = contract(150);
    expect(await recentLogs(rail, k.c, 'Deposited', 100, 900)).toEqual([{ blockNumber: 150 }]);
    expect(k.asked).toEqual([[100, 900]]);
  });

  it('reads newest first, stops at the first window holding a log, and never reads more than PROGRESS_WINDOWS windows', async () => {
    const k = contract(2600);
    await recentLogs(rail, k.c, 'Deposited', 0, 4500);
    expect(k.asked).toEqual([[3501, 4500], [2501, 3500]]);
    const none = contract(null);
    expect(await recentLogs(rail, none.c, 'Deposited', 0, 100_000)).toEqual([]);
    expect(none.asked).toHaveLength(PROGRESS_WINDOWS);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/evm.test.ts`
Expected: FAIL with `Cannot find module './evm'`.

- [ ] **Step 3: Move the file**

```bash
cd "D:/Sermium/SettlX-rc/services/deal-engine"
git mv src/rails/sepolia.ts src/rails/evm.ts
```

- [ ] **Step 4: Rewrite `services/deal-engine/src/rails/evm.ts`**

Replace the whole file with:

```ts
import { hkdfSync } from 'node:crypto';
import { ethers } from 'ethers';
import {
  EVM_CHAINS, evmChain, TokenDecimalsRefused, tokenUnits, type EvmChainEntry, type EvmNetwork, type TokenUnits,
} from '@settlx/shared';
import { secretOrUndefined } from '../secrets';

/**
 * The EVM side of the rails: one rail per chain of the registry
 * (@settlx/shared evm-chains.ts) whose environment is complete.
 *
 * Contracts per chain (custody v2, deployed by the chain repo's
 * scripts/deploy-custody-v2.ts):
 *   - DepositEscrow    the buyer deposits here with the deposit's reference;
 *                      0.2% goes to the fee vault on the spot, the rest is
 *                      swept into reserve vaults the registry lists
 *                      (`sweepTo`, rails/reserves/evm-vaults.ts);
 *   - RedemptionPayout pays withdrawals from its float, taking 0.2%, once
 *                      per reference, and parks spare float into listed vaults;
 *   - the token        Circle's test USDC, or SettlX's own test token on the
 *                      devnet, which the operator key can mint.
 * One operator key per chain sweeps, pays, parks, and on the devnet mints
 * test tokens. It needs no admin role: under custody v2 the contracts' admin
 * is a multisig off this host, and guardians act from their own wallets.
 *
 * Environment, per chain, RAILS_<envPrefix>_* (Sepolia: RAILS_SEPOLIA_*):
 *   KEY, RPC, ESCROW, PAYOUT, TOKEN   all five, or the chain is off
 *   START_BLOCK, CONFIRMATIONS        where the deposit watch starts; how deep it waits
 *   TEST_TOKEN=1                      the token is SettlX's own and may be handed out
 *   DEPOSIT_SEED                      seed of the per-deposit receiving addresses
 *   REGISTRY, FACTORY                 the custody v2 vault registry and factory (rails/reserves)
 *
 * Amounts: every function here takes and returns MIRROR units (6 decimals)
 * unless it says token units. The token's own decimals are read from the
 * token once (tokenUnitsOf): what comes in is rounded down to mirror units,
 * what goes out is exact, and a token with fewer than 6 decimals is refused.
 */

const ESCROW_ABI = [
  'event Deposited(bytes32 indexed depositRef, bytes32 indexed accountRef, address indexed depositor, address token, uint256 gross, uint256 fee, uint256 net)',
  'function deposit(uint256 amount, bytes32 accountRef)',
  'function sweep()',
  'function sweepTo(address vault, uint256 amount)',
];
const PAYOUT_ABI = [
  'function redemptionRef(address to, uint256 gross, uint256 nonce) view returns (bytes32)',
  'function paid(bytes32) view returns (bool)',
  'function payout(address to, uint256 gross, uint256 nonce) returns (bytes32)',
  'function maxPayout() view returns (uint256)',
  'function park(address vault, uint256 amount)',
];
const TOKEN_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
];

export interface EvmRail {
  network: EvmNetwork;
  /** The chain's registry entry: label, block time, scan window, gas top-up. */
  chain: EvmChainEntry;
  chainId: bigint;
  provider: ethers.JsonRpcProvider;
  operator: ethers.NonceManager;
  escrow: ethers.Contract;
  payout: ethers.Contract;
  token: ethers.Contract;
  startBlock: number;
  confirmations: number;
  /** The deployment minted its own test token, so the app may hand some out. */
  testToken: boolean;
  /**
   * Seed of the per-deposit receiving addresses (RAILS_<prefix>_DEPOSIT_SEED):
   * an address anyone can pay with a plain transfer, from an exchange or any
   * wallet. Null: deposits are made through the deposit contract only.
   */
  depositSeed: Buffer | null;
  /** The token's units, read once (tokenUnitsOf). */
  units?: Promise<TokenUnits>;
}

/** RAILS_<envPrefix>_<name>: the deal-engine's variable `name` for one chain. */
export function railVar(chain: Pick<EvmChainEntry, 'envPrefix'>, name: string): string {
  return `RAILS_${chain.envPrefix}_${name}`;
}

/**
 * The rail of `chain`, from `env` (its key and deposit seed through
 * `secret`, the secrets provider), or null when its environment is incomplete.
 */
export function buildEvmRail(
  chain: EvmChainEntry,
  env: Record<string, string | undefined> = process.env,
  secret: (name: string) => string | undefined = secretOrUndefined,
): EvmRail | null {
  const v = (name: string) => env[railVar(chain, name)];
  const key = secret(railVar(chain, 'KEY'));
  const [rpc, escrow, payout, token] = [v('RPC'), v('ESCROW'), v('PAYOUT'), v('TOKEN')];
  if (!key || !rpc || !escrow || !payout || !token) return null;
  const provider = new ethers.JsonRpcProvider(rpc, chain.chainId, { staticNetwork: true });
  const operator = new ethers.NonceManager(new ethers.Wallet(key, provider));
  const seed = secret(railVar(chain, 'DEPOSIT_SEED'));
  return {
    network: chain.network as EvmNetwork,
    chain,
    chainId: BigInt(chain.chainId),
    provider,
    operator,
    escrow: new ethers.Contract(escrow, ESCROW_ABI, operator),
    payout: new ethers.Contract(payout, PAYOUT_ABI, operator),
    token: new ethers.Contract(token, TOKEN_ABI, operator),
    startBlock: Number(v('START_BLOCK') ?? 0),
    confirmations: Number(v('CONFIRMATIONS') ?? chain.confirmations),
    testToken: v('TEST_TOKEN') === '1',
    depositSeed: seed ? Buffer.from(seed, 'hex') : null,
  };
}

const rails = new Map<string, EvmRail | null>();

/** The rail of `network`, built once; null off the registry or while its environment is incomplete. */
export function evmRail(network: string): EvmRail | null {
  const chain = evmChain(network);
  if (!chain) return null;
  if (!rails.has(network)) rails.set(network, buildEvmRail(chain));
  return rails.get(network) ?? null;
}

/** Every EVM rail this deployment runs, in registry order: Ethereum Sepolia first. */
export function evmRails(): EvmRail[] {
  return EVM_CHAINS.map((c) => evmRail(c.network)).filter((r): r is EvmRail => r !== null);
}

/**
 * The token's units, read from the token once per rail. A token with fewer
 * than 6 decimals is refused (TokenDecimalsRefused) on every call; a read
 * that fails is not kept, so the next call reads again.
 */
export function tokenUnitsOf(rail: EvmRail): Promise<TokenUnits> {
  if (rail.units) return rail.units;
  const p = (async () => tokenUnits(Number(await rail.token.decimals())))();
  rail.units = p;
  p.catch(() => { if (rail.units === p) rail.units = undefined; });
  return p;
}

/** How long the start-up read of one token's decimals may take. */
const START_READ_MS = 10_000;

/**
 * At start-up, before the API listens: each configured chain's token is read,
 * and one with fewer than 6 decimals stops the service, naming the chain. A
 * chain whose RPC does not answer is logged and read again on first use: an
 * outage at start does not keep the other rails down.
 */
export async function checkEvmTokens(log: (msg: string, detail?: unknown) => void): Promise<void> {
  for (const rail of evmRails()) {
    try {
      const u = await Promise.race([
        tokenUnitsOf(rail),
        new Promise<never>((_, no) => setTimeout(() => no(new Error(`no answer in ${START_READ_MS} ms`)), START_READ_MS).unref()),
      ]);
      log(`${rail.network}: token has ${u.decimals} decimals`);
    } catch (e) {
      if (e instanceof TokenDecimalsRefused) {
        throw new Error(`${rail.network}: ${railVar(rail.chain, 'TOKEN')} ${String(rail.token.target)}: ${e.message}`);
      }
      log(`${rail.network}: the token's decimals could not be read at start; read again on first use`, String(e));
    }
  }
}

/** The Issuer's bucket for an EVM chain: its chain id, as `Issuer.originOf` names it. */
export function evmOriginId(chainId: bigint): string {
  return ethers.zeroPadValue(ethers.toBeHex(chainId), 32);
}

/** Send from the operator; on any failure resync its nonce so the next send is not wedged. */
async function send(rail: EvmRail, call: () => Promise<ethers.ContractTransactionResponse>): Promise<string> {
  try {
    const tx = await call();
    const r = await tx.wait();
    if (!r || r.status !== 1) throw new Error(`transaction ${tx.hash} reverted`);
    return tx.hash;
  } catch (e) {
    rail.operator.reset();
    throw e;
  }
}

/**
 * One deposit as its event recorded it, in TOKEN units. Looked up by its
 * indexed reference, the chain's scan window at a time: public RPCs refuse
 * wide log queries.
 */
export async function depositEvent(rail: EvmRail, depositRef: string) {
  const step = rail.chain.maxRange;
  const head = await rail.provider.getBlockNumber();
  for (let to = head; to >= rail.startBlock; to -= step) {
    const from = Math.max(rail.startBlock, to - (step - 1));
    const evs = await rail.escrow.queryFilter(rail.escrow.filters.Deposited(depositRef), from, to);
    const e = evs[0] as ethers.EventLog | undefined;
    if (e) {
      return {
        accountRef: e.args.accountRef as string, gross: e.args.gross as bigint,
        fee: e.args.fee as bigint, net: e.args.net as bigint,
      };
    }
  }
  return null;
}

/** Move what the escrow holds to the treasury. Nothing to sweep is not an error. */
export async function sweepEscrow(rail: EvmRail): Promise<string | null> {
  if ((await rail.token.balanceOf(await rail.escrow.getAddress())) === 0n) return null;
  return send(rail, () => rail.escrow.sweep());
}

/** What the payout contract can pay, in mirror units (rounded down). */
export async function payoutFloat(rail: EvmRail): Promise<bigint> {
  return (await tokenUnitsOf(rail)).toMirror((await rail.token.balanceOf(await rail.payout.getAddress())) as bigint);
}

/** The most one withdrawal may take on this rail, in mirror units: the payout contract's maxPayout, rounded down. */
export async function maxPayoutOf(rail: EvmRail): Promise<bigint> {
  return (await tokenUnitsOf(rail)).toMirror((await rail.payout.maxPayout()) as bigint);
}

/** The reference the payout contract will honour for a withdrawal of `gross` mirror units. */
export async function evmRedemptionRef(rail: EvmRail, to: string, gross: bigint, nonce: bigint): Promise<string> {
  return rail.payout.redemptionRef(to, (await tokenUnitsOf(rail)).toToken(gross), nonce);
}

/** Pay a withdrawal of `gross` mirror units, exactly that in token units; once per reference. */
export async function payEvmWithdrawal(rail: EvmRail, to: string, gross: bigint, nonce: bigint): Promise<string> {
  const grossToken = (await tokenUnitsOf(rail)).toToken(gross);
  const ref = await rail.payout.redemptionRef(to, grossToken, nonce);
  if (await rail.payout.paid(ref)) return `already-paid:${ref}`;
  return send(rail, () => rail.payout.payout(to, grossToken, nonce));
}

/**
 * DEVNET: make a real deposit of `amount` mirror units for the user, from the
 * operator's own freshly minted test tokens. What the buyer would do from
 * their wallet.
 */
export async function devnetDeposit(rail: EvmRail, amount: bigint, accountRef: string): Promise<string> {
  if (!rail.testToken) throw new Error('this deployment cannot send test deposits');
  const tokens = (await tokenUnitsOf(rail)).toToken(amount);
  const me = await rail.operator.getAddress();
  await send(rail, () => rail.token.mint(me, tokens));
  await send(rail, () => rail.token.approve(rail.escrow.getAddress(), tokens));
  return send(rail, () => rail.escrow.deposit(tokens, accountRef));
}

/** DEVNET: give a wallet `amount` mirror units' worth of test tokens to deposit with. */
export async function devnetMintTo(rail: EvmRail, to: string, amount: bigint): Promise<string> {
  if (!rail.testToken) throw new Error('this deployment cannot hand out test USDC');
  const tokens = (await tokenUnitsOf(rail)).toToken(amount);
  return send(rail, () => rail.token.mint(to, tokens));
}

/**
 * The HKDF info string of a chain's receiving addresses. Sepolia's predates
 * the registry and must never change, or every Sepolia receiving address
 * moves; every other chain has its own, so no address is shared across chains.
 */
export function depositHkdfInfo(network: string): string {
  return network === 'ethereum-sepolia' ? 'settlx-sepolia-deposit' : `settlx-${network}-deposit`;
}

/**
 * The receiving address of one deposit: derived from the seed and the
 * deposit's id, so no key is stored. Paid with a plain transfer from anywhere
 * (an exchange cannot call the deposit contract); the platform then forwards
 * it into the deposit contract with the deposit's reference.
 */
export function depositWallet(rail: EvmRail, depositId: string): ethers.Wallet | null {
  if (!rail.depositSeed) return null;
  const raw = Buffer.from(hkdfSync('sha256', rail.depositSeed, depositHkdfInfo(rail.network), depositId, 32));
  return new ethers.Wallet(ethers.hexlify(raw), rail.provider);
}

/** Plain transfers of the token into a receiving address, in TOKEN units. */
export async function transfersInto(rail: EvmRail, address: string, fromBlock: number, toBlock: number) {
  const evs = await rail.token.queryFilter(rail.token.filters.Transfer(null, address), fromBlock, toBlock);
  return evs.map((e) => ({ tx: e.transactionHash, block: e.blockNumber, amount: (e as ethers.EventLog).args[2] as bigint }));
}

/** How many scan windows a progress read looks back, at most. */
export const PROGRESS_WINDOWS = 5;

/**
 * Logs of `filter` on `contract` in blocks [from, head], read the chain's scan
 * window at a time from the newest back, at most PROGRESS_WINDOWS windows,
 * stopping at the first window that holds any: public RPCs refuse wide log
 * queries, and a fast chain covers thousands of blocks in minutes. A range
 * that fits one window is one query, as before. Within a window, oldest first.
 */
export async function recentLogs(
  rail: EvmRail, contract: ethers.Contract, filter: ethers.ContractEventName, from: number, head: number,
): Promise<ethers.Log[]> {
  const step = rail.chain.maxRange;
  for (let to = head, n = 0; to >= from && n < PROGRESS_WINDOWS; to -= step, n++) {
    const logs = await contract.queryFilter(filter, Math.max(from, to - (step - 1)), to);
    if (logs.length) return logs as ethers.Log[];
  }
  return [];
}

/**
 * Forward what a receiving address holds, once it is `confirmations` deep,
 * into the deposit contract under the deposit's reference: from there the
 * watcher credits it like any deposit. Gives the address the chain's gas
 * top-up first when it holds less than half of it. Nothing confirmed there:
 * null. Safe to rerun: an approval is reused, and a forwarded balance is no
 * longer there to forward. Token units throughout.
 */
export async function forwardReceived(rail: EvmRail, depositId: string, accountRef: string): Promise<string | null> {
  const w = depositWallet(rail, depositId);
  if (!w) return null;
  const head = await rail.provider.getBlockNumber();
  const confirmed = (await rail.token.balanceOf(w.address, { blockTag: head - (rail.confirmations - 1) })) as bigint;
  const now = (await rail.token.balanceOf(w.address)) as bigint;
  const amount = confirmed < now ? confirmed : now;
  if (amount === 0n) return null;
  const escrowAddr = await rail.escrow.getAddress();
  const topUp = ethers.parseEther(rail.chain.gasTopUp);
  if ((await rail.provider.getBalance(w.address)) < topUp / 2n) {
    await (await rail.operator.sendTransaction({ to: w.address, value: topUp })).wait();
  }
  const token = new ethers.Contract(await rail.token.getAddress(), TOKEN_ABI, w);
  if (((await token.allowance(w.address, escrowAddr)) as bigint) < amount) {
    await (await token.approve(escrowAddr, ethers.MaxUint256)).wait();
  }
  const escrow = new ethers.Contract(escrowAddr, ESCROW_ABI, w);
  const tx = await escrow.deposit(amount, accountRef);
  await tx.wait();
  return tx.hash;
}
```

Sepolia's registry values keep every behaviour of the old `sepolia.ts`: `maxRange` 1000 (the old 1000-block step), `confirmations` 3 (the old default), `gasTopUp` `'0.006'` (the old top-up, sent below `0.003`), HKDF info `settlx-sepolia-deposit`, and a 6-decimal token makes every conversion the identity.

- [ ] **Step 5: Write the shim `services/deal-engine/src/rails/sepolia.ts`**

```ts
/**
 * Ethereum Sepolia's rail by the names it had before the chain registry, for
 * the scripts and tests that name it (e2e-*.ts, migrate-custody-v2.ts). The
 * rail itself is the generic EVM rail (rails/evm.ts); new code uses that.
 */
import { evmRail, type EvmRail } from './evm';

export {
  depositEvent, depositWallet, devnetDeposit, devnetMintTo, evmOriginId, evmRedemptionRef, forwardReceived,
  payEvmWithdrawal, payoutFloat, sweepEscrow, transfersInto,
} from './evm';

export const SEPOLIA_CHAIN_ID = 11155111n;
export type SepoliaRail = EvmRail;

export function sepoliaRail(): EvmRail | null {
  return evmRail('ethereum-sepolia');
}
```

- [ ] **Step 6: Run the new test, the typecheck and the whole suite**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/evm.test.ts && npx tsc --noEmit && npx jest`
Expected: `evm.test.ts` 9 tests pass; tsc silent; the full run passes with one suite more than the baseline. Every importer of `./sepolia` (`runtime.ts`, `server.ts`, `accounts/returns.ts`, `reserves/*`, the e2e scripts) still compiles through the shim.

- [ ] **Step 7: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/rails/evm.ts services/deal-engine/src/rails/sepolia.ts services/deal-engine/src/rails/evm.test.ts
git diff --cached --name-only
git commit -m "The deal-engine builds an EVM rail from any registry chain whose environment is complete, and converts amounts between the chain's token and the 6-decimal mirror at the rail's edge; Sepolia's rail, its receiving addresses and its old module names are unchanged"
```

---

### Task 3: Deposit crediting and quotes in mirror units

**Files:**
- Modify: `services/deal-engine/src/rails/evm-deposits.ts` (the header paragraph lines 7-12, `EvmDepositDeps` lines 20-37, `issue` lines 43-56, `maxRange: 1000` line 63)
- Modify: `services/deal-engine/src/rails/fees.ts` (import line 1; insert after `depositGross`, which ends at line 35)
- Create: `services/deal-engine/src/rails/evm-deposits.units.test.ts`
- Create: `services/deal-engine/src/rails/fees.units.test.ts`

**Interfaces:**
- Consumes: `TokenUnits`, `tokenUnits`, `MIRROR_UNITS` from `@settlx/shared`.
- Produces:
  - `EvmDepositDeps.toMirror?: (tokenUnits: bigint) => Promise<bigint> | bigint` (the identity when unset) and `EvmDepositDeps.maxRange?: number` (1000 when unset)
  - `depositNetOn(gross: bigint, units: TokenUnits): bigint` and `depositGrossOn(net: bigint, units: TokenUnits): bigint` in `fees.ts`

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/rails/fees.units.test.ts`:

```ts
import { MIRROR_UNITS, tokenUnits } from '@settlx/shared';
import { depositGross, depositGrossOn, depositNet, depositNetOn } from './fees';

describe('deposit quotes on a rail whose token has other decimals', () => {
  it('are depositNet and depositGross on a 6-decimal token', () => {
    for (const g of [0n, 1n, 499n, 500n, 1_000_000n, 123_456_789n]) expect(depositNetOn(g, MIRROR_UNITS)).toBe(depositNet(g));
    for (const n of [1n, 499n, 998n, 1_000_000n, 123_456_789n]) expect(depositGrossOn(n, MIRROR_UNITS)).toBe(depositGross(n));
  });

  it('on 18 decimals, quote what the escrow really leaves once rounded down to mirror units', () => {
    const u = tokenUnits(18);
    // The escrow takes 0.2% in token units, exactly: 1.998 of 999, where the mirror figure truncates to 1.
    expect(depositNet(999n)).toBe(998n);
    expect(depositNetOn(999n, u)).toBe(997n);
    for (const net of [1n, 499n, 998n, 999n, 1_000_000n, 123_456_789n, 99_999_999_999n]) {
      const g = depositGrossOn(net, u);
      expect(depositNetOn(g, u)).toBeGreaterThanOrEqual(net);
      expect(depositNetOn(g - 1n, u)).toBeLessThan(net);
    }
    expect(depositGrossOn(0n, u)).toBe(0n);
  });
});
```

`services/deal-engine/src/rails/evm-deposits.units.test.ts`:

```ts
import type { Checkpoint } from '@securex/core';
import { tokenUnits } from '@settlx/shared';
import { creditEvmDeposits, type EvmDepositDeps } from './evm-deposits';
import type { Credit } from './deposits';

const E18 = 10n ** 18n;

function deposit(n: number, accountRef: string, block: number, gross: bigint) {
  const fee = (gross * 20n) / 10_000n;
  return {
    args: { depositRef: `0xdep${n}`, accountRef, depositor: '0xwallet', gross, fee, net: gross - fee },
    blockNumber: block, transactionHash: `0xtx${n}`,
  };
}

function world(events: ReturnType<typeof deposit>[], toMirror?: EvmDepositDeps['toMirror']) {
  const minted: Array<{ to: string; amount: bigint }> = [];
  const credits: Credit[] = [];
  let cp: Checkpoint | null = null;
  const deps: EvmDepositDeps = {
    origin: { getBlockNumber: async () => 100, getBlock: async (n: number) => ({ hash: `h${n}` }) },
    escrow: {
      filters: { Deposited: () => ({}) },
      queryFilter: async (_f: unknown, from: number, to: number) => events.filter((e) => e.blockNumber >= from && e.blockNumber <= to),
    },
    confirmations: 3,
    startBlock: 10,
    originId: '0xorigin',
    cursor: { read: async () => cp, write: async (c) => { cp = c; } },
    intentFor: async (ref) => (ref === '0xrefA' ? { id: 'intentA', recipient: '0xBuyer' } : null),
    deposit: async (ref) => {
      const e = events.find((x) => x.args.depositRef === ref);
      return e ? { accountRef: e.args.accountRef, gross: e.args.gross, fee: e.args.fee, net: e.args.net } : null;
    },
    issueDeposit: async (to, amount) => { minted.push({ to, amount }); return { txHash: `0xmint${minted.length}` }; },
    recordCredit: async (c) => { credits.push(c); },
    sweep: async () => null,
    toMirror,
  };
  return { deps, minted, credits };
}

describe('deposits on a token with more decimals than the mirror', () => {
  const u = tokenUnits(18);

  it('mints the net in mirror units, rounded down, and files gross, fee and net in mirror units', async () => {
    const w = world([deposit(1, '0xrefA', 20, 1000n * E18 + 123n)], (v) => u.toMirror(v));
    await creditEvmDeposits(w.deps);
    // net in token units: 998 * 10^18 + 123; rounded down to mirror units: 998_000_000
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000_000n }]);
    expect(w.credits.map((c) => [c.intentId, c.gross, c.fee, c.net])).toEqual([['intentA', 1_000_000_000n, 2_000_000n, 998_000_000n]]);
  });

  it('mints nothing for a deposit worth less than one mirror unit, and still credits the next one', async () => {
    const w = world([deposit(1, '0xrefA', 20, 10n ** 11n), deposit(2, '0xrefA', 30, E18)], async (v) => u.toMirror(v));
    await creditEvmDeposits(w.deps);
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000n }]);
    expect(w.credits).toHaveLength(1);
  });

  it('mints a 6-decimal token as recorded when no conversion is given', async () => {
    const w = world([deposit(1, '0xrefA', 20, 1_000_000_000n)]);
    await creditEvmDeposits(w.deps);
    expect(w.minted).toEqual([{ to: '0xBuyer', amount: 998_000_000n }]);
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/fees.units.test.ts src/rails/evm-deposits.units.test.ts`
Expected: FAIL. `fees.units.test.ts`: `depositNetOn` is not exported. `evm-deposits.units.test.ts`: ts-jest reports `'toMirror' does not exist in type 'EvmDepositDeps'`.

- [ ] **Step 3: Add the two quote functions to `fees.ts`**

In `services/deal-engine/src/rails/fees.ts` replace line 1

```ts
import { keccak256, toUtf8Bytes } from 'ethers';
```

with

```ts
import { keccak256, toUtf8Bytes } from 'ethers';
import type { TokenUnits } from '@settlx/shared';
```

and insert after `depositGross` (its closing `}` at line 35):

```ts

/**
 * What a deposit of `gross` mirror units mints on a rail whose token has
 * `units.decimals`: the escrow takes its 0.2% exactly, in token units, and
 * the net is rounded down to mirror units (rails/evm-deposits.ts). On a
 * 6-decimal token this is depositNet.
 */
export function depositNetOn(gross: bigint, units: TokenUnits): bigint {
  const tokens = units.toToken(gross);
  return units.toMirror(tokens - feeOf(tokens, DEPOSIT_FEE_BPS));
}

/**
 * The smallest deposit, in mirror units, that mints at least `net` on that
 * rail. Never below depositGross(net): the exact fee and the rounding down
 * only ever take more.
 */
export function depositGrossOn(net: bigint, units: TokenUnits): bigint {
  if (net <= 0n) return 0n;
  let gross = depositGross(net);
  while (depositNetOn(gross, units) < net) gross++;
  return gross;
}
```

- [ ] **Step 4: Convert credits in `evm-deposits.ts`**

In the header comment replace

```ts
 * The chain repo's watcher reads `Deposited` events past a confirmation depth
 * and rewinds on a reorg; this tells it who each deposit is for (the buyer's
 * deal address, by the deposit's reference) and mints what the escrow
 * recorded as net -- it took its 0.2% on the spot. A reference nobody opened
```

with

```ts
 * The chain repo's watcher reads `Deposited` events past a confirmation depth
 * and rewinds on a reorg; this tells it who each deposit is for (the buyer's
 * deal address, by the deposit's reference) and mints what the escrow
 * recorded as net -- it took its 0.2% on the spot -- converted to mirror units
 * and rounded down (`toMirror`: a token with more than 6 decimals leaves the
 * remainder in the escrow). A deposit worth less than one mirror unit mints
 * nothing and is passed over. A reference nobody opened
```

In `interface EvmDepositDeps`, after the line `log?: (msg: string, detail?: unknown) => void;` add:

```ts
  /** Token units to mirror units, rounded down (rails/evm.ts tokenUnitsOf); the identity when unset (a 6-decimal token). */
  toMirror?: (tokenUnits: bigint) => Promise<bigint> | bigint;
  /** The widest log window the chain's RPC accepts (its registry entry); 1000 when unset. */
  maxRange?: number;
```

After `let minted = 0;` add:

```ts
  const mirror = d.toMirror ?? ((v: bigint) => v);
```

Replace the `issue` function

```ts
    issue: async (_token: string, to: string, net: bigint, origin: string, depositRef: string) => {
      if (to === NOBODY) return { hash: '', wait: async () => undefined };
      // Read back by the deposit's own reference, so the credit is filed
      // under the right deposit even when one buyer has several.
      const dep = await d.deposit(depositRef);
      const intent = dep && await d.intentFor(dep.accountRef);
      if (!dep || !intent) throw new Error(`deposit ${depositRef} could not be read back`);
      const r = await d.issueDeposit(to, net, origin, depositRef);
      await d.recordCredit({
        intentId: intent.id, depositRef, gross: dep.gross, fee: dep.fee, net, mintTx: r.txHash,
      });
      if (r.txHash) minted++;
      return { hash: r.txHash ?? '', wait: async () => undefined };
    },
```

with

```ts
    issue: async (_token: string, to: string, net: bigint, origin: string, depositRef: string) => {
      if (to === NOBODY) return { hash: '', wait: async () => undefined };
      // Read back by the deposit's own reference, so the credit is filed
      // under the right deposit even when one buyer has several.
      const dep = await d.deposit(depositRef);
      const intent = dep && await d.intentFor(dep.accountRef);
      if (!dep || !intent) throw new Error(`deposit ${depositRef} could not be read back`);
      // Mirror units from here on: what the escrow recorded, rounded down. The fee is what the rounding
      // leaves of the gross, so gross = fee + net still holds in the books.
      const netMirror = await mirror(net);
      const grossMirror = await mirror(dep.gross);
      if (netMirror === 0n) {
        log('a deposit is worth less than one mirror unit; not credited', { depositRef });
        return { hash: '', wait: async () => undefined };
      }
      const r = await d.issueDeposit(to, netMirror, origin, depositRef);
      await d.recordCredit({
        intentId: intent.id, depositRef, gross: grossMirror, fee: grossMirror - netMirror, net: netMirror, mintTx: r.txHash,
      });
      if (r.txHash) minted++;
      return { hash: r.txHash ?? '', wait: async () => undefined };
    },
```

In the `runEvmDepositsOnce({...})` call replace `maxRange: 1000,` with `maxRange: d.maxRange ?? 1000,`.

On a 6-decimal token every recorded figure is unchanged: the escrow's `gross` is `fee + net`, so `grossMirror - netMirror` is the recorded fee, and a 6-decimal deposit is never worth less than one unit.

- [ ] **Step 5: Run the new and the old tests, then everything**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/fees.units.test.ts src/rails/evm-deposits.units.test.ts src/rails/fees.test.ts src/rails/evm-deposits.test.ts && npx tsc --noEmit && npx jest`
Expected: the four files pass (the two old ones unmodified); tsc silent; full run all passing.

- [ ] **Step 6: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/rails/fees.ts services/deal-engine/src/rails/evm-deposits.ts services/deal-engine/src/rails/fees.units.test.ts services/deal-engine/src/rails/evm-deposits.units.test.ts
git diff --cached --name-only
git commit -m "EVM deposits are credited in mirror units, rounded down, and quoted with the escrow's exact fee in token units, so a token with more decimals than the mirror is neither over-minted nor left a unit short; a 6-decimal token is credited and quoted as before"
```

---

### Task 4: One rail lookup (`rails/rail-of.ts`), the pass over every EVM rail, returns and wallet checks

**Files:**
- Create: `services/deal-engine/src/rails/rail-of.ts`
- Create: `services/deal-engine/src/rails/rail-of.test.ts`
- Create: `services/deal-engine/src/modes.evm.test.ts`
- Modify: `services/deal-engine/src/rails/runtime.ts` (imports lines 21-28, `Network` line 33, `sepoliaOrigin` lines 39-41, `availableRails` lines 44-50, `sepoliaTick` lines 127-184, `publicPayoutDeps.redemption` lines 246-255, `railsTick` lines 265-271)
- Modify: `services/deal-engine/src/rails/availability.ts` (lines 1 and 18)
- Modify: `services/deal-engine/src/accounts/returns.ts` (lines 5-7 and 38-50)
- Modify: `services/deal-engine/src/modes.ts` (line 40 and the imports)

**Interfaces:**
- Consumes: `evmRail`, `evmRails`, `evmOriginId`, `payoutFloat`, `maxPayoutOf`, `tokenUnitsOf`, `evmRedemptionRef`, `railVar`, `type EvmRail` (Task 2); `EvmDepositDeps.toMirror` and `maxRange` (Task 3).
- Produces (from `rails/rail-of.ts`):
  - `type Network = 'stellar-testnet' | EvmNetwork`
  - `type RailRef = { kind: 'stellar'; network: 'stellar-testnet'; rail: StellarRail } | { kind: 'evm'; network: EvmNetwork; rail: EvmRail }`
  - `railOf(network: string): RailRef` (throws `this deployment has no <network> rail`)
  - `originOf(network: string): string`
  - `hotBalanceOf(network: string, decimals: number): Promise<bigint>`
  - `maxPerWithdrawalOf(network: string): Promise<bigint | null>`
  - `railUnitsOf(network: string): Promise<TokenUnits>`
  - `blockSecondsOf(network: string): number`
  - `interface RailDescription { network: string; kind: 'evm' | 'stellar'; label: string; testnet: boolean; explorerTx: string; chainId?: number; decimals?: number }` and `railDescription(network: string, decimals?: number): RailDescription`
- `runtime.ts` keeps exporting `Network` (re-exported), `stellarOrigin`, `sepoliaOrigin`, `availableRails`, `RAILS_EVERY_MS`, `startRails`, `railsTick`, `eraseTick`, `publicPayoutDeps`, and adds `evmOrigin(rail: EvmRail): string`.

- [ ] **Step 1: Write the failing tests**

`services/deal-engine/src/rails/rail-of.test.ts`:

```ts
import { blockSecondsOf, railDescription } from './rail-of';

const SEPOLIA_ENV = {
  RAILS_SEPOLIA_KEY: '0x' + '11'.repeat(32), RAILS_SEPOLIA_RPC: 'http://127.0.0.1:1',
  RAILS_SEPOLIA_ESCROW: '0x' + '22'.repeat(20), RAILS_SEPOLIA_PAYOUT: '0x' + '33'.repeat(20), RAILS_SEPOLIA_TOKEN: '0x' + '44'.repeat(20),
};

describe('what the app is told about a rail', () => {
  it('describes Sepolia from the registry, and Stellar as before', () => {
    expect(railDescription('ethereum-sepolia', 6)).toEqual({
      network: 'ethereum-sepolia', kind: 'evm', label: 'Ethereum Sepolia', testnet: true,
      explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', chainId: 11155111, decimals: 6,
    });
    expect(railDescription('stellar-testnet')).toEqual({
      network: 'stellar-testnet', kind: 'stellar', label: 'Stellar', testnet: true,
      explorerTx: 'https://stellar.expert/explorer/testnet/tx/{tx}',
    });
    expect(() => railDescription('base-mainnet')).toThrow('base-mainnet is not a rail');
  });

  it('gives Sepolia its 12 s blocks and Stellar its 5 s ledgers, whether the rail is configured or not', () => {
    expect(blockSecondsOf('ethereum-sepolia')).toBe(12);
    expect(blockSecondsOf('stellar-testnet')).toBe(5);
  });
});

describe('railOf', () => {
  const saved = { ...process.env };
  afterEach(() => { process.env = { ...saved }; });
  /** A fresh module registry, so the rails are built from the environment set by the test. */
  const fresh = () => {
    let mod!: typeof import('./rail-of');
    jest.isolateModules(() => { mod = require('./rail-of'); });
    return mod;
  };
  const clearRails = () => { for (const k of Object.keys(process.env)) if (k.startsWith('RAILS_')) delete process.env[k]; };

  it('names a rail this deployment does not run', () => {
    clearRails();
    const { railOf } = fresh();
    expect(() => railOf('ethereum-sepolia')).toThrow('this deployment has no ethereum-sepolia rail');
    expect(() => railOf('stellar-testnet')).toThrow('this deployment has no stellar-testnet rail');
    expect(() => railOf('base-mainnet')).toThrow('this deployment has no base-mainnet rail');
  });

  it('finds a configured EVM rail by its network, and its origin is its chain id', () => {
    clearRails();
    Object.assign(process.env, SEPOLIA_ENV);
    const { railOf, originOf } = fresh();
    expect(railOf('ethereum-sepolia')).toMatchObject({ kind: 'evm', network: 'ethereum-sepolia' });
    expect(originOf('ethereum-sepolia')).toBe('0x' + '0'.repeat(58) + 'aa36a7');
  });
});
```

(`0xaa36a7` is 11155111.)

`services/deal-engine/src/modes.evm.test.ts`:

```ts
import { ethers } from 'ethers';
import { EVM_CHAINS } from '@settlx/shared';
import { normaliseWallet, walletValidForChain } from './modes';

const EVM = ethers.Wallet.createRandom().address;
const G = 'GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H';

describe('wallets on every EVM chain of the registry', () => {
  it('accepts an EVM address and refuses a Stellar key on each, and stores the address checksummed', () => {
    for (const c of EVM_CHAINS) {
      expect(walletValidForChain(c.network, EVM)).toBe(true);
      expect(walletValidForChain(c.network, G)).toBe(false);
      expect(normaliseWallet(c.network, EVM.toLowerCase())).toBe(EVM);
    }
  });

  it('still reads the ethereum- and bnb- prefixes as EVM, for chains named before the registry', () => {
    expect(walletValidForChain('ethereum-mainnet', EVM)).toBe(true);
    expect(walletValidForChain('bnb-mainnet', EVM)).toBe(true);
    expect(walletValidForChain('unknown-chain', EVM)).toBe(false);
  });
});
```

- [ ] **Step 2: Run them to see the first fail**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/rail-of.test.ts src/modes.evm.test.ts`
Expected: `rail-of.test.ts` FAILS with `Cannot find module './rail-of'`. `modes.evm.test.ts` already passes in Phase 1 (Sepolia's id starts with `ethereum-`); it pins what Task 9's six new ids must also get.

- [ ] **Step 3: Write `services/deal-engine/src/rails/rail-of.ts`**

```ts
import { evmChain, MIRROR_UNITS, type EvmNetwork, type TokenUnits } from '@settlx/shared';
import { assetBalance, stellarRail, type StellarRail } from './stellar';
import { evmOriginId, evmRail, maxPayoutOf, payoutFloat, tokenUnitsOf, type EvmRail } from './evm';
import { stellarOriginId } from './fees';

/**
 * Which rail a network is. Every place that asked "Stellar, or else Sepolia?"
 * asks this instead, so a chain added to the registry (@settlx/shared
 * evm-chains.ts) is handled everywhere at once.
 */
export type Network = 'stellar-testnet' | EvmNetwork;

export type RailRef =
  | { kind: 'stellar'; network: 'stellar-testnet'; rail: StellarRail }
  | { kind: 'evm'; network: EvmNetwork; rail: EvmRail };

const STELLAR_EXPLORER_TX = 'https://stellar.expert/explorer/testnet/tx/{tx}';
/** A Stellar ledger closes about every 5 s. */
const STELLAR_BLOCK_SECONDS = 5;

/** The configured rail of `network`; throws, naming it, when this deployment has none. */
export function railOf(network: string): RailRef {
  if (network === 'stellar-testnet') {
    const rail = stellarRail();
    if (rail) return { kind: 'stellar', network, rail };
  } else {
    const rail = evmRail(network);
    if (rail) return { kind: 'evm', network: rail.network, rail };
  }
  throw new Error(`this deployment has no ${network} rail`);
}

/** The Issuer's bucket for the rail's chain: the Stellar passphrase's, or the EVM chain id's. */
export function originOf(network: string): string {
  const r = railOf(network);
  return r.kind === 'stellar' ? stellarOriginId(r.rail.passphrase) : evmOriginId(r.rail.chainId);
}

/** What the rail's hot wallet can pay now, in mirror units: the Stellar treasury, or the payout contract's float. */
export async function hotBalanceOf(network: string, decimals: number): Promise<bigint> {
  const r = railOf(network);
  return r.kind === 'stellar' ? assetBalance(r.rail, r.rail.treasury.publicKey(), decimals) : payoutFloat(r.rail);
}

/** The most one payment may take on the rail, in mirror units; null where there is no cap (Stellar). */
export async function maxPerWithdrawalOf(network: string): Promise<bigint | null> {
  const r = railOf(network);
  return r.kind === 'evm' ? maxPayoutOf(r.rail) : null;
}

/** How mirror amounts map to the rail's token: its decimals on an EVM chain; the identity on Stellar. */
export async function railUnitsOf(network: string): Promise<TokenUnits> {
  const r = railOf(network);
  return r.kind === 'evm' ? tokenUnitsOf(r.rail) : MIRROR_UNITS;
}

/** Average block time, for ETAs. From the registry, so a row on a chain no longer configured still reads. */
export function blockSecondsOf(network: string): number {
  return evmChain(network)?.blockSeconds ?? STELLAR_BLOCK_SECONDS;
}

export interface RailDescription {
  network: string;
  kind: 'evm' | 'stellar';
  label: string;
  testnet: boolean;
  /** `{tx}` is replaced by a transaction hash. */
  explorerTx: string;
  chainId?: number;
  /** The token's decimals, where known. */
  decimals?: number;
}

/** What the app is told about a rail besides its contracts. */
export function railDescription(network: string, decimals?: number): RailDescription {
  if (network === 'stellar-testnet') {
    return { network, kind: 'stellar', label: 'Stellar', testnet: true, explorerTx: STELLAR_EXPLORER_TX };
  }
  const c = evmChain(network);
  if (!c) throw new Error(`${network} is not a rail`);
  return {
    network, kind: 'evm', label: c.label, testnet: c.testnet, explorerTx: c.explorerTx, chainId: c.chainId,
    ...(decimals === undefined ? {} : { decimals }),
  };
}
```

- [ ] **Step 4: Point `availability.ts` at the shared type**

In `services/deal-engine/src/rails/availability.ts`, after line 1 (`import { planLegs } from '@settlx/securex';`) add:

```ts
import type { EvmNetwork } from '@settlx/shared';
```

and replace line 18

```ts
export type Network = 'stellar-testnet' | 'ethereum-sepolia';
```

with

```ts
export type Network = 'stellar-testnet' | EvmNetwork;
```

- [ ] **Step 5: Loop `runtime.ts` over the EVM rails**

5a. Replace the import block (lines 21-28):

```ts
import { stellarOriginId } from './fees';
import {
  assetBalance, depositKeypair, payWithdrawal, receivesAsset, stellarRail, sweepCredit, type StellarRail,
} from './stellar';
import {
  depositEvent, evmOriginId, evmRedemptionRef, forwardReceived, payEvmWithdrawal, payoutFloat, sepoliaRail, sweepEscrow,
  type SepoliaRail,
} from './sepolia';
```

with:

```ts
import { stellarOriginId } from './fees';
import {
  assetBalance, depositKeypair, payWithdrawal, receivesAsset, stellarRail, sweepCredit, type StellarRail,
} from './stellar';
import {
  depositEvent, evmOriginId, evmRail, evmRails, evmRedemptionRef, forwardReceived, payEvmWithdrawal, payoutFloat, railVar,
  sweepEscrow, tokenUnitsOf, type EvmRail,
} from './evm';
import type { Network } from './rail-of';

export type { Network };
```

5b. Delete line 33: `export type Network = 'stellar-testnet' | 'ethereum-sepolia';`

5c. Replace lines 39-50:

```ts
export function sepoliaOrigin(rail: SepoliaRail): string {
  return evmOriginId(rail.chainId);
}

/** The rails this deployment has, by network. */
export function availableRails(): Network[] {
  // Ethereum first: it is the default chain wherever one is picked.
  return [
    ...(sepoliaRail() ? ['ethereum-sepolia' as const] : []),
    ...(stellarRail() ? ['stellar-testnet' as const] : []),
  ];
}
```

with:

```ts
export function evmOrigin(rail: EvmRail): string {
  return evmOriginId(rail.chainId);
}

/** Sepolia's origin by its old name (the e2e scripts). */
export const sepoliaOrigin = evmOrigin;

/** The rails this deployment has, by network. */
export function availableRails(): Network[] {
  // The EVM chains in registry order, Ethereum Sepolia first: it is the default chain wherever one is picked.
  return [
    ...evmRails().map((r) => r.network),
    ...(stellarRail() ? ['stellar-testnet' as const] : []),
  ];
}
```

5d. Replace the whole `sepoliaTick` function (from `async function sepoliaTick(repo: DealRepository, sx: Sx, rail: SepoliaRail, log: Log) {` to its closing `}` before `/** How long a closed deal stays readable before it is erased. */`) with:

```ts
async function evmTick(repo: DealRepository, sx: Sx, rail: EvmRail, log: Log) {
  // Plain transfers to a deposit's own receiving address (from an exchange,
  // any wallet): forwarded into the deposit contract once confirmed, so the
  // watcher below credits them like any deposit.
  if (rail.depositSeed) {
    for (const i of await repo.watchedDealDeposits(rail.network)) {
      try {
        const tx = await forwardReceived(rail, i.id, i.accountRef);
        if (tx) log(`${rail.network}: forwarded a transfer to a receiving address into the deposit contract`, { depositId: i.id, tx });
      } catch (e) {
        log(`${rail.network}: could not forward a received transfer, will retry`, { depositId: i.id, error: String(e) });
      }
    }
  }
  const cursorName = `${rail.network}:${await rail.escrow.getAddress()}`;
  const toMirror = async (v: bigint) => (await tokenUnitsOf(rail)).toMirror(v);
  const deposits = await creditEvmDeposits({
    origin: rail.provider,
    escrow: rail.escrow,
    confirmations: rail.confirmations,
    startBlock: rail.startBlock,
    maxRange: rail.chain.maxRange,
    originId: evmOrigin(rail),
    cursor: { read: () => repo.railCursor(cursorName), write: (cp) => repo.saveRailCursor(cursorName, cp) },
    intentFor: async (accountRef) => {
      const i = await repo.findDepositIntentByAccountRef(accountRef.toLowerCase());
      return i && i.network === rail.network && i.recipient ? { id: i.id, recipient: i.recipient } : null;
    },
    deposit: (ref) => depositEvent(rail, ref),
    issueDeposit: (to, amount, origin, ref) => sx.issueDeposit(to, amount, origin, ref),
    recordCredit: (c) => repo.recordDepositCredit({
      intentId: c.intentId, depositRef: c.depositRef,
      gross: c.gross.toString(), fee: c.fee.toString(), net: c.net.toString(), mintTx: c.mintTx,
    }),
    toMirror,
    sweep: async () => {
      // With a vault registry the reserve planner spreads the escrow into
      // vaults; it is not swept whole into one treasury.
      if (process.env[railVar(rail.chain, 'REGISTRY')]) {
        // Less than one mirror unit left (a token with more decimals) counts as empty: nothing would ever sweep it.
        if ((await toMirror((await rail.token.balanceOf(await rail.escrow.getAddress())) as bigint)) === 0n) {
          await repo.markNetworkCreditsSwept(rail.network, 'swept-to-vaults');
        }
        return null;
      }
      // A deposit is credited only once it is confirmed, and by then an
      // earlier sweep may already have moved its money. So with nothing left
      // in the escrow, every credit is swept, whichever sweep took it.
      const tx = await sweepEscrow(rail);
      await repo.markNetworkCreditsSwept(rail.network, tx ?? 'swept-earlier');
      return tx;
    },
    log,
  });
  const withdrawals = await runWithdrawals({
    ...withdrawalDeps(repo, sx, rail.network, evmOrigin(rail), log),
    pay: (w) => payEvmWithdrawal(rail, w.destination, w.gross, w.payoutNonce!),
    treasuryBalance: () => payoutFloat(rail),
    canReceive: (w) => publicReceives(rail.network, w.destination),
  });
  return { deposits, withdrawals };
}
```

The only visible difference on Sepolia is the log prefix: `sepolia:` becomes the network id, `ethereum-sepolia:`.

5e. In `publicPayoutDeps`, replace:

```ts
      if (network === 'stellar-testnet') return stellarRail() ? { redemptionRef: publicRedemptionSeed(collectRef), payoutNonce: null } : null;
      if (network === 'ethereum-sepolia') {
        const rail = sepoliaRail();
        if (!rail) return null;
        const nonce = publicPayoutNonce(collectRef);
        return { redemptionRef: await evmRedemptionRef(rail, destination, gross, nonce), payoutNonce: nonce.toString() };
      }
      return null;
```

with:

```ts
      if (network === 'stellar-testnet') return stellarRail() ? { redemptionRef: publicRedemptionSeed(collectRef), payoutNonce: null } : null;
      const rail = evmRail(network);
      if (!rail) return null;
      const nonce = publicPayoutNonce(collectRef);
      return { redemptionRef: await evmRedemptionRef(rail, destination, gross, nonce), payoutNonce: nonce.toString() };
```

5f. In `railsTick`, replace:

```ts
  const stellar = stellarRail();
  const sepolia = sepoliaRail();
  for (const [name, run] of [
    ['stellar-testnet', stellar && (() => stellarTick(repo, sx, stellar, decimals, log))],
    ['ethereum-sepolia', sepolia && (() => sepoliaTick(repo, sx, sepolia, log))],
  ] as const) {
```

with:

```ts
  const stellar = stellarRail();
  const runs = [
    ['stellar-testnet', stellar ? () => stellarTick(repo, sx, stellar, decimals, log) : null] as const,
    ...evmRails().map((rail) => [rail.network, () => evmTick(repo, sx, rail, log)] as const),
  ];
  for (const [name, run] of runs) {
```

The loop body stays as it is: one network down does not stop the others.

- [ ] **Step 6: `accounts/returns.ts` through `railOf`**

Replace lines 5-7:

```ts
import { findByMemo, stellarRail } from '../rails/stellar';
import { evmRedemptionRef, sepoliaRail } from '../rails/sepolia';
import { sepoliaOrigin, stellarOrigin } from '../rails/runtime';
```

with:

```ts
import { findByMemo } from '../rails/stellar';
import { evmRedemptionRef } from '../rails/evm';
import { originOf, railOf } from '../rails/rail-of';
```

Replace lines 38-50:

```ts
  if (w.network === 'stellar-testnet') {
    const rail = stellarRail()!;
    paidTx = await findByMemo(rail, rail.treasury.publicKey(), w.redemptionRef);
  } else {
    const rail = sepoliaRail()!;
    const ref = await evmRedemptionRef(rail, w.destination, gross, BigInt(w.payoutNonce!));
    if (await rail.payout.paid(ref)) paidTx = `paid:${ref}`;
  }
  if (paidTx) {
    await repo.updateWithdrawal(w.id, { status: 'PAID', payTx: paidTx, error: null });
    return { alreadyPaid: true, txHash: null };
  }
  const origin = w.network === 'stellar-testnet' ? stellarOrigin(stellarRail()!) : sepoliaOrigin(sepoliaRail()!);
```

with:

```ts
  const r = railOf(w.network);
  if (r.kind === 'stellar') {
    paidTx = await findByMemo(r.rail, r.rail.treasury.publicKey(), w.redemptionRef);
  } else {
    const ref = await evmRedemptionRef(r.rail, w.destination, gross, BigInt(w.payoutNonce!));
    if (await r.rail.payout.paid(ref)) paidTx = `paid:${ref}`;
  }
  if (paidTx) {
    await repo.updateWithdrawal(w.id, { status: 'PAID', payTx: paidTx, error: null });
    return { alreadyPaid: true, txHash: null };
  }
  const origin = originOf(w.network);
```

`accounts/returns.test.ts` stays unmodified: its refusals happen before any rail is touched, and its `jest.mock('../rails/sepolia', ...)` still resolves because the shim exists.

- [ ] **Step 7: `modes.ts` asks the registry**

In `services/deal-engine/src/modes.ts` add to the imports:

```ts
import { isEvmNetwork } from '@settlx/shared';
```

and replace line 40:

```ts
const isEvmChain = (chain: string) => chain.startsWith('ethereum-') || chain.startsWith('bnb-');
```

with:

```ts
/** Every chain of the EVM registry; the ethereum- and bnb- prefixes stay for chains named before it. */
const isEvmChain = (chain: string) => isEvmNetwork(chain) || chain.startsWith('ethereum-') || chain.startsWith('bnb-');
```

- [ ] **Step 8: Run the new tests, the typecheck and everything**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/rail-of.test.ts src/modes.evm.test.ts src/accounts/returns.test.ts src/rails/availability.test.ts && npx tsc --noEmit && npx jest`
Expected: all pass; tsc silent. If tsc reports `sepoliaOrigin`, `stellarOrigin` or `Network` missing from `./runtime` in an e2e script, an export was dropped by mistake: `runtime.ts` must still export all three.

- [ ] **Step 9: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/rails/rail-of.ts services/deal-engine/src/rails/rail-of.test.ts services/deal-engine/src/modes.evm.test.ts services/deal-engine/src/rails/runtime.ts services/deal-engine/src/rails/availability.ts services/deal-engine/src/accounts/returns.ts services/deal-engine/src/modes.ts
git diff --cached --name-only
git commit -m "Which rail a network is comes from one lookup, and the rails pass, the public payouts' references and stuck-payout returns run over every configured EVM rail instead of naming Sepolia; with Sepolia the only chain nothing else changes"
```

---

### Task 5: `server.ts` through `railOf`, the test-token route, and the token check at start

**Files:**
- Modify: `services/deal-engine/src/server.ts` (the line numbers below are from 2026-11-13; find each by its quoted text)

**Interfaces:**
- Consumes: from `rails/rail-of.ts` `blockSecondsOf`, `hotBalanceOf`, `maxPerWithdrawalOf`, `originOf`, `railDescription`, `railOf`, `railUnitsOf` (Task 4); from `rails/evm.ts` `checkEvmTokens`, `devnetDeposit`, `devnetMintTo`, `evmRail`, `evmRedemptionRef`, `depositWallet`, `recentLogs`, `tokenUnitsOf` (Task 2); from `rails/fees.ts` `depositGrossOn`, `depositNetOn` (Task 3).
- Produces, for the web (Tasks 13-14):
  - every rail object in `rails: [...]` responses gains `kind: 'evm' | 'stellar'`, `label`, `testnet`, `explorerTx`, and on EVM `decimals` and `testToken`; the existing `network`, `asset`, `devnet`, `chainId`, `escrow` are unchanged;
  - every EVM deposit object gains `tokenUnits` (string, the declared amount in the token's base units) and `tokenDecimals` (number);
  - `POST /v1/rails/:network/test-token` `{ address }` answers `{ txHash, amount: '5000' }`; `POST /v1/rails/sepolia/test-usdc` stays, as Sepolia's alias.

There is no unit test for `server.ts` routes (the server needs Postgres); the logic moved into `rail-of.ts`, `evm.ts` and `fees.ts` is tested there. This task's test cycle is the typecheck, the full suite, and the grep in Step 15.

- [ ] **Step 1: Imports**

Replace (line 32):

```ts
import { DEPOSIT_FEE_BPS, WITHDRAW_FEE_BPS, depositGross, depositNet, withdrawNet } from './rails/fees';
```

with:

```ts
import { DEPOSIT_FEE_BPS, WITHDRAW_FEE_BPS, depositGrossOn, depositNetOn, withdrawNet } from './rails/fees';
```

Replace (line 35):

```ts
import { startRails, stellarOrigin, sepoliaOrigin, availableRails, RAILS_EVERY_MS, type Network } from './rails/runtime';
```

with:

```ts
import { startRails, availableRails, RAILS_EVERY_MS, type Network } from './rails/runtime';
import { blockSecondsOf, hotBalanceOf, maxPerWithdrawalOf, originOf, railDescription, railOf, railUnitsOf } from './rails/rail-of';
```

Replace (line 37):

```ts
import { sepoliaRail, devnetDeposit, devnetMintTo, evmRedemptionRef, payoutFloat, depositWallet, transfersInto } from './rails/sepolia';
```

with:

```ts
import { checkEvmTokens, depositWallet, devnetDeposit, devnetMintTo, evmRail, evmRedemptionRef, recentLogs, tokenUnitsOf } from './rails/evm';
```

- [ ] **Step 2: `describeRail` (lines 5082-5094)**

Replace:

```ts
/** What the app shows about one rail. */
async function describeRail(network: Network) {
  const devnet = (await securexEnv()).chainId === DEVNET_CHAIN_ID;
  if (network === 'stellar-testnet') {
    const r = stellarRail()!;
    return { network, asset: { code: r.asset.code, issuer: r.asset.issuer! }, devnet: devnet && !!r.issuer };
  }
  const r = sepoliaRail()!;
  return {
    network, chainId: Number(r.chainId), asset: { code: 'USDC', token: await r.token.getAddress() },
    escrow: await r.escrow.getAddress(), devnet: devnet && r.testToken,
  };
}
```

with:

```ts
/**
 * What the app shows about one rail: its name, kind, chain, token decimals,
 * explorer and testnet flag (rails/rail-of.ts), and its contracts.
 */
async function describeRail(network: Network) {
  const devnet = (await securexEnv()).chainId === DEVNET_CHAIN_ID;
  const r = railOf(network);
  if (r.kind === 'stellar') {
    return { ...railDescription(network), asset: { code: r.rail.asset.code, issuer: r.rail.asset.issuer! }, devnet: devnet && !!r.rail.issuer };
  }
  const units = await tokenUnitsOf(r.rail);
  return {
    ...railDescription(network, units.decimals), asset: { code: 'USDC', token: await r.rail.token.getAddress() },
    escrow: await r.rail.escrow.getAddress(), devnet: devnet && r.rail.testToken, testToken: r.rail.testToken,
  };
}
```

- [ ] **Step 3: `depositsOf` (lines 5109-5136)**

Replace:

```ts
  const credits = await repo.depositCredits(rows.map((r) => r.id));
  const sepolia = sepoliaRail();
  return Promise.all(rows.map(async (r) => {
```

with:

```ts
  const credits = await repo.depositCredits(rows.map((r) => r.id));
  return Promise.all(rows.map(async (r) => {
    const evm = r.network ? evmRail(r.network) : null;
    const units = evm ? await tokenUnitsOf(evm) : null;
```

and replace:

```ts
      // Stellar: the account to pay. Sepolia: the reference to deposit with, into `escrow`.
      address: r.accountRef,
      ...(r.network === 'ethereum-sepolia' && sepolia
        ? {
          escrow: await sepolia.escrow.getAddress(), token: await sepolia.token.getAddress(), chainId: Number(sepolia.chainId),
          // An address of its own, for a plain transfer from an exchange or any wallet.
          receiveAddress: depositWallet(sepolia, r.id)?.address ?? null,
        }
        : {}),
```

with:

```ts
      // Stellar: the account to pay. An EVM chain: the reference to deposit with, into `escrow`.
      address: r.accountRef,
      ...(evm && units
        ? {
          escrow: await evm.escrow.getAddress(), token: await evm.token.getAddress(), chainId: Number(evm.chainId),
          // An address of its own, for a plain transfer from an exchange or any wallet.
          receiveAddress: depositWallet(evm, r.id)?.address ?? null,
          // What a wallet sends, in the token's own base units: amountUnits is in mirror units.
          tokenUnits: units.toToken(displayToBase(String(r.declaredAmount), decimals)).toString(),
          tokenDecimals: units.decimals,
        }
        : {}),
```

- [ ] **Step 4: Opening a deal deposit (lines 5227-5250)**

Replace:

```ts
  const gross = depositGross(want);
```

with:

```ts
  // The escrow's fee in the token's units and the rounding down to mirror units are counted (fees.ts).
  const units = await railUnitsOf(network);
  const gross = depositGrossOn(want, units);
```

Replace (in the same route):

```ts
    account = kp.publicKey();
    origin = stellarOrigin(rail);
  } else {
    account = newAccountRef();
    origin = sepoliaOrigin(sepoliaRail()!);
  }
```

with:

```ts
    account = kp.publicKey();
    origin = originOf(network);
  } else {
    account = newAccountRef();
    origin = originOf(network);
  }
```

and replace:

```ts
    fee: ethers.formatUnits(gross - depositNet(gross), pos.env.decimals),
    net: ethers.formatUnits(depositNet(gross), pos.env.decimals),
```

with:

```ts
    fee: ethers.formatUnits(gross - depositNetOn(gross, units), pos.env.decimals),
    net: ethers.formatUnits(depositNetOn(gross, units), pos.env.decimals),
```

- [ ] **Step 5: Both devnet-pay routes (lines 5279-5281 and 5935-5937)**

In each of `/v1/deals/:id/securex/deposits/:depositId/devnet-pay` and `/v1/account/deposits/:depositId/devnet-pay`, replace:

```ts
  const txHash = dep.network === 'stellar-testnet'
    ? await devnetPay(stellarRail()!, dep.accountRef, amount)
    : await devnetDeposit(sepoliaRail()!, amount, dep.accountRef);
```

with:

```ts
  const r = railOf(dep.network as Network);
  const txHash = r.kind === 'stellar'
    ? await devnetPay(r.rail, dep.accountRef, amount)
    : await devnetDeposit(r.rail, amount, dep.accountRef);
```

- [ ] **Step 6: `openRailDeposit` (lines 5849-5857)**

Replace:

```ts
    return { account: kp.publicKey(), origin: stellarOrigin(rail) };
  }
  return { account: newAccountRef(), origin: sepoliaOrigin(sepoliaRail()!) };
```

with:

```ts
    return { account: kp.publicKey(), origin: originOf(network) };
  }
  return { account: newAccountRef(), origin: originOf(network) };
```

- [ ] **Step 7: Opening an account deposit (lines 5912-5917)**

Replace:

```ts
  await repo.createDealDeposit({
    id: depositId, userId: c.userId, dealId: null, recipient: hotWallet()!.address, network,
    account: opened.account, origin: opened.origin,
    gross: ethers.formatUnits(gross, decimals),
    fee: ethers.formatUnits(gross - depositNet(gross), decimals),
    net: ethers.formatUnits(depositNet(gross), decimals),
```

with:

```ts
  const units = await railUnitsOf(network);
  await repo.createDealDeposit({
    id: depositId, userId: c.userId, dealId: null, recipient: hotWallet()!.address, network,
    account: opened.account, origin: opened.origin,
    gross: ethers.formatUnits(gross, decimals),
    fee: ethers.formatUnits(gross - depositNetOn(gross, units), decimals),
    net: ethers.formatUnits(depositNetOn(gross, units), decimals),
```

- [ ] **Step 8: The devnet plain transfer (lines 5946-5952)**

Replace:

```ts
  const dep = (await repo.accountDeposits(c.userId)).find((d) => d.id === (req.params as any).depositId);
  const rail = sepoliaRail();
  if (!dep || dep.network !== 'ethereum-sepolia' || !rail) return reply.code(404).send({ error: 'no such Ethereum deposit on your account' });
```

with:

```ts
  const dep = (await repo.accountDeposits(c.userId)).find((d) => d.id === (req.params as any).depositId);
  const rail = dep?.network ? evmRail(dep.network) : null;
  if (!dep || !rail) return reply.code(404).send({ error: 'no such Ethereum deposit on your account' });
```

- [ ] **Step 9: Deposit progress (lines 6016-6025)**

Replace:

```ts
    if (dep.network === 'ethereum-sepolia') {
      const rail = sepoliaRail()!;
      blockSeconds = 12;
      const head = await rail.provider.getBlockNumber();
      const elapsed = Math.max(0, (Date.now() - new Date(dep.createdAt).getTime()) / 1000);
      const from = Math.max(rail.startBlock, head - Math.ceil(elapsed / 12) - 30);
      const [ev] = await rail.escrow.queryFilter(rail.escrow.filters.Deposited(null, dep.accountRef), from, head);
      const receiver = depositWallet(rail, dep.id);
      const received = receiver ? (await transfersInto(rail, receiver.address, from, head))[0] : undefined;
```

with:

```ts
    const evm = dep.network ? evmRail(dep.network) : null;
    if (evm) {
      const rail = evm;
      blockSeconds = rail.chain.blockSeconds;
      const head = await rail.provider.getBlockNumber();
      const elapsed = Math.max(0, (Date.now() - new Date(dep.createdAt).getTime()) / 1000);
      const from = Math.max(rail.startBlock, head - Math.ceil(elapsed / rail.chain.blockSeconds) - 30);
      // In the windows the chain's RPC accepts, newest first (evm.ts recentLogs): one query when the range fits, as before.
      const [ev] = (await recentLogs(rail, rail.escrow, rail.escrow.filters.Deposited(null, dep.accountRef), from, head)) as ethers.EventLog[];
      const receiver = depositWallet(rail, dep.id);
      const received = receiver
        ? (await recentLogs(rail, rail.token, rail.token.filters.Transfer(null, receiver.address), from, head))
          .map((e) => ({ tx: e.transactionHash, block: e.blockNumber }))[0]
        : undefined;
```

(The rest of that branch, `const at = ...` through the `else` for Stellar, is unchanged.)

- [ ] **Step 10: The latest account withdrawal (lines 6104-6136)**

Replace:

```ts
        if (network === 'ethereum-sepolia') {
          const rail = sepoliaRail()!;
          const rc = await rail.provider.getTransactionReceipt(w.payTx);
```

with:

```ts
        const evm = evmRail(network);
        if (evm) {
          const rail = evm;
          const rc = await rail.provider.getTransactionReceipt(w.payTx);
```

Replace:

```ts
        hot[network] ??= network === 'stellar-testnet'
          ? await assetBalance(stellarRail()!, stellarRail()!.treasury.publicKey(), env.decimals)
          : await payoutFloat(sepoliaRail()!);
```

with:

```ts
        hot[network] ??= await hotBalanceOf(network, env.decimals);
```

Replace:

```ts
      paid, waitingForFunds, blockSeconds: network === 'ethereum-sepolia' ? 12 : 5,
```

with:

```ts
      paid, waitingForFunds, blockSeconds: blockSecondsOf(network),
```

- [ ] **Step 11: Withdrawal references, account and deal (lines 6171-6174 and 6652-6656)**

In `POST /v1/account/withdrawals` replace:

```ts
    } else {
      const payoutNonce = BigInt(`0x${randomBytes(8).toString('hex')}`).toString();
      refs.push({ redemptionRef: await evmRedemptionRef(sepoliaRail()!, l.destination, l.amount, BigInt(payoutNonce)), payoutNonce });
    }
```

with:

```ts
    } else {
      const payoutNonce = BigInt(`0x${randomBytes(8).toString('hex')}`).toString();
      refs.push({ redemptionRef: await evmRedemptionRef(evmRail(l.network)!, l.destination, l.amount, BigInt(payoutNonce)), payoutNonce });
    }
```

In the deal withdrawal route replace:

```ts
    } else {
      const rail = sepoliaRail()!;
      const payoutNonce = BigInt(`0x${randomBytes(8).toString('hex')}`).toString();
      refs.push({ redemptionRef: await evmRedemptionRef(rail, l.destination, l.amount, BigInt(payoutNonce)), payoutNonce });
    }
```

with:

```ts
    } else {
      const rail = evmRail(l.network)!;
      const payoutNonce = BigInt(`0x${randomBytes(8).toString('hex')}`).toString();
      refs.push({ redemptionRef: await evmRedemptionRef(rail, l.destination, l.amount, BigInt(payoutNonce)), payoutNonce });
    }
```

Both legs were validated by `railNetwork` (only configured rails), so `evmRail(l.network)` is never null here, as `sepoliaRail()!` was not.

- [ ] **Step 12: The test-token route (lines 6309-6319)**

Replace:

```ts
/** DEVNET: test USDC on Sepolia for a buyer's own wallet, to deposit with. */
app.post('/v1/rails/sepolia/test-usdc', { preHandler: requireAuth }, async (req, reply) => {
  const rail = sepoliaRail();
  if (!rail?.testToken || (await securexEnv()).chainId !== DEVNET_CHAIN_ID) {
    return reply.code(409).send({ error: 'test USDC is handed out on the devnet only', code: 'RAIL_UNAVAILABLE' });
  }
  const to = String((req.body as any)?.address ?? '');
  if (!ethers.isAddress(to)) return reply.code(400).send({ error: 'that is not an Ethereum address' });
  const txHash = await devnetMintTo(rail, ethers.getAddress(to), 5_000n * 10n ** 6n);
  return reply.send({ txHash, amount: '5000' });
});
```

with:

```ts
/**
 * DEVNET: 5,000 test USDC for a buyer's own wallet, to deposit with, on a
 * test chain whose token is SettlX's own (RAILS_<prefix>_TEST_TOKEN=1). The
 * amount is in mirror units; the rail mints it in the token's own decimals.
 */
async function handOutTestToken(network: string, req: any, reply: any) {
  const rail = evmRail(network);
  if (!rail?.testToken || !rail.chain.testnet || (await securexEnv()).chainId !== DEVNET_CHAIN_ID) {
    return reply.code(409).send({ error: 'test USDC is handed out on the devnet only', code: 'RAIL_UNAVAILABLE' });
  }
  const to = String(req.body?.address ?? '');
  if (!ethers.isAddress(to)) return reply.code(400).send({ error: 'that is not an Ethereum address' });
  const txHash = await devnetMintTo(rail, ethers.getAddress(to), 5_000n * 10n ** 6n);
  return reply.send({ txHash, amount: '5000' });
}

app.post('/v1/rails/:network/test-token', { preHandler: requireAuth }, async (req, reply) =>
  handOutTestToken(String((req.params as any).network), req, reply));

/** Sepolia's by its first path, which the app called before there were other chains. */
app.post('/v1/rails/sepolia/test-usdc', { preHandler: requireAuth }, async (req, reply) =>
  handOutTestToken('ethereum-sepolia', req, reply));
```

- [ ] **Step 13: Rail limits, reserves report, bridge map (lines 6480-6495, 6695, 6737-6748, 6781)**

In `railLimitsBeforeReserve` replace:

```ts
    const hot = network === 'stellar-testnet'
      ? await assetBalance(stellarRail()!, stellarRail()!.treasury.publicKey(), decimals)
      : await payoutFloat(sepoliaRail()!);
```

with:

```ts
    const hot = await hotBalanceOf(network, decimals);
```

replace:

```ts
    const backing = await sx.backing(network === 'stellar-testnet' ? stellarOrigin(stellarRail()!) : sepoliaOrigin(sepoliaRail()!));
```

with:

```ts
    const backing = await sx.backing(originOf(network));
```

and replace:

```ts
      maxPerWithdrawal: network === 'ethereum-sepolia' ? ((await sepoliaRail()!.payout.maxPayout()) as bigint) : null,
```

with:

```ts
      maxPerWithdrawal: await maxPerWithdrawalOf(network),
```

In `GET /v1/rails/reserves` replace:

```ts
    sx.backing(network === 'stellar-testnet' ? stellarOrigin(stellarRail()!) : sepoliaOrigin(sepoliaRail()!)),
```

with:

```ts
    sx.backing(originOf(network)),
```

In `GET /v1/rails/map` replace:

```ts
    const hot = network === 'stellar-testnet'
      ? await assetBalance(stellarRail()!, stellarRail()!.treasury.publicKey(), env.decimals)
      : await payoutFloat(sepoliaRail()!);
```

with:

```ts
    const hot = await hotBalanceOf(network, env.decimals);
```

replace:

```ts
    const minted = await sx.backing(network === 'stellar-testnet' ? stellarOrigin(stellarRail()!) : sepoliaOrigin(sepoliaRail()!));
```

with:

```ts
    const minted = await sx.backing(originOf(network));
```

and replace:

```ts
    ...availableRails().map((n) => n === 'stellar-testnet' ? stellarOrigin(stellarRail()!) : sepoliaOrigin(sepoliaRail()!)),
```

with:

```ts
    ...availableRails().map((n) => originOf(n)),
```

- [ ] **Step 14: Read every token's decimals before listening (in `start()`, line 7635)**

Replace:

```ts
    warnIfSignerKeysAreNotIndependent();
```

with:

```ts
    warnIfSignerKeysAreNotIndependent();
    // A rail whose token has fewer than 6 decimals cannot carry mirror amounts: refused here, before anything is served.
    await checkEvmTokens((msg, detail) => app.log.info({ detail }, msg));
```

- [ ] **Step 15: Typecheck, tidy the imports, grep, run everything**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx tsc --noEmit`
Expected: silent. Then:

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && grep -n "sepoliaRail\|sepoliaOrigin\|stellarOrigin(\|payoutFloat\|'ethereum-sepolia'" src/server.ts; grep -n "assetBalance(" src/server.ts`
Expected: the first grep prints only the `handOutTestToken('ethereum-sepolia', ...)` alias line. If the second prints nothing, remove `assetBalance` from the `./rails/stellar` import on line 30 and run `npx tsc --noEmit` again.

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest`
Expected: all suites pass (the error-code coverage test sees `RAIL_UNAVAILABLE`, already used).

- [ ] **Step 16: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/server.ts
git diff --cached --name-only
git commit -m "The API asks one lookup which rail a network is, describes each rail by kind, label, chain, decimals and explorer, quotes EVM deposits in the token's own units, hands out test tokens on any test chain whose token is SettlX's, and refuses at start a token with fewer than 6 decimals; with Sepolia the only chain its answers are as before, plus the new fields"
```

---

### Task 6: Reserves per EVM chain (vault driver, stamped keys, delays, host signing, secrets)

**Files:**
- Rename: `services/deal-engine/src/rails/reserves/sepolia-vaults.ts` to `services/deal-engine/src/rails/reserves/evm-vaults.ts` (`git mv`), then edit it as below
- Create: `services/deal-engine/src/rails/reserves/sepolia-vaults.ts` (a shim)
- Create: `services/deal-engine/src/rails/reserves/evm-reserves.test.ts`
- Modify: `services/deal-engine/src/rails/reserves/index.ts` (imports lines 4, 8-9; header lines 14-23; `reserveNetworks` lines 41-46; `reserveDrivers` lines 48-59)
- Modify: `services/deal-engine/src/rails/reserves/stamped-keys.ts` (line 43 `PREFIX`, line 62 the EVM check, the header lines 17-18)
- Modify: `services/deal-engine/src/rails/reserves/delay.ts` (line 9)
- Modify: `services/deal-engine/src/rails/reserves/host-sign.ts` (lines 45-47, 94)
- Modify: `services/deal-engine/src/rails/reserves/manual-sign.ts` (line 610)
- Modify: `services/deal-engine/src/secrets.ts` (lines 166-197)
- Modify: `services/deal-engine/.env.example` (a comment block)

**Interfaces:**
- Consumes: `EvmRail`, `evmRail`, `railVar`, `tokenUnitsOf` (Task 2); `EVM_CHAINS`, `isEvmNetwork`, `evmChainById`, `MIRROR_UNITS`, `TokenUnits` (Task 1).
- Produces:
  - `evm-vaults.ts`: `interface EvmVaultDeps` (the old `SepoliaVaultDeps`), `evmVaultDeps(rail: EvmRail, factory: string, registry: string): EvmVaultDeps`, `cosignPath(network: string): string`, `evmReserveDriver(rail: EvmRail, deps: EvmVaultDeps, expected: ExpectedKeys, opts?: { network?: string; units?: () => Promise<TokenUnits> }): ReserveDriver`, and the unchanged `TX_WAIT_MS`, `txWaitMsOf`, `ownerZeroWallet`.
  - `sepolia-vaults.ts` (shim): `sepoliaReserveDriver`, `sepoliaVaultDeps`, `type SepoliaVaultDeps`, `TX_WAIT_MS`, `txWaitMsOf`, `ownerZeroWallet`.
  - `index.ts`: `evmReserveKeys(env?): Map<string, ExpectedKeys>`; `reserveNetworks(env?)` keeps its `{ stellar, sepolia }` shape.
  - `PLATFORM_SECRETS: readonly string[]` (was an `as const` tuple).
  - The co-signer path for any network but Sepolia: `/v1/evm/<network>/transfer-signature` (the co-signer serves it from Task 12; no chain but Sepolia is configured before then).

- [ ] **Step 1: Write the failing test** `services/deal-engine/src/rails/reserves/evm-reserves.test.ts`

```ts
import { ethers } from 'ethers';
import { tokenUnits } from '@settlx/shared';
import { PLATFORM_SECRETS } from '../../secrets';
import type { EvmRail } from '../evm';
import { cosignPath, evmReserveDriver, type EvmVaultDeps } from './evm-vaults';
import { evmReserveKeys } from './index';

const EXPECTED = { cosigner: '0xCO', cold: '0xCOLD' };

function fakeRail(network: string, balance = 0n) {
  const calls: string[] = [];
  const rail = {
    network, chainId: 84532n,
    operator: { reset: () => calls.push('reset') },
    escrow: { target: '0xescrow', sweepTo: async (v: string, a: bigint) => { calls.push(`sweepTo ${v} ${a}`); return { hash: '0xs', wait: async () => ({ status: 1 }) }; } },
    payout: {
      target: '0xpayout', getAddress: async () => '0xpayout',
      park: async (v: string, a: bigint) => { calls.push(`park ${v} ${a}`); return { hash: '0xp', wait: async () => ({ status: 1 }) }; },
    },
    token: { balanceOf: async () => balance },
  } as unknown as EvmRail;
  return { rail, calls };
}
const deps = { factory: {}, registry: {}, vaultAt: () => ({}), cosign: async () => ({ signature: '' }), newServerKey: () => ethers.Wallet.createRandom(), now: () => new Date(0) } as unknown as EvmVaultDeps;

describe('the reserve driver of any EVM chain', () => {
  it('names its own network, and asks the co-signer on that network', () => {
    expect(evmReserveDriver(fakeRail('base-sepolia').rail, deps, EXPECTED).network).toBe('base-sepolia');
    expect(cosignPath('ethereum-sepolia')).toBe('/v1/sepolia/transfer-signature');
    expect(cosignPath('base-sepolia')).toBe('/v1/evm/base-sepolia/transfer-signature');
  });

  it('works in mirror units and moves token units on an 18-decimal token', async () => {
    const { rail, calls } = fakeRail('base-sepolia', 7n * 10n ** 18n + 5n);
    const d = evmReserveDriver(rail, deps, EXPECTED, { units: async () => tokenUnits(18) });
    await d.park('0xV', 7_000_000n);
    await d.sweep('0xV', 1n);
    expect(calls).toEqual([`park 0xV ${7n * 10n ** 18n}`, `sweepTo 0xV ${10n ** 12n}`]);
    expect(await d.hotBalance()).toBe(7_000_000n);
    expect(await d.inflowBalance()).toBe(7_000_000n);
    expect(await d.vaultBalance('0xV')).toBe(7_000_000n);
  });

  it('is unchanged on a 6-decimal token when no units are given', async () => {
    const { rail, calls } = fakeRail('ethereum-sepolia', 123n);
    const d = evmReserveDriver(rail, deps, EXPECTED);
    await d.park('0xV', 7n);
    expect(calls).toEqual(['park 0xV 7']);
    expect(await d.hotBalance()).toBe(123n);
  });
});

describe('which EVM chains run their reserves in vaults', () => {
  const evm = () => ethers.Wallet.createRandom().address;
  it("is each chain with both its factory and registry set, with that chain's stamped pair", () => {
    expect(evmReserveKeys({}).size).toBe(0);
    const [co, cold] = [evm(), evm()];
    const keys = evmReserveKeys({ RAILS_SEPOLIA_FACTORY: evm(), RAILS_SEPOLIA_REGISTRY: evm(), RAILS_SEPOLIA_COSIGNER: co, RAILS_SEPOLIA_COLD: cold });
    expect([...keys.entries()]).toEqual([['ethereum-sepolia', { cosigner: co, cold }]]);
    expect(() => evmReserveKeys({ RAILS_SEPOLIA_FACTORY: evm(), RAILS_SEPOLIA_REGISTRY: evm() })).toThrow(/RAILS_SEPOLIA_COSIGNER and RAILS_SEPOLIA_COLD are required/);
  });
});

describe('the platform secrets', () => {
  it("list each EVM chain's operator key and deposit seed where Sepolia's were, Sepolia's governance key with them", () => {
    const at = PLATFORM_SECRETS.indexOf('RAILS_STELLAR_DEPOSIT_SEED');
    expect(PLATFORM_SECRETS.slice(at + 1, at + 4)).toEqual(['RAILS_SEPOLIA_KEY', 'RAILS_SEPOLIA_GOVERNANCE_KEY', 'RAILS_SEPOLIA_DEPOSIT_SEED']);
    expect(PLATFORM_SECRETS[PLATFORM_SECRETS.length - 1]).toBe('S3_SECRET_ACCESS_KEY');
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/reserves/evm-reserves.test.ts`
Expected: FAIL with `Cannot find module './evm-vaults'`.

- [ ] **Step 3: Move the driver**

```bash
cd "D:/Sermium/SettlX-rc/services/deal-engine"
git mv src/rails/reserves/sepolia-vaults.ts src/rails/reserves/evm-vaults.ts
```

- [ ] **Step 4: Generalise `evm-vaults.ts`**

4a. Replace lines 4-5:

```ts
import { notSent, NotSent } from '../outcome';
import { payoutFloat, type SepoliaRail } from '../sepolia';
```

with:

```ts
import { MIRROR_UNITS, type TokenUnits } from '@settlx/shared';
import { notSent, NotSent } from '../outcome';
import type { EvmRail } from '../evm';
```

4b. In the header comment replace the first line ` * Reserve vaults on Sepolia, custody v2.` with:

```ts
 * Reserve vaults on an EVM chain, custody v2: one driver per configured chain
 * with vaults (rails/reserves/index.ts). The planner and the runner work in
 * mirror units; this driver reads balances in mirror units (rounded down) and
 * sends exactly the token units they stand for (`units`).
```

4c. Rename the interface: replace `export interface SepoliaVaultDeps {` with `export interface EvmVaultDeps {`.

4d. Replace lines 57-67:

```ts
export function sepoliaVaultDeps(rail: SepoliaRail, factory: string, registry: string): SepoliaVaultDeps {
  return {
    factory: new ethers.Contract(factory, abi('VaultFactory'), rail.operator),
    registry: new ethers.Contract(registry, abi('VaultRegistry'), rail.provider),
    vaultAt: (a) => new ethers.Contract(a, abi('ReserveVault'), rail.operator),
    cosign: (b) => cosignerPost('/v1/sepolia/transfer-signature', b),
    newServerKey: () => ethers.Wallet.createRandom(),
    now: () => new Date(),
    txWaitMs: txWaitMsOf(process.env.RAILS_TX_WAIT_MS),
  };
}
```

with:

```ts
/**
 * The co-signer's signing route for `network`. Sepolia keeps the path it had
 * before there were other chains (the co-signer serves both); every other
 * chain is named in the path.
 */
export function cosignPath(network: string): string {
  return network === 'ethereum-sepolia' ? '/v1/sepolia/transfer-signature' : `/v1/evm/${network}/transfer-signature`;
}

export function evmVaultDeps(rail: EvmRail, factory: string, registry: string): EvmVaultDeps {
  return {
    factory: new ethers.Contract(factory, abi('VaultFactory'), rail.operator),
    registry: new ethers.Contract(registry, abi('VaultRegistry'), rail.provider),
    vaultAt: (a) => new ethers.Contract(a, abi('ReserveVault'), rail.operator),
    cosign: (b) => cosignerPost(cosignPath(rail.network), b),
    newServerKey: () => ethers.Wallet.createRandom(),
    now: () => new Date(),
    txWaitMs: txWaitMsOf(process.env.RAILS_TX_WAIT_MS),
  };
}
```

4e. Replace line 100:

```ts
export function sepoliaReserveDriver(rail: SepoliaRail, deps: SepoliaVaultDeps, expected: ExpectedKeys): ReserveDriver {
  const waitMs = deps.txWaitMs ?? TX_WAIT_MS;
```

with:

```ts
export function evmReserveDriver(
  rail: EvmRail, deps: EvmVaultDeps, expected: ExpectedKeys,
  opts: { network?: string; units?: () => Promise<TokenUnits> } = {},
): ReserveDriver {
  const network = opts.network ?? rail.network;
  const units = opts.units ?? (async () => MIRROR_UNITS);
  /** Mirror units to the token units a contract call takes, exactly. */
  const tok = async (v: bigint) => (await units()).toToken(v);
  /** A token balance in mirror units, rounded down. */
  const mir = async (v: bigint) => (await units()).toMirror(v);
  const waitMs = deps.txWaitMs ?? TX_WAIT_MS;
```

4f. Replace `    network: 'ethereum-sepolia',` (in the returned object) with `    network,`.

4g. Replace:

```ts
    hotAddress: () => rail.payout.target as string,
    hotBalance: () => payoutFloat(rail),
    inflowBalance: async () => (await rail.token.balanceOf(rail.escrow.target)) as bigint,
    vaultBalance: async (address) => (await rail.token.balanceOf(address)) as bigint,
```

with:

```ts
    hotAddress: () => rail.payout.target as string,
    hotBalance: async () => mir((await rail.token.balanceOf(await rail.payout.getAddress())) as bigint),
    inflowBalance: async () => mir((await rail.token.balanceOf(rail.escrow.target)) as bigint),
    vaultBalance: async (address) => mir((await rail.token.balanceOf(address)) as bigint),
```

4h. Replace `      if (!isSettlxPair(expected, cosigner, cold)) throw new ForeignStampedKeys('ethereum-sepolia', cosigner, cold, expected, 'factory');` with `      if (!isSettlxPair(expected, cosigner, cold)) throw new ForeignStampedKeys(network, cosigner, cold, expected, 'factory');`.

4i. Replace:

```ts
    sweep: async (vault, amount) => (await send(rail.escrow.sweepTo(vault, amount))).hash,
    park: async (vault, amount) => (await send(rail.payout.park(vault, amount))).hash,
```

with:

```ts
    sweep: async (vault, amount) => { const t = await tok(amount); return (await send(rail.escrow.sweepTo(vault, t))).hash; },
    park: async (vault, amount) => { const t = await tok(amount); return (await send(rail.payout.park(vault, t))).hash; },
```

4j. In `proposeMove`, replace:

```ts
      let id: string; let mine: string; let signature: string;
      try {
        id = await v.transferId(to, amount, ref);
```

with:

```ts
      let id: string; let mine: string; let signature: string; let tokens: bigint;
      try {
        tokens = await tok(amount);
        id = await v.transferId(to, tokens, ref);
```

then, in the same function, replace `mine = await owner0.signTypedData(domainOf(vault), TRANSFER_TYPES, { to, amount, salt: ref });` with `mine = await owner0.signTypedData(domainOf(vault), TRANSFER_TYPES, { to, amount: tokens, salt: ref });`, replace `({ signature } = await deps.cosign({ vault: vault.address, to, amount: amount.toString(), salt: ref, reason }));` with `({ signature } = await deps.cosign({ vault: vault.address, to, amount: tokens.toString(), salt: ref, reason }));`, and replace `const { hash } = await send(v.propose(to, amount, ref, mine, signature));` with `const { hash } = await send(v.propose(to, tokens, ref, mine, signature));`.

4k. In `findProposal`, `executeMove` and `cancelMove`, replace each `v.transferId(move.toAddress, move.amount, move.ref)` with `v.transferId(move.toAddress, await tok(move.amount), move.ref)` (three places). In `cancelMove` the call sits inside its `try`, so a units read that fails is still NotSent.

4l. Update the remaining header lines that say "Sepolia" in this file to "the chain" where they describe the driver (the comment above `sweep`/`park` and the `ReserveDriver` doc are chain-neutral already).

- [ ] **Step 5: The shim `services/deal-engine/src/rails/reserves/sepolia-vaults.ts`**

```ts
/**
 * Sepolia's reserve driver by its names from before the chain registry (the
 * tests and scripts that name it). The driver is the generic EVM one
 * (evm-vaults.ts).
 */
import type { EvmRail } from '../evm';
import { evmReserveDriver, evmVaultDeps, type EvmVaultDeps } from './evm-vaults';
import type { ExpectedKeys } from './stamped-keys';

export { ownerZeroWallet, TX_WAIT_MS, txWaitMsOf } from './evm-vaults';
export type SepoliaVaultDeps = EvmVaultDeps;

export const sepoliaVaultDeps = (rail: EvmRail, factory: string, registry: string) => evmVaultDeps(rail, factory, registry);

export const sepoliaReserveDriver = (rail: EvmRail, deps: EvmVaultDeps, expected: ExpectedKeys) =>
  evmReserveDriver(rail, deps, expected, { network: 'ethereum-sepolia' });
```

- [ ] **Step 6: `reserves/index.ts`**

6a. Replace line 4 `import { sepoliaRail } from '../sepolia';` with:

```ts
import { EVM_CHAINS } from '@settlx/shared';
import { evmRail, railVar, tokenUnitsOf } from '../evm';
```

and replace line 8 `import { sepoliaReserveDriver, sepoliaVaultDeps } from './sepolia-vaults';` with `import { evmReserveDriver, evmVaultDeps } from './evm-vaults';`. Line 9 stays as it is (`SEPOLIA_NETWORK` is still used below).

6b. In the header comment replace:

```ts
 *   RAILS_SEPOLIA_REGISTRY   the Sepolia VaultRegistry } both, or Sepolia has no vaults
 *   RAILS_SEPOLIA_FACTORY    the Sepolia VaultFactory  }
 *   RAILS_STELLAR_REGISTRY   the Stellar vault registry contract; without it Stellar has no vaults
 *   RAILS_SEPOLIA_COSIGNER, RAILS_SEPOLIA_COLD, RAILS_STELLAR_COSIGNER,
 *   RAILS_STELLAR_COLD (and the _NEXT_ pair during a replacement)
```

with:

```ts
 *   RAILS_<prefix>_REGISTRY  an EVM chain's VaultRegistry } both, or that chain has no vaults
 *   RAILS_<prefix>_FACTORY   its VaultFactory              } (Sepolia: RAILS_SEPOLIA_*)
 *   RAILS_STELLAR_REGISTRY   the Stellar vault registry contract; without it Stellar has no vaults
 *   RAILS_<prefix>_COSIGNER, RAILS_<prefix>_COLD, RAILS_STELLAR_COSIGNER,
 *   RAILS_STELLAR_COLD (and the _NEXT_ pair during a replacement)
```

6c. Replace lines 41-59 (`reserveNetworks` and `reserveDrivers`):

```ts
export function reserveNetworks(env: Record<string, string | undefined> = process.env) {
  return {
    stellar: env.RAILS_STELLAR_REGISTRY ? expectedKeysFromEnv(STELLAR_NETWORK, env) : undefined,
    sepolia: env.RAILS_SEPOLIA_FACTORY && env.RAILS_SEPOLIA_REGISTRY ? expectedKeysFromEnv(SEPOLIA_NETWORK, env) : undefined,
  };
}

export function reserveDrivers(decimals: number): ReserveDriver[] {
  const out: ReserveDriver[] = [];
  const keys = reserveNetworks();
  const stellar = stellarRail();
  const stellarRegistry = process.env.RAILS_STELLAR_REGISTRY;
  if (stellar && stellarRegistry && keys.stellar) out.push(stellarReserveDriver(stellar, stellarRegistry, decimals, keys.stellar));
  const sepolia = sepoliaRail();
  const factory = process.env.RAILS_SEPOLIA_FACTORY;
  const registry = process.env.RAILS_SEPOLIA_REGISTRY;
  if (sepolia && factory && registry && keys.sepolia) out.push(sepoliaReserveDriver(sepolia, sepoliaVaultDeps(sepolia, factory, registry), keys.sepolia));
  return out;
}
```

with:

```ts
export function reserveNetworks(env: Record<string, string | undefined> = process.env) {
  const stellar = env.RAILS_STELLAR_REGISTRY ? expectedKeysFromEnv(STELLAR_NETWORK, env) : undefined;
  // Every EVM chain with vaults is checked here; Sepolia's pair keeps its own field for the callers that read it.
  return { stellar, sepolia: evmReserveKeys(env).get(SEPOLIA_NETWORK) };
}

/**
 * Each EVM chain whose reserves run in vaults (RAILS_<prefix>_FACTORY and
 * RAILS_<prefix>_REGISTRY both set), with the stamped pair its vaults must
 * carry. Throws, naming the variables, when such a chain has no valid pair.
 */
export function evmReserveKeys(env: Record<string, string | undefined> = process.env): Map<string, ExpectedKeys> {
  const out = new Map<string, ExpectedKeys>();
  for (const c of EVM_CHAINS) {
    if (env[railVar(c, 'FACTORY')] && env[railVar(c, 'REGISTRY')]) out.set(c.network, expectedKeysFromEnv(c.network, env));
  }
  return out;
}

export function reserveDrivers(decimals: number): ReserveDriver[] {
  const out: ReserveDriver[] = [];
  const keys = reserveNetworks();
  const stellar = stellarRail();
  const stellarRegistry = process.env.RAILS_STELLAR_REGISTRY;
  if (stellar && stellarRegistry && keys.stellar) out.push(stellarReserveDriver(stellar, stellarRegistry, decimals, keys.stellar));
  for (const [network, expected] of evmReserveKeys()) {
    const rail = evmRail(network);
    if (!rail) continue;
    const deps = evmVaultDeps(rail, process.env[railVar(rail.chain, 'FACTORY')]!, process.env[railVar(rail.chain, 'REGISTRY')]!);
    out.push(evmReserveDriver(rail, deps, expected, { units: () => tokenUnitsOf(rail) }));
  }
  return out;
}
```

and add `type ExpectedKeys` to the `./stamped-keys` import on line 9:

```ts
import { classifyStamped, expectedKeysFromEnv, isMovable, SEPOLIA_NETWORK, STELLAR_NETWORK, type ExpectedKeys } from './stamped-keys';
```

`stamped-keys.test.ts` (`reserveNetworks({})` equals `{ stellar: undefined, sepolia: undefined }`, and the Sepolia pair) still passes unmodified.

- [ ] **Step 7: `stamped-keys.ts`, `delay.ts`, `host-sign.ts`, `manual-sign.ts`**

`stamped-keys.ts`: add at the top `import { EVM_CHAINS, isEvmNetwork } from '@settlx/shared';`, then replace line 43:

```ts
const PREFIX: Record<string, string> = { [SEPOLIA_NETWORK]: 'RAILS_SEPOLIA', [STELLAR_NETWORK]: 'RAILS_STELLAR' };
```

with:

```ts
/** Each network's variable prefix: every EVM chain of the registry (RAILS_<envPrefix>), and Stellar. */
const PREFIX: Record<string, string> = {
  ...Object.fromEntries(EVM_CHAINS.map((c) => [c.network, `RAILS_${c.envPrefix}`])),
  [STELLAR_NETWORK]: 'RAILS_STELLAR',
};
```

replace line 62 `  const evm = network === SEPOLIA_NETWORK;` with `  const evm = isEvmNetwork(network);`, and in the header replace

```ts
 *   RAILS_SEPOLIA_COSIGNER, RAILS_SEPOLIA_COLD   owner 1 and owner 2 of every Sepolia vault
```

with

```ts
 *   RAILS_<prefix>_COSIGNER, RAILS_<prefix>_COLD   owner 1 and owner 2 of every vault on that EVM chain (Sepolia: RAILS_SEPOLIA_*)
```

`delay.ts`: add `import { EVM_CHAINS } from '@settlx/shared';` at the top and replace line 9:

```ts
export const TESTNETS: readonly string[] = ['ethereum-sepolia', 'stellar-testnet'];
```

with:

```ts
/** Every EVM test chain of the registry, and Stellar testnet. */
export const TESTNETS: readonly string[] = [...EVM_CHAINS.filter((c) => c.testnet).map((c) => c.network), 'stellar-testnet'];
```

`host-sign.ts`: add `import { evmChainById } from '@settlx/shared';` and `import { cosignPath } from './evm-vaults';` to the imports, replace lines 45-46:

```ts
export function networkOf(p: Payload): 'ethereum-sepolia' | 'stellar-testnet' {
  if (p.chain === 'evm') return p.chainId === '11155111' ? 'ethereum-sepolia' : fail(`chain id ${p.chainId} is not a network this deal-engine runs`);
```

with:

```ts
export function networkOf(p: Payload): string {
  if (p.chain === 'evm') return evmChainById(p.chainId)?.network ?? fail(`chain id ${p.chainId} is not a network this deal-engine runs`);
```

and in `askCosigner` replace:

```ts
    const r = await d.cosign<{ signature?: unknown; address?: unknown }>('/v1/sepolia/transfer-signature',
```

with:

```ts
    const r = await d.cosign<{ signature?: unknown; address?: unknown }>(cosignPath(networkOf(p)),
```

`manual-sign.ts`: add `import { evmChainById } from '@settlx/shared';` and replace (line 610):

```ts
    out.push(`chain     EVM, chain id ${p.chainId}${p.chainId === '11155111' ? ' (Sepolia)' : ''}`, `vault     ${p.vault}`);
```

with:

```ts
    const label = p.chainId === '11155111' ? 'Sepolia' : evmChainById(p.chainId)?.label;
    out.push(`chain     EVM, chain id ${p.chainId}${label ? ` (${label})` : ''}`, `vault     ${p.vault}`);
```

- [ ] **Step 8: `secrets.ts`**

Add at the top of `services/deal-engine/src/secrets.ts`:

```ts
import { EVM_CHAINS } from '@settlx/shared';
```

Replace:

```ts
  'RAILS_STELLAR_DEPOSIT_SEED',
  'RAILS_SEPOLIA_KEY',
  'RAILS_SEPOLIA_GOVERNANCE_KEY',
  'RAILS_SEPOLIA_DEPOSIT_SEED',
  'RAILS_COSIGNER_HMAC_KEY',
```

with:

```ts
  'RAILS_STELLAR_DEPOSIT_SEED',
  // Each EVM chain's operator key and receiving-address seed; Sepolia's legacy governance key with them.
  ...EVM_CHAINS.flatMap((c) => (c.network === 'ethereum-sepolia'
    ? [`RAILS_${c.envPrefix}_KEY`, `RAILS_${c.envPrefix}_GOVERNANCE_KEY`, `RAILS_${c.envPrefix}_DEPOSIT_SEED`]
    : [`RAILS_${c.envPrefix}_KEY`, `RAILS_${c.envPrefix}_DEPOSIT_SEED`])),
  'RAILS_COSIGNER_HMAC_KEY',
```

and replace the closing `] as const;` of `PLATFORM_SECRETS` with `];`, and its opening `export const PLATFORM_SECRETS = [` with `export const PLATFORM_SECRETS: readonly string[] = [`. (`initSecrets` takes `readonly string[]`; `doctor.ts` only filters it.)

- [ ] **Step 9: `.env.example`**

In `services/deal-engine/.env.example`, after the `RAILS_SEPOLIA_COLD=` line (line 114), add:

```bash
# Other EVM chains of the registry (@settlx/shared evm-chains.ts): the same
# variables under the chain's prefix, RAILS_<PREFIX>_*, with PREFIX one of
# BASE_SEPOLIA, ARBITRUM_SEPOLIA, OPTIMISM_SEPOLIA, AVALANCHE_FUJI,
# POLYGON_AMOY, BNB_TESTNET. A chain is on when its KEY, RPC, ESCROW, PAYOUT
# and TOKEN are all set; its vaults need REGISTRY, FACTORY, COSIGNER, COLD and
# HOT_CEILING too. custody:check reads its Safe from CUSTODY_<PREFIX>_ADMIN.
# RAILS_BASE_SEPOLIA_KEY=
# RAILS_BASE_SEPOLIA_RPC=
# RAILS_BASE_SEPOLIA_ESCROW=
# RAILS_BASE_SEPOLIA_PAYOUT=
# RAILS_BASE_SEPOLIA_TOKEN=
# RAILS_BASE_SEPOLIA_START_BLOCK=
# RAILS_BASE_SEPOLIA_DEPOSIT_SEED=
# RAILS_BASE_SEPOLIA_REGISTRY=
# RAILS_BASE_SEPOLIA_FACTORY=
# RAILS_BASE_SEPOLIA_COSIGNER=
# RAILS_BASE_SEPOLIA_COLD=
# RAILS_BASE_SEPOLIA_HOT_CEILING=
# CUSTODY_BASE_SEPOLIA_ADMIN=
```

- [ ] **Step 10: Run the new test, the reserves tests, the typecheck and everything**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/reserves && npx tsc --noEmit && npx jest`
Expected: every reserves suite passes, `evm-reserves.test.ts` included, with `sepolia-vaults.test.ts`, `stamped-keys.test.ts`, `delay.test.ts`, `host-sign.test.ts` and `manual-sign.test.ts` unmodified; tsc silent; the full run passes.

- [ ] **Step 11: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/rails/reserves/evm-vaults.ts services/deal-engine/src/rails/reserves/sepolia-vaults.ts services/deal-engine/src/rails/reserves/evm-reserves.test.ts services/deal-engine/src/rails/reserves/index.ts services/deal-engine/src/rails/reserves/stamped-keys.ts services/deal-engine/src/rails/reserves/delay.ts services/deal-engine/src/rails/reserves/host-sign.ts services/deal-engine/src/rails/reserves/manual-sign.ts services/deal-engine/src/secrets.ts services/deal-engine/.env.example
git diff --cached --name-only
git commit -m "Reserves run per EVM chain: one vault driver per configured chain with vaults, in mirror units with exact token units on the chain, asking the co-signer on that chain's route; stamped keys, test delays, host signing and the platform secrets take the chain list from the registry, Sepolia's names and route unchanged"
```

---

### Task 7: `custody:check` per EVM chain

**Files:**
- Modify: `services/deal-engine/src/rails/reserves/custody-check.ts` (import line 117; `EVM_TEST_CHAINS` lines 126-127; `SepoliaCheckDeps` around line 657; `sepoliaFacts` lines 731-732 and 803-804; `main()` lines 1058-1150)
- Create: `services/deal-engine/src/rails/reserves/custody-check.chains.test.ts`

**Interfaces:**
- Consumes: `evmRail`, `railVar` (Task 2); `EVM_CHAINS`, `evmChain`, `EvmChainEntry` (Task 1).
- Produces: `export const EVM_TEST_CHAINS: bigint[]`; `custodyVarsFor(chain: EvmChainEntry): { admin: string; registry: string; factory: string; cosigner: string; cold: string; hotCeiling: string }`; `evmCheckNetworks(configured: (network: string) => boolean): string[]`; `SepoliaCheckDeps.network?: string` and `SepoliaCheckDeps.config.legacy?: boolean`.

- [ ] **Step 1: Write the failing test** `custody-check.chains.test.ts`

```ts
import { EVM_CHAINS } from '@settlx/shared';
import { custodyVarsFor, evmCheckNetworks, EVM_TEST_CHAINS } from './custody-check';

const SEPOLIA = EVM_CHAINS.find((c) => c.network === 'ethereum-sepolia')!;

describe('custody:check over the EVM chains', () => {
  it("reads Sepolia under the names it always had", () => {
    expect(custodyVarsFor(SEPOLIA)).toEqual({
      admin: 'CUSTODY_ADMIN', registry: 'RAILS_SEPOLIA_REGISTRY', factory: 'RAILS_SEPOLIA_FACTORY',
      cosigner: 'RAILS_SEPOLIA_COSIGNER', cold: 'RAILS_SEPOLIA_COLD', hotCeiling: 'RAILS_SEPOLIA_HOT_CEILING',
    });
  });

  it("reads any other chain under its own prefix, its Safe in CUSTODY_<prefix>_ADMIN", () => {
    expect(custodyVarsFor({ ...SEPOLIA, network: 'base-sepolia', envPrefix: 'BASE_SEPOLIA' })).toEqual({
      admin: 'CUSTODY_BASE_SEPOLIA_ADMIN', registry: 'RAILS_BASE_SEPOLIA_REGISTRY', factory: 'RAILS_BASE_SEPOLIA_FACTORY',
      cosigner: 'RAILS_BASE_SEPOLIA_COSIGNER', cold: 'RAILS_BASE_SEPOLIA_COLD', hotCeiling: 'RAILS_BASE_SEPOLIA_HOT_CEILING',
    });
  });

  it('always checks Sepolia (reported as not configured when it is not), and another chain only once its rail is configured', () => {
    expect(evmCheckNetworks(() => false)).toEqual(['ethereum-sepolia']);
    expect(evmCheckNetworks(() => true)).toEqual(EVM_CHAINS.map((c) => c.network));
  });

  it('lets a rehearsal floor apply on every EVM test chain of the registry and the two local Hardhat chains', () => {
    for (const c of EVM_CHAINS) if (c.testnet) expect(EVM_TEST_CHAINS).toContain(BigInt(c.chainId));
    expect(EVM_TEST_CHAINS).toEqual(expect.arrayContaining([31337n, 31338n]));
    expect(EVM_TEST_CHAINS).not.toContain(1n);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/reserves/custody-check.chains.test.ts`
Expected: FAIL: `custodyVarsFor`, `evmCheckNetworks` and `EVM_TEST_CHAINS` are not exported.

- [ ] **Step 3: Exports and the test-chain list**

Replace line 117 `import { sepoliaRail } from '../sepolia';` with:

```ts
import { EVM_CHAINS, evmChain, type EvmChainEntry } from '@settlx/shared';
import { evmRail, railVar } from '../evm';
```

Replace lines 126-127:

```ts
/** Chains where CUSTODY_MIN_DELAY_SECS may lower the floor: Sepolia and the local Hardhat pair. */
const EVM_TEST_CHAINS = [11155111n, 31337n, 31338n];
```

with:

```ts
/** Chains where CUSTODY_MIN_DELAY_SECS may lower the floor: every EVM test chain of the registry, and the local Hardhat pair. */
export const EVM_TEST_CHAINS: bigint[] = [...EVM_CHAINS.filter((c) => c.testnet).map((c) => BigInt(c.chainId)), 31337n, 31338n];

/** The variables custody:check reads for one EVM chain. Sepolia keeps its names from before the registry (CUSTODY_ADMIN). */
export function custodyVarsFor(chain: EvmChainEntry) {
  const sepolia = chain.network === 'ethereum-sepolia';
  return {
    admin: sepolia ? 'CUSTODY_ADMIN' : `CUSTODY_${chain.envPrefix}_ADMIN`,
    registry: railVar(chain, 'REGISTRY'), factory: railVar(chain, 'FACTORY'),
    cosigner: railVar(chain, 'COSIGNER'), cold: railVar(chain, 'COLD'), hotCeiling: railVar(chain, 'HOT_CEILING'),
  };
}

/**
 * The EVM chains custody:check reads: Sepolia always (reported as not
 * configured when it is not, as before), every other chain once its rail is
 * configured, so a chain not yet turned on does not fail the check.
 */
export function evmCheckNetworks(configured: (network: string) => boolean): string[] {
  return EVM_CHAINS.filter((c) => c.network === 'ethereum-sepolia' || configured(c.network)).map((c) => c.network);
}
```

- [ ] **Step 4: `sepoliaFacts` reads any EVM chain**

In `interface SepoliaCheckDeps`, add as the first member:

```ts
  /** The chain being checked; Sepolia when unset. */
  network?: string;
```

and in its `config: {` block, after `legacyTreasury?: string;` add:

```ts
    /** Whether this chain has legacy (pre-custody v2) contracts to report on: Sepolia only. Unset: true. */
    legacy?: boolean;
```

In `sepoliaFacts`, replace `  const network = 'ethereum-sepolia';` with `  const network = d.network ?? 'ethereum-sepolia';`, and replace:

```ts
  if (!c.legacyTreasury) notChecked.push('legacy Treasury is empty and holds no forbidden role (RAILS_SEPOLIA_LEGACY_TREASURY unset)');
```

with:

```ts
  if (c.legacy !== false && !c.legacyTreasury) notChecked.push('legacy Treasury is empty and holds no forbidden role (RAILS_SEPOLIA_LEGACY_TREASURY unset)');
```

- [ ] **Step 5: `main()` checks each EVM chain**

Replace the whole `const sepolia: CheckSource = { ... };` block in `main()` (from `  const sepolia: CheckSource = {` to its closing `  };`) with:

```ts
  const evmSource = (chain: EvmChainEntry): CheckSource => ({
    network: chain.network,
    async facts() {
      const sepolia = chain.network === 'ethereum-sepolia';
      const v = custodyVarsFor(chain);
      const rail = evmRail(chain.network);
      const missing = [
        ...(rail ? [] : [sepolia ? 'the Sepolia rail (RAILS_SEPOLIA_*)' : `the ${chain.label} rail (${railVar(chain, '*')})`]),
        ...[v.registry, v.factory, v.admin, v.cosigner, v.cold].filter((k) => !env[k]),
      ];
      if (!rail || missing.length) return { missing };
      const p = rail.provider;
      const registry = env[v.registry]!;
      const token = new ethers.Contract(rail.token.target as string, ['function decimals() view returns (uint8)', 'function balanceOf(address) view returns (uint256)'], p);
      const pausable = (what: string, k: string, kind: 'escrow' | 'payout') => ({ what, env: k, kind, address: env[k] || undefined });
      return sepoliaFacts({
        network: chain.network,
        operator: await rail.operator.getAddress(),
        registryAddress: registry,
        chainId: () => p.send('eth_chainId', []),
        config: {
          admin: env[v.admin]!, guardians: list(env, 'CUSTODY_GUARDIANS'), forbidden: list(env, 'CUSTODY_FORBIDDEN_ADDRESSES'),
          // Legacy (pre-custody v2) contracts exist on Sepolia only.
          legacy: sepolia,
          legacyTreasury: sepolia ? env.RAILS_SEPOLIA_LEGACY_TREASURY || undefined : undefined,
          legacyPausable: sepolia ? [
            pausable('legacy escrow', 'RAILS_SEPOLIA_LEGACY_ESCROW', 'escrow'),
            pausable('legacy payout', 'RAILS_SEPOLIA_LEGACY_PAYOUT', 'payout'),
            pausable('previous escrow', 'RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS', 'escrow'),
            pausable('previous payout', 'RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS', 'payout'),
          ] : [],
          hotCeiling: env[v.hotCeiling] || undefined,
          governanceKeyInEnv: sepolia && Boolean(env.RAILS_SEPOLIA_GOVERNANCE_KEY), requiredDelay: vaultDelaySecs(chain.network, env),
          minDelay, minSafeThreshold, safeProxyFactories, safeSingletons, safeFallbackHandlers,
          expected: expectedKeysFromEnv(chain.network, env),
        },
        registry: new ethers.Contract(registry, abi('VaultRegistry'), p) as any,
        factory: new ethers.Contract(env[v.factory]!, abi('VaultFactory'), p) as any,
        escrow: new ethers.Contract(rail.escrow.target as string, ESCROW_VIEWS, p) as any,
        payout: new ethers.Contract(rail.payout.target as string, abi('RedemptionPayout'), p) as any,
        vaultAt: (x) => new ethers.Contract(x, abi('ReserveVault'), p) as any,
        pausedAt: (x) => new ethers.Contract(x, PAUSED, p).paused(),
        legacyRoleId: (x, name) => legacyRoleId(() => new ethers.Contract(x, LEGACY_VIEWS, p).getFunction(name)()),
        legacyHasRole: (x, role, who) => new ethers.Contract(x, LEGACY_VIEWS, p).hasRole(role, who),
        balanceOf: (x) => token.balanceOf(x),
        tokenDecimals: () => token.decimals(),
        codeAt: (x) => p.getCode(x),
        storageAt: (x, slot) => p.getStorage(x, slot),
        proxyCreationCode: (f) => new ethers.Contract(f, ['function proxyCreationCode() pure returns (bytes)'], p).proxyCreationCode(),
        simulateCreation: (data) => p.call({ data }),
        safeAt: (x) => new ethers.Contract(x, SAFE_VIEWS, p) as any,
        repo,
      });
    },
  });
  const evmSources = evmCheckNetworks((n) => evmRail(n) !== null).map((n) => evmSource(evmChain(n)!));
```

and replace

```ts
  const code = await runChecks([sepolia, stellar], (l) => console.log(l), { skip, rehearsal });
```

with

```ts
  const code = await runChecks([...evmSources, stellar], (l) => console.log(l), { skip, rehearsal });
```

On Sepolia every variable, every "missing" line in its order and every legacy line is what it was. Update the file's header comment: where it says "Sepolia only:" (line 78), change it to "Sepolia only (the legacy contracts exist there alone):", and where it says "on Sepolia the multisig (CUSTODY_ADMIN)" (line 22), change it to "on each EVM chain the multisig (CUSTODY_ADMIN on Sepolia, CUSTODY_<prefix>_ADMIN elsewhere)".

- [ ] **Step 6: Run the new test, the old custody-check test, the typecheck and everything**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/reserves/custody-check && npx tsc --noEmit && npx jest`
Expected: `custody-check.test.ts` (unmodified) and `custody-check.chains.test.ts` pass; tsc silent; the full run passes.

- [ ] **Step 7: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/rails/reserves/custody-check.ts services/deal-engine/src/rails/reserves/custody-check.chains.test.ts
git diff --cached --name-only
git commit -m "custody:check reads every configured EVM chain under its own prefix and Safe, Sepolia always and with its legacy contracts as before, and allows a rehearsal floor on every EVM test chain of the registry"
```

---

### Task 8: Phase 1 gate (verification only; no code)

The refactor is done when all of this holds. It is a checkpoint for the controller: nothing is committed.

- [ ] **Step 1: No existing test file changed since the Phase 1 base**

Run:

```bash
cd "D:/Sermium/SettlX-rc"
BASE=$(cat "$TEMP/evm-multichain-phase1-base")
git diff --diff-filter=MDR --name-only "$BASE"..HEAD -- '*.test.ts' '*.test.tsx'
```

Expected: no output. (`--diff-filter=MDR` lists test files modified, deleted or renamed; added ones are allowed.)

- [ ] **Step 2: Every suite and typecheck passes**

Run:

```bash
cd "D:/Sermium/SettlX-rc/packages/shared" && npx tsc -b && npx jest
cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx tsc --noEmit && npx jest
cd "D:/Sermium/SettlX-rc/services/cosigner" && npx tsc --noEmit && npx jest
cd "D:/Sermium/SettlX-rc/apps/web" && npx tsc -b
```

Expected: shared 12 suites passing; deal-engine the baseline's suites plus 7 new ones (`evm`, `fees.units`, `evm-deposits.units`, `rail-of`, `modes.evm`, `evm-reserves`, `custody-check.chains`), all passing; co-signer unchanged and passing; every tsc silent.

- [ ] **Step 3: Nothing still names Sepolia where it should ask the registry**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine/src" && grep -rn "sepoliaRail()\|'ethereum-sepolia'" --include=*.ts . | grep -v "\.test\.ts" | grep -v "e2e" | grep -v "migrate-custody-v2"`
Expected: only these, each on purpose: `rails/sepolia.ts` (the shim), `rails/evm.ts` (`depositHkdfInfo`), `rails/reserves/evm-vaults.ts` (`cosignPath`), `rails/reserves/sepolia-vaults.ts` (shim), `rails/reserves/stamped-keys.ts` (`SEPOLIA_NETWORK`), `rails/reserves/custody-check.ts` (Sepolia's legacy names and `evmCheckNetworks`), `secrets.ts` (the governance key), `server.ts` (the `/v1/rails/sepolia/test-usdc` alias). Anything else is a missed branch: fix it before Phase 2.

Phase 1 is deployed to the devnet by Task 18 (operations), which may run as soon as this gate passes, before or alongside Phase 2.

---

# Phase 2: six more chains

### Task 9: The six testnets in the registry

**Files:**
- Modify: `packages/shared/src/evm-chains.ts` (the `EVM_CHAINS` array)
- Modify: `packages/shared/src/evm-chains.test.ts` (add one test)
- Modify: `services/deal-engine/src/rails/reserves/delay.test.ts` (line 34-36: the one existing test whose expectation is the chain list itself)
- Create: `services/deal-engine/src/rails/registry-chains.test.ts`

**Interfaces:**
- Consumes: everything from Tasks 1-7.
- Produces: `EVM_CHAINS` with seven entries in this order: `ethereum-sepolia`, `base-sepolia`, `arbitrum-sepolia`, `optimism-sepolia`, `avalanche-fuji`, `polygon-amoy`, `bnb-testnet`; `EvmNetwork` is the union of the seven.

The values below are the best known on 2026-11-13; confirmations, scan windows and block times are checked against each chain during its rollout (Tasks 19-20) and corrected here if the chain disagrees.

- [ ] **Step 1: Write the failing tests**

Add to `packages/shared/src/evm-chains.test.ts`, inside the `describe`:

```ts
  it('lists the six other devnet chains after Sepolia, each a test network with its own prefix', () => {
    expect(EVM_CHAINS.map((c) => [c.network, c.label, c.chainId, c.envPrefix, c.testnet, c.nativeSymbol])).toEqual([
      ['ethereum-sepolia', 'Ethereum Sepolia', 11155111, 'SEPOLIA', true, 'ETH'],
      ['base-sepolia', 'Base Sepolia', 84532, 'BASE_SEPOLIA', true, 'ETH'],
      ['arbitrum-sepolia', 'Arbitrum Sepolia', 421614, 'ARBITRUM_SEPOLIA', true, 'ETH'],
      ['optimism-sepolia', 'OP Sepolia', 11155420, 'OPTIMISM_SEPOLIA', true, 'ETH'],
      ['avalanche-fuji', 'Avalanche Fuji', 43113, 'AVALANCHE_FUJI', true, 'AVAX'],
      ['polygon-amoy', 'Polygon Amoy', 80002, 'POLYGON_AMOY', true, 'POL'],
      ['bnb-testnet', 'BNB Smart Chain Testnet', 97, 'BNB_TESTNET', true, 'BNB'],
    ]);
    expect(evmChainById(84532)?.network).toBe('base-sepolia');
    expect(evmTxUrl('bnb-testnet', '0xabc')).toBe('https://testnet.bscscan.com/tx/0xabc');
  });
```

Create `services/deal-engine/src/rails/registry-chains.test.ts`:

```ts
import { ethers } from 'ethers';
import { EVM_CHAINS } from '@settlx/shared';
import { PLATFORM_SECRETS } from '../secrets';
import { railDescription } from './rail-of';
import { TESTNETS, vaultDelaySecs } from './reserves/delay';
import { cosignPath } from './reserves/evm-vaults';
import { networkOf } from './reserves/host-sign';
import { evmReserveKeys } from './reserves/index';
import { buildEvmPayload } from './reserves/manual-sign';
import { expectedKeysFromEnv, keyVars } from './reserves/stamped-keys';

const OTHERS = EVM_CHAINS.filter((c) => c.network !== 'ethereum-sepolia');
const evm = () => ethers.Wallet.createRandom().address;

describe('the six other testnets reach every part of the deal-engine that lists chains', () => {
  it('are six, each described from the registry', () => {
    expect(OTHERS.map((c) => c.network)).toEqual(['base-sepolia', 'arbitrum-sepolia', 'optimism-sepolia', 'avalanche-fuji', 'polygon-amoy', 'bnb-testnet']);
    for (const c of OTHERS) expect(railDescription(c.network, 18)).toMatchObject({ kind: 'evm', label: c.label, chainId: c.chainId, decimals: 18, testnet: true });
  });

  it('read their stamped pair under their own prefix, as EVM addresses', () => {
    for (const c of OTHERS) {
      expect(keyVars(c.network).cosigner).toBe(`RAILS_${c.envPrefix}_COSIGNER`);
      const [co, cold] = [evm(), evm()];
      expect(expectedKeysFromEnv(c.network, { [`RAILS_${c.envPrefix}_COSIGNER`]: co, [`RAILS_${c.envPrefix}_COLD`]: cold })).toMatchObject({ cosigner: co, cold });
      expect(() => expectedKeysFromEnv(c.network, { [`RAILS_${c.envPrefix}_COSIGNER`]: 'GABC', [`RAILS_${c.envPrefix}_COLD`]: cold }))
        .toThrow(`RAILS_${c.envPrefix}_COSIGNER is not an EVM address`);
    }
  });

  it('run vaults where their factory and registry are set, each with its own pair', () => {
    const [co, cold] = [evm(), evm()];
    const keys = evmReserveKeys({ RAILS_BASE_SEPOLIA_FACTORY: evm(), RAILS_BASE_SEPOLIA_REGISTRY: evm(), RAILS_BASE_SEPOLIA_COSIGNER: co, RAILS_BASE_SEPOLIA_COLD: cold });
    expect([...keys.keys()]).toEqual(['base-sepolia']);
    expect(() => evmReserveKeys({ RAILS_BNB_TESTNET_FACTORY: evm(), RAILS_BNB_TESTNET_REGISTRY: evm() })).toThrow(/RAILS_BNB_TESTNET_COSIGNER and RAILS_BNB_TESTNET_COLD are required/);
  });

  it('are test networks: a short vault delay is allowed on each, with the opt-in', () => {
    for (const c of OTHERS) {
      expect(TESTNETS).toContain(c.network);
      expect(vaultDelaySecs(c.network, { RAILS_VAULT_DELAY_SECS: '300', RAILS_ALLOW_SHORT_DELAYS: '1' })).toBe(300);
    }
  });

  it("sign on their own co-signer route, and a host-signing payload names them by chain id", () => {
    for (const c of OTHERS) {
      expect(cosignPath(c.network)).toBe(`/v1/evm/${c.network}/transfer-signature`);
      expect(networkOf(buildEvmPayload({ kind: 'cancel', chainId: String(c.chainId), vault: evm(), id: ethers.id('x') }))).toBe(c.network);
    }
  });

  it("list each chain's operator key and deposit seed among the platform secrets, and no governance key", () => {
    for (const c of OTHERS) {
      expect(PLATFORM_SECRETS).toEqual(expect.arrayContaining([`RAILS_${c.envPrefix}_KEY`, `RAILS_${c.envPrefix}_DEPOSIT_SEED`]));
      expect(PLATFORM_SECRETS).not.toContain(`RAILS_${c.envPrefix}_GOVERNANCE_KEY`);
    }
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd "D:/Sermium/SettlX-rc/packages/shared" && npx jest src/evm-chains.test.ts`
Expected: FAIL in `lists the six other devnet chains`: only Sepolia is listed.

- [ ] **Step 3: Add the six entries**

In `packages/shared/src/evm-chains.ts`, replace the `EVM_CHAINS` array with:

```ts
export const EVM_CHAINS = [
  {
    network: 'ethereum-sepolia', label: 'Ethereum Sepolia', chainId: 11155111, envPrefix: 'SEPOLIA', testnet: true,
    confirmations: 3, maxRange: 1000, blockSeconds: 12, gasTopUp: '0.006',
    explorerTx: 'https://sepolia.etherscan.io/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://ethereum-sepolia-rpc.publicnode.com',
  },
  {
    network: 'base-sepolia', label: 'Base Sepolia', chainId: 84532, envPrefix: 'BASE_SEPOLIA', testnet: true,
    confirmations: 10, maxRange: 1000, blockSeconds: 2, gasTopUp: '0.0004',
    explorerTx: 'https://sepolia.basescan.org/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://sepolia.base.org',
  },
  {
    network: 'arbitrum-sepolia', label: 'Arbitrum Sepolia', chainId: 421614, envPrefix: 'ARBITRUM_SEPOLIA', testnet: true,
    confirmations: 20, maxRange: 2000, blockSeconds: 0.25, gasTopUp: '0.0004',
    explorerTx: 'https://sepolia.arbiscan.io/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://sepolia-rollup.arbitrum.io/rpc',
  },
  {
    network: 'optimism-sepolia', label: 'OP Sepolia', chainId: 11155420, envPrefix: 'OPTIMISM_SEPOLIA', testnet: true,
    confirmations: 10, maxRange: 1000, blockSeconds: 2, gasTopUp: '0.0004',
    explorerTx: 'https://sepolia-optimism.etherscan.io/tx/{tx}', nativeSymbol: 'ETH',
    publicRpc: 'https://sepolia.optimism.io',
  },
  {
    // The public C-Chain RPC caps eth_getLogs at 2048 blocks.
    network: 'avalanche-fuji', label: 'Avalanche Fuji', chainId: 43113, envPrefix: 'AVALANCHE_FUJI', testnet: true,
    confirmations: 3, maxRange: 2000, blockSeconds: 2, gasTopUp: '0.05',
    explorerTx: 'https://testnet.snowtrace.io/tx/{tx}', nativeSymbol: 'AVAX',
    publicRpc: 'https://api.avax-test.network/ext/bc/C/rpc',
  },
  {
    // Amoy reorganises more often than the others: deeper confirmations.
    network: 'polygon-amoy', label: 'Polygon Amoy', chainId: 80002, envPrefix: 'POLYGON_AMOY', testnet: true,
    confirmations: 32, maxRange: 1000, blockSeconds: 2, gasTopUp: '0.05',
    explorerTx: 'https://amoy.polygonscan.com/tx/{tx}', nativeSymbol: 'POL',
    publicRpc: 'https://rpc-amoy.polygon.technology',
  },
  {
    // No Circle USDC here: SettlX's own test token, given 18 decimals on purpose, as Binance-Peg USDC has on mainnet.
    network: 'bnb-testnet', label: 'BNB Smart Chain Testnet', chainId: 97, envPrefix: 'BNB_TESTNET', testnet: true,
    confirmations: 15, maxRange: 1000, blockSeconds: 1, gasTopUp: '0.002',
    explorerTx: 'https://testnet.bscscan.com/tx/{tx}', nativeSymbol: 'BNB',
    publicRpc: 'https://data-seed-prebsc-1-s1.bnbchain.org:8545',
  },
] as const satisfies readonly EvmChainEntry[];
```

- [ ] **Step 4: Rebuild shared and run its tests**

Run: `cd "D:/Sermium/SettlX-rc/packages/shared" && npx jest && npx tsc -b`
Expected: all pass, the well-formed and unique tests included.

- [ ] **Step 5: Update the one deal-engine test whose subject is the list itself**

In `services/deal-engine/src/rails/reserves/delay.test.ts` replace:

```ts
test('the test networks are exactly Sepolia and Stellar testnet', () => {
  expect(TESTNETS).toEqual(['ethereum-sepolia', 'stellar-testnet']);
});
```

with:

```ts
test('the test networks are exactly the EVM test chains of the registry and Stellar testnet', () => {
  expect(TESTNETS).toEqual([
    'ethereum-sepolia', 'base-sepolia', 'arbitrum-sepolia', 'optimism-sepolia', 'avalanche-fuji', 'polygon-amoy', 'bnb-testnet',
    'stellar-testnet',
  ]);
});
```

- [ ] **Step 6: Run the deal-engine**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/registry-chains.test.ts src/rails/reserves/delay.test.ts src/modes.evm.test.ts && npx tsc --noEmit && npx jest`
Expected: all pass (`modes.evm.test.ts` now loops over seven chains, `custody-check.chains.test.ts` over seven test chain ids); tsc silent.

- [ ] **Step 7: Run the co-signer and the web typecheck (they read the registry later, but nothing may break now)**

Run: `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx tsc --noEmit && npx jest; cd "D:/Sermium/SettlX-rc/apps/web" && npx tsc -b`
Expected: all pass, all silent.

- [ ] **Step 8: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add packages/shared/src/evm-chains.ts packages/shared/src/evm-chains.test.ts services/deal-engine/src/rails/reserves/delay.test.ts services/deal-engine/src/rails/registry-chains.test.ts
git diff --cached --name-only
git commit -m "The chain registry lists Base Sepolia, Arbitrum Sepolia, OP Sepolia, Avalanche Fuji, Polygon Amoy and BNB Smart Chain testnet after Ethereum Sepolia; each is off until its environment is complete"
```

---

### Task 10: The proposed split starts from the rail with the most available

**Files:**
- Modify: `services/deal-engine/src/rails/availability.ts` (`proposeSplit`, lines 44-60, and the header paragraph)
- Modify: `services/deal-engine/src/rails/availability.test.ts` (the test `Ethereum is proposed first even when another rail holds more...`, lines 22-29)

**Interfaces:**
- Produces: `proposeSplit(rails: RailLimits[], amount: bigint): Array<{ network: Network; amount: bigint }> | null` (same signature): most available first, then the next, until covered; null when the rails together cannot cover it.

- [ ] **Step 1: Change the test to the new rule**

In `services/deal-engine/src/rails/availability.test.ts` replace:

```ts
  it('Ethereum is proposed first even when another rail holds more, and the rest goes elsewhere', () => {
    expect(proposeSplit(rails(3n * M, M), 2n * M)).toEqual([
      { network: 'ethereum-sepolia', amount: M },
      { network: 'stellar-testnet', amount: M },
    ]);
    expect(proposeSplit(rails(3n * M, M), M / 2n)).toEqual([{ network: 'ethereum-sepolia', amount: M / 2n }]);
    expect(proposeSplit(rails(M, M), 3n * M)).toBeNull();
  });
```

with:

```ts
  it('the rail with the most available is proposed first, and only what it cannot take goes to the next', () => {
    expect(proposeSplit(rails(3n * M, M), 2n * M)).toEqual([{ network: 'stellar-testnet', amount: 2n * M }]);
    expect(proposeSplit(rails(M, 3n * M), 2n * M)).toEqual([{ network: 'ethereum-sepolia', amount: 2n * M }]);
    expect(proposeSplit(rails(3n * M, M), 4n * M)).toEqual([
      { network: 'stellar-testnet', amount: 3n * M },
      { network: 'ethereum-sepolia', amount: M },
    ]);
    expect(proposeSplit(rails(M, M), 3n * M)).toBeNull();
  });
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/availability.test.ts`
Expected: FAIL in that test: the first call returns `[{ ethereum-sepolia, M }, { stellar-testnet, M }]`.

- [ ] **Step 3: Implement**

In `services/deal-engine/src/rails/availability.ts` replace:

```ts
/**
 * The legs to propose for `amount`: Ethereum first (the default chain), then
 * the rail with the most available, then the next, and so on. Null when the
 * rails together cannot cover it.
 */
export function proposeSplit(rails: RailLimits[], amount: bigint): Array<{ network: Network; amount: bigint }> | null {
  const eth = rails.filter((r) => r.network.startsWith('ethereum'));
  let left = amount;
  const first: Array<{ network: Network; amount: bigint }> = [];
  for (const r of eth) {
    const take = availableOn(r) < left ? availableOn(r) : left;
    if (take > 0n) { first.push({ network: r.network, amount: take }); left -= take; }
  }
  if (left === 0n) return first;
  const rest = planLegs(rails.filter((r) => !eth.includes(r)).map((r) => ({ origin: r.network, name: r.network, available: availableOn(r) })), left);
  return rest ? [...first, ...rest.map((l) => ({ network: l.origin as Network, amount: l.amount }))] : null;
}
```

with:

```ts
/**
 * The legs to propose for `amount`: the rail with the most available first,
 * then the next, and so on, so a withdrawal takes as few legs as it can
 * whichever chains hold the money. Null when the rails together cannot cover it.
 */
export function proposeSplit(rails: RailLimits[], amount: bigint): Array<{ network: Network; amount: bigint }> | null {
  const legs = planLegs(rails.map((r) => ({ origin: r.network, name: r.network, available: availableOn(r) })), amount);
  return legs ? legs.map((l) => ({ network: l.origin as Network, amount: l.amount })) : null;
}
```

(Callers already ask only for a positive balance: `balance > 0n ? proposeSplit(...) : null`.)

- [ ] **Step 4: Run the test file and everything**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/availability.test.ts && npx tsc --noEmit && npx jest`
Expected: all pass; tsc silent.

- [ ] **Step 5: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/rails/availability.ts services/deal-engine/src/rails/availability.test.ts
git diff --cached --name-only
git commit -m "A proposed withdrawal split starts from the rail with the most available rather than from Ethereum, so it takes as few legs as it can across the chains"
```

---

### Task 11: Co-signer configuration per EVM chain

**Files:**
- Modify: `services/cosigner/src/config.ts` (imports; header lines 14-23; constants lines 60-64; RPC check line 128; the Sepolia block lines 137-161; the returned object lines 215-216)
- Create: `services/cosigner/src/config.chains.test.ts`
- Modify: `services/cosigner/.env.example` (a comment block)

**Interfaces:**
- Consumes: `EVM_CHAINS`, `EvmChainEntry` from `@settlx/shared` (Tasks 1, 9).
- Produces: `Config.evm: EvmChainConfig[]`, one per registry chain whose `<PREFIX>_RPC` is set, in registry order, each `{ network: string; chainId: bigint; names: { label: string; prefix: string; alertVar: string }; fileTag: string; span: number; rpc; registry; factory; token; hot; escrow; cold; startBlock; decimals; payoutAlertAbove: bigint; signing: { wallet; limits; nextCosigner?; nextCold? } | null }`. `Config.sepolia` stays: the same object as the `ethereum-sepolia` entry of `evm`, or null. Sepolia's `names` are `{ label: 'Sepolia', prefix: 'SEPOLIA', alertVar: 'PAYOUT_ALERT_ABOVE' }` and its `fileTag` is `'sepolia'`.

- [ ] **Step 1: Write the failing test** `services/cosigner/src/config.chains.test.ts`

```ts
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { loadConfig } from './config';

const dir = mkdtempSync(join(tmpdir(), 'cfgc-'));
const file = (name: string, content: string) => { const p = join(dir, name); writeFileSync(p, content); return p; };
const evmKey = ethers.Wallet.createRandom();
/** One key file for every chain: the same co-signer key signs on all of them. */
const keyFile = file('evm', evmKey.privateKey + '\n');
const addr = () => ethers.Wallet.createRandom().address;

const chain = (P: string, alertVar: string) => ({
  [`${P}_RPC`]: `http://${P.toLowerCase()}.invalid`, [`${P}_REGISTRY`]: addr(), [`${P}_FACTORY`]: addr(), [`${P}_TOKEN`]: addr(),
  [`${P}_PAYOUT`]: addr(), [`${P}_ESCROW`]: addr(), [`${P}_COLD`]: addr(), [`${P}_START_BLOCK`]: '10', [alertVar]: '25000',
  [`${P}_COSIGNER_KEY_FILE`]: keyFile,
  [`${P}_PER_MOVE`]: '500000', [`${P}_PER_24H`]: '1000000', [`${P}_HOT_CEILING`]: '500000',
});
const env = (p: Record<string, string | undefined> = {}): NodeJS.ProcessEnv => ({
  COSIGNER_HOST: '127.0.0.1', COSIGNER_PORT: '8787', COSIGNER_HMAC_KEY_FILE: file('hmac', 'ab'.repeat(32)), COSIGNER_AUDIT_PATH: join(dir, 'audit.jsonl'),
  COSIGNER_DEV_NO_WEBHOOK: '1', COSIGNER_DEV_NO_HEARTBEAT: '1', COSIGNER_DEV_NO_EMAIL: '1',
  ...chain('SEPOLIA', 'PAYOUT_ALERT_ABOVE'),
  ...chain('BASE_SEPOLIA', 'BASE_SEPOLIA_PAYOUT_ALERT_ABOVE'),
  ...p,
});

describe('one block per EVM chain', () => {
  it('reads every chain whose RPC is set, in registry order, one key signing on all of them', () => {
    const c = loadConfig(env());
    expect(c.evm.map((e) => e.network)).toEqual(['ethereum-sepolia', 'base-sepolia']);
    expect(c.evm.map((e) => e.signing!.wallet.address)).toEqual([evmKey.address, evmKey.address]);
    expect(c.sepolia).toBe(c.evm[0]);
    expect(c.evm[1]).toMatchObject({
      chainId: 84532n, fileTag: 'base-sepolia', span: 1000,
      names: { label: 'Base Sepolia', prefix: 'BASE_SEPOLIA', alertVar: 'BASE_SEPOLIA_PAYOUT_ALERT_ABOVE' },
    });
    expect(c.evm[0]).toMatchObject({ chainId: 11155111n, fileTag: 'sepolia', names: { label: 'Sepolia', prefix: 'SEPOLIA', alertVar: 'PAYOUT_ALERT_ABOVE' } });
  });

  it("gives each chain its own limits, decimals and alert threshold", () => {
    const c = loadConfig(env({ BASE_SEPOLIA_DECIMALS: '18', BASE_SEPOLIA_PER_MOVE: '7', BASE_SEPOLIA_PAYOUT_ALERT_ABOVE: '100' }));
    expect(c.evm[1].signing!.limits.perMove).toBe(7n * 10n ** 18n);
    expect(c.evm[1].payoutAlertAbove).toBe(100n * 10n ** 18n);
    expect(c.evm[0].signing!.limits.perMove).toBe(500_000n * 10n ** 6n);
    expect(c.evm[0].payoutAlertAbove).toBe(25_000n * 10n ** 6n);
  });

  it('leaves a chain off when its RPC is unset, and needs at least one network in all', () => {
    const c = loadConfig(env({ SEPOLIA_RPC: undefined }));
    expect(c.evm.map((e) => e.network)).toEqual(['base-sepolia']);
    expect(c.sepolia).toBeNull();
    expect(() => loadConfig(env({ SEPOLIA_RPC: undefined, BASE_SEPOLIA_RPC: undefined })))
      .toThrow(/at least one of SEPOLIA_RPC \/ STELLAR_RPC is required \(or another EVM chain's: BASE_SEPOLIA_RPC, /);
  });

  it('names the variable of the chain it belongs to', () => {
    expect(() => loadConfig(env({ BASE_SEPOLIA_ESCROW: undefined }))).toThrow('BASE_SEPOLIA_ESCROW is required');
    expect(() => loadConfig(env({ BASE_SEPOLIA_PAYOUT_ALERT_ABOVE: '0' }))).toThrow('BASE_SEPOLIA_PAYOUT_ALERT_ABOVE must be above 0');
    expect(() => loadConfig(env({ BASE_SEPOLIA_NEXT_COLD: addr() }))).toThrow('BASE_SEPOLIA_NEXT_COLD needs BASE_SEPOLIA_NEXT_COSIGNER');
  });

  it("refuses any chain's key in the environment itself, and any chain's key file on a watch-only monitor", () => {
    expect(() => loadConfig(env({ BASE_SEPOLIA_COSIGNER_KEY: evmKey.privateKey }))).toThrow(/BASE_SEPOLIA_COSIGNER_KEY must not be set/);
    expect(() => loadConfig(env({ COSIGNER_WATCH_ONLY: '1', COSIGNER_HMAC_KEY_FILE: undefined, SEPOLIA_COSIGNER_KEY_FILE: undefined })))
      .toThrow('BASE_SEPOLIA_COSIGNER_KEY_FILE must not be set on a watch-only monitor: it holds no keys');
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx jest src/config.chains.test.ts`
Expected: FAIL: `c.evm` is undefined (ts-jest: `Property 'evm' does not exist`).

- [ ] **Step 3: Implement in `config.ts`**

3a. Add to the imports: `import { EVM_CHAINS, type EvmChainEntry } from '@settlx/shared';`

3b. In the header comment, after the paragraph ending `...a mismatch stops the service.` (line 17), add:

```ts
 *
 * Every other EVM chain of the registry (@settlx/shared evm-chains.ts) is
 * read the same way under its own prefix: BASE_SEPOLIA_RPC, _REGISTRY, ...,
 * _PER_MOVE, _DECIMALS, and <PREFIX>_PAYOUT_ALERT_ABOVE (Sepolia's stays
 * PAYOUT_ALERT_ABOVE). A chain is watched and signed for when its RPC is set.
 * Its <PREFIX>_COSIGNER_KEY_FILE may name the same file as Sepolia's: one key
 * co-signs on every chain.
```

3c. Replace lines 60-64:

```ts
const FORBIDDEN = ['COSIGNER_HMAC_KEY', 'SEPOLIA_COSIGNER_KEY', 'STELLAR_COSIGNER_SECRET'];
/** Not a signing key, but it holds the SMTP password: read from a file, like the keys, on every monitor. */
const SECRET_FILES = ['ALERT_SMTP_URL'];
const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
const NEXT = ['SEPOLIA_NEXT_COSIGNER', 'SEPOLIA_NEXT_COLD', 'STELLAR_NEXT_COSIGNER', 'STELLAR_NEXT_COLD'];
```

with:

```ts
const SEPOLIA = 'ethereum-sepolia';
/** Never in the environment itself: the HMAC key, every EVM chain's co-signer key, Stellar's. */
const FORBIDDEN = ['COSIGNER_HMAC_KEY', ...EVM_CHAINS.map((c) => `${c.envPrefix}_COSIGNER_KEY`), 'STELLAR_COSIGNER_SECRET'];
/** Not a signing key, but it holds the SMTP password: read from a file, like the keys, on every monitor. */
const SECRET_FILES = ['ALERT_SMTP_URL'];
const EMAIL = /^[^\s@,<>]+@[^\s@,<>]+\.[^\s@,<>]+$/;
const NEXT = [...EVM_CHAINS.flatMap((c) => [`${c.envPrefix}_NEXT_COSIGNER`, `${c.envPrefix}_NEXT_COLD`]), 'STELLAR_NEXT_COSIGNER', 'STELLAR_NEXT_COLD'];
```

3d. Replace line 128:

```ts
  if (!env.SEPOLIA_RPC && !env.STELLAR_RPC) throw new Error('at least one of SEPOLIA_RPC / STELLAR_RPC is required');
```

with:

```ts
  const evmRpcs = EVM_CHAINS.map((c) => `${c.envPrefix}_RPC`);
  if (!evmRpcs.some((k) => env[k]) && !env.STELLAR_RPC) {
    const others = evmRpcs.filter((k) => k !== 'SEPOLIA_RPC');
    throw new Error(`at least one of SEPOLIA_RPC / STELLAR_RPC is required${others.length ? ` (or another EVM chain's: ${others.join(', ')})` : ''}`);
  }
```

3e. Replace the Sepolia block (lines 137-161, from `  // Checked against the token's own decimals at start (start.ts checkDecimals).` through `  })() : null;` before `const stellar = `) with:

```ts
  /**
   * One EVM chain's block, under its registry prefix (Sepolia: SEPOLIA_*, and
   * PAYOUT_ALERT_ABOVE unprefixed, as before the registry). Its decimals are
   * checked against the token's own at start (start.ts checkDecimals).
   */
  const evmChainConfig = (chain: EvmChainEntry) => {
    const P = chain.envPrefix;
    const sepolia = chain.network === SEPOLIA;
    const alertVar = sepolia ? 'PAYOUT_ALERT_ABOVE' : `${P}_PAYOUT_ALERT_ABOVE`;
    const decimals = decimalsOf(P, 6);
    const cold = evmAddress(`${P}_COLD`);
    const signing = watchOnly ? null : (() => {
      const k = `${P}_COSIGNER_KEY_FILE`;
      let wallet: ethers.Wallet;
      try { wallet = new ethers.Wallet(file(k)); } catch (e) {
        if (e instanceof Error && e.message.startsWith(k)) throw e;
        throw new Error(`${k} does not hold a valid private key`);
      }
      const next = nextPair(P, wallet.address, cold, evmAddress, (a, b) => a.toLowerCase() === b.toLowerCase());
      return { wallet, limits: limits(P, decimals), ...next };
    })();
    return {
      network: chain.network,
      chainId: BigInt(chain.chainId),
      /** How pages, logs and start-up errors name the chain: Sepolia keeps the names guardians already know. */
      names: { label: sepolia ? 'Sepolia' : chain.label, prefix: P, alertVar },
      /** The monitor's files are <audit>.<fileTag>-cursor and -vaults: Sepolia's keep their names. */
      fileTag: sepolia ? 'sepolia' : chain.network,
      /** The widest log window asked of this chain's RPC (its registry entry). */
      span: chain.maxRange,
      rpc: need(`${P}_RPC`), registry: evmAddress(`${P}_REGISTRY`), factory: evmAddress(`${P}_FACTORY`),
      token: evmAddress(`${P}_TOKEN`), hot: evmAddress(`${P}_PAYOUT`), escrow: evmAddress(`${P}_ESCROW`),
      cold, startBlock: int(`${P}_START_BLOCK`), decimals,
      payoutAlertAbove: (() => {
        const v = amount(alertVar, decimals);
        if (v <= 0n) throw new Error(`${alertVar} must be above 0`);
        return v;
      })(),
      signing,
    };
  };
  // Every chain of the registry whose RPC is set, in registry order (Sepolia first).
  const evm = EVM_CHAINS.filter((c) => env[`${c.envPrefix}_RPC`]).map(evmChainConfig);
```

3f. In the returned object replace:

```ts
    sepolia,
    stellar,
```

with:

```ts
    evm,
    /** Sepolia's block by its own name (the same object as in `evm`), as the tests and older code read it. */
    sepolia: evm.find((e) => e.network === SEPOLIA) ?? null,
    stellar,
```

Sepolia's errors and values are those of the old block: same variables, same order of reads, same messages (`PAYOUT_ALERT_ABOVE must be above 0`, `SEPOLIA_COSIGNER_KEY_FILE does not hold a valid private key`).

- [ ] **Step 4: `.env.example`**

In `services/cosigner/.env.example`, after `# SEPOLIA_DECIMALS=6` (line 117), add:

```bash

# --- Other EVM chains of the registry: the same block under the chain's
# prefix (BASE_SEPOLIA, ARBITRUM_SEPOLIA, OPTIMISM_SEPOLIA, AVALANCHE_FUJI,
# POLYGON_AMOY, BNB_TESTNET), the alert threshold as <PREFIX>_PAYOUT_ALERT_ABOVE.
# Leave <PREFIX>_RPC unset to leave the chain off. The key file may be the
# same as SEPOLIA_COSIGNER_KEY_FILE: one key co-signs on every chain. The
# monitor keeps <COSIGNER_AUDIT_PATH>.<network>-cursor and -vaults per chain.
# BASE_SEPOLIA_RPC=https://base-sepolia.rpc.example.invalid/<this-host-only-key>
# BASE_SEPOLIA_COSIGNER_KEY_FILE=/etc/settlx-cosigner/keys/sepolia
# BASE_SEPOLIA_REGISTRY=
# BASE_SEPOLIA_FACTORY=
# BASE_SEPOLIA_TOKEN=
# BASE_SEPOLIA_PAYOUT=
# BASE_SEPOLIA_ESCROW=
# BASE_SEPOLIA_PAYOUT_ALERT_ABOVE=10000
# BASE_SEPOLIA_COLD=
# BASE_SEPOLIA_START_BLOCK=
# BASE_SEPOLIA_PER_MOVE=500000
# BASE_SEPOLIA_HOT_CEILING=500000
# BASE_SEPOLIA_PER_24H=500000
# BASE_SEPOLIA_DECIMALS=6   (18 on BNB_TESTNET with SettlX's test token)
```

- [ ] **Step 5: Run the new and the old config tests, the typecheck, everything**

Run: `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx jest src/config.chains.test.ts src/config.test.ts && npx tsc --noEmit`
Expected: both pass (`config.test.ts` unmodified); tsc reports errors only in `main.ts` if it still reads a field that moved. It does not: `c.sepolia` keeps every field it had. tsc silent.

Run: `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx jest`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/cosigner/src/config.ts services/cosigner/src/config.chains.test.ts services/cosigner/.env.example
git diff --cached --name-only
git commit -m "The co-signer reads one configuration block per EVM chain whose RPC is set, under the chain's registry prefix, with its own limits, decimals, alert threshold and cursor files and the same key on every chain; Sepolia's variables and files are unchanged"
```

---

### Task 12: Co-signer signing route, watch and start-up per EVM chain

**Files:**
- Modify: `services/cosigner/src/server.ts` (`Deps` lines 13-37, paths lines 39-42, `evmSign` lines 136-170, routing lines 220-227)
- Modify: `services/cosigner/src/monitor.ts` (`knownVaults` signature and message; `EvmWatch`; `payoutAlertProblem`; `checkPayout`; `pollEvm`; `evmStep`; `evmTick`)
- Modify: `services/cosigner/src/main.ts` (rewritten, below)
- Create: `services/cosigner/src/server.chains.test.ts`
- Create: `services/cosigner/src/monitor.chains.test.ts`

**Interfaces:**
- Consumes: `Config.evm` (Task 11).
- Produces:
  - `server.ts`: `interface EvmSigner { chainId: bigint; wallet: ethers.Wallet | ethers.HDNodeWallet; facts(vault, to): Promise<BaseFacts>; settled(vault, id): Promise<Settlement> }`; `Deps.evm: EvmSigner | null` (Sepolia's, as before); `Deps.evmChains?: Record<string, EvmSigner>`; route `POST /v1/evm/<network>/transfer-signature`; `POST /v1/sepolia/transfer-signature` kept as Sepolia's alias.
  - `monitor.ts`: `interface EvmNames { label: string; prefix: string; alertVar: string }`, `SEPOLIA_NAMES`, `EvmWatch.network?: string`, `EvmWatch.names?: EvmNames`, `EvmWatch.span?: number`; `payoutAlertProblem(above, max, feeBps, names = SEPOLIA_NAMES)`; `checkPayout(payout, token, above, names = SEPOLIA_NAMES)`; `knownVaults(path, registry, factory, startBlock, label = 'Sepolia')`.

- [ ] **Step 1: Write the failing tests**

`services/cosigner/src/server.chains.test.ts`:

```ts
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { ethers } from 'ethers';
import { signRequest } from '@settlx/shared';
import { AuditLog } from './audit';
import { startServer, type BaseFacts, type Deps, type EvmSigner } from './server';
import { evmTransferTypedData } from './evm';

const key = randomBytes(32);
const evmKey = ethers.Wallet.createRandom();
const hotFacts = (): BaseFacts => ({
  vaultFromRegistry: true, vaultListed: true, iAmOwner: true, destinationKind: 'hot',
  destinationFromRegistry: false, destinationOwnersOk: false, destinationOwnersNext: false, destinationOwnersHealthy: false,
  destinationCompromised: false, hotBalance: 0n, sourceServerHealthy: true,
});
const signer = (chainId: bigint): EvmSigner => ({ chainId, wallet: evmKey, facts: async () => hotFacts(), settled: async () => 'open' });

function deps(): Deps {
  return {
    hmacKey: key,
    audit: AuditLog.open(join(mkdtempSync(join(tmpdir(), 'csc-')), 'a.jsonl')),
    limits: {
      'ethereum-sepolia': { perMove: 10n, per24h: 20n, hotCeiling: 100n },
      'base-sepolia': { perMove: 3n, per24h: 20n, hotCeiling: 100n },
    },
    evm: null,
    evmChains: { 'ethereum-sepolia': signer(11155111n), 'base-sepolia': signer(84532n) },
    stellar: null,
    now: () => Date.now(),
  };
}

const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });
async function start(d: Deps) {
  const srv = await startServer(d, 0, '127.0.0.1');
  servers.push(srv);
  return (srv.address() as AddressInfo).port;
}
async function call(port: number, path: string, body: object) {
  const s = JSON.stringify(body);
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...signRequest(key, 'POST', path, s) }, body: s,
  });
  return { status: r.status, json: await r.json() as any };
}
const body = (amount: string) => ({
  vault: ethers.Wallet.createRandom().address, to: ethers.Wallet.createRandom().address, amount,
  salt: ethers.hexlify(ethers.randomBytes(32)), reason: 'REFILL',
});
const signedFor = (chainId: bigint, b: ReturnType<typeof body>, signature: string) => {
  const t = evmTransferTypedData(chainId, b.vault, b.to, BigInt(b.amount), b.salt);
  return ethers.verifyTypedData(t.domain, t.types, t.value, signature);
};

describe('one co-signer, several EVM chains', () => {
  it("signs on a chain's own route, for that chain's id", async () => {
    const port = await start(deps());
    const b = body('2');
    const r = await call(port, '/v1/evm/base-sepolia/transfer-signature', b);
    expect(r.status).toBe(200);
    expect(signedFor(84532n, b, r.json.signature)).toBe(evmKey.address);
  });

  it("checks a proposal on chain B against chain B's limits", async () => {
    const port = await start(deps());
    expect((await call(port, '/v1/evm/base-sepolia/transfer-signature', body('5'))).status).toBe(403);
    expect((await call(port, '/v1/evm/ethereum-sepolia/transfer-signature', body('5'))).status).toBe(200);
  });

  it("keeps Sepolia's first path as its alias, and knows no chain it does not sign on", async () => {
    const port = await start(deps());
    const b = body('2');
    const r = await call(port, '/v1/sepolia/transfer-signature', b);
    expect(r.status).toBe(200);
    expect(signedFor(11155111n, b, r.json.signature)).toBe(evmKey.address);
    expect((await call(port, '/v1/evm/polygon-amoy/transfer-signature', body('2'))).status).toBe(404);
    expect((await call(port, '/v1/evm/Base_Sepolia/transfer-signature', body('2'))).status).toBe(404);
  });
});
```

`services/cosigner/src/monitor.chains.test.ts`:

```ts
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import { AuditLog } from './audit';
import { evmTick, monitorPass, payoutAlertProblem, pollEvm, type EvmWatch, type KnownVaults } from './monitor';

const VAULT = new ethers.Interface(['event Proposed(bytes32 indexed id, address indexed to, uint256 amount, uint64 readyAt)']);
const a = () => ethers.Wallet.createRandom().address;
const vault = a();
const id = ethers.id('transfer');
const BASE = { label: 'Base Sepolia', prefix: 'BASE_SEPOLIA', alertVar: 'BASE_SEPOLIA_PAYOUT_ALERT_ABOVE' };
const known = (): KnownVaults => ({ addresses: new Set([vault.toLowerCase()]), syncedTo: 1_000_000, save: () => undefined });
const watch = (): EvmWatch => ({
  registry: a(), factory: a(), payout: a(), escrow: a(), token: a(), payoutAlertAbove: 1000n, payoutFeeBps: 0n, vaults: known(),
  network: 'base-sepolia', names: BASE,
});
const proposed = (): ethers.Log => {
  const { data, topics } = VAULT.encodeEventLog('Proposed', [id, a(), 5n, 100n]);
  return { address: vault, data, topics, transactionHash: '0x' + 'ee'.repeat(32), blockNumber: 5 } as unknown as ethers.Log;
};
/** Answers a log query with the logs at the addresses it names. */
const source = (logs: ethers.Log[]) => ({
  getLogs: async (f: ethers.Filter) => {
    const addrs = f.address ? (Array.isArray(f.address) ? f.address : [f.address]).map((x) => String(x).toLowerCase()) : null;
    return logs.filter((l) => !addrs || addrs.includes(l.address.toLowerCase()));
  },
});
const signedOn = (network: string) => {
  const audit = AuditLog.open(join(mkdtempSync(join(tmpdir(), 'mc-')), 'a.jsonl'));
  audit.append({ at: Date.now(), network, kind: 'evm', reason: 'REFILL', vault, to: a(), amount: '5', id: `${vault.toLowerCase()}:${id}`, decision: 'signed' });
  return audit;
};

describe('the watch of a chain other than Sepolia', () => {
  it("pages a proposal under its chain's name, checked against what was signed on that chain", async () => {
    const pages: Array<[string, boolean]> = [];
    const page = async (t: string, urgent: boolean) => { pages.push([t, urgent]); };
    await pollEvm(source([proposed()]), watch(), signedOn('base-sepolia'), page, 1, 10);
    expect(pages).toHaveLength(1);
    expect(pages[0][0]).toMatch(new RegExp(`^Base Sepolia vault ${vault} proposed 5 to `));
    expect(pages[0][1]).toBe(false);
    pages.length = 0;
    // Signed on Sepolia, proposed on Base: not ours on Base.
    await pollEvm(source([proposed()]), watch(), signedOn('ethereum-sepolia'), page, 1, 10);
    expect(pages[0][0]).toContain('NOT co-signed by us');
    expect(pages[0][1]).toBe(true);
  });

  it("names the chain and its own variable when its threshold misses a max payout", () => {
    expect(payoutAlertProblem(10_000n, 5_000n, 20n, BASE)).toMatch(/^Base Sepolia payout: BASE_SEPOLIA_PAYOUT_ALERT_ABOVE does not catch a max payout/);
    expect(payoutAlertProblem(10_000n, 5_000n, 20n)).toMatch(/^Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout/);
  });

  it('a stall on one chain pages that chain, and the heartbeat waits for every chain', async () => {
    const err = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const pages: string[] = [];
    const page = async (t: string) => { pages.push(t); };
    const down = { getLogs: async () => [], getBlock: async () => { throw new Error('rpc down'); } };
    const base = evmTick(down, watch(), signedOn('base-sepolia'), page, 0, () => undefined, 30 * 60_000);
    const beats: number[] = [];
    await monitorPass([async () => true, base], async () => { beats.push(1); });
    expect(beats).toEqual([]);
    expect(pages).toEqual(['Base Sepolia monitor stalled: poll failed: rpc down']);
    err.mockRestore();
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx jest src/server.chains.test.ts src/monitor.chains.test.ts`
Expected: FAIL: ts-jest reports `'evmChains' does not exist in type 'Deps'`, `'EvmSigner'` not exported, `'network'`/`'names'` not in `EvmWatch`, and `payoutAlertProblem` takes 3 arguments.

- [ ] **Step 3: `server.ts`**

3a. Replace the start of `Deps`:

```ts
export interface Deps {
  hmacKey: Buffer;
  audit: AuditLog;
  limits: Record<string, Limits>;
  evm: {
    chainId: bigint;
    wallet: ethers.Wallet | ethers.HDNodeWallet;
    facts: (vault: string, to: string) => Promise<BaseFacts>;
    /** `spent` once `vault` marks transfer `id` spent (executed or cancelled), else `open`. */
    settled: (vault: string, id: string) => Promise<Settlement>;
  } | null;
```

with:

```ts
/** What signs, and checks the facts of, transfers on one EVM chain. */
export interface EvmSigner {
  chainId: bigint;
  wallet: ethers.Wallet | ethers.HDNodeWallet;
  facts: (vault: string, to: string) => Promise<BaseFacts>;
  /** `spent` once `vault` marks transfer `id` spent (executed or cancelled), else `open`. */
  settled: (vault: string, id: string) => Promise<Settlement>;
}

export interface Deps {
  hmacKey: Buffer;
  audit: AuditLog;
  /** Per network: 'ethereum-sepolia', 'base-sepolia', ..., 'stellar-testnet'. */
  limits: Record<string, Limits>;
  /** Ethereum Sepolia's signer (EVM_NETWORK), as before there were other chains. */
  evm: EvmSigner | null;
  /** Every EVM chain's signer, by network; a network listed here wins over `evm`. */
  evmChains?: Record<string, EvmSigner>;
```

3b. After `const EVM_PATH = '/v1/sepolia/transfer-signature';` add:

```ts
/** Any EVM chain this co-signer signs on, by its network id. EVM_PATH is Sepolia's alias, kept from before there were others. */
const EVM_NETWORK_PATH = /^\/v1\/evm\/([a-z0-9]+(?:-[a-z0-9]+)+)\/transfer-signature$/;
```

3c. Inside `startServer`, after `const read = <T>(p: Promise<T>, what: string) => timed(p, limitMs, what);` add:

```ts
  /** The signer of `network`, if this co-signer signs there. */
  const signerFor = (network: string): EvmSigner | null =>
    d.evmChains?.[network] ?? (network === EVM_NETWORK ? d.evm : null) ?? null;
```

3d. Replace the head of `evmSign`:

```ts
  async function evmSign(body: Record<string, unknown>): Promise<object> {
    const e = d.evm!;
    const network = EVM_NETWORK;
```

with:

```ts
  async function evmSign(network: string, body: Record<string, unknown>): Promise<object> {
    const e = signerFor(network)!;
```

(The rest of `evmSign` already reads `network`, `e.chainId`, `e.wallet`, `e.facts`, `e.settled` and `d.limits[network]`: each chain is serialised, limited, audited and signed for its own id.)

3e. Replace the routing:

```ts
      if (req.method === 'GET' && path === '/v1/keys') {
        return reply(200, { evm: d.evm?.wallet.address ?? null, stellar: d.stellar?.keypair.publicKey() ?? null });
      }
      const handler = req.method !== 'POST' ? null
        : path === EVM_PATH && d.evm ? evmSign
        : path === STELLAR_PATH && d.stellar ? stellarAuthorize
        : null;
```

with:

```ts
      if (req.method === 'GET' && path === '/v1/keys') {
        // One key signs on every EVM chain: the first chain's address is the EVM address.
        const evmSigner = d.evm ?? Object.values(d.evmChains ?? {})[0] ?? null;
        return reply(200, { evm: evmSigner?.wallet.address ?? null, stellar: d.stellar?.keypair.publicKey() ?? null });
      }
      const evmNetwork = path === EVM_PATH ? EVM_NETWORK : EVM_NETWORK_PATH.exec(path)?.[1];
      const handler = req.method !== 'POST' ? null
        : evmNetwork && signerFor(evmNetwork) ? (b: Record<string, unknown>) => evmSign(evmNetwork, b)
        : path === STELLAR_PATH && d.stellar ? stellarAuthorize
        : null;
```

- [ ] **Step 4: `monitor.ts`**

4a. After the `KnownVaults` interface, add:

```ts
/** How a chain's pages and start-up errors name it: its label, its env prefix, and its alert threshold's variable. */
export interface EvmNames { label: string; prefix: string; alertVar: string }
/** Sepolia's, as every page said before there were other chains. */
export const SEPOLIA_NAMES: EvmNames = { label: 'Sepolia', prefix: 'SEPOLIA', alertVar: 'PAYOUT_ALERT_ABOVE' };
```

4b. `knownVaults`: replace its signature line and the `again` line:

```ts
export function knownVaults(path: string, registry: string, factory: string, startBlock: number): KnownVaults {
  const source = `${registry}/${factory}`.toLowerCase();
  const again = (why: string) => console.error(`${path}: ${why}; the Sepolia vault list is read again from block ${startBlock}`);
```

with:

```ts
export function knownVaults(path: string, registry: string, factory: string, startBlock: number, label = 'Sepolia'): KnownVaults {
  const source = `${registry}/${factory}`.toLowerCase();
  const again = (why: string) => console.error(`${path}: ${why}; the ${label} vault list is read again from block ${startBlock}`);
```

4c. In `interface EvmWatch`, after `watchOnly?: boolean;` add:

```ts
  /** The chain's network id, which the audit log files its signatures under; Sepolia when unset. */
  network?: string;
  /** How its pages name it; Sepolia's when unset. */
  names?: EvmNames;
  /** The widest log window asked of its RPC; EVM_SPAN when unset, never more. */
  span?: number;
```

4d. Replace `payoutAlertProblem`:

```ts
export function payoutAlertProblem(payoutAlertAbove: bigint, maxPayout: bigint, feeBps: bigint): string | null {
  const net = maxPayout - (maxPayout * feeBps) / 10_000n;
  if (payoutAlertAbove < net) return null;
  return 'Sepolia payout: PAYOUT_ALERT_ABOVE does not catch a max payout: lower it. '
    + `(threshold ${payoutAlertAbove}, maxPayout ${maxPayout}, fee ${feeBps} bps: a max payout's net leg is ${net}; `
    + `set PAYOUT_ALERT_ABOVE below ${net} base units and restart the co-signer)`;
}
```

with:

```ts
export function payoutAlertProblem(payoutAlertAbove: bigint, maxPayout: bigint, feeBps: bigint, names: EvmNames = SEPOLIA_NAMES): string | null {
  const net = maxPayout - (maxPayout * feeBps) / 10_000n;
  if (payoutAlertAbove < net) return null;
  return `${names.label} payout: ${names.alertVar} does not catch a max payout: lower it. `
    + `(threshold ${payoutAlertAbove}, maxPayout ${maxPayout}, fee ${feeBps} bps: a max payout's net leg is ${net}; `
    + `set ${names.alertVar} below ${net} base units and restart the co-signer)`;
}
```

4e. Replace `checkPayout`:

```ts
export async function checkPayout(payout: PayoutView, token: string, payoutAlertAbove: bigint): Promise<{ feeBps: bigint; problem: string | null }> {
  const [paysOut, max, bps] = await Promise.all([
    rpcRead(payout.token(), 'token'), rpcRead(payout.maxPayout(), 'maxPayout'), rpcRead(payout.feeBps(), 'feeBps'),
  ]);
  if (ethers.getAddress(paysOut) !== ethers.getAddress(token)) throw new Error(`SEPOLIA_PAYOUT pays out ${paysOut}, not SEPOLIA_TOKEN ${token}`);
  const feeBps = BigInt(bps);
  return { feeBps, problem: payoutAlertProblem(payoutAlertAbove, BigInt(max), feeBps) };
}
```

with:

```ts
export async function checkPayout(payout: PayoutView, token: string, payoutAlertAbove: bigint, names: EvmNames = SEPOLIA_NAMES)
  : Promise<{ feeBps: bigint; problem: string | null }> {
  const [paysOut, max, bps] = await Promise.all([
    rpcRead(payout.token(), 'token'), rpcRead(payout.maxPayout(), 'maxPayout'), rpcRead(payout.feeBps(), 'feeBps'),
  ]);
  if (ethers.getAddress(paysOut) !== ethers.getAddress(token)) {
    throw new Error(`${names.prefix}_PAYOUT pays out ${paysOut}, not ${names.prefix}_TOKEN ${token}`);
  }
  const feeBps = BigInt(bps);
  return { feeBps, problem: payoutAlertProblem(payoutAlertAbove, BigInt(max), feeBps, names) };
}
```

Also update the doc comment above `checkPayout`: `SEPOLIA_TOKEN's transfers` becomes `the chain's token's transfers (<PREFIX>_TOKEN)`.

4f. `pollEvm`: right after its opening line (`shared?: UnknownSenders): Promise<void> {`) add:

```ts
  const n = w.names ?? SEPOLIA_NAMES;
  const network = w.network ?? EVM_NETWORK;
```

then, inside `pollEvm` only, replace:
- ``const where = `Sepolia ${name}`;`` with ``const where = `${n.label} ${name}`;``
- `const problem = payoutAlertProblem(w.payoutAlertAbove, max, w.payoutFeeBps);` with `const problem = payoutAlertProblem(w.payoutAlertAbove, max, w.payoutFeeBps, n);`
- `` await page(`Sepolia payout float sent ${value} to ${ev.args.to} (above PAYOUT_ALERT_ABOVE, ${w.payoutAlertAbove}) (tx ${l.transactionHash})`, true); `` with `` await page(`${n.label} payout float sent ${value} to ${ev.args.to} (above ${n.alertVar}, ${w.payoutAlertAbove}) (tx ${l.transactionHash})`, true); ``
- `const strangers = shared ?? unknownSenders(page, 'Sepolia');` with `const strangers = shared ?? unknownSenders(page, n.label);`
- `` const text = `Sepolia vault ${t.args.to} received `` with `` const text = `${n.label} vault ${t.args.to} received ``
- both `audit.proposalsSigned(EVM_NETWORK)` with `audit.proposalsSigned(network)`
- the four remaining `` `Sepolia vault ${l.address} `` with `` `${n.label} vault ${l.address} ``

After this, `grep -n "Sepolia" src/monitor.ts` must show, besides comments, only the defaults (`SEPOLIA_NAMES` and `knownVaults`' `label = 'Sepolia'`).

4g. `evmStep`: replace its last parameter default

```ts
  head: HeadCheck = headWatch(DEFAULT_MAX_HEAD_AGE_SECS), strangers: UnknownSenders = unknownSenders(page, 'Sepolia')): Promise<boolean> {
```

with

```ts
  head: HeadCheck = headWatch(DEFAULT_MAX_HEAD_AGE_SECS), strangers: UnknownSenders = unknownSenders(page, (w.names ?? SEPOLIA_NAMES).label)): Promise<boolean> {
  const span = Math.min(EVM_SPAN, w.span ?? EVM_SPAN);
```

then inside `evmStep` replace `const to = Math.min(cur.lastDone, w.vaults.syncedTo + EVM_SPAN);` with `const to = Math.min(cur.lastDone, w.vaults.syncedTo + span);`, replace `const to = Math.min(confirmed, cur.lastDone + EVM_SPAN);` with `const to = Math.min(confirmed, cur.lastDone + span);`, and replace `console.error('Sepolia unknown-sender summary not delivered:', ...` with ``console.error(`${(w.names ?? SEPOLIA_NAMES).label} unknown-sender summary not delivered:`, ...``.

4h. Replace `evmTick`:

```ts
/** The Sepolia watch, one pass per call (see runMonitor). */
export function evmTick(provider: EvmHeadSource, w: EvmWatch, audit: AuditLog, page: Page,
  lastDone: number, onCursor: (block: number) => void, stallMs: number, pending: string[] = [],
  maxHeadAgeSecs = DEFAULT_MAX_HEAD_AGE_SECS, failGraceMs = 0): () => Promise<boolean> {
  const cur = { lastDone };
  const head = headWatch(maxHeadAgeSecs);
  const strangers = unknownSenders(page, 'Sepolia'); // kept across passes: a summary owed stays owed
  return ticker('Sepolia', () => evmStep(provider, w, audit, page, cur, onCursor, pending, head, strangers), page, stallMs, Date.now, failGraceMs);
}
```

with:

```ts
/** One EVM chain's watch, one pass per call (see runMonitor); its pages and stalls carry the chain's name. */
export function evmTick(provider: EvmHeadSource, w: EvmWatch, audit: AuditLog, page: Page,
  lastDone: number, onCursor: (block: number) => void, stallMs: number, pending: string[] = [],
  maxHeadAgeSecs = DEFAULT_MAX_HEAD_AGE_SECS, failGraceMs = 0): () => Promise<boolean> {
  const cur = { lastDone };
  const head = headWatch(maxHeadAgeSecs);
  const label = (w.names ?? SEPOLIA_NAMES).label;
  const strangers = unknownSenders(page, label); // kept across passes: a summary owed stays owed
  return ticker(label, () => evmStep(provider, w, audit, page, cur, onCursor, pending, head, strangers), page, stallMs, Date.now, failGraceMs);
}
```

- [ ] **Step 5: Rewrite `services/cosigner/src/main.ts`**

Replace the whole file with:

```ts
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { ethers } from 'ethers';
import { Address, rpc } from '@stellar/stellar-sdk';
import { loadConfig } from './config';
import { AuditLog } from './audit';
import { readEvmFacts, evmRefillSettled } from './evm';
import { readStellarFacts, rpcView, stellarRefillSettled, stellarTransferId } from './stellar';
import { startServer, type EvmSigner } from './server';
import { alert, checkPayout, evmTick, heartbeat, knownVaults, runMonitor, stellarTick, type Page } from './monitor';
import { MailSpool, mailStep, smtpSender } from './mail';
import { checkDecimals, checkStamp, startRead } from './start';
import type { Limits } from './policy';

/** The monitor's last finished block/ledger survives a restart, so nothing is paged twice or skipped. */
function cursor(path: string, start: number) {
  const saved = existsSync(path) ? Number(readFileSync(path, 'utf8').trim()) : NaN;
  return {
    lastDone: Number.isSafeInteger(saved) && saved >= start - 1 ? saved : start - 1,
    save: (n: number) => writeFileSync(path, String(n), { mode: 0o600 }),
  };
}

async function main() {
  const c = loadConfig();
  const audit = AuditLog.open(c.auditPath);
  // Each page is spooled for email first (on disk, so a webhook or SMTP outage loses none), then posted.
  const spool = c.mail ? MailSpool.open(`${c.auditPath}.mail-spool`) : null;
  const page: Page = async (text, urgent) => {
    spool?.add(text, urgent);
    await alert(c.webhook, text, urgent);
  };
  const mailPass = c.mail && spool
    ? mailStep(spool, smtpSender(c.mail), (text) => alert(c.webhook, text, true), c.mail.failGraceMs)
    : undefined;

  // Every configured EVM chain is checked at start as Sepolia always was, each against its own chain id and token.
  const chains: Array<{ e: (typeof c.evm)[number]; provider: ethers.JsonRpcProvider; payoutFeeBps: bigint; notices: string[] }> = [];
  for (const e of c.evm) {
    const provider = new ethers.JsonRpcProvider(e.rpc, undefined, { staticNetwork: true });
    // Every start-up read is bounded (RPC_TIMEOUT_MS): a hung endpoint fails the start rather than hanging it.
    const { chainId } = await startRead(provider.getNetwork(), `${e.names.label} getNetwork`);
    if (chainId !== e.chainId) throw new Error(`${e.names.prefix}_RPC is chain ${chainId}, not ${e.names.label}`);
    // Every limit and the alert threshold were converted with <PREFIX>_DECIMALS: it must be the token's.
    const erc20 = new ethers.Contract(e.token, ['function decimals() view returns (uint8)'], provider);
    await checkDecimals(`${e.names.prefix}_TOKEN`, `${e.names.prefix}_DECIMALS`, () => erc20.decimals() as Promise<bigint>, e.decimals);
    const payoutView = new ethers.Contract(e.hot, ['function token() view returns (address)',
      'function maxPayout() view returns (uint256)', 'function feeBps() view returns (uint16)'], provider);
    const checked = await checkPayout({
      token: () => payoutView.token() as Promise<string>,
      maxPayout: () => payoutView.maxPayout() as Promise<bigint>,
      feeBps: () => payoutView.feeBps() as Promise<bigint>,
    }, e.token, e.payoutAlertAbove, e.names);
    const notices: string[] = [];
    // Not fatal: the co-signer keeps signing; the chain's first pass pages it URGENT.
    if (checked.problem) { console.error(checked.problem); notices.push(checked.problem); }
    if (e.signing) {
      const f = new ethers.Contract(e.factory, ['function cosigner() view returns (address)', 'function cold() view returns (address)'], provider);
      await checkStamp(`${e.names.label} factory`, () => Promise.all([f.cosigner() as Promise<string>, f.cold() as Promise<string>]),
        e.signing.wallet.address, e.cold, page);
    }
    chains.push({ e, provider, payoutFeeBps: checked.feeBps, notices });
  }

  const stellar = c.stellar;
  const soroban = stellar ? new rpc.Server(stellar.rpc) : null;
  const view = stellar && soroban ? rpcView(soroban, stellar.passphrase) : null;
  if (stellar && soroban && view) {
    // Same idea as the EVM chain-id check: signatures are bound to the passphrase, and facts must come from that network.
    const { passphrase } = await startRead(soroban.getNetwork(), 'Stellar getNetwork');
    if (passphrase !== stellar.passphrase) throw new Error(`STELLAR_RPC serves "${passphrase}", not STELLAR_PASSPHRASE "${stellar.passphrase}"`);
    await checkDecimals('STELLAR_ASSET_CONTRACT', 'STELLAR_DECIMALS', () => view(stellar.asset, 'decimals', []), stellar.decimals);
    if (stellar.signing) {
      await checkStamp('Stellar registry', async () => (await view(stellar.registry, 'keys', [])) as [string, string],
        stellar.signing.keypair.publicKey(), stellar.cold, page);
    }
  }
  const latestLedger = async () => (await soroban!.getLatestLedger()).sequence;

  if (c.signer) {
    const xSign = stellar?.signing;
    const limits: Record<string, Limits> = {};
    const evmChains: Record<string, EvmSigner> = {};
    for (const { e, provider } of chains) {
      const s = e.signing;
      if (!s) continue;
      limits[e.network] = s.limits;
      evmChains[e.network] = {
        chainId: e.chainId, wallet: s.wallet,
        facts: (vault, to) => readEvmFacts(provider,
          { registry: e.registry, token: e.token, hot: e.hot, cold: e.cold, me: s.wallet.address,
            nextCosigner: s.nextCosigner, nextCold: s.nextCold }, vault, to),
        settled: (vault, id) => evmRefillSettled(provider, vault, id),
      };
    }
    if (xSign) limits['stellar-testnet'] = xSign.limits;
    await startServer({
      hmacKey: c.signer.hmacKey, audit, now: () => Date.now(),
      limits,
      evm: null,
      evmChains,
      stellar: stellar && xSign && view ? {
        keypair: xSign.keypair, passphrase: stellar.passphrase,
        facts: (vault, to) => readStellarFacts(view,
          { registry: stellar.registry, asset: stellar.asset, hot: stellar.hot, cold: stellar.cold, me: xSign.keypair.publicKey(),
            nextCosigner: xSign.nextCosigner, nextCold: xSign.nextCold }, vault, to),
        transferId: (vault, to, amount, saltHex) => stellarTransferId(view, vault, to, amount, saltHex),
        settled: (vault, id, validUntil) => stellarRefillSettled(view, latestLedger, vault, id, validUntil),
        latestLedger,
      } : null,
    }, c.signer.listen.port, c.signer.listen.host);
    console.log(`cosigner listening on ${c.signer.listen.host}:${c.signer.listen.port}`);
    // A rotation to the next co-signer is a custody change: say so at every start.
    for (const { e } of chains) {
      const x = e.signing;
      if (x?.nextCosigner) console.log(`${e.names.label}: also signs ROTATIONs into vaults of the next co-signer ${x.nextCosigner} / cold ${x.nextCold ?? 'unchanged'}`);
    }
    if (xSign?.nextCosigner) console.log(`Stellar: also signs ROTATIONs into vaults of the next co-signer ${xSign.nextCosigner} / cold ${xSign.nextCold ?? 'unchanged'}`);
  } else {
    console.log('watch-only monitor: no keys, no listener');
  }

  const ticks: (() => Promise<boolean>)[] = [];
  const watched: string[] = [];
  for (const { e, provider, payoutFeeBps, notices } of chains) {
    const k = cursor(`${c.auditPath}.${e.fileTag}-cursor`, e.startBlock);
    // The vaults whose logs are read: kept beside the cursor, caught up from the start block when missing.
    const vaults = knownVaults(`${c.auditPath}.${e.fileTag}-vaults`, e.registry, e.factory, e.startBlock, e.names.label);
    watched.push(`${e.names.label} from block ${k.lastDone + 1} (${vaults.addresses.size} known vaults, listed up to block ${vaults.syncedTo})`);
    ticks.push(evmTick(provider, {
      registry: e.registry, factory: e.factory, vaults,
      payout: e.hot, escrow: e.escrow, token: e.token, payoutAlertAbove: e.payoutAlertAbove, payoutFeeBps,
      watchOnly: c.watchOnly, network: e.network, names: e.names, span: e.span,
    }, audit, page, k.lastDone, k.save, c.stallMs, notices, c.maxHeadAgeSecs, c.pollFailGraceMs));
  }
  if (stellar && soroban && view) {
    const k = cursor(`${c.auditPath}.stellar-cursor`, stellar.startLedger);
    watched.push(`Stellar from ledger ${k.lastDone + 1}`);
    ticks.push(stellarTick(soroban, {
      registry: stellar.registry, asset: stellar.asset, hot: stellar.hot, watchOnly: c.watchOnly,
      fromRegistry: async (contract) => (await view(stellar.registry, 'from_registry', [new Address(contract).toScVal()])) === true,
    }, audit, page, k.lastDone, k.save, c.stallMs, c.maxHeadAgeSecs, c.pollFailGraceMs));
  }
  console.log(`monitor${c.watchOnly ? ' (watch-only)' : ''} watching ${watched.join(', ')}${c.heartbeat ? '' : '; no heartbeat (COSIGNER_DEV_NO_HEARTBEAT=1)'}`
    + (c.mail ? `; emailing every page to ${c.mail.to.join(', ')}${spool!.size ? ` (${spool!.size} left from the last run)` : ''}` : '; no email (COSIGNER_DEV_NO_EMAIL=1)'));
  // A restart of the custody co-signer is itself worth a look, and the first email proves the mail path works.
  try {
    await page(`Co-signer ${c.watchOnly ? 'watch-only monitor ' : ''}started on ${hostname()}: watching ${watched.join(', ')}`, false);
  } catch (e) {
    console.error('start page not delivered:', e instanceof Error ? e.message : e);
  }
  void runMonitor(ticks, () => heartbeat(c.heartbeat), undefined, mailPass);
}

main().catch((e) => { console.error(e instanceof Error ? e.message : e); process.exit(1); });
```

With only Sepolia configured, every start-up message, page, file and limit is the one the old `main.ts` produced; the one change is that Sepolia's watch now asks for at most `maxRange` (1000) blocks per log query instead of 2000: more, smaller queries, the same events. Before writing this file, diff the old `main.ts` against the current branch head: if a commit after 2026-11-13 changed it (for example the heartbeat retry of `133f1b1` lives in `monitor.ts`, not here), carry that change into the new file.

- [ ] **Step 6: Run the new tests, every co-signer test, and the typecheck**

Run: `cd "D:/Sermium/SettlX-rc/services/cosigner" && npx jest src/server.chains.test.ts src/monitor.chains.test.ts && npx tsc --noEmit && npx jest`
Expected: all pass, `server.test.ts`, `monitor.test.ts` and `start.test.ts` unmodified; tsc silent.

- [ ] **Step 7: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/cosigner/src/server.ts services/cosigner/src/monitor.ts services/cosigner/src/main.ts services/cosigner/src/server.chains.test.ts services/cosigner/src/monitor.chains.test.ts
git diff --cached --name-only
git commit -m "The co-signer signs on /v1/evm/<network>/transfer-signature for every configured EVM chain against that chain's own limits, keeps /v1/sepolia/transfer-signature as Sepolia's alias, and runs one watch per chain whose pages and stalls name it; the heartbeat waits for every chain"
```

---

### Task 13: Web: chain names, explorer links and types from the registry

**Files:**
- Create: `apps/web/src/rail-names.ts`
- Modify: `apps/web/src/api.ts` (line 1 imports; `RailNetwork` line 346; `RailInfo` lines 348-354; `RailDeposit` lines 356-366)
- Modify: `apps/web/src/RailsPanel.tsx` (lines 14-17 `TX_LINK`)
- Modify: `apps/web/src/DepositProgress.tsx` (line 5; lines 105, 130)
- Modify: `apps/web/src/WithdrawProgress.tsx` (line 5; lines 80, 113, 157)
- Modify: `apps/web/src/PublicDealPanel.tsx` (line 9; line 46; lines 330-332)
- Modify: `apps/web/src/AccountPanel.tsx` (lines 157, 183, 188, 251)
- Modify: `apps/web/src/BringIn.tsx` (lines 119, 139, 231)
- Modify: `apps/web/src/BridgeMap.tsx` (lines 79, 115, 138); `apps/web/src/ReservesPanel.tsx` (line 50); `apps/web/src/components/CreateDealModal.tsx` (lines 204, 324, 505); `apps/web/src/DealDetail.tsx` (lines 432, 874)
- Modify: `apps/web/src/locales/{en,fr,ru,uk,zh}.json` (remove `rails.railName`)

**Interfaces:**
- Consumes: `evmChain`, `evmTxUrl`, `isEvmNetwork`, `EvmNetwork` from `@settlx/shared` (Tasks 1, 9); the new `RailInfo` fields from the API (Task 5).
- Produces (`apps/web/src/rail-names.ts`): `railLabel(network: string): string`; `txUrl(network: string, tx: string): string | null`; `railKey(network: string): string` (`'evm'` for every EVM chain, the network otherwise); re-export `isEvmNetwork`. In `api.ts`: `type RailNetwork = 'stellar-testnet' | EvmNetwork`; `RailInfo` gains `kind`, `label`, `testnet`, `explorerTx`, `decimals?`, `testToken?`; `RailDeposit` gains `tokenUnits?`, `tokenDecimals?`.

The web has no unit-test runner: the pure logic is the registry's (tested in `packages/shared`); this task's cycle is `npx tsc -b`, eslint and the build. `noUnusedLocals` is on: tsc names any import left unused by a step; remove it.

- [ ] **Step 1: Write `apps/web/src/rail-names.ts`**

```ts
import { evmChain, evmTxUrl, isEvmNetwork } from '@settlx/shared';

/**
 * How the app names a rail and links its transactions: every EVM chain from
 * the chain registry (@settlx/shared evm-chains.ts), Stellar here. A chain's
 * name is a proper name and is not translated.
 */
const STELLAR_TX = 'https://stellar.expert/explorer/testnet/tx/';

export function railLabel(network: string): string {
  if (network === 'stellar-testnet') return 'Stellar';
  return evmChain(network)?.label ?? network;
}

/** The explorer page of a transaction on `network`; null on a network the app does not know. */
export function txUrl(network: string, tx: string): string | null {
  if (network === 'stellar-testnet') return `${STELLAR_TX}${tx}`;
  return evmTxUrl(network, tx) ?? null;
}

/** The key of the locale groups that differ by kind of chain: 'evm' for every EVM chain, the network itself otherwise. */
export function railKey(network: string): string {
  return isEvmNetwork(network) ? 'evm' : network;
}

export { isEvmNetwork };
```

- [ ] **Step 2: `api.ts` types**

After line 1 (`import { isEd25519PublicKey } from '@settlx/shared';`) add:

```ts
import type { EvmNetwork } from '@settlx/shared';
```

Replace:

```ts
export type RailNetwork = 'stellar-testnet' | 'ethereum-sepolia';

export interface RailInfo {
  network: RailNetwork;
  asset: { code: string; issuer?: string; token?: string };
  devnet: boolean;
  /** Sepolia only. */
  chainId?: number; escrow?: string;
}
```

with:

```ts
export type RailNetwork = 'stellar-testnet' | EvmNetwork;

export interface RailInfo {
  network: RailNetwork;
  /** What the screens branch on: never the network's name. */
  kind: 'evm' | 'stellar';
  /** The chain's name, e.g. "Base Sepolia". */
  label: string;
  testnet: boolean;
  /** `{tx}` is replaced by a transaction hash. */
  explorerTx: string;
  asset: { code: string; issuer?: string; token?: string };
  devnet: boolean;
  /** EVM only. */
  chainId?: number; escrow?: string; decimals?: number;
  /** EVM only: the token is SettlX's own, so the devnet hands test tokens out. */
  testToken?: boolean;
}
```

and in `RailDeposit` replace:

```ts
  /** Sepolia only: the deposit contract, the token, the chain, and the amount in base units. */
  escrow?: string; token?: string; chainId?: number; amountUnits: string;
```

with:

```ts
  /** EVM only: the deposit contract, the token, the chain. amountUnits is in 6-decimal mirror units. */
  escrow?: string; token?: string; chainId?: number; amountUnits: string;
  /** EVM only: the amount to send in the token's own base units, and the token's decimals. */
  tokenUnits?: string; tokenDecimals?: number;
```

- [ ] **Step 3: Drop `TX_LINK`**

In `apps/web/src/RailsPanel.tsx` delete:

```ts
export const TX_LINK: Record<RailNetwork, (tx: string) => string> = {
  'stellar-testnet': (tx) => `https://stellar.expert/explorer/testnet/tx/${tx}`,
  'ethereum-sepolia': (tx) => `https://sepolia.etherscan.io/tx/${tx}`,
};
```

and remove `RailNetwork` from its `import type { ... } from './api';` line if nothing else in the file uses it.

In `DepositProgress.tsx`, `WithdrawProgress.tsx` and `PublicDealPanel.tsx` replace `import { TX_LINK } from './RailsPanel';` with `import { railLabel, txUrl } from './rail-names';` (`DepositProgress.tsx`: `import { txUrl } from './rail-names';`).

`DepositProgress.tsx`: replace `href={TX_LINK[network](p.paid.tx)}` with `href={txUrl(network, p.paid.tx) ?? undefined}` and `href={TX_LINK[network](fwd.tx)}` with `href={txUrl(network, fwd.tx) ?? undefined}`.

`WithdrawProgress.tsx`: replace `href={TX_LINK[l.network](l.payTx)}` with `href={txUrl(l.network, l.payTx) ?? undefined}`.

`PublicDealPanel.tsx`: replace

```tsx
                    {p.payTx && (TX_LINK[p.network]
                      ? <a className="text-gold hover:text-gold-soft text-xs" target="_blank" rel="noreferrer" href={TX_LINK[p.network](p.payTx)}>{t('dealDetail.tx')}</a>
```

with

```tsx
                    {p.payTx && (txUrl(p.network, p.payTx)
                      ? <a className="text-gold hover:text-gold-soft text-xs" target="_blank" rel="noreferrer" href={txUrl(p.network, p.payTx)!}>{t('dealDetail.tx')}</a>
```

- [ ] **Step 4: Chain names from the registry**

Replace each `t(...railName...)` by `railLabel(...)`, adding `import { railLabel } from './rail-names';` (`'../rail-names'` under `components/`) to each file:

| File | Before | After |
|---|---|---|
| `PublicDealPanel.tsx:46` | `` const chainName = t(`rails.railName.${chain}`, { defaultValue: chain }); `` | `const chainName = railLabel(chain);` |
| `WithdrawProgress.tsx:80` | `` const rail = t(`rails.railName.${l.network}`); `` | `const rail = railLabel(l.network);` |
| `WithdrawProgress.tsx:157` | `` {t(`rails.railName.${l.network}`)} `` | `{railLabel(l.network)}` |
| `AccountPanel.tsx:157` | `` rail: t(`rails.railName.${r.network}`), `` | `rail: railLabel(r.network),` |
| `AccountPanel.tsx:183` | `` rail: t(`rails.railName.${l.network}`), `` | `rail: railLabel(l.network),` |
| `AccountPanel.tsx:188` | `` rail: t(`rails.railName.${l.network}`), `` | `rail: railLabel(l.network),` |
| `AccountPanel.tsx:251` | `` {t(`rails.railName.${e.network}`)} `` | `{railLabel(e.network)}` |
| `BringIn.tsx:119`, `:139` | `` chain: t(`rails.railName.${active.network}`) `` | `chain: railLabel(active.network)` |
| `BringIn.tsx:231` | `` {t(`rails.railName.${r.network}`)} `` | `{r.label}` |
| `BridgeMap.tsx:79` | `` {t(`rails.railName.${c.network}`)} `` | `{railLabel(c.network)}` |
| `BridgeMap.tsx:115`, `:138` | `` {t(`rails.railName.${w.network}`)} `` | `{railLabel(w.network)}` |
| `ReservesPanel.tsx:50` | `` {t(`rails.railName.${r.network}`)} `` | `{railLabel(r.network)}` |
| `components/CreateDealModal.tsx:204` | `` label: t(`rails.railName.${c}`, { defaultValue: c }) `` | `label: railLabel(c)` |
| `components/CreateDealModal.tsx:324`, `:505` | `` t(`rails.railName.${chain}`, { defaultValue: chain }) `` | `railLabel(chain)` |
| `DealDetail.tsx:432` | `` const chainName = t(`rails.railName.${deal.chain ?? ''}`, { defaultValue: deal.chain ?? '' }); `` | `const chainName = railLabel(deal.chain ?? '');` |
| `DealDetail.tsx:874` | `` t(`rails.railName.${deal.chain ?? ''}`, { defaultValue: deal.chain ?? '' }) `` | `railLabel(deal.chain ?? '')` |

Then: `cd "D:/Sermium/SettlX-rc/apps/web" && grep -rn "railName\|TX_LINK" src --include=*.ts --include=*.tsx`
Expected: no output.

- [ ] **Step 5: Remove `rails.railName` from the five locale files**

The locale files are CRLF and round-trip exactly through `JSON.stringify(..., null, 2)` with CRLF line ends (checked on 2026-11-13), so only the removed lines change:

```bash
cd "D:/Sermium/SettlX-rc/apps/web/src/locales"
node -e '
const fs = require("fs");
for (const l of ["en", "fr", "ru", "uk", "zh"]) {
  const p = l + ".json";
  const j = JSON.parse(fs.readFileSync(p, "utf8"));
  delete j.rails.railName;
  fs.writeFileSync(p, (JSON.stringify(j, null, 2) + "\n").replace(/\n/g, "\r\n"));
}'
git diff --stat -- .
```

Expected: five files, 4 lines removed in each, nothing added.

- [ ] **Step 6: Typecheck, lint and build**

Run: `cd "D:/Sermium/SettlX-rc/packages/shared" && npx tsc -b; cd "D:/Sermium/SettlX-rc/apps/web" && npx tsc -b`
Expected: silent (fix any unused import it names).

Run: `cd "D:/Sermium/SettlX-rc/apps/web" && npx eslint src/rail-names.ts src/api.ts src/RailsPanel.tsx src/DepositProgress.tsx src/WithdrawProgress.tsx src/PublicDealPanel.tsx src/AccountPanel.tsx src/BringIn.tsx src/BridgeMap.tsx src/ReservesPanel.tsx src/components/CreateDealModal.tsx src/DealDetail.tsx`
Expected: no error on a line this task changed. An error on a line it did not touch was there before: leave it.

Run: `cd "D:/Sermium/SettlX-rc/apps/web" && SETTLX_BASE=app pnpm build && grep -o 'src="[^"]*"' dist/index.html`
Expected: the build succeeds and every `src` starts with `/app/assets/`.

- [ ] **Step 7: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add apps/web/src/rail-names.ts apps/web/src/api.ts apps/web/src/RailsPanel.tsx apps/web/src/DepositProgress.tsx apps/web/src/WithdrawProgress.tsx apps/web/src/PublicDealPanel.tsx apps/web/src/AccountPanel.tsx apps/web/src/BringIn.tsx apps/web/src/BridgeMap.tsx apps/web/src/ReservesPanel.tsx apps/web/src/components/CreateDealModal.tsx apps/web/src/DealDetail.tsx apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/ru.json apps/web/src/locales/uk.json apps/web/src/locales/zh.json
git diff --cached --name-only
git commit -m "The app names every chain and links every transaction from the chain registry, so a new chain needs no locale key and no link map"
```

---

### Task 14: Web: screens branch on the kind of chain, the wallet switches to the deal's chain, amounts in the token's decimals

**Files:**
- Modify: `apps/web/src/evm-wallet.ts` (header lines 3-17; `connectWallet` lines 94-103; `depositFromWallet` lines 109-135)
- Modify: `apps/web/src/PayDepositModal.tsx` (lines 61, 86-88, 111, 139)
- Modify: `apps/web/src/AccountPanel.tsx` (lines 167, 192, 201)
- Modify: `apps/web/src/BringIn.tsx` (lines 33-35, 134, 171)
- Modify: `apps/web/src/DepositProgress.tsx` (line 101)
- Modify: `apps/web/src/WithdrawProgress.tsx` (lines 66, 117-124)
- Modify: `apps/web/src/PublicDealPanel.tsx` (lines 77, 228)
- Modify: `apps/web/src/components/RailDetails.tsx` (line 23)
- Modify: `apps/web/src/api.ts` (line 1088: the test-token call)
- Modify: `apps/web/src/locales/{en,fr,ru,uk,zh}.json` (`rails.destinationFor`, `account.badDestination`, `depositProgress.onChain`: key `ethereum-sepolia` becomes `evm`; `payModal.title`, `payModal.networkWarning` take `{{chain}}`)

**Interfaces:**
- Consumes: `railLabel`, `railKey`, `isEvmNetwork` (Task 13); `evmChain`, `evmChainById` (shared); `RailInfo.kind`, `RailDeposit.tokenUnits`, `tokenDecimals`; the API route `POST /v1/rails/:network/test-token` (Task 5).
- Produces: `api.testToken(network: RailNetwork, address: string)` (replaces `api.sepoliaTestUsdc`); `depositFromWallet({ chainId, token, escrow, reference, amountUnits, decimals?, chainName? })` where `amountUnits` is in the token's units.

- [ ] **Step 1: `evm-wallet.ts`: switch, or add then switch**

Add after line 1 (`import { ethers } from 'ethers';`):

```ts
import { evmChainById } from '@settlx/shared';
```

In the header comment replace ` * The buyer's own Ethereum wallet (MetaMask, Core, Rabby...), used for` / ` * depositing on Sepolia and for reading an address to withdraw to.` with:

```ts
 * The buyer's own EVM wallet (MetaMask, Core, Rabby...), used for depositing
 * on any EVM chain of the registry and for reading an address to withdraw to.
```

Replace `connectWallet`:

```ts
/** Connect, and be on the right chain. Returns the signer. */
export async function connectWallet(chainId: number): Promise<ethers.Signer> {
  const eip = await provider();
  const p = new ethers.BrowserProvider(eip);
  await p.send('eth_requestAccounts', []);
  if ((await p.getNetwork()).chainId !== BigInt(chainId)) {
    await p.send('wallet_switchEthereumChain', [{ chainId: `0x${chainId.toString(16)}` }]);
  }
  return new ethers.BrowserProvider(eip).getSigner();
}
```

with:

```ts
/** EIP-1193 error 4902: the wallet does not know the chain asked for. Wallets and ethers wrap it differently. */
function unknownChain(e: unknown): boolean {
  const x = e as { code?: unknown; error?: { code?: unknown }; info?: { error?: { code?: unknown } }; message?: unknown } | null;
  return x?.code === 4902 || x?.error?.code === 4902 || x?.info?.error?.code === 4902 || /4902|unrecognized chain/i.test(String(x?.message ?? ''));
}

/**
 * Put the wallet on `chainId`: switch to it (EIP-3326) and, when the wallet
 * does not know it, offer it from the chain registry (EIP-3085: its name,
 * native token, a public RPC and its explorer), then switch. A chain off the
 * registry is never offered: the switch's own error stands.
 */
async function onChain(p: ethers.BrowserProvider, chainId: number): Promise<void> {
  const hex = `0x${chainId.toString(16)}`;
  try {
    await p.send('wallet_switchEthereumChain', [{ chainId: hex }]);
  } catch (e) {
    const c = evmChainById(chainId);
    if (!c || !unknownChain(e)) throw e;
    await p.send('wallet_addEthereumChain', [{
      chainId: hex, chainName: c.label,
      nativeCurrency: { name: c.nativeSymbol, symbol: c.nativeSymbol, decimals: 18 },
      rpcUrls: [c.publicRpc], blockExplorerUrls: [c.explorerTx.replace(/\/tx\/\{tx\}$/, '')],
    }]);
    await p.send('wallet_switchEthereumChain', [{ chainId: hex }]);
  }
}

/** Connect, and be on the right chain. Returns the signer. */
export async function connectWallet(chainId: number): Promise<ethers.Signer> {
  const eip = await provider();
  const p = new ethers.BrowserProvider(eip);
  await p.send('eth_requestAccounts', []);
  if ((await p.getNetwork()).chainId !== BigInt(chainId)) await onChain(p, chainId);
  return new ethers.BrowserProvider(eip).getSigner();
}
```

Replace the head and the balance check of `depositFromWallet`:

```ts
/**
 * Deposit `amountUnits` of the token into the escrow with the deposit's
 * reference: an approval if the allowance is short, then the deposit. Two
 * prompts in the wallet at most.
 */
export async function depositFromWallet(d: {
  chainId: number; token: string; escrow: string; reference: string; amountUnits: string;
}): Promise<string> {
```

with:

```ts
/**
 * Deposit `amountUnits` of the token, in the token's own base units, into the
 * escrow with the deposit's reference: an approval if the allowance is short,
 * then the deposit. Two prompts in the wallet at most.
 */
export async function depositFromWallet(d: {
  chainId: number; token: string; escrow: string; reference: string; amountUnits: string;
  /** The token's decimals (6 unless the deposit says otherwise) and the chain's name, for the message below. */
  decimals?: number; chainName?: string;
}): Promise<string> {
```

and:

```ts
    throw new Error(`This wallet holds less than ${ethers.formatUnits(amount, 6)} USDC on Sepolia.`);
```

with:

```ts
    throw new Error(`This wallet holds less than ${ethers.formatUnits(amount, d.decimals ?? 6)} USDC on ${d.chainName ?? 'Sepolia'}.`);
```

- [ ] **Step 2: `api.ts`: the test-token call**

Replace (line 1087-1088):

```ts
  /** Devnet only: test USDC on Sepolia for my own wallet. */
  sepoliaTestUsdc: (address: string) => req<{ txHash: string; amount: string }>('POST', '/v1/rails/sepolia/test-usdc', { address }),
```

with:

```ts
  /** Devnet only: 5,000 test USDC for my own wallet, on a test chain whose token is SettlX's own. */
  testToken: (network: RailNetwork, address: string) =>
    req<{ txHash: string; amount: string }>('POST', `/v1/rails/${network}/test-token`, { address }),
```

- [ ] **Step 3: `PayDepositModal.tsx`**

Add `import { railLabel } from './rail-names';`. Then:
- line 61: `t('payModal.title', { amount })` becomes `t('payModal.title', { amount, chain: railLabel(deposit.network) })`;
- lines 86-88: replace

```tsx
                          const tx = await depositFromWallet({
                            chainId: deposit.chainId!, token: deposit.token!, escrow: deposit.escrow!, reference: deposit.address, amountUnits: deposit.amountUnits,
                          });
```

with

```tsx
                          const tx = await depositFromWallet({
                            chainId: deposit.chainId!, token: deposit.token!, escrow: deposit.escrow!, reference: deposit.address,
                            // In the token's own units: 18 decimals on some chains, where amountUnits counts 6.
                            amountUnits: deposit.tokenUnits ?? deposit.amountUnits, decimals: deposit.tokenDecimals ?? 6,
                            chainName: railLabel(deposit.network),
                          });
```

- line 111: `await api.sepoliaTestUsdc(await walletAddress(deposit.chainId!));` becomes `await api.testToken(deposit.network, await walletAddress(deposit.chainId!));`;
- line 139: `<li>{t('payModal.networkWarning')}</li>` becomes `<li>{t('payModal.networkWarning', { chain: railLabel(deposit.network) })}</li>`.

- [ ] **Step 4: Branch on the kind, not on a name**

Add `import { isEvmNetwork, railKey, railLabel } from './rail-names';` (only the names each file uses) and make these replacements:

| File | Before | After |
|---|---|---|
| `AccountPanel.tsx:167` | `` {t(`rails.destinationFor.${l.network}`)} `` | `` {t(`rails.destinationFor.${railKey(l.network)}`)} `` |
| `AccountPanel.tsx:192` | `` {t(`account.badDestination.${l.network}`)} `` | `` {t(`account.badDestination.${railKey(l.network)}`, { chain: railLabel(l.network) })} `` |
| `AccountPanel.tsx:201` | `{l.network === 'ethereum-sepolia' && hasWallet() && (` | `{rail?.kind === 'evm' && hasWallet() && (` |
| `BringIn.tsx:33-35` | `// Ethereum unless it is not offered.` / `` (acct.rails.find((r) => r.network.startsWith('ethereum')) ?? acct.rails[0])?.network ?? null); `` | `// The first EVM chain (Ethereum Sepolia first) unless none is offered.` / `(acct.rails.find((r) => r.kind === 'evm') ?? acct.rails[0])?.network ?? null);` |
| `BringIn.tsx:134` | `const isEth = active.network === 'ethereum-sepolia';` | `const isEth = isEvmNetwork(active.network);` |
| `BringIn.tsx:171` | `<li>{t('payModal.networkWarning')}</li>` | `<li>{t('payModal.networkWarning', { chain: railLabel(active.network) })}</li>` |
| `DepositProgress.tsx:101` | `` t(`depositProgress.onChain.${network}`) `` | `` t(`depositProgress.onChain.${railKey(network)}`, { chain: railLabel(network) }) `` |
| `PublicDealPanel.tsx:77` | `const isEth = chain.startsWith('ethereum');` | `const isEth = isEvmNetwork(chain);` |
| `PublicDealPanel.tsx:228` | `<li>{t('payModal.networkWarning')}</li>` | `<li>{t('payModal.networkWarning', { chain: chainName })}</li>` |

`WithdrawProgress.tsx` (add `import { evmChain } from '@settlx/shared';` and `isEvmNetwork` from `./rail-names`): replace line 66

```tsx
    const conf = l.network === 'ethereum-sepolia' ? 3 * l.blockSeconds : 0;
```

with

```tsx
    const conf = (evmChain(l.network)?.confirmations ?? 0) * l.blockSeconds;
```

replace line 117 `if (l.network === 'ethereum-sepolia') {` with `if (isEvmNetwork(l.network)) {`, and in the two following lines replace each fallback `c?.need ?? 3` with `c?.need ?? evmChain(l.network)?.confirmations ?? 3`.

`components/RailDetails.tsx`: add `import { isEvmNetwork } from '../rail-names';` and replace line 23

```tsx
  if (chain.startsWith('ethereum-') || chain.startsWith('bnb-')) return /^0x[0-9a-fA-F]{40}$/.test(a);
```

with

```tsx
  if (isEvmNetwork(chain) || chain.startsWith('ethereum-') || chain.startsWith('bnb-')) return /^0x[0-9a-fA-F]{40}$/.test(a);
```

The `=== 'stellar-testnet'` checks (`AccountPanel.tsx:92,169,195`, `BringIn.tsx:120`, `DepositProgress.tsx:60`, `PublicDealPanel.tsx:278`) stay: Stellar is one network, and its else-branch is now every EVM chain.

Then: `cd "D:/Sermium/SettlX-rc/apps/web" && grep -rn "ethereum-sepolia\|startsWith('ethereum\|sepoliaTestUsdc" src --include=*.ts --include=*.tsx`
Expected: no output.

- [ ] **Step 5: Locale keys by kind, with the chain's name**

Save as `$TEMP/locales-evm.cjs` (outside the repo) and run it from `apps/web/src/locales`:

```js
// Renames the 'ethereum-sepolia' key of three groups to 'evm' (keeping its place and, where given, setting a new text),
// and puts {{chain}} into the pay modal's title and network warning. CRLF, as the files are.
const fs = require('fs');
const T = {
  en: {
    bad: 'An address on {{chain}} starts with 0x and has 42 characters.', on: 'Included on {{chain}}',
    title: 'Pay {{amount}} USDC on {{chain}}', warn: '{{chain}} network only. USDC sent on another network cannot be credited.',
  },
  fr: {
    bad: 'Une adresse sur {{chain}} commence par 0x et compte 42 caractères.', on: 'Inclus sur {{chain}}',
    title: 'Payer {{amount}} USDC sur {{chain}}', warn: 'Réseau {{chain}} uniquement. Des USDC envoyés sur un autre réseau ne peuvent pas être crédités.',
  },
  ru: {
    bad: 'Адрес в сети {{chain}} начинается с 0x и содержит 42 символа.', on: 'Включено в {{chain}}',
    title: 'Оплатить {{amount}} USDC в {{chain}}', warn: 'Только сеть {{chain}}. USDC, отправленные в другой сети, не могут быть зачислены.',
  },
  uk: {
    bad: 'Адреса в мережі {{chain}} починається з 0x і має 42 символи.', on: 'Включено в {{chain}}',
    title: 'Оплатити {{amount}} USDC в {{chain}}', warn: 'Лише мережа {{chain}}. USDC, надіслані в іншій мережі, не можуть бути зараховані.',
  },
  zh: {
    bad: '{{chain}} 地址以 0x 开头，共 42 个字符。', on: '已打包到 {{chain}}',
    title: '在 {{chain}} 上支付 {{amount}} USDC', warn: '仅限 {{chain}} 网络。在其他网络发送的 USDC 无法入账。',
  },
};
const rename = (group, text) => Object.fromEntries(Object.entries(group).map(([k, v]) => (k === 'ethereum-sepolia' ? ['evm', text ?? v] : [k, v])));
for (const [l, t] of Object.entries(T)) {
  const p = `${l}.json`;
  const j = JSON.parse(fs.readFileSync(p, 'utf8'));
  j.rails.destinationFor = rename(j.rails.destinationFor);
  j.account.badDestination = rename(j.account.badDestination, t.bad);
  j.depositProgress.onChain = rename(j.depositProgress.onChain, t.on);
  j.payModal.title = t.title;
  j.payModal.networkWarning = t.warn;
  fs.writeFileSync(p, (JSON.stringify(j, null, 2) + '\n').replace(/\n/g, '\r\n'));
}
```

```bash
cd "D:/Sermium/SettlX-rc/apps/web/src/locales" && node "$TEMP/locales-evm.cjs" && git diff --stat -- .
```

Expected: five files, 5 lines changed in each (3 renamed keys, 2 texts). `git diff` shows `"evm":` where `"ethereum-sepolia":` was, in the same place.

- [ ] **Step 6: Typecheck, lint, build**

Run: `cd "D:/Sermium/SettlX-rc/apps/web" && npx tsc -b && npx eslint src/evm-wallet.ts src/PayDepositModal.tsx src/AccountPanel.tsx src/BringIn.tsx src/DepositProgress.tsx src/WithdrawProgress.tsx src/PublicDealPanel.tsx src/components/RailDetails.tsx src/api.ts && SETTLX_BASE=app pnpm build && grep -o 'src="[^"]*"' dist/index.html`
Expected: tsc silent; no new eslint errors; the build succeeds; every `src` starts with `/app/assets/`.

- [ ] **Step 7: Look at it** (optional when no browser is at hand; the controller checks it on the devnet in Task 18)

Run the app against the devnet API as the team does (`pnpm dev` in `apps/web`), open the account's Bring in tab and a public crypto deal: chain names read "Ethereum Sepolia" and "Stellar", the Sepolia deposit still opens the wallet on Sepolia, and the explorer links open sepolia.etherscan.io.

- [ ] **Step 8: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add apps/web/src/evm-wallet.ts apps/web/src/PayDepositModal.tsx apps/web/src/AccountPanel.tsx apps/web/src/BringIn.tsx apps/web/src/DepositProgress.tsx apps/web/src/WithdrawProgress.tsx apps/web/src/PublicDealPanel.tsx apps/web/src/components/RailDetails.tsx apps/web/src/api.ts apps/web/src/locales/en.json apps/web/src/locales/fr.json apps/web/src/locales/ru.json apps/web/src/locales/uk.json apps/web/src/locales/zh.json
git diff --cached --name-only
git commit -m "The app branches on the kind of chain, puts the wallet on the deposit's chain (offering the chain from the registry when the wallet does not know it), sends deposits in the token's own decimals and asks for test tokens on any test chain whose token is SettlX's"
```

---

### Task 15: Contracts: the six testnets are test chains (`private blockchain`)

**Files (all in `D:/Sermium/private blockchain`):**
- Create: `contracts/origin/TestChains.sol`
- Create: `contracts/dev/TestChainsProbe.sol`
- Create: `test/origin/TestChains.test.ts`
- Modify: `contracts/origin/VaultRegistry.sol` (imports line 4; `_isTestChain` lines 465-473)
- Modify: `contracts/origin/ReserveVault.sol` (imports lines 4-8; `_isTestChain` lines 276-283)
- Modify: `scripts/lib/custody-v2.ts` (lines 26-27, `TEST_CHAINS`)

**Interfaces:**
- Produces: `library TestChains { function isTestChain(uint256 id) internal pure returns (bool) }` (true for 11155111, 84532, 421614, 11155420, 43113, 80002, 97, 31337, 31338); `TEST_CHAINS` in `scripts/lib/custody-v2.ts` with the same nine ids. `VaultRegistry._isTestChain()` stays `internal view virtual` (the `VaultRegistryOffTestChain` harness overrides it).

Hardhat's chain id is fixed for a whole run (31337), so the list is tested through a probe contract that calls the library with any id.

- [ ] **Step 1: Write the failing test** `test/origin/TestChains.test.ts`

```ts
import { expect } from "chai";
import { ethers } from "hardhat";
import { TEST_CHAINS, isTestChain } from "../../scripts/lib/custody-v2";

/**
 * The chains the custody contracts treat as test networks: Ethereum Sepolia,
 * the six other testnets SecureX runs on, and the two local Hardhat chains.
 * Short vault delays and a guardian removal under seven days are possible
 * there only.
 */
describe("TestChains", () => {
  const TESTNETS = [11155111, 84532, 421614, 11155420, 43113, 80002, 97, 31337, 31338];
  // Their mainnets, and Ethereum's: never test chains.
  const MAINNETS = [1, 8453, 42161, 10, 43114, 137, 56];

  it("are exactly Sepolia, the six other testnets and the Hardhat pair, in the contracts", async () => {
    const probe = await (await ethers.getContractFactory("TestChainsProbe")).deploy();
    for (const id of TESTNETS) expect(await probe.isTestChain(id), `chain ${id}`).to.equal(true);
    for (const id of MAINNETS) expect(await probe.isTestChain(id), `chain ${id}`).to.equal(false);
  });

  it("are the same list in the deploy scripts", () => {
    expect([...TEST_CHAINS].sort((a, b) => a - b)).to.deep.equal([...TESTNETS].sort((a, b) => a - b));
    for (const id of MAINNETS) expect(isTestChain(id), `chain ${id}`).to.equal(false);
  });
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `cd "D:/Sermium/private blockchain" && npx hardhat test test/origin/TestChains.test.ts`
Expected: FAIL: `HH700: Artifact for contract "TestChainsProbe" not found`, and the deploy-scripts list has 3 ids, not 9.

- [ ] **Step 3: The library and the probe**

`contracts/origin/TestChains.sol`:

```solidity
// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * The chains the custody contracts treat as test networks, in one place.
 *
 * On a test network a vault and the registry may run with short delays
 * (minutes) so a rotation can be watched end to end, and a guardian removal
 * may wait less than seven days; every other chain keeps the floors. Decided
 * by the chain a contract is deployed on, never by whoever deploys it.
 *
 * Ethereum Sepolia, the six other testnets SecureX runs on (SettlX's chain
 * registry, @settlx/shared evm-chains.ts), and the two local Hardhat chains.
 * scripts/lib/custody-v2.ts TEST_CHAINS holds the same list, and
 * test/origin/TestChains.test.ts keeps the two equal.
 */
library TestChains {
    function isTestChain(uint256 id) internal pure returns (bool) {
        return id == 11155111 // Ethereum Sepolia
            || id == 84532 // Base Sepolia
            || id == 421614 // Arbitrum Sepolia
            || id == 11155420 // OP Sepolia
            || id == 43113 // Avalanche Fuji
            || id == 80002 // Polygon Amoy
            || id == 97 // BNB Smart Chain testnet
            || id == 31337 || id == 31338; // the local Hardhat pair
    }
}
```

`contracts/dev/TestChainsProbe.sol`:

```solidity
// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.24;

import {TestChains} from "../origin/TestChains.sol";

/**
 * TestChains for the suite, which runs on one chain id only. For testing
 * only: NEVER deploy this anywhere real.
 */
contract TestChainsProbe {
    function isTestChain(uint256 id) external pure returns (bool) {
        return TestChains.isTestChain(id);
    }
}
```

- [ ] **Step 4: The contracts use it**

`contracts/origin/VaultRegistry.sol`: after line 4 (`import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";`) add:

```solidity
import {TestChains} from "./TestChains.sol";
```

and replace:

```solidity
    /**
     * Test networks may run with short delays (minutes) so a rotation can be
     * watched end to end; every other chain keeps the 24-hour floor. Decided
     * by the chain the contract is deployed on, not by whoever deploys it.
     * Virtual only so a test harness can stand in for a real chain.
     */
    function _isTestChain() internal view virtual returns (bool) {
        return block.chainid == 11155111 || block.chainid == 31337 || block.chainid == 31338;
    }
```

with:

```solidity
    /**
     * Test networks may run with short delays (minutes) so a rotation can be
     * watched end to end; every other chain keeps the 24-hour floor. Decided
     * by the chain the contract is deployed on, not by whoever deploys it
     * (TestChains). Virtual only so a test harness can stand in for a real chain.
     */
    function _isTestChain() internal view virtual returns (bool) {
        return TestChains.isTestChain(block.chainid);
    }
```

`contracts/origin/ReserveVault.sol`: after line 8 (`import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";`) add:

```solidity
import {TestChains} from "./TestChains.sol";
```

and replace:

```solidity
    /**
     * Test networks may run with short delays (minutes) so a rotation can be
     * watched end to end; every other chain keeps the 24-hour floor. Decided
     * by the chain the contract is deployed on, not by whoever deploys it.
     */
    function _isTestChain() private view returns (bool) {
        return block.chainid == 11155111 || block.chainid == 31337 || block.chainid == 31338;
    }
```

with:

```solidity
    /**
     * Test networks may run with short delays (minutes) so a rotation can be
     * watched end to end; every other chain keeps the 24-hour floor. Decided
     * by the chain the contract is deployed on, not by whoever deploys it
     * (TestChains).
     */
    function _isTestChain() private view returns (bool) {
        return TestChains.isTestChain(block.chainid);
    }
```

`scripts/lib/custody-v2.ts`: replace

```ts
/** The chains VaultRegistry treats as test chains (Sepolia, and the two local Hardhat chains). */
export const TEST_CHAINS = [11155111, 31337, 31338];
```

with

```ts
/**
 * The chains VaultRegistry and ReserveVault treat as test chains
 * (contracts/origin/TestChains.sol): Ethereum Sepolia, the six other testnets
 * SecureX runs on, and the two local Hardhat chains.
 * test/origin/TestChains.test.ts keeps the two lists equal.
 */
export const TEST_CHAINS = [11155111, 84532, 421614, 11155420, 43113, 80002, 97, 31337, 31338];
```

- [ ] **Step 5: Run the new test, the custody tests and the bytecode test**

Run: `cd "D:/Sermium/private blockchain" && npx hardhat test test/origin/TestChains.test.ts test/HardhatConfig.test.ts test/origin/CustodyV2Deploy.test.ts test/origin/VaultRegistry.test.ts test/origin/ReserveVault.test.ts test/origin/VaultFactory.test.ts test/origin/TvmCompatibility.test.ts && npx tsc --noEmit -p .`
Expected: all passing (the four baseline files' 123 plus the rest); `TvmCompatibility` still finds no PUSH0 or MCOPY in the London-built contracts (the library is inlined); tsc silent.

- [ ] **Step 6: Commit (in the private blockchain repo)**

```bash
cd "D:/Sermium/private blockchain"
git add contracts/origin/TestChains.sol contracts/dev/TestChainsProbe.sol test/origin/TestChains.test.ts contracts/origin/VaultRegistry.sol contracts/origin/ReserveVault.sol scripts/lib/custody-v2.ts
git diff --cached --name-only
git commit -m "The custody contracts and their deploy scripts treat Base Sepolia, Arbitrum Sepolia, OP Sepolia, Avalanche Fuji, Polygon Amoy and BNB Smart Chain testnet as test chains, beside Sepolia and the Hardhat pair, from one list"
```

---

### Task 16: Contracts: deploy inputs per chain (`private blockchain`)

**Files (all in `D:/Sermium/private blockchain`):**
- Modify: `hardhat.config.ts` (a const before `const config`; a spread after the `sepolia` network, line 135)
- Modify: `scripts/lib/custody-v2.ts` (add `maxPayoutUnits`)
- Modify: `scripts/deploy-custody-v2.ts` (lines 3, 9, 20-33)
- Create: `scripts/lib/origin-extras.ts`
- Create: `scripts/deploy-origin-extras.ts`
- Create: `test/HardhatTestnets.test.ts`
- Create: `test/origin/DeployInputs.test.ts`
- Create: `test/origin/OriginExtras.test.ts`

**Interfaces:**
- Produces: `ORIGIN_TESTNETS: ReadonlyArray<{ name: string; env: string; chainId: number }>` exported from `hardhat.config.ts` (Hardhat networks `baseSepolia`, `arbitrumSepolia`, `optimismSepolia`, `avalancheFuji`, `polygonAmoy`, `bnbTestnet`, each defined only when `<ENV>_RPC_URL` is set, deployer key from `<ENV>_DEPLOYER_KEY`); `maxPayoutUnits(text: string, decimals: number): bigint`; `deployOriginExtras(deployer: Signer, p: { admin: string; operator: string; testTokenDecimals?: number }): Promise<{ chainId: number; feeVault: string; testToken: string | null; testTokenDecimals: number | null }>`; the script `scripts/deploy-origin-extras.ts` writing `origin-extras-<chainId>.json`.

- [ ] **Step 1: Write the failing tests**

`test/HardhatTestnets.test.ts`:

```ts
import { expect } from "chai";
import { TEST_CHAINS } from "../scripts/lib/custody-v2";

/**
 * Each testnet besides Sepolia exists as a Hardhat network only when its RPC
 * URL is in the environment, and its deployer key comes from the environment
 * too: nothing in the repository points at a public chain or holds a key.
 */
describe("hardhat.config testnet networks", () => {
  const NETS = [
    ["baseSepolia", "BASE_SEPOLIA", 84532], ["arbitrumSepolia", "ARBITRUM_SEPOLIA", 421614],
    ["optimismSepolia", "OPTIMISM_SEPOLIA", 11155420], ["avalancheFuji", "AVALANCHE_FUJI", 43113],
    ["polygonAmoy", "POLYGON_AMOY", 80002], ["bnbTestnet", "BNB_TESTNET", 97],
  ] as const;
  const KEYS = NETS.flatMap(([, env]) => [`${env}_RPC_URL`, `${env}_DEPLOYER_KEY`]);
  let saved: Record<string, string | undefined>;
  beforeEach(() => { saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]])); });
  afterEach(() => {
    for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });
  const load = () => {
    const path = require.resolve("../hardhat.config");
    delete require.cache[path];
    return require(path);
  };

  it("are absent without their RPC URL", () => {
    for (const k of KEYS) delete process.env[k];
    const networks = load().default.networks;
    for (const [name] of NETS) expect(networks[name], name).to.equal(undefined);
  });

  it("take the URL, the chain id and the deployer key from the environment", () => {
    const key = "0x" + "33".repeat(32);
    for (const [, env] of NETS) {
      process.env[`${env}_RPC_URL`] = `https://${env.toLowerCase()}.example.invalid/rpc`;
      process.env[`${env}_DEPLOYER_KEY`] = key;
    }
    const networks = load().default.networks;
    for (const [name, env, chainId] of NETS) {
      expect(networks[name].url).to.equal(`https://${env.toLowerCase()}.example.invalid/rpc`);
      expect(networks[name].chainId).to.equal(chainId);
      expect(networks[name].accounts).to.deep.equal([key]);
    }
  });

  it("are the test chains of the deploy scripts, Sepolia and the Hardhat pair aside", () => {
    const ids = load().ORIGIN_TESTNETS.map((n: { chainId: number }) => n.chainId).sort((a: number, b: number) => a - b);
    expect(ids).to.deep.equal(TEST_CHAINS.filter((id) => ![11155111, 31337, 31338].includes(id)).sort((a, b) => a - b));
  });
});
```

`test/origin/DeployInputs.test.ts`:

```ts
import { expect } from "chai";
import { maxPayoutUnits } from "../../scripts/lib/custody-v2";

describe("MAX_PAYOUT in the token's own decimals", () => {
  it("is whole tokens read with the token's decimals: 6 for Circle's USDC, 18 for the BNB test token", () => {
    expect(maxPayoutUnits("25000", 6)).to.equal(25_000n * 10n ** 6n);
    expect(maxPayoutUnits("25000", 18)).to.equal(25_000n * 10n ** 18n);
    expect(maxPayoutUnits("0.5", 18)).to.equal(5n * 10n ** 17n);
  });

  it("refuses a token with fewer than 6 decimals, and anything that is not a positive amount", () => {
    expect(() => maxPayoutUnits("25000", 2)).to.throw("a token with 2 decimals is refused: SecureX's mirror tokens have 6");
    for (const v of ["", "0", "-1", "abc", "1e3"]) expect(() => maxPayoutUnits(v, 6), v).to.throw();
    expect(() => maxPayoutUnits("1.0000001", 6)).to.throw();
  });
});
```

`test/origin/OriginExtras.test.ts` (chai-as-promised set up as `test/crypto/dek.test.ts` does):

```ts
import { expect } from "chai";
import * as chai from "chai";
import chaiAsPromised from "chai-as-promised";
import { ethers } from "hardhat";
import { deployOriginExtras } from "../../scripts/lib/origin-extras";

chai.use(chaiAsPromised);

describe("deployOriginExtras", () => {
  it("deploys the fee vault for the chain's Safe and, with decimals, SettlX's test token the operator may mint; the deployer keeps nothing", async () => {
    const [deployer, admin, operator] = await ethers.getSigners();
    const x = await deployOriginExtras(deployer, { admin: admin.address, operator: operator.address, testTokenDecimals: 18 });
    expect(x.chainId).to.equal(31337);
    expect(x.testTokenDecimals).to.equal(18);
    const feeVault = await ethers.getContractAt("FeeVault", x.feeVault);
    expect(await feeVault.hasRole(ethers.ZeroHash, admin.address)).to.equal(true);
    expect(await feeVault.hasRole(ethers.ZeroHash, deployer.address)).to.equal(false);
    const token = await ethers.getContractAt("MirrorToken", x.testToken!);
    expect(await token.decimals()).to.equal(18n);
    expect(await token.hasRole(await token.MINTER_ROLE(), operator.address)).to.equal(true);
    expect(await token.hasRole(ethers.ZeroHash, admin.address)).to.equal(true);
    expect(await token.hasRole(ethers.ZeroHash, deployer.address)).to.equal(false);
    expect(await token.hasRole(await token.MINTER_ROLE(), deployer.address)).to.equal(false);
  });

  it("deploys no token without decimals", async () => {
    const [deployer, admin, operator] = await ethers.getSigners();
    const x = await deployOriginExtras(deployer, { admin: admin.address, operator: operator.address });
    expect(x.testToken).to.equal(null);
    expect(x.testTokenDecimals).to.equal(null);
  });

  it("refuses the deployer as admin, and a test token under 6 or over 18 decimals, before sending anything", async () => {
    const [deployer, admin, operator] = await ethers.getSigners();
    const before = await ethers.provider.getTransactionCount(deployer.address);
    await expect(deployOriginExtras(deployer, { admin: deployer.address, operator: operator.address })).to.be.rejectedWith("the admin must not be the deployer");
    await expect(deployOriginExtras(deployer, { admin: admin.address, operator: operator.address, testTokenDecimals: 5 })).to.be.rejectedWith("TEST_TOKEN_DECIMALS=5");
    await expect(deployOriginExtras(deployer, { admin: admin.address, operator: operator.address, testTokenDecimals: 19 })).to.be.rejectedWith("TEST_TOKEN_DECIMALS=19");
    expect(await ethers.provider.getTransactionCount(deployer.address)).to.equal(before);
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `cd "D:/Sermium/private blockchain" && npx hardhat test test/HardhatTestnets.test.ts test/origin/DeployInputs.test.ts test/origin/OriginExtras.test.ts`
Expected: FAIL: `maxPayoutUnits` is not exported, `../../scripts/lib/origin-extras` cannot be found, and `ORIGIN_TESTNETS` is undefined.

- [ ] **Step 3: One Hardhat network per testnet**

In `hardhat.config.ts`, before `const config: HardhatUserConfig = {`, add:

```ts
/**
 * The testnets SecureX runs on besides Sepolia (SettlX's chain registry,
 * @settlx/shared evm-chains.ts): Hardhat network name, env prefix, chain id.
 * Each is defined only when <env>_RPC_URL is set, and takes its deployer key
 * from <env>_DEPLOYER_KEY, as Sepolia below.
 */
export const ORIGIN_TESTNETS = [
  { name: "baseSepolia", env: "BASE_SEPOLIA", chainId: 84532 },
  { name: "arbitrumSepolia", env: "ARBITRUM_SEPOLIA", chainId: 421614 },
  { name: "optimismSepolia", env: "OPTIMISM_SEPOLIA", chainId: 11155420 },
  { name: "avalancheFuji", env: "AVALANCHE_FUJI", chainId: 43113 },
  { name: "polygonAmoy", env: "POLYGON_AMOY", chainId: 80002 },
  { name: "bnbTestnet", env: "BNB_TESTNET", chainId: 97 },
] as const;
```

and in `networks`, right after the Sepolia spread (`      : {}),` that closes `...(process.env.SEPOLIA_RPC_URL ? {...} : {})`), add:

```ts

    /**
     * The other testnets, for `--network baseSepolia` and so on
     * (deploy-origin-extras.ts, deploy-custody-v2.ts): each only when its RPC
     * URL is set, its deployer key from the environment, never from a file here.
     */
    ...Object.fromEntries(ORIGIN_TESTNETS.filter((n) => process.env[`${n.env}_RPC_URL`]).map((n) => [n.name, {
      url: process.env[`${n.env}_RPC_URL`]!,
      chainId: n.chainId,
      accounts: process.env[`${n.env}_DEPLOYER_KEY`] ? [process.env[`${n.env}_DEPLOYER_KEY`]!] : [],
    }])),
```

- [ ] **Step 4: `maxPayoutUnits` and the deploy script**

Append to `scripts/lib/custody-v2.ts`:

```ts
/**
 * MAX_PAYOUT, whole tokens as a decimal string, in the token's own base units.
 * Read with the token's decimals, never assumed 6: BNB Chain's USDC has 18. A
 * token with fewer than 6 decimals is refused, as SecureX refuses it:
 * its mirror amounts have 6.
 */
export function maxPayoutUnits(text: string, decimals: number): bigint {
  if (!Number.isInteger(decimals) || decimals < 6 || decimals > 77) {
    throw new Error(`a token with ${decimals} decimals is refused: SecureX's mirror tokens have 6`);
  }
  if (!/^[0-9]+(\.[0-9]+)?$/.test(text)) throw new Error(`MAX_PAYOUT=${JSON.stringify(text)} is not an amount`);
  const v = ethers.parseUnits(text, decimals);
  if (v <= 0n) throw new Error("MAX_PAYOUT must be above 0");
  return v;
}
```

In `scripts/deploy-custody-v2.ts` replace line 3:

```ts
import { allowShortDelays, deployCustodyV2, vaultDelayFor } from "./lib/custody-v2";
```

with:

```ts
import { allowShortDelays, deployCustodyV2, maxPayoutUnits, vaultDelayFor } from "./lib/custody-v2";
```

in the header, replace ` *   OPERATOR=0x.. TOKEN=0x.. FEE_VAULT=0x.. MAX_PAYOUT=25000` with ` *   OPERATOR=0x.. TOKEN=0x.. FEE_VAULT=0x.. MAX_PAYOUT=25000   (whole tokens, read with TOKEN's own decimals)`, then replace:

```ts
  const delay = vaultDelayFor(chainId);
  const m = await deployCustodyV2(deployer, {
```

with:

```ts
  const delay = vaultDelayFor(chainId);
  // Whole tokens, in TOKEN's own decimals (18 on BNB Chain), read from the token before any transaction.
  const token = await ethers.getContractAt(["function decimals() view returns (uint8)"], need("TOKEN"));
  const maxPayout = maxPayoutUnits(need("MAX_PAYOUT"), Number(await token.decimals()));
  const m = await deployCustodyV2(deployer, {
```

and replace `    vaultDelay: delay, maxPayout: ethers.parseUnits(need("MAX_PAYOUT"), 6),` with `    vaultDelay: delay, maxPayout,`.

- [ ] **Step 5: The fee vault and test token per chain**

`scripts/lib/origin-extras.ts`:

```ts
import { ethers } from "hardhat";
import type { Signer } from "ethers";

export interface OriginExtrasParams {
  /** The chain's Safe: admin of the fee vault and of the test token. */
  admin: string;
  /** SettlX's operator on the chain (RAILS_<PREFIX>_KEY): the test token's minter, for the devnet's test-token route. */
  operator: string;
  /** Deploy SettlX's test token with these decimals (6 to 18); unset: the chain has a USDC of its own. */
  testTokenDecimals?: number;
}
export interface OriginExtras { chainId: number; feeVault: string; testToken: string | null; testTokenDecimals: number | null }

/**
 * What a chain needs before custody v2 (deploy-custody-v2.ts takes FEE_VAULT
 * and TOKEN): the fee vault the escrow and the payout send their 0.2% to,
 * administered by the chain's Safe, and, where Circle has no test USDC, SettlX's
 * own test token, which the operator may mint and the Safe administers. The
 * deployer holds no role on anything afterwards. Bad inputs are refused
 * before any transaction.
 */
export async function deployOriginExtras(deployer: Signer, p: OriginExtrasParams): Promise<OriginExtras> {
  const me = await deployer.getAddress();
  for (const [k, v] of [["admin", p.admin], ["operator", p.operator]] as const) {
    if (!ethers.isAddress(v)) throw new Error(`${k} ${v} is not an address`);
  }
  if (p.admin.toLowerCase() === me.toLowerCase()) throw new Error("the admin must not be the deployer: it would keep the fee vault");
  const d = p.testTokenDecimals;
  if (d !== undefined && (!Number.isInteger(d) || d < 6 || d > 18)) throw new Error(`TEST_TOKEN_DECIMALS=${d}: a test token has 6 to 18 decimals`);
  const chainId = Number((await deployer.provider!.getNetwork()).chainId);
  const wait = async (tx: Promise<any>) => (await tx).wait();

  const feeVault = await (await (await ethers.getContractFactory("FeeVault", deployer)).deploy(p.admin)).waitForDeployment();
  let testToken: string | null = null;
  if (d !== undefined) {
    const t = await (await (await ethers.getContractFactory("MirrorToken", deployer))
      .deploy("USD Coin (SettlX test)", "USDC", d, me)).waitForDeployment();
    await wait(t.grantRole(await t.MINTER_ROLE(), p.operator));
    await wait(t.grantRole(ethers.ZeroHash, p.admin));
    if (!(await t.hasRole(ethers.ZeroHash, p.admin))) throw new Error(`admin does not hold the admin role on ${await t.getAddress()}`);
    await wait(t.renounceRole(ethers.ZeroHash, me));
    testToken = await t.getAddress();
  }
  return { chainId, feeVault: await feeVault.getAddress(), testToken, testTokenDecimals: d ?? null };
}
```

`scripts/deploy-origin-extras.ts`:

```ts
import { readFileSync, writeFileSync } from "node:fs";
import { ethers, network } from "hardhat";
import { deployOriginExtras } from "./lib/origin-extras";

/**
 * Deploy what a new origin chain needs before custody v2: its fee vault and,
 * with TEST_TOKEN_DECIMALS, SettlX's own test token (BNB Smart Chain testnet:
 * 18, where Circle has no test USDC).
 *
 *   DEPLOYER_KEY_FILE=... CUSTODY_ADMIN=0x<the chain's Safe> OPERATOR=0x.. [TEST_TOKEN_DECIMALS=18]
 *   npx hardhat run scripts/deploy-origin-extras.ts --network <baseSepolia|...|bnbTestnet>
 *
 * Writes origin-extras-<chainId>.json: FEE_VAULT, and TOKEN when a test token
 * was deployed, for deploy-custody-v2.ts.
 */
async function main() {
  const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`${k} is required`); return v; };
  const key = readFileSync(need("DEPLOYER_KEY_FILE"), "utf8").trim();
  const deployer = new ethers.NonceManager(new ethers.Wallet(key, ethers.provider));
  const decimals = process.env.TEST_TOKEN_DECIMALS;
  const x = await deployOriginExtras(deployer, {
    admin: need("CUSTODY_ADMIN"), operator: need("OPERATOR"),
    testTokenDecimals: decimals === undefined ? undefined : Number(decimals),
  });
  const out = `origin-extras-${x.chainId}.json`;
  writeFileSync(out, JSON.stringify({ network: network.name, ...x, deployedAt: new Date().toISOString() }, null, 2));
  console.log(`wrote ${out}`);
  console.log(JSON.stringify(x, null, 2));
}

main().catch((e) => { console.error(e); process.exit(1); });
```

- [ ] **Step 6: Run the new tests, the custody tests and the typecheck**

Run: `cd "D:/Sermium/private blockchain" && npx hardhat test test/HardhatTestnets.test.ts test/origin/DeployInputs.test.ts test/origin/OriginExtras.test.ts test/HardhatConfig.test.ts test/origin/CustodyV2Deploy.test.ts test/origin/TestChains.test.ts && npx tsc --noEmit -p .`
Expected: all passing; tsc silent.

- [ ] **Step 7: Commit (in the private blockchain repo)**

```bash
cd "D:/Sermium/private blockchain"
git add hardhat.config.ts scripts/lib/custody-v2.ts scripts/deploy-custody-v2.ts scripts/lib/origin-extras.ts scripts/deploy-origin-extras.ts test/HardhatTestnets.test.ts test/origin/DeployInputs.test.ts test/origin/OriginExtras.test.ts
git diff --cached --name-only
git commit -m "Each testnet has a Hardhat network when its RPC URL is set, the custody deploy reads MAX_PAYOUT in the token's own decimals, and a new script deploys a chain's fee vault and, where Circle has no test USDC, SettlX's test token, handing both to the chain's Safe"
```

---

### Task 17: Two local Hardhat chains, end to end (opt-in integration test)

**Files:**
- Create: `services/deal-engine/src/rails/evm-two-chain.int.test.ts`

**Interfaces:**
- Consumes: `buildEvmRail`, `depositEvent`, `devnetDeposit`, `evmOriginId`, `maxPayoutOf`, `payEvmWithdrawal`, `payoutFloat`, `sweepEscrow`, `tokenUnitsOf` (Task 2); `creditEvmDeposits` with `toMirror` and `maxRange` (Task 3); `proposeSplit`, `checkLegs` (Tasks 4, 10); the contract artifacts of `D:/Sermium/private blockchain` (compiled).

It runs only with `RAILS_TWO_CHAIN_IT=1`: it starts two Hardhat nodes from the private blockchain checkout. Without the variable it is skipped, so the default `npx jest` stays offline and fast.

- [ ] **Step 1: Write the test** `services/deal-engine/src/rails/evm-two-chain.int.test.ts`

```ts
/**
 * Two EVM chains end to end, on two local Hardhat nodes (chain ids 31337 and
 * 31338, test chains to the contracts): a deposit on each, credited in mirror
 * units (chain B's token has 18 decimals, so its deposit is rounded down); one
 * withdrawal split across both, each leg within its own chain's backing and
 * paid exactly; and a payout refused on a chain that backs too little. The
 * SecureX side is a fake Issuer that keeps the backing per origin, as the real
 * one does. No registry and no vaults: the escrow sweeps into the payout.
 *
 * Opt-in, since it starts two Hardhat nodes from the private blockchain checkout:
 *   (cd "D:/Sermium/private blockchain" && npx hardhat compile)
 *   RAILS_TWO_CHAIN_IT=1 npx jest src/rails/evm-two-chain.int.test.ts
 * PRIVATE_BLOCKCHAIN_DIR overrides where that checkout is.
 */
import { execSync, spawn, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ethers } from 'ethers';
import { tokenUnits, type EvmChainEntry } from '@settlx/shared';
import { checkLegs, proposeSplit, type RailLimits } from './availability';
import { creditEvmDeposits } from './evm-deposits';
import {
  buildEvmRail, depositEvent, devnetDeposit, evmOriginId, maxPayoutOf, payEvmWithdrawal, payoutFloat, sweepEscrow, tokenUnitsOf,
  type EvmRail,
} from './evm';

const RUN = process.env.RAILS_TWO_CHAIN_IT === '1';
const PB = process.env.PRIVATE_BLOCKCHAIN_DIR ?? resolve(__dirname, '../../../../../private blockchain');
/** Hardhat's account #0: a well-known development key, never anything of value. */
const KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const artifact = (p: string) => {
  const a = JSON.parse(readFileSync(join(PB, 'artifacts', 'contracts', p), 'utf8'));
  return { abi: a.abi, bytecode: a.bytecode as string };
};

interface Chain {
  entry: EvmChainEntry; port: number; decimals: number;
  node?: ChildProcess; rail?: EvmRail; token?: ethers.Contract; escrow?: ethers.Contract;
}
const entry = (n: string, chainId: number, port: number): EvmChainEntry => ({
  network: `hardhat-${n}`, label: `Hardhat ${n.toUpperCase()}`, chainId, envPrefix: `HARDHAT_${n.toUpperCase()}`, testnet: true,
  confirmations: 1, maxRange: 1000, blockSeconds: 1, gasTopUp: '0.01', explorerTx: 'https://localhost.invalid/tx/{tx}',
  nativeSymbol: 'ETH', publicRpc: `https://localhost.invalid/${port}`,
});
/** Chain A: a 6-decimal token, as Circle's USDC. Chain B: an 18-decimal one, as BNB Chain's USDC. */
const A: Chain = { entry: entry('a', 31337, 8611), port: 8611, decimals: 6 };
const B: Chain = { entry: entry('b', 31338, 8612), port: 8612, decimals: 18 };

function startNode(c: Chain) {
  c.node = spawn(`npx hardhat node --port ${c.port}`, {
    cwd: PB, shell: true, stdio: 'ignore', detached: process.platform !== 'win32',
    env: { ...process.env, ORIGIN_CHAIN_ID: String(c.entry.chainId) },
  });
}

function stopNode(c: Chain) {
  const pid = c.node?.pid;
  if (!pid) return;
  if (process.platform === 'win32') execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore' });
  else process.kill(-pid, 'SIGTERM');
}

async function ready(c: Chain) {
  const until = Date.now() + 120_000;
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${c.port}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }),
      });
      const j = await r.json() as { result?: string };
      if (j.result && Number(j.result) === c.entry.chainId) return;
    } catch { /* not up yet */ }
    if (Date.now() > until) throw new Error(`no Hardhat node answered on port ${c.port}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

async function deploy(c: Chain) {
  const provider = new ethers.JsonRpcProvider(`http://127.0.0.1:${c.port}`, c.entry.chainId, { staticNetwork: true });
  const me = new ethers.NonceManager(new ethers.Wallet(KEY, provider));
  const address = await me.getAddress();
  const make = async (p: string, ...args: unknown[]) => {
    const { abi, bytecode } = artifact(p);
    const k = await new ethers.ContractFactory(abi, bytecode, me).deploy(...args);
    await k.waitForDeployment();
    return new ethers.Contract(await k.getAddress(), abi, me);
  };
  const token = await make('MirrorToken.sol/MirrorToken.json', 'USD Coin (test)', 'USDC', c.decimals, address);
  await (await token.grantRole(await token.MINTER_ROLE(), address)).wait();
  const feeVault = await make('origin/FeeVault.sol/FeeVault.json', address);
  const payout = await make('origin/RedemptionPayout.sol/RedemptionPayout.json',
    await token.getAddress(), await feeVault.getAddress(), 20, 25_000n * 10n ** BigInt(c.decimals), address);
  // No registry: the escrow sweeps whole into the payout, whose float then pays the withdrawals.
  const escrow = await make('origin/DepositEscrow.sol/DepositEscrow.json',
    await token.getAddress(), await payout.getAddress(), await feeVault.getAddress(), 20, address);
  await (await escrow.grantRole(await escrow.SWEEPER_ROLE(), address)).wait();
  await (await payout.grantRole(await payout.PAYER_ROLE(), address)).wait();
  const P = c.entry.envPrefix;
  const env: Record<string, string> = {
    [`RAILS_${P}_KEY`]: KEY, [`RAILS_${P}_RPC`]: `http://127.0.0.1:${c.port}`,
    [`RAILS_${P}_ESCROW`]: await escrow.getAddress(), [`RAILS_${P}_PAYOUT`]: await payout.getAddress(),
    [`RAILS_${P}_TOKEN`]: await token.getAddress(), [`RAILS_${P}_TEST_TOKEN`]: '1',
  };
  c.rail = buildEvmRail(c.entry, env, (n) => env[n])!;
  c.token = token;
  c.escrow = escrow;
}

/** The SecureX side: an Issuer that keeps the backing per origin, as the real one does. */
const backing = new Map<string, bigint>();
const originOf = (c: Chain) => evmOriginId(c.rail!.chainId);

async function credit(c: Chain, accountRef: string): Promise<bigint[]> {
  const rail = c.rail!;
  // Two blocks on top: the deposit is past its one confirmation.
  await rail.provider.send('evm_mine', []);
  await rail.provider.send('evm_mine', []);
  const minted: bigint[] = [];
  await creditEvmDeposits({
    origin: rail.provider, escrow: rail.escrow, confirmations: 1, startBlock: 0, maxRange: rail.chain.maxRange,
    originId: originOf(c),
    cursor: { read: async () => null, write: async () => undefined },
    intentFor: async (ref) => (ref.toLowerCase() === accountRef.toLowerCase()
      ? { id: `intent-${c.entry.network}`, recipient: '0x000000000000000000000000000000000000bEEF' } : null),
    deposit: (ref) => depositEvent(rail, ref),
    issueDeposit: async (_to, amount, origin) => {
      minted.push(amount);
      backing.set(origin, (backing.get(origin) ?? 0n) + amount);
      return { txHash: `0xmint${minted.length}` };
    },
    recordCredit: async () => undefined,
    sweep: () => sweepEscrow(rail),
    toMirror: async (v) => (await tokenUnitsOf(rail)).toMirror(v),
  });
  return minted;
}

const limitsOf = async (c: Chain): Promise<RailLimits> => ({
  network: c.entry.network as RailLimits['network'],
  backing: backing.get(originOf(c)) ?? 0n,
  capacity: await payoutFloat(c.rail!),
  queued: 0n,
  maxPerWithdrawal: await maxPayoutOf(c.rail!),
});
const fmt = (v: bigint) => ethers.formatUnits(v, 6);

(RUN ? describe : describe.skip)('two EVM chains, two local Hardhat nodes', () => {
  jest.setTimeout(240_000);
  const refA = ethers.hexlify(ethers.randomBytes(32));
  const refB = ethers.hexlify(ethers.randomBytes(32));

  beforeAll(async () => {
    for (const c of [A, B]) startNode(c);
    for (const c of [A, B]) { await ready(c); await deploy(c); }
  });
  afterAll(() => { for (const c of [A, B]) stopNode(c); });

  it('credits a deposit on each chain in mirror units, the 18-decimal one rounded down', async () => {
    // A: 1,000 USDC through the rail itself (6 decimals): 998 credited.
    await devnetDeposit(A.rail!, 1_000_000_000n, refA);
    expect(await credit(A, refA)).toEqual([998_000_000n]);
    // B: 500.000000000000123456 straight into the escrow (18 decimals): its net, rounded down to mirror units.
    const amount = 500n * 10n ** 18n + 123_456n;
    const me = await B.rail!.operator.getAddress();
    await (await B.token!.mint(me, amount)).wait();
    await (await B.token!.approve(await B.rail!.escrow.getAddress(), amount)).wait();
    await (await B.escrow!.deposit(amount, refB)).wait();
    const net = amount - (amount * 20n) / 10_000n;
    expect(await credit(B, refB)).toEqual([tokenUnits(18).toMirror(net)]);
    // Each chain's float is what it backs: the sweep moved every credited unit into its payout.
    for (const c of [A, B]) expect(await payoutFloat(c.rail!)).toBe(backing.get(originOf(c)));
  });

  it('splits a withdrawal across both chains, each leg within its own backing and paid exactly', async () => {
    const limits = [await limitsOf(A), await limitsOf(B)];
    const total = limits[0].backing + limits[1].backing;
    // More on B than B backs is refused, whatever A holds.
    expect(checkLegs(limits, [{ network: limits[1].network, amount: limits[1].backing + 1n }], total, 6, fmt)).toMatch(/at most/);
    const legs = proposeSplit(limits, total)!;
    expect(legs.map((l) => l.network).sort()).toEqual([A.entry.network, B.entry.network].sort());
    for (const leg of legs) {
      const c = leg.network === A.entry.network ? A : B;
      expect(leg.amount).toBe(backing.get(originOf(c)));
      const to = ethers.Wallet.createRandom().address;
      await payEvmWithdrawal(c.rail!, to, leg.amount, BigInt(Date.now()));
      const gross = tokenUnits(c.decimals).toToken(leg.amount);
      expect(await c.token!.balanceOf(to)).toBe(gross - (gross * 20n) / 10_000n);
      backing.set(originOf(c), backing.get(originOf(c))! - leg.amount);
    }
  });

  it('refuses a payout on a chain that backs too little', async () => {
    const limits = [await limitsOf(A), await limitsOf(B)];
    expect(checkLegs(limits, [{ network: limits[0].network, amount: 1n }], 1n, 6, fmt)).toMatch(/no deposits back it/);
    expect(proposeSplit(limits, 1n)).toBeNull();
  });
});
```

- [ ] **Step 2: Check it is skipped by default and compiles**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest src/rails/evm-two-chain.int.test.ts`
Expected: `Tests: 3 skipped`; no type error (ts-jest compiles the file even when skipped).

- [ ] **Step 3: Run it for real**

Run (Git Bash):

```bash
cd "D:/Sermium/private blockchain" && npx hardhat compile
cd "D:/Sermium/SettlX-rc/services/deal-engine" && RAILS_TWO_CHAIN_IT=1 npx jest src/rails/evm-two-chain.int.test.ts
```

(PowerShell: `$env:RAILS_TWO_CHAIN_IT='1'; npx jest src/rails/evm-two-chain.int.test.ts`.)
Expected: 3 tests pass in under four minutes; afterwards nothing listens on ports 8611 and 8612 (`netstat -ano | grep -E ':861[12] '` prints nothing). If a test fails, the failure is real: do not loosen an expectation, find which conversion or limit disagrees.

- [ ] **Step 4: Run the default suite**

Run: `cd "D:/Sermium/SettlX-rc/services/deal-engine" && npx jest`
Expected: all pass; the new suite counts as skipped.

- [ ] **Step 5: Commit**

```bash
cd "D:/Sermium/SettlX-rc"
git add services/deal-engine/src/rails/evm-two-chain.int.test.ts
git diff --cached --name-only
git commit -m "An opt-in test runs two local Hardhat chains, one with a 6-decimal and one with an 18-decimal token: a deposit on each credited in mirror units, a withdrawal split across both and paid exactly within each chain's own backing, and a payout refused where a chain backs too little"
```

---

# Operations (run by the controller, not by subagents)

These tasks change the running devnet. Each one stops where the user must act and says what the user provides. Hosts, as of 2026-11-13:
- deal-engine: `usecert-vps` (`ssh usecert-ubuntu`), release in `/home/apps/settlx` (the previous one kept as `/home/apps/settlx-prev`), systemd unit `settlx-deal-engine` (`sudo journalctl -u settlx-deal-engine`), `.env` in `/home/apps/settlx/services/deal-engine/.env`;
- web: `/var/www/settlx-devnet/app` on the same host, served at `https://secure.qwilon.com/app/`;
- co-signer: `ubuntu@92.4.151.72` (1 GB, shared with the Yamale node), unit `settlx-cosigner`, an esbuild bundle at `/opt/settlx-cosigner/cosigner.cjs`, env `/etc/settlx-cosigner/env`; wrap `journalctl` there in `timeout`.

Never print or paste a key, a seed, an RPC URL with an API key, or the HMAC key. Key files stay where they are (`C:/Users/chris/.settlx-keys/`, `/etc/settlx-cosigner/keys/`).

### Task 18: Devnet redeploy of Phase 1 (deal-engine only)

**Preconditions:** Task 8's gate passed. Phase 1 changes no environment variable and no contract; the co-signer and the web are not redeployed by this task (the web keeps working: the API only gained fields).

**The user provides:** a go-ahead for a few minutes of deal-engine downtime.

- [ ] **1. Ship.** Put the `reserve-custody` head (both repos, as the 2026-11-02 cut-over did) into a new release directory on `usecert-vps`, keeping the running one as `/home/apps/settlx-prev`. Copy the current `services/deal-engine/.env` unchanged. Then, in the new release:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @settlx/shared build
systemctl cat settlx-deal-engine | grep ExecStart   # dist/server.js needs the next line; tsx does not
corepack pnpm --filter @settlx/deal-engine build
```

- [ ] **2. Restart and read the start.** `sudo systemctl restart settlx-deal-engine`, then `sudo journalctl -u settlx-deal-engine -n 300 --no-pager | grep -E "token has|rails running|rails pass failed|secrets resolved"`.
Expected: `ethereum-sepolia: token has 6 decimals`, `rails running: ethereum-sepolia, stellar-testnet`, and no `rails pass failed` over the next five minutes (the per-chain log prefix is now `ethereum-sepolia:` where it was `sepolia:`).

- [ ] **3. Acceptance (spec, Rollout 1).** In the app, as before the redeploy:
  - a deposit into a SECURE company account on Ethereum Sepolia (devnet test payment, and one plain transfer to the receiving address) reaches CREDITED;
  - a public crypto deal on Ethereum Sepolia is funded, released, and the seller's payout is PAID on Sepolia;
  - a withdrawal from the company account to Sepolia is PAID;
  - `GET /v1/rails/map` (operator): `ethereum-sepolia.covered` is true and `checks.everythingMintedIsBacked` holds as it did;
  - `cd /home/apps/settlx/services/deal-engine && CUSTODY_MIN_DELAY_SECS=86400 corepack pnpm custody:check` ends `custody check: PASS -- REHEARSAL (CUSTODY_MIN_DELAY_SECS set)` exactly as at the cut-over, with the same `not checked` lines.

- [ ] **4. If anything differs:** move `/home/apps/settlx-prev` back, restart, and report the difference; do not patch on the host.

### Task 19: Base Sepolia, the pilot

**Preconditions:** Tasks 9-17 committed; Task 18 done. The contracts must come from Task 15's commit: Base Sepolia is a test chain only from there (the 3-day guardian removal used on Sepolia is refused on-chain otherwise).

**The user provides:**
1. **A Safe on Base Sepolia**, created in the Safe app (app.safe.global, network Base Sepolia) with the same three owners as the Sepolia Safe `0x72388d2b7ABaC743107a3251C6652B9d49C215C4` and threshold 2. The address, and the Safe version the app used (the Sepolia one is 1.5.0).
2. **Faucet funds on Base Sepolia:** at least 0.02 ETH to the v2 deployer `0x85aea3A326952E167f745Ef4672E4e3746A79Fde`, and at least 0.05 ETH to the operator `0xE02b444691a4a79b4Bbd837Ba7B0b17e18451021` (it pays every sweep, payout, park and deposit-address top-up).
3. **Circle test USDC on Base Sepolia** (faucet.circle.com), at least 20 USDC, in the wallet the user will deposit from in step 9.
4. **RPC endpoints:** one for the deal-engine and one for the co-signer, independent of each other (runbook §9.8); the public `https://sepolia.base.org` is acceptable on the devnet as public endpoints are today, if the user says so.
5. **Confirmation of the custody choices**, the same as Sepolia's unless the user says otherwise: vault delay 24 h, guardian removal 3 days, `MAX_PAYOUT=25000`, co-signer limits as `SEPOLIA_PER_MOVE` / `SEPOLIA_PER_24H` / `SEPOLIA_HOT_CEILING`, alert threshold as `PAYOUT_ALERT_ABOVE`.

- [ ] **1. Check the chain before deploying anything.** With `BASE_SEPOLIA_RPC_URL=<rpc>` in the environment, from `D:/Sermium/private blockchain`, run `npx hardhat console --network baseSepolia` and:

```js
(await ethers.provider.getNetwork()).chainId                                      // 84532n
await ethers.provider.call({ data: '0x5f5f5f5e00' })                               // '0x': PUSH0 and MCOPY execute (Shanghai, Cancun)
(await ethers.provider.getCode('0x41675C099F32341bf84BFc5382aF534df5C7461a')) !== '0x'   // canonical Safe 1.4.1 singleton
(await ethers.provider.getCode('<the Base Safe>')) !== '0x'
const safe = new ethers.Contract('<the Base Safe>', ['function getOwners() view returns (address[])', 'function getThreshold() view returns (uint256)'], ethers.provider)
await safe.getOwners(); await safe.getThreshold()                                 // the Sepolia Safe's three owners; 2n
(await ethers.provider.getCode('0x036CbD53842c5426634e7929541eC2318f3dCF7e')) !== '0x'   // Circle test USDC (check the address on developers.circle.com first)
await ethers.provider.getBlockNumber()                                             // note it: the START_BLOCK below
```

Any `false`, or an `invalid opcode` from the call: stop and tell the user (the Safe overrides `CUSTODY_SAFE_*` exist for a non-canonical Safe; a chain without Cancun cannot take ReserveVault and VaultFactory as built).

- [ ] **2. Fee vault.** From `D:/Sermium/private blockchain`:

```bash
BASE_SEPOLIA_RPC_URL=<rpc> DEPLOYER_KEY_FILE=C:/Users/chris/.settlx-keys/deployer/sepolia-v2 \
CUSTODY_ADMIN=<the Base Safe> OPERATOR=0xE02b444691a4a79b4Bbd837Ba7B0b17e18451021 \
npx hardhat run scripts/deploy-origin-extras.ts --network baseSepolia
```

Expected: `wrote origin-extras-84532.json` with a `feeVault` and `testToken: null`.

- [ ] **3. Custody v2** (runbook §5.3, same inputs as Sepolia):

```bash
BASE_SEPOLIA_RPC_URL=<rpc> DEPLOYER_KEY_FILE=C:/Users/chris/.settlx-keys/deployer/sepolia-v2 \
CUSTODY_ADMIN=<the Base Safe> COSIGNER=0xAfb95D9070A8a194E8a0d7D02D11Cd71133649eC COLD=0xe3CDdbe1b5880B2a5524535C15f392407cD1fa3D \
GUARDIANS=0x5b3A875351eAC27D3dA0CB62E0a353d9a0603e66,0xCBf147Ab5732ea2DC5a16Dc92B7c73101C40f1F9 \
OPERATOR=0xE02b444691a4a79b4Bbd837Ba7B0b17e18451021 TOKEN=0x036CbD53842c5426634e7929541eC2318f3dCF7e \
FEE_VAULT=<feeVault from origin-extras-84532.json> MAX_PAYOUT=25000 \
GUARDIAN_REMOVAL_DELAY_SECS=259200 RAILS_ALLOW_SHORT_DELAYS=1 \
npx hardhat run scripts/deploy-custody-v2.ts --network baseSepolia
```

Expected: `wrote custody-84532.json`. Copy it and `origin-extras-84532.json` to `C:/Users/chris/.settlx-keys/`. If it fails partway, abandon the partial set and deploy again (runbook §5.3).

- [ ] **4. Co-signer, new code, Sepolia only first.** Build the bundle from the branch head in `services/cosigner`: `npx -y esbuild@0.24.0 src/main.ts --bundle --platform=node --target=node22 --format=cjs --outfile=cosigner.cjs`; on the host keep the running bundle as `cosigner.cjs.<its commit>`, install the new one, `sudo systemctl restart settlx-cosigner`. With the env unchanged: `GET /v1/keys` from `usecert-vps` answers the same two addresses; the start page says `watching Sepolia from block …, Stellar from ledger …`; the heartbeat keeps pinging. Note `systemctl show settlx-cosigner -p MemoryCurrent`.

- [ ] **5. Co-signer, Base Sepolia on.** Add to `/etc/settlx-cosigner/env` (runbook §5.5, one block like Sepolia's): `BASE_SEPOLIA_RPC`, `BASE_SEPOLIA_COSIGNER_KEY_FILE=/etc/settlx-cosigner/keys/sepolia` (the same key), `BASE_SEPOLIA_REGISTRY`, `_FACTORY`, `_PAYOUT`, `_ESCROW` (from `custody-84532.json`), `BASE_SEPOLIA_TOKEN=0x036CbD53842c5426634e7929541eC2318f3dCF7e`, `BASE_SEPOLIA_COLD=0xe3CDdbe1b5880B2a5524535C15f392407cD1fa3D`, `BASE_SEPOLIA_START_BLOCK=<step 1's block>`, `BASE_SEPOLIA_PER_MOVE`, `_PER_24H`, `_HOT_CEILING` (step 5 of the user's list), `BASE_SEPOLIA_PAYOUT_ALERT_ABOVE` (below the net leg of a max payout: 25000 less 0.2% is 24950). Restart. Expected: the start page names `Base Sepolia from block …`; a burst of URGENT `Base Sepolia registry …`, `Base Sepolia factory …`, `Base Sepolia payout …`, `Base Sepolia escrow …` pages, one per deployment step: check each against the deployment (runbook §5.5 step 3). Note `MemoryCurrent` again: if it grew by more than the host can spare (report the two figures to the user), stop before Task 20.

- [ ] **6. Deal-engine and web, Phase 2 code.** Ship the branch head as in Task 18 step 1 (env unchanged at first); restart; expected log lines as in Task 18 step 2. Build the web with `SETTLX_BASE=app pnpm build`, check `grep -o 'src="[^"]*"' dist/index.html` starts with `/app/assets/`, and install it into `/var/www/settlx-devnet/app` (the previous one kept as `app.old`). In the app, Sepolia names now read "Ethereum Sepolia", and a Sepolia deposit still opens the wallet on Sepolia.

- [ ] **7. Deal-engine, Base Sepolia on.** Back up `.env`, then add (runbook §5.6, one block like Sepolia's): `RAILS_BASE_SEPOLIA_KEY` (the operator key, the same value as `RAILS_SEPOLIA_KEY`, through the secrets provider in use), `RAILS_BASE_SEPOLIA_RPC`, `_ESCROW`, `_PAYOUT`, `_REGISTRY`, `_FACTORY` (from `custody-84532.json`), `RAILS_BASE_SEPOLIA_TOKEN=0x036CbD53842c5426634e7929541eC2318f3dCF7e`, `RAILS_BASE_SEPOLIA_START_BLOCK=<step 1's block>`, `RAILS_BASE_SEPOLIA_DEPOSIT_SEED=<openssl rand -hex 32, new>`, `RAILS_BASE_SEPOLIA_COSIGNER=0xAfb95D9070A8a194E8a0d7D02D11Cd71133649eC`, `RAILS_BASE_SEPOLIA_COLD=0xe3CDdbe1b5880B2a5524535C15f392407cD1fa3D`, `RAILS_BASE_SEPOLIA_HOT_CEILING` (= the co-signer's), `CUSTODY_BASE_SEPOLIA_ADMIN=<the Base Safe>`. No `TEST_TOKEN` (Circle's USDC). Restart. Expected: `base-sepolia: token has 6 decimals`, `rails running: ethereum-sepolia, base-sepolia, stellar-testnet`, no `rails pass failed: base-sepolia`.

- [ ] **8. `custody:check`.** `CUSTODY_MIN_DELAY_SECS=86400 corepack pnpm custody:check` (the 3-day guardian removal makes it a REHEARSAL, as on Sepolia). Expected: `base-sepolia: all custody invariants hold …` and `ethereum-sepolia: …` as before, verdict `PASS -- REHEARSAL`. A Safe finding on Base: compare the Base Safe's singleton and fallback handler with `CUSTODY_SAFE_SINGLETONS` / `CUSTODY_SAFE_FALLBACK_HANDLERS` (the devnet already lists the canonical 1.5.0 ones; canonical addresses are the same on every chain).

- [ ] **9. End to end on Base (spec, Rollout 2).** With the user, in the app:
  - **a deposit:** a SECURE company account, Bring in, Base Sepolia, "Pay from a wallet": the wallet is switched to Base Sepolia (and offered the chain if it did not know it); the deposit reaches CREDITED; `GET /v1/rails/map` shows `base-sepolia.mintedOnSecurex` equal to the deposit's net and `covered: true`;
  - **a public crypto deal paid out on Base:** a public deal with chain Base Sepolia, funded from the buyer's Base wallet, released; the seller's payout is PAID and its link opens on sepolia.basescan.org;
  - **a split withdrawal Sepolia + Base:** from a SECURE account whose money is backed on both chains, the proposed split has a leg on each (the chain with the most available first); both legs PAID; each lands at its address on its explorer;
  - **reserves:** after the vault delay, `GET /v1/rails/reserves` lists a Base Sepolia vault holding the swept deposit, and every co-signer page about a Base refill says it was co-signed (no `NOT co-signed by us`).
  Then run step 8 again: PASS for both chains.

- [ ] **10. Correct the registry from what the chain did.** If Base Sepolia's RPC refused a 1000-block `eth_getLogs`, or deposits credited too soon or too late for its reorg behaviour, change its entry in `packages/shared/src/evm-chains.ts` (Task 9's test lists only ids and names, so only the well-formed checks apply), run `npx jest && npx tsc -b` in `packages/shared`, commit, and redeploy.

- [ ] **11. Runbook.** In `docs/runbooks/reserve-custody.md` add a "5.8 Adding an EVM chain" section with steps 1-9 as actually run (variables, files, expected pages), and a note in §8 that every EVM page now starts with its chain's name ("Sepolia …", "Base Sepolia …"). Commit it alone (`git add docs/runbooks/reserve-custody.md`).

### Task 20: The other five testnets

**Preconditions:** Task 19 done, its memory figures reported, and the user's go-ahead for more watches on the co-signer host.

Run Task 19's steps 1-11 once per chain, in this order (BNB last: its 18-decimal token is the one new case):

| Chain | Hardhat network | Env prefix | Token for `TOKEN` / `RAILS_<P>_TOKEN` (verify on developers.circle.com) | Deploy extras with | Faucet funds (deployer / operator) |
|---|---|---|---|---|---|
| Arbitrum Sepolia | `arbitrumSepolia` | `ARBITRUM_SEPOLIA` | Circle USDC `0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d` | (no test token) | 0.02 / 0.05 ETH |
| OP Sepolia | `optimismSepolia` | `OPTIMISM_SEPOLIA` | Circle USDC `0x5fd84259d66Cd46123540766Be93DFE6D43130D7` | (no test token) | 0.02 / 0.05 ETH |
| Avalanche Fuji | `avalancheFuji` | `AVALANCHE_FUJI` | Circle USDC `0x5425890298aed601595a70AB815c96711a31Bc65` | (no test token) | 1 / 2 AVAX |
| Polygon Amoy | `polygonAmoy` | `POLYGON_AMOY` | Circle USDC `0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582` | (no test token) | 1 / 2 POL |
| BNB Smart Chain testnet | `bnbTestnet` | `BNB_TESTNET` | SettlX's test token: `testToken` from `origin-extras-97.json` | `TEST_TOKEN_DECIMALS=18` | 0.1 / 0.3 tBNB |

**The user provides, per chain:** the chain's Safe (same three owners, threshold 2), the faucet funds above, Circle test USDC for the depositing wallet (not on BNB), and the two RPC endpoints.

**BNB Smart Chain testnet differs in four places:**
- step 2 runs with `TEST_TOKEN_DECIMALS=18`; its `testToken` is `TOKEN` for step 3, and `MAX_PAYOUT=25000` is read with 18 decimals by the script;
- the co-signer block sets `BNB_TESTNET_DECIMALS=18` (its start-up compares it with the token: a mismatch stops the service);
- the deal-engine block sets `RAILS_BNB_TESTNET_TEST_TOKEN=1`, so its devnet test payments and "Test USDC into <wallet>" work there, and its start log must say `bnb-testnet: token has 18 decimals`;
- step 9's deposit can be the devnet test payment; check that a deposit of an amount with digits beyond the 6th decimal is credited rounded down (the remainder stays in the escrow), and that a withdrawal leg pays `amount × 10^12` less 0.2% to the wallet.

Each chain is turned on (its `RAILS_<P>_*` block in the deal-engine `.env`) only for its own step 9; if that pass fails, remove the block, restart, and report: the chain stays off until fixed.

---

## Spec coverage and decisions taken here

| Spec item | Task |
|---|---|
| Registry module and its fields; Sepolia keeps id and env | 1, 9 |
| Token decimals: in rounded down, out exact, refused under 6 | 1, 2, 3, 5 (start check), 6 (reserves), 16 (MAX_PAYOUT) |
| `rails/evm.ts`, HKDF info per network (Sepolia unchanged), scan window, gas top-up | 2 |
| `availableRails`, ticks, public redemption, reserves loop over EVM rails | 4, 6 |
| `Network = 'stellar-testnet' \| EvmNetwork` | 4 |
| `isEvmChain` / `walletValidForChain` from the registry | 4 |
| `proposeSplit` most available first | 10 |
| `railOf(network)`; `describeRail` with label, kind, chain id, decimals, explorer, testnet | 4, 5 |
| `/v1/rails/:network/test-token` | 5, 14 |
| Reserves: index, stamped keys, delay, host-sign, custody-check per chain; secrets per prefix | 6, 7 |
| `sepolia-vaults.ts` → `evm-vaults.ts`, co-signer call names the network | 6 |
| Co-signer config per chain, shared key; `/v1/evm/:network/transfer-signature` and the alias; limits per network; one watch per chain; heartbeat rule | 11, 12 |
| Web: names, links, decimals, testnet flags; branches on kind; wallet switch then add | 13, 14 |
| Contracts: six test chain ids; MAX_PAYOUT by decimals; one Hardhat network per testnet | 15, 16 |
| Two local Hardhat chains: deposits, split, per-chain cap, refusal | 17 |
| Rollout 1, 2, 3 | 18, 19, 20 |

Decisions this plan takes where the spec is silent or would break something (each is visible in its task):
- The registry has a `publicRpc` field: the spec's web section asks for "the registry's RPC" in `wallet_addEthereumChain`, and its field table has none.
- The deal-engine keeps calling `/v1/sepolia/transfer-signature` for Sepolia (`cosignPath`), so Phase 1 needs no co-signer change; every other chain uses `/v1/evm/<network>/...`. Moving Sepolia to the new path is one line once every co-signer runs Task 12's code.
- Deposit quotes on an EVM rail count the escrow's fee in token units (`depositNetOn` / `depositGrossOn`): with the mirror-unit fee, an 18-decimal deposit would credit one unit less than quoted and a deal would stay one micro-unit short of funded.
- A withdrawal's shown net is the mirror figure; on an 18-decimal token the payout's exact fee can leave the customer up to one micro-unit less than shown (cosmetic; the gross is exact).
- Decimals are read from the token lazily (once per rail) and eagerly before the API listens; a token under 6 decimals stops the start, an RPC that does not answer at start is logged and read again on first use (stopping the whole service on one chain's outage would be a behaviour change).
- `custody:check` reads a non-Sepolia chain's Safe from `CUSTODY_<PREFIX>_ADMIN`, checks Sepolia always and other chains once configured, and reports legacy contracts on Sepolia only.
- The co-signer's Sepolia watch asks for at most 1000 blocks per log query (its registry `maxRange`) instead of 2000.
- Deposit progress reads EVM logs in at most 5 scan windows, newest first (`recentLogs`): on a fast chain a payment made long after the deposit opened may not show as "paid" in the progress view, though it is still credited by the watcher.
- `reserveNetworks()` keeps its `{ stellar, sepolia }` shape so its existing test is untouched; every EVM chain is checked through `evmReserveKeys()`.
