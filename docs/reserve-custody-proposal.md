# Reserve custody v2: proposal for the SettlX team

Status: **proposal, not merged, not pushed, not deployed.** Nothing has run against Sepolia, Stellar or `usecert-vps`. It answers section 8 of the SecureX Security Audit (rev 2026-10-28-2), findings R-01 to R-05, R-08, R-09, O-01, O-03 and O-04. The team decides what to keep, change or drop.

## Where it is

| Repo | Branch | Range | What |
| --- | --- | --- | --- |
| `private blockchain` | `reserve-custody` | `3d6a82d..6287d0c` (15 commits) | Solidity: ReserveVault, VaultRegistry, VaultFactory, DepositEscrow, RedemptionPayout; `scripts/lib/custody-v2.ts` deploy |
| `SettlX` | `reserve-custody` | `5aa364a..f3af87b` (51 commits, then the one carrying this update) | Soroban `vault-registry` and `reserve-vault`; `services/cosigner`; deal-engine drivers, custody check, Stellar deploy, migration; `docs/runbooks/reserve-custody.md` |

The plan, with its three amendments, is `docs/superpowers/plans/2026-10-28-reserve-custody.md`.

## What it changes

| Audit finding | Before | With this branch |
| --- | --- | --- |
| R-01 every reserve key on one host | the deal-engine holds all three owner keys of every vault | owners are `[server, co-signer, cold]`; the deal-engine holds owner 0 only; the co-signer runs on its own host and signs only what its policy allows; the cold key is on hardware |
| R-02 Stellar delay not enforced | classic multisig, delay was a pre-signed `minTime` | Soroban vault contract: 2-of-3 propose, delay, one-owner cancel, listed destinations only, all on chain |
| R-03 short delays | 300 s vaults, 60 s registry | 24 h floor in every contract off test networks; one `vaultDelaySecs()` in the deal-engine |
| R-04 old Treasury | single deployer key, 1.23 M | resumable migration empties it into v2 vaults and renounces every legacy role |
| R-05 / O-01 guardians | no guardian role granted; one leaked key could freeze a vault | named guardians declare destinations and server keys; a declared key can neither sign nor cancel |
| O-04 payout | | the payer can `park` spare float only into a listed vault; escrow `sweep()` is refused once a registry is set |

## Decisions taken during the work (approved 2026-10-28)

1. **Only the multisig declares the shared co-signer and cold keys.** One guardian could otherwise freeze every vault.
2. **Stranded-vault rescue.** A vault left with fewer than two healthy owners lets one healthy owner move its balance, after the delay, into another healthy, registry-built vault.
3. **Multisig fallback.** A vault with no healthy owner can be rescued by the multisig, with the co-signature of a guardian who has held the role for a full delay. Removing a guardian takes the guardian-removal delay (14 days, decided 2026-10-29, open item 2), and a protected key can never shield a vault or a guardian.

## Verified

- Test runs on 2026-10-29, after the last fix wave, all passing:

  | Suite | Result |
  | --- | --- |
  | Hardhat, private blockchain (`npx hardhat test`) | 507 passing, 3 pending |
  | Soroban `cargo test --workspace --lib` | reserve-vault 58, escrow 33, vault-registry 87 (the registry tests include an end-to-end run with the real vault wasm) |
  | Co-signer jest | 181 passing (8 suites); `tsc --noEmit` clean |
  | Deal-engine jest | 948 passing (55 suites); `tsc -b` clean |
- Every task had an independent spec and quality review, and every fix wave a scoped re-review; the last one (final-review fixes: SettlX 5f97153..f3af87b, private blockchain 6287d0c) on 2026-10-29. The security properties were mutation-checked in several components.
- A final cross-component review (before the final-review fix wave) confirmed agreement on ABIs, EIP-712 types, transfer ids, argument orders, event names and units. It found no path by which one machine or one stolen key can take vault reserves.

## Not verified

