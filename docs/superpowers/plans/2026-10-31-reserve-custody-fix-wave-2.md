# Reserve custody fix wave 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Answer the second review of reserve custody (31 October 2026) on the two `reserve-custody` proposal branches. The guardian split is the user's chosen answer to the High finding.

**Architecture:** One guardian alone can now only *veto a rescue target*. Declaring an address or key compromised, which delists or disables it, needs two distinct guardians or the admin. Admin power over the payout float waits one registry delay. Around that, the co-signer, its monitor and the deal-engine's reserve runner get the robustness fixes the review proved, and the proposal and runbook stop overclaiming.

**Tech Stack:**
- Solidity 0.8.24 + Hardhat + OpenZeppelin AccessControl, in `D:/Sermium/private blockchain`, branch `reserve-custody`.
- Soroban (Rust, soroban-sdk), plus TypeScript (Node, jest) in `services/cosigner` and `services/deal-engine`, in `D:/Sermium/SettlX-rc`. That is a git worktree of SettlX on branch `reserve-custody`.

**Review material:** the four reports in `D:/Sermium/reserve-custody-review-2026-10-31/reports/`. Their ids are cited below as `EVM:H-1`, `CS:M1`, `DE:M-1`, `COV:O-03` and so on, for the EVM, co-signer/Soroban, deal-engine and audit-coverage reports. Read the cited finding before you fix it: it has the exact `file:line`, the scenario, and the PoC that shows it. The PoC files are in `D:/Sermium/reserve-custody-review-2026-10-31/poc/`. Turning a PoC into a regression test that now passes is the preferred test for each fix.

## Global Constraints

- Work only in `D:/Sermium/private blockchain` (Tasks 1-2) and `D:/Sermium/SettlX-rc` (Tasks 3-6). Never touch `D:/Sermium/SettlX`, the `D:/Frontend/*` repos, or any other worktree.
- Commit on `reserve-custody` in that repo. Stage exact paths only, never `git add -A` or `git add .`. No `Co-Authored-By` or any other Claude attribution in commit messages. Do not push.
- Commit messages follow the repo style: one plain-English sentence or two saying what now holds, with no `feat:` prefix. Example: "A single guardian can no longer delist anything: declaring an address compromised takes two guardians or the admin, and one guardian alone only vetoes rescue targets".
- No network calls to Sepolia, Stellar, Horizon or any server. Never read `.env` files or print secrets.
- Comments explain *why*, in the files' existing voice and density. Update every doc comment a change makes false, including the contract headers that state guarantees.
- The guarantee wording all tasks must agree with: *no single key, machine or guardian can take vault reserves, and no single guardian can freeze routine reserve movement; a stolen stamped key can cancel pending transfers until the admin declares it. While one honest guardian holds the role and watches, a compromised admin multisig cannot rescue a vault into a target of its choosing for at least the guardian-removal delay. The payout float (at most the hot ceiling) is not reserves: the host's payer key can spend it, and a compromised admin can take it after one registry delay unless two guardians declare the payout, or the address it would drain the float to (a payout address it announces, or a vault it lists), compromised in that window.*
- Event names, exact (the monitor in Task 4 pages on them):
  - EVM `VaultRegistry`:
    - `event RescueTargetVetoed(address indexed who, address indexed by)`
    - `event CompromiseVoted(address indexed who, address indexed by)`
    - `Compromised(address indexed who, address indexed by)` (existing), now emitted only when a declaration takes effect
    - `event GuardianRemovalLapsed(address indexed who)`
  - EVM `RedemptionPayout`:
    - `event RoleChangeScheduled(bytes32 indexed role, address indexed account, bool grant, uint64 at)`
    - `event MaxPayoutScheduled(uint256 value, uint64 at)`
    - `event Drained(address indexed to, uint256 amount)`
  - Soroban `vault-registry`, topic then data:
    - `("veto", who) -> by`
    - `("cmp_vote", who) -> by`
    - `("compromis", who) -> by` (existing), only when effective
    - `("grd_lapse", who) -> ()`
