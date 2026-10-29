# Reserve custody v2: proposal for the SettlX team

Status: **proposal, not merged, not pushed, not deployed.** Nothing has run against Sepolia, Stellar or `usecert-vps`. It answers section 8 of the SecureX Security Audit (rev 2026-10-28-2), findings R-01 to R-05, R-08, R-09, O-01, O-03 and O-04. The team decides what to keep, change or drop.

## Where it is

| Repo | Branch | Range | What |
| --- | --- | --- | --- |
| `private blockchain` | `reserve-custody` | `3d6a82d..2f83b39` (13 commits) | Solidity: ReserveVault, VaultRegistry, VaultFactory, DepositEscrow, RedemptionPayout; `scripts/lib/custody-v2.ts` deploy |
| `SettlX` | `reserve-custody` | `5aa364a..` (28 commits) | Soroban `vault-registry` and `reserve-vault`; `services/cosigner`; deal-engine drivers, custody check, Stellar deploy, migration; `docs/runbooks/reserve-custody.md` |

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

- Test runs on 2026-10-29, all passing:

  | Suite | Result |
  | --- | --- |
  | Hardhat, private blockchain | 500 passing, 3 pending |
  | Soroban `cargo test --workspace --lib` | reserve-vault 58, escrow 33, vault-registry 87 (the registry tests include an end-to-end run with the real vault wasm) |
  | Co-signer jest | 119 |
  | Deal-engine jest | 791 |
- Every task had an independent spec and quality review, and every fix had a re-review. The security properties were mutation-checked in several components.
- A final cross-component review confirmed agreement on ABIs, EIP-712 types, transfer ids, argument orders, event names and units. It found no path by which one machine or one stolen key can take vault reserves.

## Not verified

- No live run of anything: deploys, migration, `custody:check`, the co-signer on a host, the monitor against real RPC paging.
- No integration test across components on a real network.

## Open items from the final review

**Fix before merge**

1. **EVM headroom leak.**
   - The co-signer signs refills from a vault whose server key a guardian has declared. The proposal then reverts, and the signature counts against the refill ceiling forever, because EVM co-signatures never expire. A routine guardian action stops refills within a pass or two.
   - Fix:
     - add a co-signer fact that the source vault's owner 0 is healthy;
     - have the deal-engine pre-check;
     - keep the move unconfirmed and re-broadcast it instead of writing it off;
     - add a `tx.wait()` timeout.
2. **Done: the guardian guarantee is now stated as it holds.** While one honest guardian holds the role and watches, the multisig cannot move reserves for at least the guardian-removal delay after it first acts against the guardians, and every step pages; past that window a compromised multisig is not contained.
   - Choice taken 2026-10-29: a guardian-removal delay much longer than the transfer delay. A guardian keeps its veto (declaring a rescue target) until its removal is final, and the admin's fastest path to a rescue is one delay for a planted guardian's seniority plus one for the rescue. It is time, not a cryptographic guarantee.
   - Both registries fix the guardian-removal delay at deployment and refuse less than three transfer delays on every network, and less than seven days off a test network. Both deploy scripts pass 14 days (1209600 s); `GUARDIAN_REMOVAL_DELAY_SECS` may override it on a test network only. `custody:check` reports a delay under 14 days on any run that is not a rehearsal.
   - Tests on both chains play the attack: the admin schedules the only honest guardian's removal and plants its own guardian at once; once the planted one is senior the admin proposes a rescue; the honest guardian, still in its role, declares the target and the rescue cannot execute; only after the guardian-removal delay is the honest guardian gone, and the tests then show a rescue going through, the limit stated above.
   - The NatSpec, the Soroban doc comments and the runbook carry the same wording.
3. **Monitor scope and liveness.**
   - It does not watch the payout or escrow contracts, so role grants, `setMaxPayout` and float drains go unpaged.
   - It runs inside the co-signer process and cannot report its own death.
   - Add those contracts, and add an external dead-man heartbeat or a second watcher run by a guardian.
4. **Moves out of a delisted vault, and co-signer rotation.**
   - The co-signer refuses both. The fallback is a manual "server key + cold key" ceremony, and no tool exists for it.
   - Allow rotation out of an unlisted factory vault into a healthy listed one, and build the manual signing tool.
5. **Nothing checks the admin is a multisig.** `custody:check` should read the Safe's threshold and owners, and the Stellar admin account's thresholds and signer weights.

**Blocks live use**

- The rehearsal gate in runbook §5.0: a testnet migration of one disposable legacy vault per chain, then `custody:check`. Budget about a week.
- Done: `private blockchain/hardhat.config.ts` has a `sepolia` network, defined only when `SEPOLIA_RPC_URL` is set, with the deployer key read from `SEPOLIA_DEPLOYER_KEY` in the environment, never from a file in the repo.
- The incident tooling listed in item 4.
- Verify the Stellar token decimals and the RPC event paging (`getEvents` short pages).
- Move non-rail tokens and the v1 FeeVault by hand (runbook §5.1).

The full triage (about 70 smaller items, each classed follow-up or accept) is in the final review notes and can be handed over on request.

## Still out of scope

- Moving SettlX off the shared `apps` user (passwordless sudo, docker group).
- `DATA_ROOT_KEY` into a KMS.
- A windowed payout cap.
- The single-key hot wallets.

These are owed under R-01, R-09 and O-04, and each needs its own plan.