- No live run of anything: deploys, migration, `custody:check`, the co-signer on a host, the monitor against real RPC paging.
- No integration test across components on a real network.
- `custody:sign` and `custody:sign:host` have never run against a network.
- The heartbeat (dead-man check) and a watch-only monitor have never run.
- The re-broadcast of a co-signed Sepolia move, `RAILS_TX_WAIT_MS` and the operator's nonce reset are tested only against fakes.

## Open items from the final review

All five are done. Each entry says what was built and where it stops.

1. **Done: a guardian action no longer stalls refills or leaks co-signer headroom.**
   - The co-signer refuses a REFILL or SPREAD out of a vault whose owner 0 (the server key) a guardian declared, before any limit is counted (fact `sourceServerHealthy`). A ROTATION out of it stays possible: that is the co-signer + cold-key rescue.
   - The deal-engine reads owner 0's state, and the vault's listing, before it plans. A vault whose owner 0 is declared or unread gets nothing planned out of or into it, and an unread one never opens a new vault. A vault the registry no longer lists (declared itself, or removed) is never a refill source and takes nothing in; an ACTIVE one gets a replacement at once and the engine drains it by ROTATION, then retires it.
   - A co-signed Sepolia move that failed to broadcast is kept with its co-signature and re-broadcast, never written off, unless it can never land (owner 0 or 1 declared, destination declared or delisted); every send waits at most `RAILS_TX_WAIT_MS` for its receipt.
   - Limits: a REFILL co-signed before a declaration stays counted against the hot ceiling until its id is spent or the cold-key ceremony uses it (runbook §9.4). Stellar is unaffected, because its authorisations expire within about 10 minutes. A co-signed move failing for a permanent cause the engine does not recognise (for example a corrupt stored co-signature) is re-broadcast every pass until someone acts (§9.4).
2. **Done: the guardian guarantee is now stated as it holds.** While one honest guardian holds the role and watches, the multisig cannot move reserves for at least the guardian-removal delay after it first acts against the guardians, and every step pages; past that window a compromised multisig is not contained.
   - Choice taken 2026-10-29: a guardian-removal delay much longer than the transfer delay. A guardian keeps its veto (declaring a rescue target) until its removal is final, and the admin's fastest path to a rescue is one delay for a planted guardian's seniority plus one for the rescue. It is time, not a cryptographic guarantee.
   - Both registries fix the guardian-removal delay at deployment and refuse less than three transfer delays on every network, and less than seven days off a test network. The live chains (Sepolia, Stellar testnet) are test chains to the contracts, so on them the on-chain floor is only three transfer delays. The 14 days there rest on three things off the chain: both deploy scripts default to 14 days (1209600 s); `GUARDIAN_REMOVAL_DELAY_SECS` may lower it on a test network only, and below 14 days only with `RAILS_ALLOW_SHORT_DELAYS=1`, exactly, on both deploys; and `custody:check` reports a delay under 14 days on any run that is not a rehearsal.
   - Tests on both chains play the attack: the admin schedules the only honest guardian's removal and plants its own guardian at once; once the planted one is senior the admin proposes a rescue; the honest guardian, still in its role, declares the target and the rescue cannot execute; only after the guardian-removal delay is the honest guardian gone, and the tests then show a rescue going through, the limit stated above.
   - The NatSpec, the Soroban doc comments and the runbook carry the same wording.
   - The Soroban registry must be deployed fresh: its `Config` layout changed.
3. **Done: the monitor watches the payout and the escrow, and cannot die silently.**
   - It pages the payout's and the escrow's role changes, `MaxPayoutSet`, pauses, their one-time wiring events, and every float transfer out of the payout above `PAYOUT_ALERT_ABOVE`. At start it checks that threshold against the net leg of a max payout and pages URGENT if it would miss one.
   - It pings an external dead-man check (`HEARTBEAT_URL`) after every complete healthy pass and refuses to start without one. A guardian can run the same monitor watch-only (`COSIGNER_WATCH_ONLY=1`) on their own machine, with their own webhook, heartbeat and RPC.
   - Limits: the Stellar treasury account (payments, signers, thresholds) and the admin's own configuration (Safe owners, threshold, modules, guard; the Stellar admin account's `set_options`) are not watched; `custody:check` catches the latter only when someone runs it. A guardian's watcher cannot attribute proposals: it pages every one as "co-signature not checked".