- Values, exact:
  - Maximum guardian-removal delay: `365 days` (`MAX_GUARDIAN_REMOVAL_DELAY` on EVM, `MAX_GUARDIAN_REMOVAL_DELAY: u64 = 365 * 86_400` on Soroban).
  - A scheduled guardian removal lapses if it is not carried out within `GUARDIAN_REMOVAL_WINDOW = 7 days` after it falls due.
  - Monitor stale-head threshold: `MONITOR_MAX_HEAD_AGE_SECS`, default `600`.
- Test commands:
  - pb: `npx hardhat test test/<File>.test.ts` from the repo root (the full suite is `npx hardhat test`).
  - Soroban: `cargo test -p <crate> --lib` from `contracts/`. `cargo` is `C:/Users/chris/.cargo/bin/cargo.exe` if not on PATH. Rebuild the wasm with `cargo build --release --target wasm32-unknown-unknown -p reserve-vault -p vault-registry` when a crate's tests load it.
  - co-signer: `npx jest` and `npx tsc --noEmit` from `services/cosigner`.
  - deal-engine: `npx jest` and `npx tsc --noEmit` from `services/deal-engine`. It first needs `npx tsc -b` in `services/securex` and `services/settlement`, and the private blockchain checkout beside SettlX.

---

### Task 1: EVM registry and vault: the guardian split and the registry's remaining holes (private blockchain)

**Files:** modify `contracts/origin/VaultRegistry.sol`, `contracts/origin/ReserveVault.sol` (the `IVaultRegistry` interface at the top, `_checkRescueTarget` ~231, header comments ~20-45), `contracts/origin/VaultFactory.sol` only if its comments state the old rule; tests in `test/ReserveVault.test.ts`, `test/VaultFactory.test.ts`, and a new `test/VaultRegistry.test.ts` if no registry suite exists. Any other test that relied on one guardian declaring (grep `declareCompromised` under `test/`) must be updated to two guardians or the admin.

**Interfaces — produces:**
- `VaultRegistry.vetoRescueTarget(address who)`: callable by a guardian or the admin, on a `factoryBuilt` address only (else `NotAVault(who)`; review ruling). Votes in `declareCompromised` expire one `delay` after they are cast (review ruling). Sets `rescueVetoed[who] = true` for good (public mapping `rescueVetoed`) and emits `RescueTargetVetoed(who, msg.sender)`. Reverts `ZeroAddress` for 0, and `AlreadyVetoed(who)` if already set. Nothing else changes: a vetoed vault stays listed, a valid destination and a valid source.
- `VaultRegistry.declareCompromised(address who)`: same signature, new rule:
  - The admin: takes effect at once, as today, protected keys included.
  - A guardian on a protected key: reverts, as today.
  - A guardian on anything else: casts a vote. Storage is `mapping(address => address) public compromiseVoter` (the first voter). If there is no voter yet, or the recorded voter no longer holds `GUARDIAN_ROLE`, the caller becomes the voter and `CompromiseVoted(who, caller)` is emitted. If a different current guardian is the voter, the declaration takes effect (`compromised[who] = true`, entry deleted, `Compromised(who, caller)`) and the vote is cleared. The same guardian voting twice reverts `AlreadyVoted(who)`.
  - Declaring an address already compromised reverts `IsCompromised(who)`.
  - A declared guardian keeps both powers (veto and vote), as today.
