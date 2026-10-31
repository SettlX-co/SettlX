# Reserve custody v2: proposal for the SettlX team

Status: **proposal, not merged, not pushed, not deployed.** Nothing has run against Sepolia, Stellar or `usecert-vps`. It answers section 8 of the SecureX Security Audit (rev 2026-10-28-2). In code it closes R-02, R-04, O-01 and O-02, and R-08; R-04 and R-08 only once `custody:migrate` has run, R-08 with both `_PREVIOUS` variables set. R-01, R-03, R-05, R-09, O-03 and O-04 are partly closed: the table says what remains of each, and R-09 is a host matter the runbook covers only in part. O-03 in particular: only a `FACTORY_ROLE` holder lists vaults, but the multisig can grant itself that role and list any address, which pages, waits one delay and must be answered by two guardians declaring it. The team decides what to keep, change or drop.

## Where it is

| Repo | Branch | Range | What |
| --- | --- | --- | --- |
| `private blockchain` | `reserve-custody` | `3d6a82d..729dd26` (24 commits) | Solidity: ReserveVault, VaultRegistry, VaultFactory, DepositEscrow, RedemptionPayout; `scripts/lib/custody-v2.ts` deploy |
| `SettlX` | `reserve-custody` | `5aa364a..89408e9` (91 commits, then the one carrying this update) | Soroban `vault-registry` and `reserve-vault`; `services/cosigner`; deal-engine drivers, custody check, Stellar deploy, migration; `docs/runbooks/reserve-custody.md` |

The plan, with its three amendments, is `docs/superpowers/plans/2026-10-28-reserve-custody.md`. The second fix wave's plan is `docs/superpowers/plans/2026-10-31-reserve-custody-fix-wave-2.md`.

## What it changes

