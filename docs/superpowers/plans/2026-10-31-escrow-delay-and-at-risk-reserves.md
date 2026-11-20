# Escrow role delay and at-risk reserves Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close the two items the reserve-custody re-review left "before live use": a compromised multisig alone can no longer take deposits waiting in the Sepolia escrow, and reserves sitting in a vault SettlX cannot move are reported as at risk (a loss to make good), never as held.

**Architecture:** Task 1 moves RedemptionPayout's one-delay role schedule into an abstract `DelayedRoles` contract that both the payout and `DepositEscrow` inherit; on the escrow every role grant and revocation waits one registry delay once the registry is set, so the multisig's own sweeper grant is paged a day ahead while one guardian pauses deposits and the deal-engine keeps sweeping the escrow into SettlX's vaults. Task 2 splits every reserve figure the deal-engine reports into `held` (what the engine can move) and `atRisk` (QUARANTINED vaults and vaults stamped with a pair that is not SettlX's), with the shortfall to make good.

**Tech Stack:** Solidity 0.8.24 + OpenZeppelin AccessControl + Hardhat (private blockchain); TypeScript, jest, ethers v6 (SettlX co-signer and deal-engine); React (apps/web).

## Global Constraints

- Work only in `D:/Sermium/private blockchain` and `D:/Sermium/SettlX-rc`, both on branch `reserve-custody`. Never touch `D:/Sermium/SettlX`, `D:/Frontend/*` or any other worktree.
- Stage exact paths only, never `git add -A` or `git add .`. Leave the pre-existing escrow `contracts/escrow/test_snapshots` changes in SettlX-rc alone. No `Co-Authored-By` or other Claude attribution. Do not push.
- Commit messages: one or two plain-English sentences saying what now holds, no `feat:` prefix, as in the repos' recent history.
- No network calls to Sepolia, Stellar, Horizon or any server. Never read `.env` files or print secrets.
- Comments explain *why*, in the files' existing voice and density. Update every doc comment a change makes false, including contract headers that state guarantees.
- The escrow guarantee, exact wording to use wherever the escrow's residual is stated: *A compromised multisig can no longer take escrow deposits unseen: every escrow role change waits one registry delay and is paged. In that window one guardian pauses deposits, which bounds what it can reach to what arrived before the pause (the deal-engine meanwhile sweeps what it can into SettlX's own vaults, unless the multisig has delisted them), and two guardians declaring the address it listed stop it entirely. Past the delay, a pauser grant it scheduled alongside lets it unpause, so from then on only the declaration holds.*
- Event and error names on the escrow are the payout's, exact: `RoleChangeScheduled(bytes32 indexed role, address indexed account, bool grant, uint64 at)`, `RoleChangeCancelled(bytes32 indexed role, address indexed account, bool grant)`; errors `RoleChangeIsDelayed()`, `RoleChangeNotDue()`, `RoleChangeAlreadyScheduled()`, `RoleChangeNotScheduled()`, `RoleChangeHasLapsed()`, `NoGuard()`. `SCHEDULE_WINDOW = 7 days`. The payout's ABI (functions, events, errors) must not change.
- Report field names, exact: `atRisk` (bigint total, formatted like `held` in HTTP responses), `shortfall` (`backing + owed - held` when positive, else 0), and per vault `movable: boolean`.
- Test commands:
  - pb: `npx hardhat test` from `D:/Sermium/private blockchain` (one file: `npx hardhat test test/origin/<File>.test.ts`).
  - co-signer: `npx jest` and `npx tsc --noEmit` from `services/cosigner`.
  - deal-engine: `npx jest` and `npx tsc --noEmit` from `services/deal-engine`.
  - web: `npx tsc -b` from `apps/web` (never `tsc -p .`, which checks nothing), and `SETTLX_BASE=app npx vite build` if you touch the web build.

---

### Task 1: The escrow's role changes wait one registry delay

**Files:**
- Create: `D:/Sermium/private blockchain/contracts/origin/DelayedRoles.sol`
- Modify: `D:/Sermium/private blockchain/contracts/origin/RedemptionPayout.sol`, `contracts/origin/DepositEscrow.sol`, `scripts/lib/custody-v2.ts`, `scripts/deploy-custody-v2.ts` (header comment only)
- Test: `D:/Sermium/private blockchain/test/origin/DepositEscrow.test.ts`, `test/origin/RedemptionPayout.test.ts` (must still pass unchanged in behaviour), `test/origin/CustodyV2Deploy.test.ts`
- Modify (SettlX-rc): `services/cosigner/src/monitor.ts` (+ `monitor.test.ts`), `services/deal-engine/src/rails/reserves/abi/*.json` for DepositEscrow (refresh from `D:/Sermium/private blockchain/artifacts/contracts/origin/DepositEscrow.sol/DepositEscrow.json` after `npx hardhat compile`), `services/deal-engine/src/rails/reserves/custody-check.ts` if it reads escrow wiring, `docs/reserve-custody-proposal.md`, `docs/runbooks/reserve-custody.md`