- `ReserveVault`: `_checkRescueTarget` also refuses `registry.rescueVetoed(to)` with a new error `RescueTargetVetoed(address to)`. The check runs at proposal and again at `execute` for rescues, in the same places the existing target checks run. Add `function rescueVetoed(address who) external view returns (bool)` to the vault's registry interface.
- `announce(who, Kind.Vault)` reverts `NotAVault(who)`: only the factory lists vaults (through `announceVault`), and `announce` takes `Kind.Payout` only (COV:O-03 / O-10). `bootstrap` takes `Kind.Payout` only, for the same reason, and also reverts `AlreadyListed` on an address already listed (COV:O-07).
- `announceVault` reverts `KeyIsProtected(who)` for a protected key (EVM:I-1).
- The constructor reverts `GuardianRemovalDelayTooLong(given)` above `MAX_GUARDIAN_REMOVAL_DELAY = 365 days` (EVM:L-3, CS:I1).
- Removal lapse (CS:L1):
  - `removeGuardian(who)` succeeds only while `block.timestamp < guardianRemovalAt[who] + GUARDIAN_REMOVAL_WINDOW`.
  - Past that window it reverts `GuardianRemovalLapsed(who)`. A new public `expireGuardianRemoval(who)`, callable by anyone, clears the stale schedule and emits `GuardianRemovalLapsed(who)`.
  - `scheduleGuardianRemoval` refuses while a live (unlapsed) schedule exists (`GuardianRemovalAlreadyScheduled(who)`), so the date can't be pushed out. It may run again after a lapse.

- [ ] **Step 1: Failing tests.**
  - Write the regression tests first, from the PoCs `poc/private-blockchain/test/poc-rr2-evm.ts` (F1, F3, F5) and `poc-rr2-audit-coverage.test.ts` (the O-03 remainder), inverted so they assert the fix.
  - Required cases:
    1. One rogue guardian calling `declareCompromised` on every vault and on the payout changes nothing: `isDestination` stays true, `propose` by the co-signer and cold key still works, and `payout` still pays. The events are `CompromiseVoted` only.
    2. A second, different guardian's vote makes it take effect (`Compromised` event; `isDestination` false).
    3. A vote whose first voter has since left the role does not count: the next guardian becomes the voter.
    4. The admin declares alone.
    5. `AlreadyVoted` and `IsCompromised`.
    6. One guardian's `vetoRescueTarget(P)` makes `adminRescue` (senior-guardian co-signed) and `proposeRescue` into `P` revert `RescueTargetVetoed`. A rescue proposed before the veto reverts at `execute`. Normal `propose` into `P` still works.
    7. Replay EVM:I-2 / F6 with the veto: the honest guardian vetoes the admin-held target at its announcement, and the rescue is refused.
    8. `announce(eoa, Vault)` reverts `NotAVault`, and `bootstrap` with `Kind.Vault` reverts.
    9. `announceVault` of a protected key reverts.
    10. A guardian-removal delay above 365 days reverts.
    11. A removal lapses 7 days after due: `removeGuardian` reverts, `expireGuardianRemoval` emits, and a fresh schedule then works. A second schedule while one is live reverts.
  - Run them, and expect them to FAIL.
- [ ] **Step 2: Implement.** Implement in `VaultRegistry.sol` and `ReserveVault.sol` as specified above.
- [ ] **Step 3: Rewrite the comments the change makes false.**
  - The `VaultRegistry` header sections DECLARING A WALLET COMPROMISED, GUARDIANS' STANDING, Why the removal delay is long, and WHAT THIS GUARANTEES: one guardian vetoes rescue targets; two guardians or the admin declare; what a rogue guardian can still do (veto every rescue target, so rescues wait until it is removed; cast single votes, which do nothing alone).
  - The `ReserveVault` header's "one stolen key can neither move nor freeze": it holds for owner 0 only. A stamped key can cancel until the admin declares it (EVM:I-3).
  - The guarantee must match the Global Constraints wording.
- [ ] **Step 4: Run and commit.** Run the registry, vault, factory and deploy suites, then the full `npx hardhat test`. All must pass. Commit.

---

### Task 2: EVM payout float timelock and deploy scripts (private blockchain)