4. **Done: moves out of a delisted vault, co-signer rotation, and the manual signing tool.**
   - The co-signer signs a ROTATION out of a vault the registry built and no longer lists, under every destination rule. With `SEPOLIA_NEXT_COSIGNER` / `STELLAR_NEXT_COSIGNER` set, it also signs a ROTATION into a vault its successor co-owns, so a planned replacement drains through the ordinary rotation (runbook §4.9). It refuses a rotation or spread into a vault whose owner 1 or owner 2 is declared.
   - `custody:sign` builds a vault's exact proposal (EIP-712 on EVM; the Soroban call and each signer's authorisation entry on Stellar), signs it from a key file or hands it to a hardware wallet, and combines the signatures into Etherscan calldata or a Stellar Lab envelope. It never sends anything. `custody:sign:host` signs as owner 0, or asks the co-signer, on the deal-engine host.
   - Limits: the tooling has never run on a network, and the Stellar ceremony (co-signer and cold key inside 120 ledgers) is unrehearsed. A co-signer signature for a manual move goes through the deal-engine host, because the co-signer accepts only requests carrying that host's HMAC.
5. **Done: `custody:check` verifies the admin really is a multisig.**
   - Sepolia: `CUSTODY_ADMIN` has code that is not an EIP-7702 delegation, a threshold of at least `CUSTODY_MIN_SAFE_THRESHOLD` (default 2), at least threshold + 1 owners, and no module enabled.
   - Stellar: the registry's admin is a classic account with only ed25519 key signers, a medium threshold no single signer reaches alone, which the signers reach together even without the heaviest of them, and a high threshold not below the medium one.
   - Neither may have a platform key as owner or signer: the operator keys, the co-signer, the cold key, every live vault's owner 1 and owner 2, every server key, and on Sepolia each forbidden address.
   - Limits: the Safe's singleton (its implementation contract) is not verified, only its answers. The Stellar admin should be 2-of-3 (three weight-1 signers); a 2-of-2 is now a finding.

**Blocks live use**

- The rehearsal gate in runbook §5.0: a testnet migration of one disposable legacy vault per chain, then `custody:check`. Budget about a week.
- In the same gate, rehearse the `custody:sign` flows (EVM and Stellar, the Stellar one inside its 120-ledger window), an owner rescue, the dead-man check and a guardian's watch-only watcher, and force one re-broadcast (§5.0 step 7).
- Done: `private blockchain/hardhat.config.ts` has a `sepolia` network, defined only when `SEPOLIA_RPC_URL` is set, with the deployer key read from `SEPOLIA_DEPLOYER_KEY` in the environment, never from a file in the repo. `hardhat verify` needs an Etherscan API key in `ETHERSCAN_API_KEY` at deploy time.
- Verify the Stellar token decimals and the RPC event paging (`getEvents` short pages).
- Move non-rail tokens and the v1 FeeVault by hand (runbook §5.1).

**Accepted follow-ups**

- A watch on the Sepolia admin Safe (`SEPOLIA_ADMIN`: owner, threshold, module and guard changes).
- A watch on the Stellar treasury account's payments and signers.
- A check of the admin Safe's singleton (implementation) against the canonical Safe deployment.
- A `tx.wait()` timeout in `migrate-custody-v2.ts`, as the drivers have.
- `custody:sign:host`'s `main()` opens the deal repository for the `cosigner` subcommand too, which needs no database.

The full triage (about 70 smaller items, each classed follow-up or accept) is in the final review notes and can be handed over on request.

## Still out of scope

- Moving SettlX off the shared `apps` user (passwordless sudo, docker group).
- `DATA_ROOT_KEY` into a KMS.
- A windowed payout cap.
- The single-key hot wallets.

These are owed under R-01, R-09 and O-04, and each needs its own plan.