**The design, decided:**

1. `abstract contract DelayedRoles is AccessControl` holds what RedemptionPayout has today for roles: `roleChangeAt`, `SCHEDULE_WINDOW`, the two events, the errors listed in Global Constraints, `scheduleRoleChange`, `applyRoleChange`, `cancelRoleChange`, the `grantRole` / `revokeRole` overrides, `_lapsed`, `_roleChangeId`. It asks the inheriting contract two virtual questions:
   - `function _roleDelay() internal view virtual returns (uint64)`: reverts `NoGuard()` while roles are not delayed, else the registry's `delay()`.
   - `function _rolesDelayed() internal view virtual returns (bool)`.
   - `function _instantRevoke(bytes32 role) internal view virtual returns (bool)`: the payout answers true for PAYER_ROLE and FUNDER_ROLE (as today), the escrow answers false for every role.
   RedemptionPayout keeps its cap schedule (`scheduleMaxPayout`, `setMaxPayout`, `cancelMaxPayout`) and uses `_lapsed` / `_roleDelay` from the base. Its external behaviour, ABI and every existing test stay as they are.
2. `DepositEscrow`: its `IVaultList` gains `function delay() external view returns (uint64);`. Roles are delayed once `registry` is set. **Every** revocation is delayed on the escrow, SWEEPER_ROLE included: no escrow role moves money anywhere but a listed vault, so a stolen sweeper key is harmless, while an instant revocation would let a compromised multisig remove the honest sweeper and let deposits pile up for its own sweep a delay later. `renounceRole` stays instant. Pausing and `sweepTo` are unchanged (`sweepTo` already refuses a declared address: a declaration deletes the registry entry, so `isVault` is false).
3. Rewrite the `DepositEscrow` header to state what holds, using the escrow guarantee in Global Constraints, and why revocations are delayed here but not on the payout.
4. `deployCustodyV2`: make every escrow grant (SWEEPER to the operator, PAUSER to each guardian, admin to the Safe) **before** `escrow.setRegistry`, and move `escrow.setRegistry` down to sit beside `payout.setGuard`, after the admin check and before the renounces. Update the function's and `deploy-custody-v2.ts`'s comments ("the payout's guard is set last" now also covers the escrow's registry).
5. Grep both repos for any other code that grants or revokes an escrow role after `setRegistry` on a v2 escrow (`migrate-custody-v2.ts` handles legacy escrows, which keep instant roles: confirm and leave them). Report what you found.
6. Co-signer monitor: the escrow's `RoleChangeScheduled` and `RoleChangeCancelled` page URGENT, as the payout's do, with text naming the escrow. The scheduled page says: if the change was not planned, one guardian pauses the escrow now, and two guardians declare any vault the admin listed. Add tests.
7. Docs:
   - proposal: the escrow one-party residual becomes the escrow guarantee (Global Constraints wording) in open item 2 and wherever else it is stated; remove the escrow item from "Before live use, for the dev team"; add a line to the review tables or open items saying it was closed and how.
   - runbook: §0's escrow statement; §4.5 (or wherever payout role changes are explained) gains the escrow, including that revoking the sweeper now waits a delay; §8 escrow rows for `RoleChangeScheduled` / `RoleChangeCancelled` with the response (pause, keep the engine sweeping, two guardians declare any vault the admin listed); remove the old escrow RoleGranted residual text.

**Tests (hardhat, `DepositEscrow.test.ts`):**
- Before `setRegistry`, `grantRole` / `revokeRole` act at once.
- After it, `grantRole` and `revokeRole` (SWEEPER, PAUSER, admin) revert `RoleChangeIsDelayed`; `renounceRole` works.
- `scheduleRoleChange` emits `RoleChangeScheduled` with `at = now + registry.delay()`; `applyRoleChange` reverts `RoleChangeNotDue` before, works at `at`, reverts `RoleChangeHasLapsed` at `at + 7 days`; a lapsed change can be scheduled again; `cancelRoleChange` emits `RoleChangeCancelled`; non-admin callers are refused.
- The attack, played: the admin grants itself FACTORY_ROLE on the registry and announces a vault of its own, and schedules SWEEPER_ROLE for itself on the escrow, in one go; deposits arrive; within the delay a guardian pauses the escrow and the operator sweeps the escrow into an honest vault; at `at` the admin applies its role and `sweepTo` its vault moves nothing (escrow balance 0, and a deposit is refused while paused). A second case: two guardians declare the admin's vault within the delay, and the admin's `sweepTo` reverts `NotAVault`.
- `CustodyV2Deploy.test.ts`: after the deploy, the operator holds SWEEPER, each guardian PAUSER, the Safe admin on the escrow, the deployer nothing, `registry` is set, and an instant `grantRole` by the Safe on the escrow reverts `RoleChangeIsDelayed`.
- `RedemptionPayout.test.ts` passes without edits to its assertions.

- [ ] Steps: write the failing escrow tests; extract `DelayedRoles` and run the payout tests green; wire the escrow; reorder the deploy; full hardhat suite; commit in private blockchain. Then the monitor + ABI + docs in SettlX-rc; co-signer and deal-engine jest + tsc; commit there.

### Task 2: Reserves the engine cannot move are reported as at risk, not held

**Files:**
- Modify (SettlX-rc): `services/deal-engine/src/rails/reserves/index.ts` (`reserveReport`), `services/deal-engine/src/server.ts` (`/v1/rails/reserves`, `/v1/rails/map`, `currentRailLimits`), whatever helper in `src/rails/reserves/stamped-keys.ts` already classifies a vault's stamped pair; `apps/web/src/ReservesPanel.tsx`, `apps/web/src/BridgeMap.tsx` and their locale strings; `docs/reserve-custody-proposal.md`, `docs/runbooks/reserve-custody.md`
- Test: the existing jest files for these (find them: `index.test.ts`, `server` route tests, `stamped-keys.test.ts`), adding cases.

**The design, decided:**

1. A vault is **movable** when the engine could move its balance: status is not RETIRED and not QUARANTINED, and its owner 1 / owner 2 are SettlX's expected pair (current or `_NEXT_`) by the same classification the planner uses (`foreign`, `foreign-cosigner` and `unknown` are not movable; reuse the existing helper, do not write a second one). Everything else non-retired is **at risk**.
2. `reserveReport` returns, per network: each vault with `movable`; `held` = hot + inflow + movable vault balances; `atRisk` = the sum of the non-movable, non-retired vault balances; `covered` = `held >= backing + owed` (so at-risk money never makes a rail look covered); `shortfall` = `backing + owed - held` when positive, else `0n`. The hot target's `live` vaults exclude non-movable ones.
3. `/v1/rails/reserves` formats `atRisk` and `shortfall` like `held`. `/v1/rails/map` per chain: `held` and `inVaults` count movable vaults only, a new `atRisk`, and `covered` on that `held`. `currentRailLimits`'s capacity counts movable vaults only.
4. When `atRisk > 0` the runner logs, at most once an hour per network: `reserves: <network>: <amount> sits in vaults SettlX cannot move (<ids>): it is not counted as held; it is a loss to make good (runbook §9.x)`. Reuse the existing hourly rate-limit helper used for the foreign-vault line.
5. Web: `ReservesPanel` shows an at-risk line and the shortfall when non-zero ("At risk: X in vaults SettlX cannot move. To make good: Y."), `BridgeMap` shows at-risk per chain when non-zero. Every locale file the panels already use gets the strings (match the existing locale set; French and English at least, as present).
6. Docs: runbook gains a §9 note "Reserves at risk": what makes a vault not movable, that its balance is excluded from `held` and coverage, and that the shortfall is a loss to be made good (from the insurance / the company's own funds) and reported, while §4.4 / §8 KeysChanged handle the keys. Proposal: remove the QUARANTINED item from "Before live use, for the dev team" and state the new behaviour where reserves reporting is described.

**Tests:**
- `reserveReport` with an ACTIVE ours-vault holding 100, a QUARANTINED vault holding 40 and an ACTIVE `foreign` vault holding 10, backing + owed = 130: `held` = hot + inflow + 100, `atRisk` = 50, `covered` false when hot + inflow < 30, `shortfall` = 130 - held; the same with no at-risk vaults keeps today's numbers.
- `currentRailLimits` / `/v1/rails/map` exclude the at-risk balance (unit-level where the code allows; follow existing tests' style).
- The runner's at-risk line is logged once an hour, not every pass.

- [ ] Steps: failing tests; implement; deal-engine jest + tsc; web `npx tsc -b`; commit in SettlX-rc.