**Files:** modify `contracts/origin/RedemptionPayout.sol`, `scripts/lib/custody-v2.ts`, `scripts/deploy-custody-v2.ts`. Delete `scripts/deploy-reserves-sepolia.ts` and any `package.json` script or test that runs it. If a doc in this repo names it, add a line that the v1 rehearsal runs it from commit `3d6a82d`. Tests: `test/RedemptionPayout.test.ts`, `test/CustodyV2Deploy.test.ts`.

**Interfaces — consumes:** `VaultRegistry.delay()` (existing public immutable).

**Interfaces — produces:**
- `IPayoutGuard` gains `function delay() external view returns (uint64)`.
- Once the guard is set (`address(guard) != 0`):
  - `grantRole` and `revokeRole` revert `RoleChangeIsDelayed()`.
  - The admin calls `scheduleRoleChange(bytes32 role, address account, bool grant)`, which records `roleChangeAt[keccak256(abi.encode(role, account, grant))] = now + guard.delay()` and emits `RoleChangeScheduled`. `applyRoleChange(role, account, grant)`, admin only, works once due and clears the record. Before then it reverts `RoleChangeNotDue()`.
  - `renounceRole` is unchanged.
- `setMaxPayout(value)`:
  - A value at or below the current `maxPayout` applies at once.
  - A raise needs `scheduleMaxPayout(value)` (admin; `maxPayoutPending = value`, `maxPayoutAt = now + guard.delay()`, emits `MaxPayoutScheduled`). `setMaxPayout(value)` with that same value applies it once due. Otherwise it reverts `MaxPayoutRaiseNotDue()`.
  - Without a guard, it behaves as today.
- `drain` emits `Drained(to, amount)` (COV:O-04).
- `pause`/`unpause` are unchanged.
- `deployCustodyV2`:
  - Make every payout role grant (PAYER to the operator, PAUSER to each guardian, ADMIN to the admin) before `payout.setGuard`. Move `setGuard` to just before the renounces. Renounces still work.
  - Refuse a guardian equal to the admin (`"a guardian must not be the admin"`, EVM:L-1).
  - Refuse `vaultDelay` that is not a positive safe integer.
- `deploy-custody-v2.ts`:
  - Refuse `VAULT_DELAY_SECS` that is set but empty or not a positive integer.
  - Refuse a value below 86400 on any chain unless `RAILS_ALLOW_SHORT_DELAYS` is exactly `"1"` and the chain is a test chain. This mirrors the guardian-removal opt-in already there and the deal-engine's `delay.ts` (EVM:L-2, COV:R-03).

- [ ] **Step 1: Failing tests.**
  - Payout cases:
    1. With the guard set, `grantRole(PAYER)` reverts `RoleChangeIsDelayed`.
    2. A scheduled grant applies only after `delay` and emits `RoleChangeScheduled`.
    3. A revocation of a guardian's PAUSER is also delayed.
    4. A cap raise is refused until scheduled and due; a cap cut applies at once.
    5. `drain` emits `Drained`.
    6. Invert PoC F2: the admin's one-batch take (revoke PAUSER, grant PAYER, raise cap, pay) now reverts.
    7. Over the delay, two guardians declaring the payout compromised make `payout` revert `DeclaredCompromised` even after the admin's schedules fall due.
  - Deploy cases:
    1. `guardians: [admin, g]` refused.
    2. After `deployCustodyV2`, the operator holds PAYER, the guardians hold PAUSER, the admin holds ADMIN on the payout, the deployer holds nothing, and the guard is set.
  - Extract the script's env parsing into a tested function if it is not testable as written.
  - Run, and expect FAIL.
- [ ] **Step 2: Implement.** Update the payout header comment: the float is not reserves, it is exposed to the payer key, and admin powers over it wait one delay, so two guardians can declare it in time.
- [ ] **Step 3: Check for other callers.** Grep both repos for other callers of `payout.grantRole`, `revokeRole` or `setMaxPayout` on a guarded payout: SettlX `services/deal-engine/src/rails/reserves/migrate-custody-v2.ts`, scripts, e2e. Adapt any that run against a v2 payout. Legacy payouts have no guard and are unaffected. Record what you found in the report.
- [ ] **Step 4: Run and commit.** Run the full `npx hardhat test`, then commit.