| Audit finding | Before | With this branch | Still open |
| --- | --- | --- | --- |
| R-01 every reserve key on one host | the deal-engine holds all three owner keys of every vault | owners are `[server, co-signer, cold]`; the deal-engine holds owner 0 only; the co-signer signs only what its policy allows (listed, registry-built destinations; per-move, 24 h and hot-ceiling limits); the admin is the multisig and the deployer renounces every role; `custody:check` verifies the admin is a Safe or a classic multisig | the host still holds the Sepolia operator key (CREATOR, SWEEPER and PAYER: `payout` sends the payout float to any address, `maxPayout` at a time), the Stellar sponsor, treasury (the Stellar hot wallet), fee and issuer secrets, and `DATA_ROOT_KEY`, on the shared `apps` user. A host compromise therefore takes the payout float and the Stellar hot wallet, plus refills up to the co-signer's hot ceiling and 24 h limit. That the co-signer runs on its own host and the cold key on hardware are deployment facts nothing verifies. The host's configuration also holds the stamped pair the engine checks every vault against (`RAILS_<NET>_COSIGNER` / `_COLD`, final review I-1): a compromised multisig and a compromised host together can get reserves into vaults stamped with the multisig's keys |
| R-02 Stellar delay not enforced | classic multisig, delay was a pre-signed `minTime` | Soroban vault contract: 2-of-3 propose, delay, one-owner cancel, listed destinations only, all on chain | needs a fresh deploy and the migration, which has never run |
| R-03 short delays | 300 s vaults, 60 s registry | a 24 h floor off test networks in the EVM registry and vault and the Soroban registry; both deploy scripts refuse a vault delay below 24 h unless the chain is a test chain and `RAILS_ALLOW_SHORT_DELAYS=1` (EVM `deploy-custody-v2.ts`, also inside `deployCustodyV2` itself; the deal-engine's `vaultDelaySecs()` for the Stellar deploy); `custody:check` reports a delay under a day | Sepolia (11155111) and Stellar testnet are test chains to the contracts, so on the very chains this deployment uses no on-chain 24 h floor applies: there it rests on the deploy scripts' opt-in and on a `custody:check` run without rehearsal opt-ins. The EVM `VaultFactory` and the Soroban `reserve-vault` have no floor of their own (they refuse only 0) |
| R-04 old Treasury | single deployer key, 1.23 M | the resumable migration proposes the Treasury's rail-token balance into a factory-built v2 vault, then pauses the Treasury and renounces every role the governance, deployer and operator keys hold on it, admin last, each read back; `custody:check` checks it is empty | closed only once `custody:migrate` runs, and it has never run on a network. Only the rail token moves: other tokens are moved by hand first (runbook §5.1). Only the roles of the three keys the script knows are renounced |
| R-05 / O-01 guardians | no guardian role granted; one leaked key could freeze a vault | at least two named guardians per chain, none the deployer, operator, co-signer, cold key or admin; declaring a key, a vault or a destination compromised takes two guardians within one registry delay, or the multisig; one guardian alone vetoes rescue targets; a declared key can neither sign nor cancel; `custody:check` flags `maxPayout` above the hot ceiling | R-05's per-window payout limit is not done (O-04). Nothing can verify that guardians are people or devices off this host. A leaked owner key cancels pending transfers until it is declared: two guardians or the multisig for owner 0, the multisig alone for a stamped key |
| R-08 previous escrow and payout live | escrow `0x96e6…` and payout `0xd016…` unpaused and deployer-administered | `custody:migrate` pauses, empties into a v2 vault and renounces the legacy escrow and payout and the generations before them, named by `RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS` and `RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS`; `custody:check` checks each is paused and free of forbidden roles | closed once the migration runs with both set. Both are optional: unset, the run warns that the generation stays live and what its deployer key can still do. The previous payout is drained by whichever of the migration's keys holds its admin role, and one whose guard is another registry stops the run for a drain by hand |
| R-09 secret sprawl | old keys, `.env.bak-*`, `CREDENTIALS.txt` and `.pgpw` in the home directory | the runbook's cleanup (§6.2) shreds the old and v2 deployer keys, every `.env.bak-*` under `services/deal-engine`, `/home/apps/settlx` and `/home/apps/securex-bridge`, and `CREDENTIALS.txt` and `.pgpw` | a host matter: nothing in code, and nothing checks it was done. `DATA_ROOT_KEY` in a KMS and the shared `apps` user are still owed (below) |
| O-02 Treasury path bypasses the list | the escrow could sweep to the Treasury, which sends anywhere | the escrow's `sweep()` is refused once a registry is set; the v2 escrow names the payout as its treasury; the migration retires the Treasury | `Treasury.sol` is unchanged: closed by retirement, once the migration runs |
| O-03 one hot key, any EOA as a vault (partly closed) | one hot key held every Sepolia role; the registry listed any address as a vault | roles split at deploy, and the deployer renounces all of them; only a `FACTORY_ROLE` holder lists vaults: `announce` and `bootstrap` refuse the Vault kind, and `announceVault` refuses a stamped key; Stellar lists only registry-built vaults; the legacy `deploy-reserves-sepolia.ts`, which left its deployer sole admin, is deleted (the v1 rehearsal runs it from `3d6a82d`) | a `FACTORY_ROLE` holder lists through `announceVault`: the multisig can grant itself that role and list any address as a vault, which the escrow then sweeps into once a sweeper role the multisig schedules applies (one more delay, paged), the payout parks into, and the Safe drains the float into. That pages (`RoleGranted`, then `Announced` with no `VaultCreated`), waits one delay, and two guardians must declare the address in that window. A set-once factory was considered and not taken |
| O-04 payout blast radius | the guard was never set; the cap was per transaction and the admin raised it at once; `drain` emitted nothing | admin and payer are separate keys; the guard is set at deploy, last; with it, every role grant, every revocation of a pauser or an admin and every cap raise is scheduled, paged and applies one registry delay later, and lapses if not applied within 7 days; revoking a payer or a funder and cutting the cap stay instant; `drain` emits `Drained`; the monitor pages every schedule and each float transfer above `PAYOUT_ALERT_ABOVE` | no per-window limit: a stolen payer key still empties the float `maxPayout` at a time. A compromised admin takes the float after one delay unless two guardians declare the payout, or the address it would drain the float to (a payout address it announces, or a vault it lists). `payout()` still works without a guard, as on legacy payouts |

## Decisions taken during the work (approved 2026-10-28; decision 1 revised and decision 4 added by the second fix wave's plan, 2026-10-31)

1. **Declaring takes two guardians; one guardian vetoes rescue targets.** Declaring an address compromised delists it for good, so it takes two guardians, the second within one registry delay of the first, or the multisig alone. One guardian alone only votes, and its vote expires after one delay. What one guardian does alone is veto a rescue target: only a vault the factory or the registry built, and the veto stops rescues into it, never ordinary transfers. Only the multisig declares the shared co-signer and cold keys. Before the second review one guardian could declare anything but the stamped keys, and so freeze every vault, the payout and each replacement during its announcement, for the whole guardian-removal delay (EVM:H-1, CS:H1).
2. **Stranded-vault rescue.** A vault left with fewer than two healthy owners lets one healthy owner move its balance, after the delay, into another healthy, registry-built vault that no guardian has vetoed.
3. **Multisig fallback.** A vault with no healthy owner can be rescued by the multisig, with the co-signature of a guardian who has held the role for a full delay. Removing a guardian takes the guardian-removal delay (14 days, decided 2026-10-29, open item 2; at most 365 days on every chain; a scheduled removal lapses if it is not carried out within 7 days of falling due), and a protected key can never shield a vault or a guardian.
4. **The admin's power over the payout float waits one registry delay.** The float is not reserves, but the multisig must not take it in one batch: role grants, pauser and admin revocations and cap raises on a guarded payout are scheduled and paged first, so two guardians can declare the payout in time.

## Verified

- Test runs on 2026-10-31, after the final review's fixes and the escrow's delayed roles, all passing:

  | Suite | Result |
  | --- | --- |
  | Hardhat, private blockchain (`npx hardhat test`) | 573 passing, 3 pending |
  | Soroban `cargo test --workspace --lib` | reserve-vault 65, vault-registry 117, escrow 33 (the registry tests include an end-to-end run with the real vault wasm) |
  | Co-signer jest | 227 passing; `tsc --noEmit` clean |
  | Deal-engine jest | 1067 passing (58 suites); `tsc --noEmit` clean |
- Every task of both fix waves had an independent spec and quality review, and every fix round a scoped re-review or a check by the controller. The security properties were mutation-checked in several components.
- A final cross-component review (before the first fix wave's last round) confirmed agreement on ABIs, EIP-712 types, transfer ids, argument orders, event names and units. It found no path by which one machine or one stolen key can take vault reserves. The second review (2026-10-31, below) found none either; it found the freezes, the float path and the tooling gaps this update answers. The deal-engine's copied ABIs were compared with the private blockchain artifacts at `c7790d3` and are identical; the `VaultRegistry` copy was refreshed at `de312c2` (the `IsAdmin` error), and the other three are unchanged; at `e6c7f6a` all four are again identical to the artifacts (the payout's ABI did not change when its role schedule moved into `DelayedRoles`). No `DepositEscrow` ABI is copied: the deal-engine reads the escrow through a few inline views, which did not change.

## Not verified

- No live run of anything: deploys, migration, `custody:check`, the co-signer on a host, the monitor against real RPC paging.
- No integration test across components on a real network.
- `custody:sign` and `custody:sign:host` have never run against a network.
- The heartbeat (dead-man check) and a watch-only monitor have never run.
- The re-broadcast of a co-signed Sepolia move, `RAILS_TX_WAIT_MS`, the operator's nonce reset, the engine's on-chain cancel of a stuck move and the reserves pass lock are tested only against fakes.
- The `custody:check` Safe proxy comparison was run once, read-only, against the canonical factories on Sepolia by the Task 5 re-reviewer; its tests use mocks.

## Open items from the final review

All five are done. Each entry says what was built and where it stops.

1. **Done: a guardian action no longer stalls refills or leaks co-signer headroom.**
   - The co-signer refuses a REFILL or SPREAD out of a vault whose owner 0 (the server key) is declared (by two guardians or the admin), before any limit is counted (fact `sourceServerHealthy`). A ROTATION out of it stays possible: that is the co-signer + cold-key rescue.
   - The deal-engine reads owner 0's state, and the vault's listing, before it plans. A vault whose owner 0 is declared or unread gets nothing planned out of or into it, and an unread one never opens a new vault. A vault the registry no longer lists (declared itself, or removed) is never a refill source and takes nothing in; an ACTIVE one gets a replacement at once and the engine drains it by ROTATION, then retires it. Since the second review, a vault whose co-signer key or cold key is declared is treated the same way, and a confirmed move that can never execute is cancelled by the engine with owner 0 (runbook §9.14).
   - A co-signed Sepolia move that failed to broadcast is kept with its co-signature and re-broadcast, never written off, unless it can never land (owner 0 or 1 declared, destination declared or delisted); every send waits at most `RAILS_TX_WAIT_MS` for its receipt.
   - Limits: a REFILL co-signed before a declaration stays counted against the hot ceiling until its id is spent or the cold-key ceremony uses it (runbook §9.4). Stellar is unaffected, because its authorisations expire within about 10 minutes. A co-signed move failing for a permanent cause the engine does not recognise (for example a corrupt stored co-signature) is re-broadcast every pass until someone acts (§9.4).
2. **Done: the guardian guarantee is now stated as it holds.** No single key, machine or guardian can take vault reserves, and no single guardian can freeze routine reserve movement; a stolen stamped key can cancel pending transfers until the admin declares it. While one honest guardian holds the role and watches, a compromised admin multisig cannot rescue a vault into a target of its choosing for at least the guardian-removal delay. The payout float (at most the hot ceiling) is not reserves: the host's payer key can spend it, and a compromised admin can take it after one registry delay unless two guardians declare the payout, or the address it would drain the float to (a payout address it announces, or a vault it lists), compromised in that window. Past that window a compromised multisig is not contained.
   - **The residual, two parties (final review I-1).** The multisig sets the stamped pair at once (`setKeys` / `set_keys`), and every vault built after carries it: with two keys it holds, an ordinary 2-of-3 transfer empties such a vault after the vault delay, and a veto, which only stops rescues, does not stop that. The deal-engine is the defence: it opens no vault while the factory or registry stamps a pair other than its own configured one, and never sweeps, parks or drains into, nor refills out of, a vault whose owner 1 and owner 2 are not that pair. So a compromised multisig alone cannot get vault reserves into such a vault through the engine; a compromised multisig **and** a compromised deal-engine (its host or its configuration) still can. That is two parties. A compromised multisig can no longer take escrow deposits unseen: every escrow role change waits one registry delay and is paged. In that window one guardian pauses deposits, which bounds what it can reach to what arrived before the pause (the deal-engine meanwhile sweeps what it can into SettlX's own vaults, unless the multisig has delisted them), and two guardians declaring the address it listed stop it entirely. Past the delay, a pauser grant it scheduled alongside lets it unpause, so from then on only the declaration holds. The multisig can delist the engine's vaults at once (`remove`, or `removeVault` through a `FACTORY_ROLE` it grants itself), so deposits pool in the escrow: against that only the pause bounds the loss, and only the declaration stops it. (Narrowed, not closed, in private blockchain `e6c7f6a`..`7009da8`, after the final re-review found the escrow a one-party residual: once its registry is set, every escrow role grant and every revocation, the sweeper's included, goes through the payout's one-delay schedule. What remains is one party bounded by one guardian's pause: deposits that pool after the multisig delists the engine's vaults and before that pause, unless two guardians declare its address.) The answer is the page: on an unplanned `KeysChanged` / `keys`, stop the deal-engine and two guardians declare every vault built since and every address announced since (runbook §0, §8).
   - Choice taken 2026-10-29: a guardian-removal delay much longer than the transfer delay. A guardian keeps its veto (vetoing a rescue target) until its removal is final, and the admin's fastest path to a rescue is one delay for a planted guardian's seniority plus one for the rescue. It is time, not a cryptographic guarantee.
   - Both registries fix the guardian-removal delay at deployment and refuse less than three transfer delays on every network, less than seven days off a test network, and more than 365 days anywhere. The live chains (Sepolia, Stellar testnet) are test chains to the contracts, so on them the on-chain floor is only three transfer delays. The 14 days there rest on three things off the chain: both deploy scripts default to 14 days (1209600 s); `GUARDIAN_REMOVAL_DELAY_SECS` may lower it on a test network only, and below 14 days only with `RAILS_ALLOW_SHORT_DELAYS=1`, exactly, on both deploys; and `custody:check` reports a delay under 14 days on any run that is not a rehearsal. The vault delay's 24 h has the same shape (R-03 above).
   - Tests on both chains play the attack: the admin schedules the only honest guardian's removal and plants its own guardian at once; once the planted one is senior the admin proposes a rescue; the honest guardian, still in its role, vetoes the target and the rescue cannot execute, then or later. The second review showed the admin can also wait and propose minutes before the removal is final: so guardians veto any unplanned vault at its announcement, and the veto outlives them (runbook §4.2).
   - The NatSpec, the Soroban doc comments and the runbook carry the same wording.
   - The Soroban registry must be deployed fresh: its `Config` layout changed, and since the second fix wave both chains' custody contracts must be deployed again in full (runbook §5).
3. **Done: the monitor watches the payout and the escrow, and cannot die silently.**
   - It pages the payout's and the escrow's role changes, `MaxPayoutSet`, pauses, their one-time wiring events, and every float transfer out of the payout above `PAYOUT_ALERT_ABOVE`. At start it checks that threshold against the net leg of a max payout and pages URGENT if it would miss one. Since the second fix wave it also pages the payout's schedules, cancellations and `Drained`, and the registry's votes, vetoes and removal lapses; since the escrow's role changes wait a delay, the escrow's schedules and cancellations too, the schedule with what to do.
   - It pings an external dead-man check (`HEARTBEAT_URL`) after every complete healthy pass and refuses to start without one. A guardian can run the same monitor watch-only (`COSIGNER_WATCH_ONLY=1`) on their own machine, with their own webhook, heartbeat and RPC. Since the second fix wave a frozen or stale chain head stalls the watch and stops the heartbeat.
   - Limits: the Stellar treasury account (payments, signers, thresholds) and the admin's own configuration (Safe owners, threshold, modules, guard; the Stellar admin account's `set_options`) are not watched; `custody:check` catches the latter only when someone runs it. A guardian's watcher cannot attribute proposals: it pages every one as "co-signature not checked". Each RPC must be a single node, not a load-balanced endpoint (runbook §2.1).
4. **Done: moves out of a delisted vault, co-signer rotation, and the manual signing tool.**
   - The co-signer signs a ROTATION out of a vault the registry built and no longer lists, under every destination rule. With `SEPOLIA_NEXT_COSIGNER` / `STELLAR_NEXT_COSIGNER` set, it also signs a ROTATION into a vault its successor co-owns, so a planned replacement drains through the ordinary rotation (runbook §4.9). It refuses a rotation or spread into a vault whose owner 1 or owner 2 is declared.
   - `custody:sign` builds a vault's exact proposal (EIP-712 on EVM; the Soroban call and each signer's authorisation entry on Stellar), signs it from a key file or hands it to a hardware wallet, and combines the signatures into Etherscan calldata or a Stellar Lab envelope. It never sends anything. `custody:sign:host` signs as owner 0, or asks the co-signer, on the deal-engine host.
   - Limits: the tooling has never run on a network, and the Stellar ceremony (co-signer and cold key inside 120 ledgers) is unrehearsed. A co-signer signature for a manual move goes through the deal-engine host, because the co-signer accepts only requests carrying that host's HMAC.
5. **Done: `custody:check` verifies the admin really is a multisig.**
   - Sepolia: `CUSTODY_ADMIN` has code that is not an EIP-7702 delegation, and that code is, byte for byte, the proxy a canonical Safe proxy factory deploys for the singleton in its slot 0 (`CUSTODY_SAFE_PROXY_FACTORIES`; by default SafeProxyFactory 1.4.1 and GnosisSafeProxyFactory 1.3.0 and 1.3.0 eip155). That singleton is a known Safe singleton with code (`CUSTODY_SAFE_SINGLETONS`), no guard is set, and the fallback handler is unset or known (`CUSTODY_SAFE_FALLBACK_HANDLERS`). Then a threshold of at least `CUSTODY_MIN_SAFE_THRESHOLD` (default 2), at least threshold + 1 owners, and no module enabled.
   - Stellar: the registry's admin is a classic account with only ed25519 key signers, a medium threshold no single signer reaches alone, which the signers reach together even without the heaviest of them, and a high threshold not below the medium one.
   - Neither may have a platform key as owner or signer: the operator keys, the co-signer, the cold key, every live vault's owner 1 and owner 2, every server key, and on Sepolia each forbidden address.
   - Limits: the singleton's code hash is not compared (a listed singleton address is taken as the canonical deployment). An owner that is itself a contract, such as a nested 1-of-1 Safe, counts as one owner: check the owners by hand (runbook §6.3). A Safe from an unlisted factory or version fails until the variables name it. The Stellar admin should be 2-of-3 (three weight-1 signers); a 2-of-2 is a finding.

**Blocks live use**

- The rehearsal gate in runbook §5.0: a testnet migration of one disposable legacy vault per chain, then `custody:check`. Budget about a week.
- In the same gate, rehearse the `custody:sign` flows (EVM and Stellar, the Stellar one inside its 120-ledger window), an owner rescue, the dead-man check and a guardian's watch-only watcher, a two-guardian declaration and a veto, and force one re-broadcast (§5.0 step 7).
- A full deploy of the custody contracts on both chains from the reviewed commits: a registry from before the second fix wave has no veto or vote, and the vaults the current code builds call `rescueVetoed`.
- Done: `private blockchain/hardhat.config.ts` has a `sepolia` network, defined only when `SEPOLIA_RPC_URL` is set, with the deployer key read from `SEPOLIA_DEPLOYER_KEY` in the environment, never from a file in the repo. `hardhat verify` needs an Etherscan API key in `ETHERSCAN_API_KEY` at deploy time.
- Verify the Stellar RPC event paging (`getEvents` short pages) and that it returns `closeTime`. The co-signer now checks both tokens' decimals at start.
- Move non-rail tokens and the v1 FeeVault by hand (runbook §5.1).

**Accepted follow-ups**

- A watch on the Sepolia admin Safe (`SEPOLIA_ADMIN`: owner, threshold, module and guard changes).
- A watch on the Stellar treasury account's payments and signers.
- A comparison of the admin Safe's singleton code hash with the canonical deployment (its address and the proxy's code are checked now).
- A `tx.wait()` timeout in `migrate-custody-v2.ts`, as the drivers have.
- `custody:sign:host`'s `main()` opens the deal repository for the `cosigner` subcommand too, which needs no database.
- Those of the second review listed as accepted below.

The full triage (about 70 smaller items, each classed follow-up or accept) is in the final review notes and can be handed over on request.

## Second review (2026-10-31)

A second adversarial review of both branches (four reports: EVM contracts, co-signer and Soroban, deal-engine, audit coverage) found 1 High finding on each chain, Mediums and Lows, and eight overclaims in this proposal. Each is answered below, by what changed or by why it is accepted. Ids: `EVM:` the EVM report, `CS:` co-signer and Soroban, `DE:` deal-engine, `COV:` audit coverage. Fixes in private blockchain `6287d0c..c7790d3` and SettlX `1edf705..a416ecc`.

**EVM contracts**

| Id | Finding | Answer |
| --- | --- | --- |
| EVM:H-1 | one rogue guardian freezes every vault and the payout for the whole guardian-removal delay | Fixed: declaring takes two guardians within one delay, or the admin; one guardian only votes, and vetoes factory-built rescue targets (Decision 1). One rogue guardian can still veto every vault, which delays a real rescue until its removal, and pause the payout and escrow (runbook §0) |
| EVM:M-1 | the multisig takes the whole payout float in one batch | Fixed: on a guarded payout, role grants, pauser and admin revocations and cap raises wait one registry delay, paged, and lapse after 7 days; the guarantee now says the float is not reserves and is taken after one delay unless two guardians declare the payout or the address it would drain the float to (a payout address it announces, or a vault it lists) |
| EVM:L-1 | the deploy accepts the admin as a guardian | Fixed: `deployCustodyV2` refuses it, in any letter case |
| EVM:L-2 | a vault delay below 24 h on Sepolia without the opt-in | Fixed: `VAULT_DELAY_SECS` must be a positive whole number, and below 24 h needs a test chain and `RAILS_ALLOW_SHORT_DELAYS=1`, in the script and in `deployCustodyV2` |
| EVM:L-3 | no ceiling on the guardian-removal delay | Fixed: both registries refuse more than 365 days |
| EVM:L-4 | `deploy-reserves-sepolia.ts` leaves its deployer sole admin | Fixed: deleted; the v1 rehearsal runs it from `3d6a82d` |
| EVM:I-1 | a stamped key and a factory vault can overlap | Fixed: `announceVault` refuses a protected key |
| EVM:I-2 | guardians must veto at the announcement, not at the rescue | Fixed in the guidance: the registry header and runbook §4.2 and §8 say to veto any unplanned vault at its announcement; the veto outlives the guardian |
| EVM:I-3 | a stamped key alone cancels every pending transfer | Accepted and stated: in the guarantee, the vault header and runbook §0 and §4.4. The multisig declares it |
| EVM:I-4 | an AdminRescue co-signature has no deadline | Accepted: runbook §4.3 says to sign only for an agreed rescue submitted at once |
| EVM:I-5 | the test-chain floor depends on deployed bytecode | Accepted: `custody:check` does not compare the registry's runtime bytecode with the artifact; a follow-up |
| EVM:I-6 | the `securex` devnet falls back to Besu's public key | Not addressed (audit N-01) |

**Co-signer and Soroban**

| Id | Finding | Answer |
| --- | --- | --- |
| CS:H1 | the same freeze on Stellar | Fixed as EVM:H-1: `declare_compromised` votes (`cmp_vote`), `veto_rescue_target` for registry-built vaults, refused in `rescue` and `admin_rescue` when queued and at `execute` |
| CS:M1 | the hot ceiling can be passed by a refill that executes between two reads | Fixed: pending refills are read before the hot balance, so a refill landing in between is counted twice, never zero times. A load-balanced RPC can still defeat it: the runbook requires single nodes |
| CS:M2 | a frozen RPC keeps the watch green | Fixed: a head older than `MONITOR_MAX_HEAD_AGE_SECS` (default 600) by its own time, or not advanced for that long, stalls the watch, pages and stops the heartbeat, on both chains and on watch-only monitors |
| CS:M3 | one over-full block range blinds the EVM watch | Fixed: a too-full `getLogs` range is split down to single blocks; vault logs are read by address from the known vaults (`<audit>.sepolia-vaults`), so junk emitters are never fetched; a block that still cannot be read stalls the watch just before it. On Stellar a junk emitter still costs one read each (no over-full failure there) |
| CS:M4 | refused requests grow the audit log without bound | Fixed: refusals are aggregated to one line per network and reason per minute, with a count, and the log is read line by line. Signed lines still grow under a compromised deal-engine host: accepted, runbook §9.5 |
| CS:L1 | a scheduled guardian removal stays armed for ever | Fixed: it lapses 7 days after it falls due (`expireGuardianRemoval` / `expire_guardian_removal`) |
| CS:L2 | two guardians can pin refill headroom by front-running | Accepted and documented (runbook §9.3); it now needs two guardians. An owner-signed "void id" on the EVM vault is a possible follow-up |
| CS:L3 | token decimals are never checked | Fixed: the co-signer reads both tokens' decimals at start and refuses a mismatch |
| CS:I1 | no ceiling on the Soroban guardian-removal delay | Fixed: 365 days, as EVM:L-3 |
| CS:I2 | TTL is extended only on write | Accepted (liveness only); the veto flag is added to the runbook's quarterly TTL list (§4.6) |
| CS (info) | a short write is not detected | Fixed: `append` checks the bytes written and poisons the log before handing out a signature |

**Deal-engine**

| Id | Finding | Answer |
| --- | --- | --- |
| DE:M-1 | a confirmed move that can never execute stays PROPOSED and keeps counting | Fixed: the engine cancels it on chain with owner 0 and records it CANCELLED. With owner 0 declared it cannot: `reserve move stuck` is logged hourly and the cold key cancels (runbook §9.14) |
| DE:M-2 | a ROTATING vault is retired with a drain still coming in | Fixed: retired only when empty with nothing pending out or in |
| DE:M-3 | two reserve passes can run at once | Fixed: a Postgres advisory lock per rail; the tick skips, and "rotate now" answers 409 `RESERVES_PASS_RUNNING`. A hung pass holds the lock until it ends (runbook §9.15) |
| DE:M-4 | the planner ignores a declared co-signer key | Fixed: a vault whose owner 1 or owner 2 is declared is never a refill source nor a sweep or park target, and is replaced at once; with owner 1 declared it needs the §4.4 manual drain |
| DE:M-5 | `custody:check` accepts any contract answering the Safe views | Fixed: the admin's code must equal a canonical factory's proxy for its slot-0 singleton, byte for byte, with a known singleton, no guard and a known fallback handler. Not checked: the singleton's code hash, and owners that are themselves one-key contracts (DE:I-3) |
| DE:L-1 | a failure between two writes strands a vault | Fixed: `addRailVault` marks the replaced vault ROTATING in the same transaction |
| DE:L-2 | a declared cold key relies on a rotation nobody starts | Fixed: the engine replaces and drains such vaults by itself |
| DE:L-3 | a malformed owner-0 key reaches the error column and the log | Fixed: it is refused as `owner-0 key for vault <id> does not parse`, with no key material |
| DE:I-1 | no gas bump for a stuck Sepolia transaction | Accepted: unchanged |
| DE:I-2 | a cancelled transfer is recorded EXECUTED | Partly fixed: the engine's own cancels read CANCELLED. A cold-key cancel still reads EXECUTED, and a third party's execute after a lost engine cancel can read CANCELLED; only the label is wrong (runbook §9.14) |
| DE:I-3 | a Safe owner that is a single-key contract is not detected | Accepted: runbook §6.3 says to check each owner by hand |

**Audit coverage**

| Id | Finding | Answer |
| --- | --- | --- |
| COV:R-03 | the floor never applies on the audited chains; the EVM deploy needs no opt-in | The EVM deploy now needs the opt-in (EVM:L-2); the rest is stated in the R-03 row |
| COV:R-08 | no variable for the previous payout `0xd016…` | Fixed: `RAILS_SEPOLIA_LEGACY_PAYOUT_PREVIOUS`, in the migration and `custody:check` |
| COV:R-09 | the runbook never names `CREDENTIALS.txt`, `.pgpw` or the other `.env.bak-*` locations | Fixed in runbook §6.2 |
| COV:O-03 | the EVM admin can announce any address as a vault | Partly closed: only a `FACTORY_ROLE` holder lists vaults (`announceVault`); the multisig can grant itself that role (paged `RoleGranted`, `Announced`) and list any address, which waits one delay and must be answered by two guardians declaring it (O-03 row) |
| COV:O-04 | no delay on cap raises, no `drain` event | Fixed (EVM:M-1); the per-window cap remains out of scope |
| COV:O-05 | one guardian poisons any address | Fixed: two guardians (EVM:H-1). Declarations stay irreversible |
| COV:O-07 | `bootstrap` overwrites a pending announcement | Fixed: `bootstrap` refuses an address already listed, and the Vault kind |
| COV:O-08 | EVM vault signatures have no deadline | Accepted: unchanged; runbook §9.4 |
| COV:O-09 | the factory takes its own delay, with no ceiling; registries accept 0 on test chains | Accepted: both deploy scripts refuse 0 and below 24 h without the opt-in; the contracts are unchanged (runbook §9.16) |
| COV:O-10 | admin-announced vault entries carry no token | Partly closed with O-03: `announce` no longer lists vaults, but a `FACTORY_ROLE` holder's `announceVault` still lists any address; the per-vault cap stays off chain |
| COV:O-11 | the previous `DepositEscrow` left live | See R-08: `RAILS_SEPOLIA_LEGACY_ESCROW_PREVIOUS`, paused, emptied and renounced by `custody:migrate`, checked by `custody:check` |
| COV:O-06, O-12, O-13, R-06, N-01, N-03 | not addressed | Unchanged: out of this branch's scope |
| COV:R-07, O-14 | not applicable (host and deployment) | Unchanged: the operator confirms the token addresses and gives the guardians the v2 address set (runbook §4, §4.7) |

**The eight overclaims (COV), and what this update did**

1. The status line claimed R-01 to R-05, R-08, R-09, O-03 and O-04 answered: it now names only what the code closes, and what is partly closed.
2. The table omitted R-08, R-09 and O-03: they have rows now, and O-02 too.
3. The O-04 row listed `park` and the escrow's `sweep()` refusal, which are not O-04's fixes, and had no "Before": rewritten. The refusal is O-02's.
4. The R-03 row claimed one `vaultDelaySecs()` decides every delay and read as closed: it now says what each deploy script checks, and that on Sepolia and Stellar testnet the floor rests on the deploy scripts' opt-in and on `custody:check`.
5. The R-01 row listed only what changed: it now says what stays on the host.
6. Decision 1 implied one guardian could no longer freeze every vault, which was false: it now describes the guardian split, which makes it true.
7. The R-04 row said every legacy role is renounced and the Treasury emptied: it now says only the rail token, and only the roles of the three keys the script knows.
8. R-08 was claimed with no variable for the previous payout: the variable exists now, and the row says it is closed only once the migration runs with it set.

## Final review (2026-10-31)

A final whole-branch review found no Critical: no path by which one key, one machine or one guardian takes vault reserves or freezes routine movement. It found two Important items and six Minors, all answered in private blockchain `de312c2` and SettlX `774ddd1`, `57041e5` and the commit carrying this update.

| Id | Finding | Answer |
| --- | --- | --- |
| I-1 | the multisig `setKeys` to keys it holds; the engine builds vaults with them and sweeps or parks into them; two of its keys then move them out, and one guardian's veto does not stop it | Fixed in the deal-engine: it knows SettlX's pair per network (`RAILS_<NET>_COSIGNER`, `_COLD`, and the `_NEXT_` pair during a replacement) and refuses to start a rail with vaults without it; it reads every vault's owner 1 and owner 2 from the chain each pass, and a vault with another pair is never swept, parked or drained into nor a refill source, whatever its record says; it opens no vault while the factory or registry stamps another pair, and records QUARANTINED, outside every plan, one that comes back with it anyway. `custody:check` reports both; the monitor's `KeysChanged` / `keys` page says what to do; runbook §0, §4.4, §4.9, §5.6, §8 and §9.17. What such a vault holds is reported as at risk, not held (runbook §9.18). Residual: two parties, the multisig and the deal-engine compromised together (open item 2) |
| I-2 | O-03 called closed; the headers said the admin can never list an address of its own | Reworded, not closed in code: the status line, the O-03 row, COV:O-03 and COV:O-10, the `VaultRegistry` and `RedemptionPayout` headers and the guarantee's float sentence now say the multisig can grant itself `FACTORY_ROLE` and list any address, which pages, waits one delay and is answered by two guardians |
| Minor 1 | co-signer comments said one guardian declares | Fixed |
| Minor 2 | COV:O-11 not mapped | Mapped: see R-08 |
| Minor 3 | the SettlX range ended before the last commits | Fixed above |
| Minor 4 | a vault cancel nobody planned did not page | The monitor pages every `Cancelled` / `cancelled` from a factory- or registry-built vault, URGENT, saying an unplanned one means a stolen stamped key |
| Minor 5 | the EVM admin could grant itself the guardian role | The registry refuses it, and a guardian as admin (`IsAdmin`, `IsGuardian`), as Soroban's `add_guardian` refuses the admin; runbook §1 says which rules the contracts enforce and which the deploy scripts |
| Minor 6 | a runner line repeated every pass | Hourly |

Its scoped re-review found every item above answered, and two more:

| Id | Finding | Answer |
| --- | --- | --- |
| Re-review Important | "a compromised multisig alone cannot get reserves into such a vault" was false for deposits waiting in the Sepolia escrow: escrow roles have no delay, so the multisig grants itself `SWEEPER_ROLE`, lists its own address through `FACTORY_ROLE` and sweeps to it one delay later, with no deal-engine involved | Reworded in open item 2 and runbook §0 and §8, then narrowed in code in private blockchain `e6c7f6a`..`7009da8` (one party remains, bounded by one guardian's pause, unless two guardians declare its address; open item 2): once its registry is set, every escrow role grant and every revocation, the sweeper's included (an instant one would let the multisig remove the honest sweeper and let deposits pile up), is scheduled, paged `RoleChangeScheduled` and applied one registry delay later, through the schedule the payout now shares (`DelayedRoles`, the payout's ABI unchanged); `deployCustodyV2` makes every escrow grant before `setRegistry`; the monitor pages the escrow's `RoleChangeScheduled` and `RoleChangeCancelled`. Open item 2 and runbook §0, §4.5 and §8 state the escrow guarantee |
| Re-review Minor | the reserve report, rail limits and rails map count a QUARANTINED vault's balance as reserves held | Fixed: money in a vault the engine cannot move is reported as at risk, not held. A vault is movable only if it is neither RETIRED nor QUARANTINED and its owner 1 and owner 2 (read from the chain, as the planner reads them) are SettlX's pair, current or next. The balance of any other vault is `atRisk`: left out of `held`, of the `covered` check, of the capacity the withdrawal limits offer and of the hot target (except, in the planner, a vault unreadable this pass, so one failed read does not park the float), so it never makes a rail look covered. The report states the `shortfall` (backing + owed - held), `/v1/rails/reserves` and `/v1/rails/map` carry `atRisk`, both operator panels show it, and the engine logs it at most hourly for an unchanged set of vaults per network, not as a reserve: a loss to make good unless the engine drains it into a vault of its own (runbook §9.18) |

## Still out of scope

- Moving SettlX off the shared `apps` user (passwordless sudo, docker group).
- `DATA_ROOT_KEY` into a KMS.
- A windowed payout cap.
- The single-key hot wallets.

These are owed under R-01, R-09 and O-04, and each needs its own plan.