---

### Task 3: Soroban registry and vault: the same guardian split (SettlX-rc)

**Files:** modify `contracts/vault-registry/src/lib.rs` (+ `test.rs`) and `contracts/reserve-vault/src/lib.rs` (+ `test.rs`). Update the client trait at `reserve-vault/src/lib.rs:~10` as needed. Also any deal-engine Soroban binding that calls `declare_compromised` (grep `declare_compromised` in `services/`). Its signature is unchanged, but tests that expected one guardian to suffice must use two.

**Interfaces — produces (mirror Task 1):**
- `veto_rescue_target(env, by: Address, who: Address)`:
  - `by.require_auth()`; `by` is a guardian or the admin.
  - `who` must be registry-built (`Key::FromRegistry(who)`), otherwise panic `"not a vault"`. Only registry-built vaults can be rescue targets, so a rogue guardian cannot pre-veto future addresses. Vetoes on existing vaults outlive the guardian's removal; a rescue then goes to a newly built vault. (Task 1 review ruling, mirrored from EVM `factoryBuilt`.)
  - Sets `Key::Vetoed(who)` (a new persistent flag, bumped like the others).
  - Panics `"already vetoed"` if already set.
  - Publishes `("veto", who) -> by`.
  - `is_rescue_vetoed(env, who) -> bool`.
- `declare_compromised(env, by, who)`:
  - The admin: effective at once, as today.
  - A guardian on a stamped key: panic, as today.
  - A guardian otherwise: a vote in `Key::CompromiseVote(who)` holding the first voter's address and the time it was cast. Same rules as EVM: a vote from a voter who left the role does not count, a vote older than one `delay` does not count (it is replaced), and a second distinct current guardian makes a live vote effective.
  - Publishes `("cmp_vote", who) -> by` on a vote and `("compromis", who) -> by` when effective.
  - Panics `"already voted"` and `"already compromised"`.
- `reserve-vault`: `rescue` and `admin_rescue` refuse a vetoed target (`panic!("rescue target vetoed")`), at queue time and at `execute` for a rescue. `propose` and `execute` of normal transfers ignore the veto.
- The constructor panics above `MAX_GUARDIAN_REMOVAL_DELAY`.
- Removal lapse:
  - `finalize_guardian_removal` panics `"removal lapsed"` once `now >= due + GUARDIAN_REMOVAL_WINDOW`.
  - `expire_guardian_removal(env, who)` (anyone) removes a lapsed schedule and publishes `("grd_lapse", who) -> ()`.
  - `remove_guardian` may schedule again after a lapse. It still panics `"removal already scheduled"` while one is live.

- [ ] **Step 1: Failing tests.**
  - Invert the PoCs `poc/settlx/contracts/vault-registry/src/poc_rr2.rs`:
    - the rogue-guardian freeze now leaves every `propose` working;
    - the stale removal lapses;
    - an unbounded delay is refused at construction.
  - Add the same cases as Task 1 Step 1, items 1-6 and 10-11, in Soroban terms.
  - Run, and expect FAIL.
- [ ] **Step 2: Implement.** Update the module doc comments (the registry's header block and the vault's) to the Global Constraints wording.
- [ ] **Step 3: Run and commit.** Rebuild the release wasm, then run `cargo test --workspace --lib` from `contracts/`; everything must pass. Run the deal-engine jest suites that touch Soroban custody (`npx jest src/rails/reserves`). Commit.

---

### Task 4: Co-signer and monitor (SettlX-rc `services/cosigner`)

**Files:** modify `src/server.ts`, `src/monitor.ts`, `src/audit.ts`, `src/config.ts`, `src/main.ts`, the EVM and Stellar fact readers (`src/evm.ts`, the Stellar equivalent) and their tests. Add the new events' ABI fragments wherever the monitor keeps the registry and payout ABIs.

**Interfaces — consumes:** the event names in Global Constraints (Tasks 1-3).

- [ ] **Step 1: Failing tests.** Start from the PoCs in `poc/settlx/services/cosigner/src/poc-rr2.test.ts`, inverted, plus one test per fix below.
- [ ] **Step 2: Hot ceiling read order (CS:M1).**
  - On both networks, read the settlement state of the pending refills *before* the facts that include `hotBalance`. A refill that executes between the two reads is then counted twice, which is the safe side.
  - Comment why the order matters.
  - The test is the PoC "a refill executed between the balance read …", now refused.
- [ ] **Step 3: Stale head (CS:M2).**
  - A watch is unhealthy when the chain head has not advanced, or the head's own time is older than `MONITOR_MAX_HEAD_AGE_SECS` (default 600), compared with the wall clock. On EVM that is the block `timestamp` of `latest`; on Stellar, `latestLedgerCloseTime` from `getEvents` or `getLatestLedger`.
  - An unhealthy watch pages "stalled" once, with the head age, and blocks the heartbeat, as other stalls do. The guardian watch-only mode gets it too.
  - The test is the PoC "an RPC whose head never moves": a page and no heartbeat.
- [ ] **Step 4: Over-full log ranges (CS:M3).**
  - When `getLogs` fails with a too-many-results or response-too-large error, bisect the block range down to single blocks. Recognise the error by message: `query returned more than`, `response size`, `too large`, `limit exceeded`, `-32005`.
  - Query the vault topics with an `address` filter of the known vault addresses (the factory's `VaultCreated` list, in batches of at most 100) instead of no filter. The serial `factoryBuilt` read for unknown emitters then goes away.
  - Tests:
    - the PoC "one over-full block range" now advances past the range;
    - a junk emitter's `Proposed` log is not fetched.
- [ ] **Step 5: Bounded refusal log (CS:M4).**
  - Refusals are aggregated: at most one line per (network, reason) per minute. That line carries `count`, and a suppressed refusal is still counted in the next line.
  - `open` reads the file as a stream, line by line, so the whole file never becomes one string. In-memory state keeps only what the policy needs: signed entries within the 24 h window, and open refills.
  - `append` checks the byte count `writeSync` returns and throws on a short write before handing out a signature (CS info item).
  - Test: 10,000 refused requests write at most a handful of lines.
- [ ] **Step 6: Decimals (CS:L3).** At start, read `decimals()` of the ERC-20 and `decimals` of the Stellar SAC. Refuse to start when either differs from `SEPOLIA_DECIMALS` or `STELLAR_DECIMALS`. Test with a fake reader.
- [ ] **Step 7: New events page.**
  - EVM: `RescueTargetVetoed`, `CompromiseVoted` and `GuardianRemovalLapsed` page urgently, as `Compromised` does. Payout `RoleChangeScheduled`, `MaxPayoutScheduled` and `Drained` page urgently.
  - Soroban: `veto`, `cmp_vote` and `grd_lapse` page urgently.
  - Add one test per event, and update the "unrecognised event" test if it listed them.
- [ ] **Step 8: Run and commit.** `npx jest` and `npx tsc --noEmit` must be green. Commit, in one or more commits, one per fix.

---

### Task 5: Deal-engine reserve runner and `custody:check` (SettlX-rc `services/deal-engine`)

**Files:**
- `src/rails/reserves/{runner,plan,index,sepolia-vaults,stellar-vaults,custody-check,migrate-custody-v2}.ts` and their tests;
- `src/rails/runtime.ts`;
- the `POST /v1/rails/reserves/:network/rotate` handler in `src/server.ts` (~5410);
- the rail vault repository functions (`addRailVault`, `setVaultStatus`) in `src/deal.repository.ts`.

- [ ] **Step 1: Failing tests.** Start from the PoCs `poc/settlx/services/deal-engine/src/rails/reserves/poc-rr2-runner.test.ts` (A-E) and `poc-rr2-custody-check.test.ts`, inverted.
- [ ] **Step 2: One pass at a time (DE:M-3).**
  - `reservesPass` takes a Postgres session advisory lock, keyed per network, for the whole pass, using `pg_try_advisory_lock`. When the lock is held, the background tick skips. The rotate endpoint answers `409 { code: 'RESERVES_PASS_RUNNING' }`.
  - Release the lock in `finally`, on the same connection.
  - Add the code to the error-code coverage test if the repo has one for `code`s.
  - Test: two concurrent `reservesTick` calls plan each move once.
- [ ] **Step 3: Stuck confirmed moves (DE:M-1, I-2).**
  - When `execute` of a confirmed PROPOSED move reverts for a cause that cannot clear, the runner cancels it on chain with owner 0 (EVM `cancel(id, sig)`, Soroban `cancel(owner, id)`), and the move becomes `CANCELLED` with the cause in `error`.
  - Causes that cannot clear:
    - the destination is declared compromised, or no longer a destination;
    - the source balance is below the amount, and nothing is pending into the source.
  - When owner 0 is declared, it cannot cancel: the move stays PROPOSED and is logged `reserve move stuck: <id> <cause>` at most once per hour per move.
  - CANCELLED moves no longer count in `pendingOut`, `pendingIn` or `refillsPending`.
  - A move the engine itself cancelled is never relabelled EXECUTED by the "already spent" path.
  - Test: PoC C. The old refill is cancelled and a refill to the new payout is planned.
- [ ] **Step 4: Retire only an empty, quiet vault (DE:M-2).** `plan.ts` retires a ROTATING vault only when `free === 0n && pendingOut === 0n && pendingIn === 0n`. Test: PoC B, no `retire R`.
- [ ] **Step 5: Declared co-signer or cold key (DE:M-4, L-2).**
  - `VaultState` gains `owner1Declared` and `owner2Declared`, read from the registry on both chains.
  - A vault with either declared:
    - is never a refill source or a sweep or park target;
    - counts as rotation due, exactly like a delisted vault.
  - Tests:
    - PoC D: refills come from NEW and no sweep goes to OLD;
    - a vault with a declared cold key gets a replacement planned.
- [ ] **Step 6: Atomic rotation start (DE:L-1).** `addRailVault` takes an optional `replaces` and sets that vault ROTATING inside the same transaction. The runner uses it. Test: PoC E. A failure leaves neither write, and the next pass plans the replacement again.
- [ ] **Step 7: No key in errors (DE:L-3).** In `sepolia-vaults.ts`, build the owner-0 wallet outside the try that maps to `notSent`. A key that fails to parse throws `owner-0 key for vault <id> does not parse` with no key material. Do the same check for any Stellar keypair parse. Test: a non-hex key with a newline yields that message, and the stored `error` does not contain the key.
- [ ] **Step 8: `custody:check` really sees a Safe (DE:M-5).** For the EVM admin, in addition to today's checks:
  1. The runtime code is a Safe proxy: at most 200 bytes, and it contains the `masterCopy()` selector `a619486e` and a `DELEGATECALL` (`f4`).
  2. Storage slot 0 (the singleton) is one of the known Safe singletons, from the `CUSTODY_SAFE_SINGLETONS` env (comma-separated), defaulting to:
     - `0x41675C099F32341bf84BFc5382aF534df5C7461a` (Safe 1.4.1);
     - `0x29fcB43b46531BcA003ddC8FCB67FFE91900C762` (SafeL2 1.4.1);
     - `0xd9Db270c1B5E3Bd161E8c8503c55cEABeE709552` (Safe 1.3.0);
     - `0x3E5c63644E683549055b9Be8653de26E0B4CD36E` (SafeL2 1.3.0);
     - `0x69f4D1788e39c87893C980c06EdF4b7f686e2938` (Safe 1.3.0 eip155);
     - `0xfb1bffC9d739B8D520DaF37dF666da4C687191EA` (SafeL2 1.3.0 eip155).
  3. That singleton has code.
  4. The guard slot `keccak256("guard_manager.guard.address")` is zero.
  5. The fallback-handler slot `keccak256("fallback_manager.handler.address")` is zero or one of `CUSTODY_SAFE_FALLBACK_HANDLERS`, defaulting to:
     - `0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99`;
     - `0xf48f2B2d2a534e402487b3ee7C18c33Aec0Fe5e4`;
     - `0x017062a1dE2FE6b99BE3d9d37841FeD19F573804`.

  Each failure is a finding with words, not a crash. Update the fixture: its `0x6080604052` "Safe" code must become a realistic proxy runtime with a singleton in slot 0. Test: the PoC (arbitrary contract code) is now a finding.
- [ ] **Step 9: Previous legacy payout (COV:R-08).**
  - A new optional `RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS` is handled by `migrate-custody-v2` exactly as `RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS` is (pause, drain to the v2 vault, renounce) and checked by `custody:check`.
  - When either `_PREVIOUS` variable is unset, the migration's warning names the risk in words.
  - Tests mirror the escrow-previous ones.
- [ ] **Step 10: Run and commit.** Run the full `npx jest` and `npx tsc --noEmit` from `services/deal-engine`. Commit, one commit per step or per pair of steps.

---

### Task 6: Proposal and runbook (SettlX-rc `docs/`)

**Files:** modify `docs/reserve-custody-proposal.md` and `docs/runbooks/reserve-custody.md`.

- [ ] **Step 1: Correct the eight proposal overclaims (COV, "Overclaims" section).**
  - The status line names only what the code closes:
    - R-02, R-04, O-01 and O-02 closed;
    - O-03 closed by Task 1;
    - R-08 closed by Task 5 once the migration runs;
    - the rest partly closed, each with what remains.
  - The table gains R-08, R-09 and O-03 rows, and O-04's row is rewritten with a real "Before".
  - R-03 states that Sepolia and Stellar testnet are test chains to the contracts, so the 24 h floor there rests on the deploy scripts' opt-in and on `custody:check`.
  - R-01 lists what stays on the host.
  - Decision 1 describes the guardian split.
  - R-04 states the limits: only the rail token, and only the roles of the three known keys.
  - Add a section "Second review (2026-10-31)": each finding id → what changed, or why it is accepted.
- [ ] **Step 2: Runbook.**
  - §0 "What it guarantees / does not": the Global Constraints wording, plus what a rogue guardian can still do:
    - veto every rescue target, so a real rescue waits until it is removed (≤ 14 days + 7-day window);
    - pause the payout and escrow until another guardian or the admin unpauses;
    - cast single votes.
  - Guardian procedures:
    - vote to declare, and reach the second guardian;
    - veto any unplanned rescue target at its announcement (`Announced`, `KeysChanged`, a `FACTORY_ROLE` grant), not only at `RescueProposed` (EVM:I-2);
    - on `RoleChangeScheduled` or `MaxPayoutScheduled` you did not expect, two guardians declare the payout.
  - §4.2 and §4.4: stuck moves are now cancelled by the engine (and when they are not); a declared co-signer or cold key now starts rotation itself, and sweeps and parks avoid those vaults.
  - §5.3: the deploy refuses the admin as a guardian and a short vault delay without the opt-in. `deploy-reserves-sepolia.ts` runs only from `3d6a82d`.
  - §6.2: also `shred -u` `CREDENTIALS.txt` and `.pgpw`, and check `.env.bak-*` under `/home/apps/settlx` and `/home/apps/securex-bridge`.
  - §6.3: what `custody:check` verifies about the Safe now, and what it still can't (owners that are themselves single-key contracts).
  - Remove any sentence the code no longer supports.
- [ ] **Step 3: Commit.**
